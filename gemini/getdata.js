import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import { delay, makeBrowser, resolveCli } from '../utils/scrape.js';

const DEFAULT_URL = 'https://gemini.google.com/app';
const DEFAULT_TIMEOUT = 240000;
const MAX_TIMEOUT = 600000;
const POLL_INTERVAL = 1000;
const TRANSCRIPT_STABLE_COMPARISONS = 2;

const COMPOSER_SELECTORS = [
  'rich-textarea [contenteditable="true"]',
  '[contenteditable="true"][role="textbox"]',
  'textarea[placeholder]',
];

function parsePositiveInteger(value, name, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error(`${name} 必须为 1-${max} 的整数`);
  }
  return number;
}

function isVerbatimTranscriptRequest(content, hasVideo) {
  return hasVideo && /(?:逐字|完整|全部).{0,12}(?:转写|转录)|(?:转写|转录).{0,12}(?:全部|完整|口播|对白)|\b(?:verbatim|full|complete)\b.{0,16}\btranscri/i.test(content);
}

function parseBrowserJson(raw, action) {
  let value;
  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new Error(`${action}未返回有效 JSON: ${String(raw).slice(0, 300)}`);
  }
  if (value?.error) {
    throw new Error(value.error.message || JSON.stringify(value.error));
  }
  return value;
}

function unwrapPageResult(value, action) {
  for (const result of [value, value?.result, value?.data, value?.value]) {
    if (result && typeof result === 'object' && Object.hasOwn(result, 'geminiPage')) {
      return result.geminiPage;
    }
  }
  const raw = JSON.stringify(value);
  console.error(`[getdata] ${action}：页面结果格式无效；type=${typeof value}；keys=${value && typeof value === 'object' ? Object.keys(value).join(',') : '(none)'}；raw=${String(raw).slice(0, 2000)}`);
  throw new Error(`${action}：Gemini 页面结果格式无效`);
}

async function waitForComposer(browser, timeout) {
  const deadline = Date.now() + timeout;
  const selectorList = JSON.stringify(COMPOSER_SELECTORS);

  while (Date.now() < deadline) {
    const page = unwrapPageResult(parseBrowserJson(
      await browser.eval(`(() => {
        const selectors = ${selectorList};
        const composer = selectors
          .map(selector => document.querySelector(selector))
          .find(element => element && element.getClientRects().length > 0);
        return { geminiPage: { ready: !!composer } };
      })()`),
      '检查 Gemini 输入框'
    ), '检查 Gemini 输入框');

    if (page.ready) return;
    await delay(500);
  }

  throw new Error('等待 Gemini 输入框超时；请确认已登录且页面可正常对话');
}

