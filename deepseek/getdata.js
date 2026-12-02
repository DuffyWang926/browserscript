import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { delay, resolveCli } from '../utils/scrape.js';

const execFileAsync = promisify(execFile);
const DEFAULT_URL = 'https://chat.deepseek.com/';
const COMPOSER_SELECTOR = 'textarea[placeholder="Message DeepSeek"]';
const SEND_BUTTON_SELECTOR = '[role="button"].ds-button--primary';
const POLL_INTERVAL = 1000;
const RESPONSE_LENGTH_STABLE_POLLS = 2;

function parsePositiveInteger(value, name, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error(`${name} 必须为 1-${max} 的整数`);
  }
  return number;
}

function validateUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('--url 必须是有效的 HTTPS DeepSeek 页面地址');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || !(host === 'deepseek.com' || host.endsWith('.deepseek.com'))) {
    throw new Error('--url 必须是 DeepSeek 域名下的 HTTPS 地址');
  }
  return url.href;
}

function unwrapEvalResult(value) {
  for (const result of [value, value?.result, value?.data, value?.value]) {
    if (result && typeof result === 'object' && Object.hasOwn(result, 'deepseekPage')) {
      return result.deepseekPage;
    }
  }
  if (value?.error) throw new Error(JSON.stringify(value.error));
  throw new Error('opencli eval 返回格式不兼容，缺少 deepseekPage');
}

function stripJsonFence(value) {
  return value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

export async function resolveCliContent({ content, contentFile }, readFileImpl = fs.readFile) {
  if (content !== undefined && contentFile !== undefined) throw new Error('--content 与 --content-file 不能同时使用');
  if (content === undefined && contentFile === undefined) throw new Error('必须提供 --content 或 --content-file');
  if (contentFile !== undefined) {
    if (typeof contentFile !== 'string' || !contentFile.trim()) throw new Error('--content-file 必须是有效文件路径');
    return readFileImpl(path.resolve(contentFile), 'utf8');
  }
  return content;
}

function isValidJson(value) {
  try {
    JSON.parse(stripJsonFence(value));
    return true;
  } catch {
    return false;
  }
}

export function parsePageSnapshot(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('opencli eval 未返回纯 JSON，无法读取 DeepSeek 页面');
  }
  const page = unwrapEvalResult(value);
  if (typeof page.url !== 'string' || !Array.isArray(page.answers) || typeof page.composerValue !== 'string' || typeof page.streaming !== 'boolean' || typeof page.continueAvailable !== 'boolean') {
    throw new Error('DeepSeek 页面状态格式无效');
  }
  return page;
}

