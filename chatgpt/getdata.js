import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import { delay, makeBrowser, resolveCli } from '../utils/scrape.js';

const DEFAULT_URL = 'https://chatgpt.com/';
const DEFAULT_TIMEOUT = 120;
const MAX_TIMEOUT = 300;
const PERSISTENT_SESSION = 'chatgpt-getdata';

const COMPOSER_SELECTOR =
  '[contenteditable="true"][data-composer-markdown], ' +
  'textarea#pending-home-input, ' +
  'textarea[aria-label="Work with ChatGPT"]';

const IMAGE_SELECTOR =
  '[data-testid="generated-image-gallery"] [data-testid="generated-image-preview"] img, ' +
  'img[alt^="Generated image"]';

const POLL_INTERVAL = 1000;
const COMPOSER_WAIT_TIMEOUT = 20000;

function parsePositiveInteger(value, name, max) {
  const number = Number(value);

  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > max
  ) {
    throw new Error(`${name} 必须为 1-${max} 的整数`);
  }

  return number;
}

function validateUrl(input) {
  let url;

  try {
    url = new URL(input);
  } catch {
    throw new Error('--url 必须是有效的 ChatGPT URL');
  }

  const host = url.hostname.toLowerCase();

  if (
    url.protocol !== 'https:' ||
    !(host === 'chatgpt.com' || host.endsWith('.chatgpt.com'))
  ) {
    throw new Error('--url 必须是 chatgpt.com 域名下的 HTTPS 地址');
  }

  if (
    !(
      /^\/$/.test(url.pathname) ||
      /^\/c\/[\w-]+(?:\/|$)/.test(url.pathname) ||
      /^\/g\/g-p-[\w-]+(?:\/|$)/.test(url.pathname)
    )
  ) {
    throw new Error(
      '--url 必须指向 ChatGPT 首页、会话或项目'
    );
  }

  return url.href;
}

function parseBrowserJson(raw, action) {
  let value;

  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new Error(
      `${action}未返回有效 JSON: ${String(raw).slice(0, 300)}`
    );
  }

  if (value?.error) {
    throw new Error(
      value.error.message || JSON.stringify(value.error)
    );
  }

  return value;
}

function unwrapPageResult(value) {
  for (const result of [
    value,
    value?.result,
    value?.data,
    value?.value,
  ]) {
    if (
      result &&
      typeof result === 'object' &&
      Object.hasOwn(result, 'chatgptPage')
    ) {
      return result.chatgptPage;
    }
  }

  throw new Error('浏览器页面结果格式无效');
}

async function waitForComposer(browser, timeout) {
  const deadline = Date.now() + timeout;
  let lastDiagnostic = '';

  while (Date.now() < deadline) {
    const result = parseBrowserJson(
      await browser.eval(`(() => {
        const visible = element => element.getClientRects().length > 0;
        const threadSelector = 'form[data-composer-placement="thread"] [contenteditable="true"][aria-label="Ask ChatGPT"]';
        const homeSelector = 'form[data-composer-placement="home"] [contenteditable="true"][aria-label="Ask ChatGPT"]';
        const threadComposer = [...document.querySelectorAll(threadSelector)].find(visible);
        const homeComposer = [...document.querySelectorAll(homeSelector)].find(visible);
        const selector = threadComposer ? threadSelector : homeComposer ? homeSelector : ${JSON.stringify(COMPOSER_SELECTOR)};
        const exact = [...document.querySelectorAll(selector)];
        const candidates = [...document.querySelectorAll(
          'textarea, input, [contenteditable="true"], [role="textbox"]'
        )].slice(0, 10).map(element => ({
          tag: element.tagName,
          role: element.getAttribute('role'),
          placeholder: element.getAttribute('placeholder'),
          ariaLabel: element.getAttribute('aria-label'),
          contenteditable: element.getAttribute('contenteditable'),
          className: typeof element.className === 'string' ? element.className : '',
          visible: visible(element),
          outerHTML: element.outerHTML.slice(0, 600)
        }));

        return {
          ready: exact.some(visible),
          selector,
          url: location.href,
          title: document.title,
          readyState: document.readyState,
          exactCount: exact.length,
          exactVisibleCount: exact.filter(visible).length,
          composerRootCount: document.querySelectorAll('[data-chatgpt-composer]').length,
          contenteditableCount: document.querySelectorAll('[contenteditable="true"]').length,
          candidates,
          submitForms: [...document.querySelectorAll('form[data-chatgpt-composer]')].map(form => ({
            outerHTML: form.outerHTML.slice(0, 1000),
            submitButtons: [...form.querySelectorAll('button[type="submit"]')].map(button => ({
              disabled: button.disabled,
              ariaLabel: button.getAttribute('aria-label'),
              testId: button.getAttribute('data-testid')
            }))
          })),
          bodyTail: (document.body?.innerText || '').slice(-500)
        };
      })()`),
      '检查输入框'
    );

    const diagnostic = JSON.stringify(result);
    if (diagnostic !== lastDiagnostic) {
      console.error(`[ChatGPT composer DOM] ${diagnostic}`);
      lastDiagnostic = diagnostic;
    }

    if (result.ready) return result.selector;

    await delay(500);
  }

  throw new Error('等待 ChatGPT 输入框超时');
}