async function ensureFileInput(browser, timeout) {
  const inspect = async (checkFileInput) => {
    const fileInputsExpression = checkFileInput
      ? `[...document.querySelectorAll('input[type="file"]')].map(element => ({
          accept: element.getAttribute('accept') || '',
          id: element.id || '',
          name: element.getAttribute('name') || '',
          label: element.getAttribute('aria-label') || '',
          testId: element.getAttribute('data-testid') || '',
          className: element.className || ''
        }))`
      : '[]';
    return unwrapPageResult(parseBrowserJson(
    await browser.eval(`(() => ({
      geminiPage: {
        hasFileInput: ${checkFileInput ? '!!document.querySelector(\'input[type="file"]\')' : 'false'},
        fileInputs: ${fileInputsExpression},
        buttons: [...document.querySelectorAll('button,[role="button"],[role="menuitem"]')]
          .filter(element => element.getClientRects().length > 0)
          .map(element => ({
            label: element.getAttribute('aria-label') || '',
            title: element.getAttribute('title') || '',
            text: (element.innerText || '').trim(),
            testId: element.getAttribute('data-test-id') || element.getAttribute('data-testid') || ''
          })),
        attachButtons: [...document.querySelectorAll('button,[role="button"]')]
          .filter(element => {
            const label = [
              element.getAttribute('aria-label'),
              element.getAttribute('title'),
              element.innerText
            ].filter(Boolean).join(' ');
            return /attach|add files?|upload|file upload|添加文件|上传文件|上传和工具|附件/i.test(label);
          })
          .map(element => ({
            label: [element.getAttribute('aria-label'), element.getAttribute('title'), element.innerText]
              .filter(Boolean).join(' ').trim(),
            visible: element.getClientRects().length > 0
          }))
      }
    }))()`),
    '查找 Gemini 文件上传控件'
    ), '查找 Gemini 文件上传控件');
  };

  const isUploadFilesLabel = (label) => /^(upload files?|file upload|添加文件)$/i.test(label) || /上传文件/.test(label);

  const clicked = parseBrowserJson(await browser.eval(`(() => {
    const controls = [...document.querySelectorAll('button,[role="button"]')];
    const labelOf = element => [
      element.getAttribute('aria-label'),
      element.getAttribute('title'),
      element.innerText
    ].filter(Boolean).join(' ').trim();
    const visibleControls = controls.filter(element => element.getClientRects().length > 0);
    const button = visibleControls.find(element => element.getAttribute('data-test-id') === 'local-images-files-uploader-button' || /^(upload files?|file upload|上传文件|添加文件)$/i.test(labelOf(element))) ||
      visibleControls.find(element => /^(upload and tools|上传和工具)$/i.test(labelOf(element)));
    if (!button) return { clicked: false, label: '' };
    button.click();
    return { clicked: true, label: labelOf(button) };
  })()`), '点击 Gemini 上传文件控件');

  if (!clicked.clicked) {
    const state = await inspect(false);
    console.error(`[getdata] 找不到可见的文件上传入口；页面按钮：${JSON.stringify(state.buttons || [])}`);
    throw new Error('找不到 Gemini 的文件上传入口；页面结构可能已变化');
  }

  let menuItemClicked = isUploadFilesLabel(clicked.label);
  const deadline = Date.now() + timeout;
  let state;
  while (Date.now() < deadline) {
    state = await inspect(menuItemClicked);
    if (menuItemClicked && state.hasFileInput) return state;
    if (!menuItemClicked) {
      const menuItem = state.buttons?.find(item => item.testId === 'local-images-files-uploader-button' || isUploadFilesLabel(`${item.label || ''} ${item.text || ''}`));
      if (menuItem) {
        const selected = parseBrowserJson(await browser.eval(`(() => {
          const controls = [...document.querySelectorAll('button,[role="button"],[role="menuitem"]')];
          const button = controls.find(element => {
            if (!element.getClientRects().length) return false;
            const label = [element.getAttribute('aria-label'), element.getAttribute('title'), element.innerText]
              .filter(Boolean).join(' ').trim();
            return element.getAttribute('data-test-id') === 'local-images-files-uploader-button' || /^(upload files?|file upload|上传文件|添加文件)$/i.test(label) || /上传文件/.test(label);
          });
          if (!button) return { clicked: false };
          button.click();
          return { clicked: true };
        })()`), '选择 Gemini“上传文件”菜单项');
        menuItemClicked = selected.clicked;
        if (menuItemClicked) {
          state = await inspect(true);
          if (state.hasFileInput) return state;
        }
      }
    }
    await delay(300);
  }

  console.error(`[getdata] 点击入口“${clicked.label}”后等待 ${timeout} ms，仍未出现文件上传控件；页面状态：${JSON.stringify({ fileInputs: state.fileInputs || [], attachButtons: state.attachButtons || [], buttons: state.buttons || [] })}`);
  throw new Error(`点击“${clicked.label}”后未找到文件选择控件`);
}