export async function getData({
  url = DEFAULT_URL,
  content,
  timeout = 120000,
  opencli,
  out,
} = {}) {
  if (typeof content !== 'string' || !content.trim()) throw new Error('必须提供非空 --content');
  if (out !== undefined && (typeof out !== 'string' || !out.trim())) throw new Error('--out 必须是有效文件路径');
  timeout = parsePositiveInteger(timeout, 'timeout', 900000);
  url = validateUrl(url);

  const cliEntry = resolveCli(opencli);
  const session = `deepseek-getdata-${process.pid}-${Date.now()}`;
  const commandTimeout = Math.min(timeout, 30000);
  let opened = false;
  let completed = false;
  let contentServer;

  async function fillComposer(value) {
    // Windows limits command-line argument length. For a large prompt, serve the
    // text locally and let the page fetch it instead of passing it to opencli.
    if (value.length <= 12000) {
      await browser(['fill', COMPOSER_SELECTOR, value]);
      return;
    }

    contentServer = createServer((request, response) => {
      if (request.url !== '/prompt') {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      });
      response.end(value);
    });
    await new Promise((resolve, reject) => {
      contentServer.once('error', reject);
      contentServer.listen(0, '127.0.0.1', resolve);
    });
    const port = contentServer.address().port;
    const expression = `(async()=>{const el=document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)});if(!el)throw new Error('DeepSeek 输入框不存在');const res=await fetch('http://127.0.0.1:${port}/prompt',{cache:'no-store'});if(!res.ok)throw new Error('本地提示词读取失败');const value=await res.text();const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;setter.call(el,value);el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:null}));await new Promise(resolve=>setTimeout(resolve,100));return true})()`;
    await browser(['eval', expression]);
  }

  async function browser(args) {
    const isJavaScript = /\.m?js$/i.test(cliEntry);
    const executable = isJavaScript ? process.execPath : cliEntry;
    const cliArgs = isJavaScript ? [cliEntry, 'browser', session, ...args] : ['browser', session, ...args];
    let result;
    try {
      result = await execFileAsync(executable, cliArgs, {
        shell: false,
        windowsHide: true,
        timeout: commandTimeout,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (error) {
      const loggedArgs = [...cliArgs];
      const fillIndex = loggedArgs.indexOf('fill');
      if (fillIndex >= 0 && loggedArgs[fillIndex + 2] !== undefined) {
        const input = String(loggedArgs[fillIndex + 2]);
        loggedArgs[fillIndex + 2] = `<DeepSeek 输入文本：${input.length} 字符>`;
      }
      console.error(`[opencli 失败] 命令：${executable} ${loggedArgs.map(arg => JSON.stringify(arg)).join(' ')}`);
      console.error(`[opencli 失败] code=${error.code ?? 'unknown'} signal=${error.signal ?? 'none'}`);
      if (error.stdout?.trim()) console.error(`[opencli stdout]\n${error.stdout.trim()}`);
      if (error.stderr?.trim()) console.error(`[opencli stderr]\n${error.stderr.trim()}`);
      // 某些 opencli 版本在实际写入后仍以退出码 1 结束；仅接受 CLI 明确报告写入成功。
      if (args[0] !== 'fill') throw error;
      let fillResult;
      try {
        fillResult = JSON.parse(error.stdout?.trim() || '');
      } catch {
        throw error;
      }
      if (fillResult.filled !== true || (fillResult.matches_n !== undefined && fillResult.matches_n !== 1)) throw error;
      result = { stdout: error.stdout, stderr: error.stderr };
    }
    const { stdout, stderr } = result;
    if (stderr?.trim()) console.error(stderr.trim());
    return stdout.trim();
  }

  async function snapshot() {
    const expression = `(() => {
      const primaryNodes = [...document.querySelectorAll('.ds-markdown')];
      const fallbackNodes = primaryNodes.length ? [] : [...document.querySelectorAll('[class*="markdown"]')];
      const nodes = primaryNodes.length ? primaryNodes : fallbackNodes;
      const answers = nodes.map(node => {
        const codeBlock = node.matches('.md-code-block') ? node : node.querySelector('.md-code-block');
        const content = codeBlock?.querySelector('pre') || codeBlock || node;
        return (content.innerText || '').trim();
      }).filter(Boolean);
      const answerSource = primaryNodes.length ? '.ds-markdown' : fallbackNodes.length ? '[class*="markdown"]' : 'none';
      const composer = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)});
      const composerValue = composer?.value ?? '';
      const continueButton = [...document.querySelectorAll('button, [role="button"]')].find(node => {
        const rect = node.getBoundingClientRect();
        const label = (node.getAttribute('aria-label') || node.getAttribute('title') || node.innerText || '').trim();
        const style = getComputedStyle(node);
        return /^(?:continue(?:\\s+generating)?|继续(?:生成)?)$/i.test(label) && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && !node.disabled && node.getAttribute('aria-disabled') !== 'true';
      });
      const composerElement = composer ? {
        tagName: composer.tagName,
        type: composer.type || null,
        placeholder: composer.getAttribute('placeholder'),
        ariaLabel: composer.getAttribute('aria-label'),
        className: typeof composer.className === 'string' ? composer.className : '',
        disabled: Boolean(composer.disabled),
        valueLength: composerValue.length,
        valuePreview: composerValue.slice(0, 200),
        outerHTML: composer.outerHTML.slice(0, 500)
      } : null;
      const inputCandidates = [...document.querySelectorAll('textarea, input, [contenteditable="true"]')].slice(0, 20).map(node => ({
        tagName: node.tagName,
        type: node.type || null,
        placeholder: node.getAttribute('placeholder'),
        ariaLabel: node.getAttribute('aria-label'),
        contenteditable: node.getAttribute('contenteditable'),
        className: typeof node.className === 'string' ? node.className : ''
      }));
      const streaming = [...document.querySelectorAll('button, [role="button"]')].some(node => {
        const label = [node.getAttribute('aria-label'), node.getAttribute('title'), node.innerText].filter(Boolean).join(' ');
        return /stop|停止|生成中/i.test(label);
      });
      return { deepseekPage: { url: location.href, title: document.title, bodyText: (document.body?.innerText || '').slice(0, 500), answers, answerSource, answerNodeCount: nodes.length, composerValue, composerElement, inputCandidates, streaming, continueAvailable: Boolean(continueButton) } };
    })()`;
    const page = parsePageSnapshot(await browser(['eval', expression]));
    const diagnostic = JSON.stringify({
      selector: COMPOSER_SELECTOR,
      answerSource: page.answerSource,
      answerNodeCount: page.answerNodeCount,
      matchedElement: page.composerElement,
      inputCandidates: page.inputCandidates,
      continueAvailable: page.continueAvailable,
    });
    if (diagnostic !== snapshot.lastDiagnostic) {
      console.error(`[DeepSeek 输入控件] ${diagnostic}`);
      snapshot.lastDiagnostic = diagnostic;
    }
    const pageText = `${page.title || ''} ${page.bodyText || ''}`;
    if (/\b403\b|forbidden|\b429\b|too many requests|just a moment|checking your browser|verify you are human|managed challenge/i.test(pageText)) {
      throw new Error(`DeepSeek 页面遇到访问限制（${page.url}）：${pageText.trim().slice(0, 160)}`);
    }
    return page;
  }

  async function clickWhenSendButtonIsReady() {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const expression = `(() => { const nodes = [...document.querySelectorAll(${JSON.stringify(SEND_BUTTON_SELECTOR)})]; const visible = node => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; }; const enabled = nodes.filter(node => visible(node) && !node.disabled && !node.hasAttribute('disabled') && node.getAttribute('aria-disabled') !== 'true' && !node.classList.contains('ds-button--disabled')); if (enabled.length !== 1) return { deepseekSendButton: { clicked: false, enabledCount: enabled.length } }; enabled[0].click(); return { deepseekSendButton: { clicked: true, enabledCount: enabled.length } }; })()`;
      const raw = await browser(['eval', expression]);
      let result;
      try { result = JSON.parse(raw); } catch { throw new Error('DeepSeek 发送按钮状态读取格式无效'); }
      const state = [result, result?.result, result?.data, result?.value].map(item => item?.deepseekSendButton).find(Boolean);
      if (!state) throw new Error('无法读取 DeepSeek 发送按钮状态');
      if (state.clicked === true) return;
      await delay(POLL_INTERVAL);
    }
    throw new Error(`等待 DeepSeek 发送按钮可用超时（${timeout} ms）；未点击按钮`);
  }

  async function sendContinuePrompt() {
    const fillResult = await fillComposer('继续');
    const page = await snapshot();
    if (page.composerValue.trim() !== '继续' && (fillResult?.filled !== true || (fillResult.matches_n !== undefined && fillResult.matches_n !== 1))) {
      throw new Error('未能将“继续”写入 DeepSeek 输入框');
    }
    if (page.composerValue.trim() !== '继续') throw new Error('DeepSeek 输入框回读未确认“继续”');
    await browser(['keys', 'Enter']);
  }

  try {
    await browser(['open', url, '--window', 'foreground']);
    opened = true;
    await delay(1000);
    await snapshot();
    await browser(['wait', 'selector', COMPOSER_SELECTOR, '--timeout', String(Math.min(timeout, 30000))]);

    const before = await snapshot();
    await fillComposer(content);
    await delay(POLL_INTERVAL);
    await clickWhenSendButtonIsReady();
    console.error(`已点击 DeepSeek 发送按钮；等待回复，最长 ${timeout} ms。`);

    const submitDeadline = Date.now() + Math.min(timeout, 15000);
    let submitted = false;
    while (Date.now() < submitDeadline) {
      await delay(POLL_INTERVAL);
      const page = await snapshot();
      if (!page.composerValue || page.answers.length > before.answers.length || page.streaming) {
        submitted = true;
        break;
      }
    }
    if (!submitted) {
      throw new Error(`已点击 DeepSeek 发送按钮，但输入框未清空且回复未开始；浏览器会话 ${session} 保持打开以便检查`);
    }

    const deadline = Date.now() + timeout;
    let lastResponse = '';
    let lastCandidate = '';
    let sameLengthPolls = 0;
    let lastResponseLength = null;
    let continuationCount = 0;
    let awaitingContinuation = false;
    let responseAtContinue = '';

    while (Date.now() < deadline) {
      await delay(POLL_INTERVAL);
      const page = await snapshot();
      // Some DeepSeek layouts render the reasoning and the final answer as
      // separate markdown blocks. The final block is the last new block, not
      // necessarily the longest one.
      const newAnswers = page.answers.slice(before.answers.length).filter(answer => answer !== content);
      const candidate = newAnswers[newAnswers.length - 1] || '';
      let response = lastResponse;
      if (!response || candidate.startsWith(response)) response = candidate;
      else if (candidate && candidate !== lastCandidate && !response.endsWith(candidate)) response = `${response}\n\n${candidate}`;

      if (awaitingContinuation && (page.streaming || response !== responseAtContinue)) awaitingContinuation = false;
      const responseLength = response.length;
      if (response && lastResponseLength === responseLength) sameLengthPolls += 1;
      else sameLengthPolls = response ? 1 : 0;
      lastResponseLength = response ? responseLength : null;
      const jsonText = stripJsonFence(response);
      const incompleteJson = /\"results\"\s*:\s*\[/i.test(jsonText) && !isValidJson(jsonText);
      if (!awaitingContinuation && !page.streaming && !page.composerValue && response && incompleteJson && page.continueAvailable) {
        await sendContinuePrompt();
        continuationCount += 1;
        awaitingContinuation = true;
        responseAtContinue = response;
        lastResponse = response;
        lastCandidate = candidate;
        sameLengthPolls = 0;
        lastResponseLength = null;
        console.error(`DeepSeek 回复尚未完整${page.continueAvailable ? '（检测到 Continue）' : '（JSON 结构未闭合）'}，已在输入框发送“继续”并回车（第 ${continuationCount} 次），继续收集。`);
        continue;
      }

      lastResponse = response;
      lastCandidate = candidate;

      if (response && !page.streaming && !page.composerValue && !awaitingContinuation && sameLengthPolls >= RESPONSE_LENGTH_STABLE_POLLS) {
        const result = { url: page.url, content: response };
        if (out) {
          const outputPath = path.resolve(out);
          await fs.mkdir(path.dirname(outputPath), { recursive: true });
          await fs.writeFile(outputPath, result.content, 'utf8');
          console.error(`已保存 DeepSeek 回复：${outputPath}`);
        }
        completed = true;
        return result;
      }
    }

    throw new Error(`等待 DeepSeek 回复超时（${timeout} ms）；请确认账号已登录且页面仍能正常对话`);
  } catch (error) {
    if (/timed out|ETIMEDOUT/i.test(error.message)) {
      throw new Error(`opencli 浏览器操作超时；请检查浏览器连接或提高 --timeout。原始错误：${error.message}`);
    }
    throw error;
  } finally {
    if (contentServer) await new Promise(resolve => contentServer.close(resolve));
    if (opened && completed) await browser(['close']).catch(() => {});
    else if (opened) console.error(`DeepSeek 请求未完成，浏览器会话 ${session} 保持打开；未重新启动浏览器。`);
  }
}

function printHelp() {
console.log(`用法: node deepseek/getdata.js (--content <提问内容> | --content-file <文件>) [--out <文件>] [--url ${DEFAULT_URL}] [--timeout 120000] [--opencli <JS或EXE入口>]

通过 opencli browser 打开 DeepSeek 网页，在输入框提交内容，等待回复后输出 JSON：{ url: 当前页面地址, content: DeepSeek 回复 }。长提示词可用 --content-file 从 UTF-8 文件读取。指定 --out 时，也会将回复正文写入该文件。
--timeout 单位为毫秒，范围 1-900000。`);
}

async function main() {
  const { values, positionals } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    url: { type: 'string', default: DEFAULT_URL },
    content: { type: 'string' },
    'content-file': { type: 'string' },
    out: { type: 'string' },
    timeout: { type: 'string', default: '120000' },
    opencli: { type: 'string' },
  }, allowPositionals: true });

  if (values.help) return printHelp();
  if (positionals.length > 1) throw new Error('最多接受 1 个输出路径参数');
  if (values.out !== undefined && positionals.length > 0) throw new Error('输出路径只能通过 --out 或位置参数传入其中一个');
  const content = await resolveCliContent({ content: values.content, contentFile: values['content-file'] });
  const result = await getData({ ...values, content, out: values.out ?? positionals[0] });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`获取 DeepSeek 回复失败：${error.message}`);
    process.exitCode = 1;
  });
}