async function openChatGPT(browser, url) {
  try {
    return await browser.open(url);
  } catch (firstError) {
    await delay(1000);
    try {
      return await browser.open(url);
    } catch (retryError) {
      const detail = error => [error?.code, error?.stderr, error?.message]
        .filter(value => typeof value === 'string' && value.trim())
        .join(' | ')
        .replace(/\s+/g, ' ')
        .slice(0, 500);
      throw new Error(`打开 ChatGPT 失败；首次：${detail(firstError)}；重试：${detail(retryError)}`, { cause: retryError });
    }
  }
}

async function ensureChatMode(browser) {
  const result = parseBrowserJson(
    await browser.eval(`(() => {
      const buttons = [...document.querySelectorAll(
        '[role="group"][aria-label="Composer mode"] button'
      )];
      const chat = buttons.find(button => button.innerText.trim() === 'Chat');
      if (!chat || chat.getAttribute('aria-pressed') === 'true') {
        return { changed: false, chatAvailable: Boolean(chat) };
      }
      chat.click();
      return { changed: true, chatAvailable: true };
    })()`),
    '切换 Chat 模式'
  );

  if (result.changed) {
    console.error('已将 ChatGPT 输入模式切换为 Chat。');
    await delay(500);
  }
}

async function typePrompt(browser, content, composerSelector) {
  const existingText = parseBrowserJson(
    await browser.eval(`(() => {
      const editor = document.querySelector(${JSON.stringify(composerSelector)});
      return {
        text: editor?.value ?? editor?.innerText ?? editor?.textContent ?? ''
      };
    })()`),
    '检查当前提示词'
  ).text;
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();

  if (normalize(existingText) === normalize(content)) {
    console.error('输入框已包含本次完整提示词，直接提交。');
    return;
  }

  const chunks = [];
  const characters = Array.from(content);
  for (let index = 0; index < characters.length; index += 3000) {
    chunks.push(characters.slice(index, index + 3000).join(''));
  }

  const firstChunk = chunks.shift() || '';
  if (String(existingText || '').trim()) {
    const replaced = parseBrowserJson(
      await browser.eval(`(() => {
        const editor = document.querySelector(${JSON.stringify(composerSelector)});
        if (!editor) return { replaced: false };
        editor.focus();
        if (editor.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          return { replaced: document.execCommand('insertText', false, ${JSON.stringify(firstChunk)}) };
        }
        const prototype = editor instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (!setter) return { replaced: false };
        setter.call(editor, ${JSON.stringify(firstChunk)});
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return { replaced: true };
      })()`),
      '替换当前提示词'
    );
    if (replaced.replaced !== true) throw new Error('未能用本次提示词替换输入框内容');
    console.error('输入框已有旧提示词，已替换为本次内容。');
  } else {
    const typed = parseBrowserJson(
      await browser.type(composerSelector, firstChunk),
      '输入提示词'
    );
    if (typed.typed !== true) throw new Error('未能输入提示词');
  }

  for (const chunk of chunks) {
    await browser.eval(`(() => {
      const editor = document.querySelector(${JSON.stringify(composerSelector)});
      if (!editor) throw new Error('ChatGPT 输入框不存在');
      editor.focus();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      if (!document.execCommand('insertText', false, ${JSON.stringify(chunk)})) {
        throw new Error('追加提示词失败');
      }
      return true;
    })()`);
  }
}