async function waitForSendReady(browser, fileName) {
  const encodedFileName = JSON.stringify(fileName);
  let sawUploading = false;
  let nextStatusLog = Date.now() + 30000;

  while (true) {
    const page = unwrapPageResult(parseBrowserJson(
      await browser.eval(`(() => {
        const visible = element => !!element && element.getClientRects().length > 0;
        const fileName = ${encodedFileName};
        const fileNamePrefix = fileName.slice(0, Math.min(24, fileName.length));
        const bodyText = document.body?.innerText || '';
        const inputHasFile = [...document.querySelectorAll('input[type="file"]')]
          .some(input => [...(input.files || [])].some(file => file.name === fileName));
        const visibleName = bodyText.includes(fileName) || bodyText.includes(fileNamePrefix) ||
          [...document.querySelectorAll('[aria-label],[title]')].some(element => {
            const label = [element.getAttribute('aria-label'), element.getAttribute('title')].filter(Boolean).join(' ');
            return label.includes(fileName) || label.includes(fileNamePrefix);
          });
        const attachmentComponent = [...document.querySelectorAll(
          '[data-testid*="attachment"], [data-test-id*="attachment"], [class*="attachment"], video'
        )].some(visible);
        const statusElements = [...document.querySelectorAll(
          '[role="progressbar"], progress, [aria-busy="true"], [class*="upload"], [class*="progress"], [class*="loading"], [data-testid*="upload"], [role="status"], [aria-live]'
        )].filter(visible);
        const uploadPending = statusElements.some(element => {
          const stateText = [
            element.getAttribute('aria-label'),
            element.getAttribute('title'),
            element.innerText
          ].filter(Boolean).join(' ');
          const className = typeof element.className === 'string' ? element.className : '';
          return /uploading|loading|processing|上传中|正在上传|加载中|处理中/i.test(stateText) ||
            /\bloading\b|spinner/i.test(className) ||
            /upload.*(progress|pending|spinner)|(progress|pending|spinner).*upload/i.test(className) ||
            element.matches('[role="progressbar"], progress, [aria-busy="true"]');
        });
        const sendButton = [...document.querySelectorAll('button,[role="button"]')].find(element => {
          if (!visible(element)) return false;
          const label = [element.getAttribute('aria-label'), element.getAttribute('title'), element.innerText]
            .filter(Boolean).join(' ');
          return /^(send|send message|发送|提交)$/i.test(label.trim()) || /send message|发送消息/i.test(label);
        });
        const errorText = [...document.querySelectorAll('[role="alert"],mat-error')]
          .map(element => (element.innerText || '').trim()).filter(Boolean);
        return { geminiPage: {
          attached: inputHasFile || visibleName || attachmentComponent,
          uploadPending,
          sendReady: !!sendButton && !sendButton.disabled && sendButton.getAttribute('aria-disabled') !== 'true',
          errorText
        } };
      })()`),
      '检查 Gemini 上传完成状态'
    ), '检查 Gemini 上传完成状态');

    if (page.errorText.length) {
      throw new Error(`Gemini 上传失败：${page.errorText.join('；')}`);
    }
    if (page.uploadPending) sawUploading = true;
    if (page.attached && (page.sendReady || (sawUploading && !page.uploadPending))) return;
    if (Date.now() >= nextStatusLog) {
      console.error(`[getdata] 等待视频上传完成：附件=${page.attached ? '已出现' : '未出现'}，Loading=${page.uploadPending ? '存在' : '未检测到'}，发送按钮=${page.sendReady ? '可用' : '不可用'}…`);
      nextStatusLog = Date.now() + 30000;
    }
    await delay(POLL_INTERVAL);
  }
}

async function readPage(browser) {
  const page = unwrapPageResult(parseBrowserJson(
    await browser.eval(`(() => {
      const normalize = value => String(value || '').replace(/\u00a0/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
      const nodes = [...document.querySelectorAll(
        'model-response, .model-response, message-content, [data-test-id*="model-response"], [class*="model-response"]'
      )];
      const seen = new Set();
      const messages = [];

      for (const node of nodes) {
        const text = normalize(node.innerText || node.textContent);
        if (!text || seen.has(text)) continue;
        seen.add(text);
        messages.push(text);
      }

      const selectors = ${JSON.stringify(COMPOSER_SELECTORS)};
      const composer = selectors.map(selector => document.querySelector(selector)).find(Boolean);
      const composerValue = composer?.innerText || composer?.value || '';
      const generating = [...document.querySelectorAll('button,[role="button"]')].some(element => {
        if (!element.getClientRects().length) return false;
        const label = [
          element.getAttribute('aria-label'),
          element.getAttribute('title'),
          element.innerText,
          element.getAttribute('data-test-id'),
          element.getAttribute('data-testid'),
          typeof element.className === 'string' ? element.className : ''
        ].filter(Boolean).join(' ');
        return /stop(?:\s+(?:generating|generation|response|answer))?|(?:generating|generation|response|answer)\s+stop|cancel\s+(?:generation|response)|停止生成|停止回复|停止回答|正在生成|生成中/i.test(label);
      }) || nodes.some(node => node.getAttribute('aria-busy') === 'true' ||
        [...node.querySelectorAll('[role="progressbar"],[aria-busy="true"]')]
          .some(element => element.getClientRects().length > 0));

      return { geminiPage: { url: location.href, messages, composerValue: normalize(composerValue), generating } };
    })()`),
    '读取 Gemini 回复'
  ), '读取 Gemini 回复');

  if (!Array.isArray(page.messages) || typeof page.generating !== 'boolean') {
    throw new Error('Gemini 页面状态格式无效');
  }
  return page;
}