// 读取文本回复与生成图片
async function readPage(browser) {
  const expression = String.raw`(() => {
    const imageSelector = ${JSON.stringify(IMAGE_SELECTOR)};
    document
      .querySelector('[data-testid="generated-image-gallery"]')
      ?.scrollIntoView({ block: 'center' });
    const normalize = value =>
      String(value || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    const assistantNodes = [];
    const seen = new Set();

    const candidates = document.querySelectorAll(
      '[data-chatgpt-search-unit-key*="assistant"], ' +
      '[data-message-author-role="assistant"], ' +
      '[data-conversation-role="assistant"]'
    );

    for (const candidate of candidates) {
      const node =
        candidate.closest('[data-chatgpt-search-unit-key]') ||
        candidate.closest('[data-message-author-role="assistant"]') ||
        candidate;

      if (seen.has(node)) continue;
      seen.add(node);

      const textNode =
        node.querySelector(
          '[data-markdown-text-style="assistant-message"], ' +
          '.markdown, .MarkdownRoot'
        ) || node;

      const text = normalize(
        textNode.innerText || textNode.textContent
      );

      const images = [
        ...node.querySelectorAll(imageSelector)
      ]
        .filter(img =>
          img.complete &&
          img.naturalWidth > 0
        )
        .map(img => img.currentSrc || img.src)
        .filter(Boolean);

      if (text || images.length) {
        assistantNodes.push({
          text,
          images: [...new Set(images)]
        });
      }
    }

    // 如果生成图片没有被助手消息容器包含，
    // 仍然可以直接从页面提取
    const pageImages = [
      ...document.querySelectorAll(imageSelector)
    ]
      .filter(img =>
        img.complete &&
        img.naturalWidth > 0
      )
      .map(img => img.currentSrc || img.src)
      .filter(Boolean);

    const responseComplete = /(?:^|\n)\s*(?:Response complete|回复完成|回答已完成)\s*(?:\n|$)/i.test(
      document.body?.innerText || ''
    );
    const generating = !responseComplete && [
      ...document.querySelectorAll('button')
    ].some(button => {
      const label = button.getAttribute('aria-label') || '';

      return (
        button.getAttribute('data-testid') === 'stop-button' ||
        /^(stop|stop generating|停止生成)$/i.test(label) ||
        label.includes('Play Snake while your image is generating')
      );
    });

    const composer = document.querySelector(
      '[contenteditable="true"][data-composer-markdown]'
    );
    const responseSelectors = {
      searchUnit: document.querySelectorAll('[data-chatgpt-search-unit-key*="assistant"]').length,
      messageAuthor: document.querySelectorAll('[data-message-author-role="assistant"]').length,
      conversationRole: document.querySelectorAll('[data-conversation-role="assistant"]').length,
      markdown: document.querySelectorAll('.markdown, .MarkdownRoot, [data-markdown-text-style="assistant-message"]').length
    };
    const diagnostics = {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      responseSelectors,
      assistantMessageCount: assistantNodes.length,
      lastAssistantTextLength: assistantNodes.at(-1)?.text.length || 0,
      imageSelectorCount: document.querySelectorAll(imageSelector).length,
      loadedImageCount: pageImages.length,
      imageAltTexts: [...document.querySelectorAll(imageSelector)].map(img => img.alt).filter(Boolean).slice(-5),
      generating,
      composerText: normalize(composer?.innerText || composer?.textContent || ''),
      bodyTail: (document.body?.innerText || '').slice(-700)
    };

    return {
      chatgptPage: {
        url: location.href,
        messages: assistantNodes,
        images: [...new Set(pageImages)],
        generating,
        diagnostics
      }
    };
  })()`;

  return unwrapPageResult(
    parseBrowserJson(
      await browser.eval(expression),
      '读取 ChatGPT 页面'
    )
  );
}

async function submitPrompt(browser) {
  const result = parseBrowserJson(
    await browser.eval(`(() => {
      const button = document.querySelector('button[aria-label="Send"]');
      if (!button || button.disabled || button.getClientRects().length === 0) {
        return { submitted: false, sendButtonFound: Boolean(button) };
      }
      button.click();
      return { submitted: true, sendButtonFound: true };
    })()`),
    '发送提示词'
  );

  if (result.submitted !== true) {
    throw new Error(`未点击 ChatGPT 发送按钮：${JSON.stringify(result)}`);
  }

  console.error('已点击 ChatGPT 的 Send 按钮。');
}

function resultSignature(message) {
  return String(message?.text || '');
}


function createTimestamp() {
  const date = new Date();
  const pad = n => String(n).padStart(2, '0');

  return (
    pad(date.getFullYear() % 100) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

function getImageExtension(buffer, mime = '') {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    )
  ) {
    return '.png';
  }

  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return '.jpg';
  }

  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return '.webp';
  }

  if (mime.includes('png')) return '.png';
  if (mime.includes('jpeg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('avif')) return '.avif';

  throw new Error(`无法识别图片格式: ${mime}`);
}

// 在 ChatGPT 浏览器页面中读取 Blob 图片
async function readBlobImage(browser, imageUrl) {
  const expression = `(async () => {
    const response = await fetch(
      ${JSON.stringify(imageUrl)}
    );

    if (!response.ok) {
      throw new Error('图片读取失败: ' + response.status);
    }

    const blob = await response.blob();

    if (!blob.type.startsWith('image/')) {
      throw new Error('返回内容不是图片: ' + blob.type);
    }

    const bytes = new Uint8Array(
      await blob.arrayBuffer()
    );

    const chunks = [];

    for (let i = 0; i < bytes.length; i += 8192) {
      chunks.push(
        String.fromCharCode(
          ...bytes.subarray(i, i + 8192)
        )
      );
    }

    return {
      imageData: {
        base64: btoa(chunks.join('')),
        mime: blob.type,
        size: blob.size
      }
    };
  })()`;

  const result = parseBrowserJson(
    await browser.eval(expression),
    '读取生成图片'
  );

  const data =
    result?.imageData ||
    result?.result?.imageData ||
    result?.data?.imageData ||
    result?.value?.imageData;

  if (!data?.base64) {
    throw new Error('浏览器未返回图片 Base64 数据');
  }

  return {
    buffer: Buffer.from(data.base64, 'base64'),
    mime: data.mime,
  };
}

// 保存生成图片
async function saveImages(browser, imageUrls, savePath) {
  if (!savePath) return [];

  const directory = path.resolve(savePath);

  await fs.mkdir(directory, {
    recursive: true
  });

  const timestamp = createTimestamp();
  const imageList = [];

  for (let i = 0; i < imageUrls.length; i++) {
    const imageUrl = imageUrls[i];

    // Blob URL 必须在浏览器上下文读取
    const { buffer, mime } = await readBlobImage(
      browser,
      imageUrl
    );

    const extension = getImageExtension(
      buffer,
      mime
    );

    const suffix = i === 0 ? '' : `_${i + 1}`;
    const filename = `${timestamp}${suffix}${extension}`;

    const filePath = path.join(
      directory,
      filename
    );

    await fs.writeFile(filePath, buffer, {
      flag: 'wx'
    });

    imageList.push(filePath);
  }

  return imageList;
}

export async function getData({
  url = DEFAULT_URL,
  content,
  type = 'text',
  timeout = DEFAULT_TIMEOUT,
  opencli,
  savePath,
  keepOpen = false,
  sessionName,
} = {}) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('--content 不能为空');
  }

  if (!['text', 'image'].includes(type)) {
    throw new Error('--type 只能是 text 或 image');
  }

  if (typeof keepOpen !== 'boolean') {
    throw new Error('--keepOpen 必须是 true 或 false');
  }

  if (
    savePath !== undefined &&
    (typeof savePath !== 'string' || !savePath.trim())
  ) {
    throw new Error('--savePath 必须是有效目录');
  }

  url = validateUrl(url);

  timeout = parsePositiveInteger(
    timeout,
    'timeout',
    MAX_TIMEOUT
  );

  const browser = makeBrowser(
    resolveCli(opencli),
    Math.min(timeout * 1000, 30000),
    sessionName || (keepOpen ? PERSISTENT_SESSION : undefined)
  );

  let opened = false;

  try {
    if (!keepOpen) {
      await openChatGPT(browser, url);
      opened = true;
    } else {
      const state = await browser.state();
      const currentUrl = state.match(/^URL:\s*(\S+)/im)?.[1];
      let currentPageIsChatGPT = false;

      if (currentUrl) {
        try {
          validateUrl(currentUrl);
          currentPageIsChatGPT = true;
        } catch {
          // Persistent sessions may start on about:blank or another site.
        }
      }

      if (!currentPageIsChatGPT) {
        await openChatGPT(browser, url);
      }
    }

  await ensureChatMode(browser);

    const composerSelector = await waitForComposer(
      browser,
      Math.min(COMPOSER_WAIT_TIMEOUT, timeout * 1000)
    );

    const before = await readPage(browser);

    await typePrompt(browser, content, composerSelector);

    await submitPrompt(browser);

    const deadline = Date.now() + timeout * 1000;

    const beforeImageSet = new Set(before.images);
    const beforeTextSignature = resultSignature(
      before.messages.at(-1)
    );

    let lastSignature = '';
    let stablePolls = 0;
    let lastPage = null;

    while (Date.now() < deadline) {
      await delay(POLL_INTERVAL);

      const page = await readPage(browser);
      lastPage = page;

      if (type === 'image') {
        // 只提取本次生成的新图片
        const newImages = page.images.filter(
          image => !beforeImageSet.has(image)
        );

        const signature = JSON.stringify(newImages);

        if (
          newImages.length > 0 &&
          !page.generating &&
          signature === lastSignature
        ) {
          stablePolls++;
        } else {
          stablePolls =
            newImages.length > 0 && !page.generating
              ? 1
              : 0;
        }

        lastSignature = signature;

        if (stablePolls >= 3) {
          const imageList = await saveImages(
            browser,
            newImages,
            savePath
          );

          return {
            url: page.url,
            type,
            content: newImages,
            imageList,
          };
        }
      } else {
        const message = page.messages.at(-1);
        const signature = resultSignature(message);

        const changed =
          page.messages.length > before.messages.length ||
          signature !== beforeTextSignature;

        if (
          changed &&
          signature.trim() &&
          !page.generating &&
          signature === lastSignature
        ) {
          stablePolls++;
        } else {
          stablePolls =
            changed && signature.trim() && !page.generating
              ? 1
              : 0;
        }

        lastSignature = signature;

        if (stablePolls >= 2) {
          return {
            url: page.url,
            type,
            content: message.text,
            imageList: [],
          };
        }
      }
    }

    console.error(`[ChatGPT reply DOM] ${JSON.stringify(lastPage?.diagnostics || null)}`);

    throw new Error(
      `等待 ChatGPT ${
        type === 'image' ? '图片' : '文本'
      }回复超时（${timeout} 秒）`
    );
  } finally {
    if (opened && !keepOpen) {
      await browser.close().catch(error => {
        console.error(
          `关闭浏览器会话失败：${error.message}`
        );
      });
    }
  }
}