async function submitPrompt(browser) {
  const focused = parseBrowserJson(await browser.eval(`(() => {
    const selectors = ${JSON.stringify(COMPOSER_SELECTORS)};
    const composer = selectors.map(selector => document.querySelector(selector)).find(element =>
      element && element.getClientRects().length > 0
    );
    if (!composer) return { focused: false };
    composer.focus();
    return { focused: document.activeElement === composer };
  })()`), '聚焦 Gemini 输入框');
  if (!focused.focused) throw new Error('无法聚焦 Gemini 输入框，未发送提示词');

  const submitted = await browser.keys('Enter');
  console.error(`[getdata] 已向 Gemini 输入框发送 Enter：${submitted}`);
}

async function clickUploadButtonOnly() {
  const browser = makeBrowser(resolveCli(), Math.min(DEFAULT_TIMEOUT, 30000), 'gemini-upload-button-debug');
  await browser.open(DEFAULT_URL);
  await waitForComposer(browser, 30000);
  const clicked = parseBrowserJson(
    await browser.click('--role', 'button', '--name', '上传和工具'),
    '鼠标点击 Gemini 上传和工具按钮'
  );
  console.log(`[getdata] 鼠标点击结果：${JSON.stringify(clicked)}`);
  await delay(1500);
  const state = unwrapPageResult(parseBrowserJson(
    await browser.eval(`(() => {
      const button = document.querySelector('button[aria-label="上传和工具"]');
      const visible = element => !!element && element.getClientRects().length > 0;
      return { geminiPage: {
        buttonFound: !!button,
        buttonExpanded: button?.getAttribute('aria-expanded') || null,
        menus: [...document.querySelectorAll('[role="menu"],[role="listbox"]')]
          .filter(visible).map(element => (element.innerText || '').trim()),
        menuItems: [...document.querySelectorAll('[role="menuitem"],button,[role="button"]')]
          .filter(visible).map(element => (element.getAttribute('aria-label') || element.innerText || '').trim())
          .filter(Boolean).slice(-20),
        fileInputCount: document.querySelectorAll('input[type="file"]').length
      } };
    })()`),
    '检查 Gemini 上传按钮点击结果'
  ), '检查 Gemini 上传按钮点击结果');
  console.log(`[getdata] 点击后页面状态：${JSON.stringify(state)}`);
  console.log('[getdata] 调试模式：浏览器会话保持打开，未执行视频上传或提示词提取。');
}