function printHelp() {
  console.log(`用法:
node chatgpt/getdata.js --content <提示词> [选项]

选项:
  --content <文本>       要发送的提示词
  --type text|image     返回类型，默认 text
  --url <地址>           ChatGPT 页面地址
  --timeout <秒>        超时时间，默认 ${DEFAULT_TIMEOUT} 秒
  --keepOpen            复用 chatgpt-getdata 会话；必要时打开 ChatGPT，不关闭浏览器
  --savePath <目录>      图片保存目录
  --out <文件>          文本输出文件路径（仅 text 类型；也可作为唯一位置参数传入）
  --opencli <路径>       OpenCLI JS 或 EXE 入口
  -h, --help            显示帮助

示例:
node chatgpt/getdata.js --content "你是？" --type text

node chatgpt/getdata.js --content "画一只猫" --type image --timeout 300 --savePath "E:\\\\images"
`);
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: {
        type: 'boolean',
        short: 'h'
      },
      url: {
        type: 'string',
        default: DEFAULT_URL
      },
      content: {
        type: 'string'
      },
      type: {
        type: 'string',
        default: 'text'
      },
      timeout: {
        type: 'string',
        default: String(DEFAULT_TIMEOUT)
      },
      keepOpen: {
        type: 'boolean',
        default: false
      },
      savePath: {
        type: 'string'
      },
      out: {
        type: 'string'
      },
      opencli: {
        type: 'string'
      },
    },
    allowPositionals: true
  });

  if (values.help) return printHelp();

  if (positionals.length > 1) {
    throw new Error('最多接受 1 个输出路径参数');
  }

  if (values.out && positionals.length > 0) {
    throw new Error('输出路径只能通过 --out 或位置参数传入其中一个');
  }

  const result = await getData(values);

  // 仅文本类型写入指定文件；图片仍走 --savePath，保持原有逻辑不变。
  const outPath = values.type === 'text'
    ? values.out || positionals[0]
    : undefined;

  if (outPath) {
    const target = path.resolve(outPath);

    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, result.content, 'utf8');

    console.error(`已保存文本：${target}`);
  }

  console.log(JSON.stringify(result, null, 2));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(error => {
    console.error(
      `获取 ChatGPT 回复失败：${error.message}`
    );

    process.exitCode = 1;
  });
}

//  node 'E:\myWorkplace\workplace\program\browser\chatgpt\getdata.js' --content '画一只可爱的小猫' --type image --timeout 300 --savePath 'E:\myWorkplace\workplace\program\browser\chatgpt'