export async function getData({ video, content, timeout = DEFAULT_TIMEOUT, opencli, out, url = DEFAULT_URL, keepOpen = false, sessionName, reuseSession = false } = {}) {
  if (typeof content !== 'string' || !content.trim()) throw new Error('--content 不能为空');
  if (video !== undefined && (typeof video !== 'string' || !video.trim())) throw new Error('--video 必须为非空 MP4 路径');
  if (video && !video.toLowerCase().endsWith('.mp4')) throw new Error('--video 必须指向 MP4 文件');
  if (typeof url !== 'string' || !url.trim()) throw new Error('--url 不能为空');
  if (reuseSession && !sessionName) throw new Error('--reuse-session 必须与 --session 一起使用');

  const videoPath = video ? path.resolve(video) : null;
  if (videoPath) {
    const videoInfo = await fs.stat(videoPath).catch(() => null);
    if (!videoInfo?.isFile()) throw new Error(`找不到 MP4 文件：${videoPath}`);
    if (videoInfo.size === 0) throw new Error('MP4 文件为空');
  }
  const transcriptRequest = isVerbatimTranscriptRequest(content, Boolean(videoPath));

  timeout = parsePositiveInteger(timeout, 'timeout', MAX_TIMEOUT);
  const outputPath = path.resolve(out || (videoPath ? path.join(
    path.dirname(videoPath),
    `${path.basename(videoPath, path.extname(videoPath))}.gemini.md`
  ) : 'gemini.md'));
  if (videoPath && outputPath.toLowerCase() === videoPath.toLowerCase()) {
    throw new Error('输出路径不能与输入 MP4 相同');
  }

  const startedAt = Date.now();
  let stage = '初始化浏览器';
  const startStage = (name) => {
    stage = name;
    console.error(`[getdata] 阶段开始：${stage}`);
  };
  const finishStage = () => console.error(`[getdata] 阶段完成：${stage}`);
  console.error(`[getdata] 任务开始：mode=${videoPath ? 'video' : 'text'}；video=${videoPath || '(none)'}；url=${url}；timeout=${timeout}ms；reuseSession=${reuseSession}；session=${sessionName || '(none)'}`);

  let browser;
  let opened = false;

  try {
    startStage('连接 OpenCLI 浏览器');
    browser = makeBrowser(resolveCli(opencli), Math.min(timeout, 30000), sessionName);
    finishStage();

    startStage('打开或复用 Gemini 页面');
    if (reuseSession) {
      const current = parseBrowserJson(await browser.eval('({ url: location.href })'), '读取当前 Gemini URL');
      if (current.url !== url) await browser.open(url);
    } else {
      await browser.open(url);
    }
    opened = true;
    finishStage();

    startStage('等待 Gemini 输入框就绪');
    await waitForComposer(browser, Math.min(timeout, 30000));
    finishStage();

    if (videoPath) {
      startStage('查找视频上传控件');
      if (reuseSession) console.error(`[getdata] 复用会话 ${sessionName}；继续上传本次视频：${videoPath}`);
      const uploadState = await ensureFileInput(browser, 30000);
      console.error(`[getdata] 文件上传控件：${JSON.stringify(uploadState.fileInputs || [])}`);
      finishStage();

      startStage('上传视频并等待输入框恢复');
      await browser.upload('input[type="file"].hidden-file-input:not(.ng-star-inserted)', [videoPath]);
      await waitForComposer(browser, Math.min(timeout, 30000));
      finishStage();
    }

    startStage('读取并填写提示词');
    const before = await readPage(browser);
    if (before.composerValue.trim() !== content.trim()) {
      const typed = parseBrowserJson(
        await browser.type('[contenteditable="true"][role="textbox"]', content),
        '输入 Gemini 提示词'
      );
      if (typed.typed !== true) throw new Error('未能输入 content 到 Gemini 输入框');
    } else {
      console.error('[getdata] 当前输入框已有相同提示词；复用现有内容，不重复输入。');
    }
    finishStage();

    if (videoPath) {
      startStage('等待视频上传完成');
      await waitForSendReady(browser, path.basename(videoPath));
      finishStage();
    }

    startStage('提交提示词');
    await submitPrompt(browser);
    finishStage();

    const deadline = Date.now() + timeout;
    const beforeSignature = before.messages.at(-1) || '';
    let lastSignature = '';
    let stableComparisons = 0;
    let sawGenerating = false;
    let nextStatusLog = Date.now() + 30000;
    startStage('等待 Gemini 生成回复');

    while (Date.now() < deadline) {
      await delay(POLL_INTERVAL);
      const page = await readPage(browser);
      const response = page.messages.at(-1) || '';
      const changed = page.messages.length > before.messages.length || response !== beforeSignature;
      if (page.generating) sawGenerating = true;

      if (Date.now() >= nextStatusLog) {
        console.error(`[getdata] 仍在等待 Gemini 回复：已等待 ${Date.now() - startedAt}ms；generating=${page.generating}；sawGenerating=${sawGenerating}；stableComparisons=${stableComparisons}；responseChars=${response.length}`);
        nextStatusLog = Date.now() + 30000;
      }

      if (changed && response && !page.generating && response === lastSignature) stableComparisons++;
      else stableComparisons = 0;
      lastSignature = response;

      const requiredStableComparisons = transcriptRequest ? TRANSCRIPT_STABLE_COMPARISONS : 2;
      if (stableComparisons >= requiredStableComparisons && transcriptRequest && !sawGenerating) {
        throw new Error(`未检测到 Gemini 的生成状态变化；拒绝把可能的中途文本当作完整转写（当前 ${response.length} 字）。`);
      }
      if (stableComparisons >= requiredStableComparisons) {
        finishStage();
        startStage('保存 Gemini 回复');
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const heading = videoPath ? '# Gemini 视频分析\n\n视频：' + videoPath + '\n\n' : '# Gemini 文本回复\n\n';
        await fs.writeFile(outputPath, `${heading}提示词：\n${content.trim()}\n\n回复：\n${response}\n`, {
          encoding: 'utf8',
          flag: 'wx',
        });
        finishStage();
        console.error(`[getdata] 任务完成：总耗时=${Date.now() - startedAt}ms；output=${outputPath}`);
        return { url: page.url, videoPath, outputPath, content: response };
      }
    }

    throw new Error(`等待 Gemini 回复超时（${timeout} ms）；请确认账号已登录且页面仍能正常对话`);
  } catch (error) {
    console.error(`[getdata] 阶段失败：${stage}；总耗时=${Date.now() - startedAt}ms；错误=${error.message}`);
    throw error;
  } finally {
    if (opened && !keepOpen) {
      await browser.close().catch(error => console.error(`关闭浏览器会话失败：${error.message}`));
    } else if (opened && keepOpen) {
      console.error('[getdata] --keep-open 已启用；Gemini 页面保持打开。');
    }
  }
}

function printHelp() {
  console.log(`用法:
node gemini/getdata.js --content <文本> [--video <MP4路径>] [选项]

选项:
  --video <路径>       可选；上传 MP4 作为 Gemini 的视频输入。不提供时仅发送文本
  --content <文本>     发给 Gemini 的提示词
  --out <路径>         回复 Markdown 文件路径；不提供时保存到当前目录的 gemini.md
  --url <Gemini URL>   打开 Gemini 页面；后续视频可传入上一次返回的 URL
  --timeout <毫秒>     等待回复时长，默认 ${DEFAULT_TIMEOUT}，最大 ${MAX_TIMEOUT}
  --opencli <路径>     OpenCLI JS 或 EXE 入口
  --keep-open          结束后保留 Gemini 页面打开状态
  --session <名称>     使用指定的 OpenCLI 浏览器会话名称
  --reuse-session      复用已打开的 --session；URL 不同时才导航，仍上传本次视频
  -h, --help           显示帮助

示例:
node gemini/getdata.js --content "润色下面这段文案"
node gemini/getdata.js --video "E:\\videos\\clip.mp4" --content "总结视频内容并列出时间点"`);
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    clickOnly: { type: 'boolean' },
    video: { type: 'string' },
    content: { type: 'string' },
    out: { type: 'string' },
    url: { type: 'string', default: DEFAULT_URL },
    timeout: { type: 'string', default: String(DEFAULT_TIMEOUT) },
    opencli: { type: 'string' },
    'keep-open': { type: 'boolean', default: false },
    session: { type: 'string' },
    'reuse-session': { type: 'boolean', default: false },
  }, allowPositionals: false });

  if (values.help) return printHelp();
  if (values.clickOnly) return clickUploadButtonOnly();
  if (values.content === undefined) throw new Error('必须提供 --content');

  const result = await getData({
    ...values,
    keepOpen: values['keep-open'],
    sessionName: values.session,
    reuseSession: values['reuse-session'],
  });
  console.log(JSON.stringify(result, null, 2));
  console.error(`回复已保存：${result.outputPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`Gemini 视频处理失败：${error.message}`);
    process.exitCode = 1;
  });
}
