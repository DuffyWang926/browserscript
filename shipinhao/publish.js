import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveCli } from '../utils/scrape.js';

const run = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HEALTH_DIR = path.resolve(SCRIPT_DIR, '..', '..', '..', 'auto', 'video', 'bookVideo', 'health');
const SHANGHAI_TIME_ZONE = 'Asia/Shanghai';
const PUBLISH_BUTTON_CHECK = `(() => {
  window.scrollTo(0, document.documentElement.scrollHeight);
  const root = document.querySelector('wujie-app')?.shadowRoot;
  const elements = [
    ...document.querySelectorAll('*'),
    ...(root ? root.querySelectorAll('*') : []),
  ];
  const matches = elements.flatMap(element => {
    const text = (element.innerText || element.textContent || '').trim();
    if (!/^(发表|发布)$/u.test(text)) return [];
    const rect = element.getBoundingClientRect();
    return [{
      tag: element.tagName.toLowerCase(),
      text,
      className: typeof element.className === 'string' ? element.className : '',
      disabled: Boolean(element.disabled) || element.hasAttribute('disabled') ||
        element.getAttribute('aria-disabled') === 'true' ||
        element.classList.contains('weui-desktop-btn_disabled'),
      visible: rect.width > 0 && rect.height > 0,
      bottom: Math.round(rect.bottom + window.scrollY),
    }];
  });
  return { url: location.href, title: document.title, buttonExists: matches.length > 0, matches };
})()`;

function dateKeyInShanghai(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SHANGHAI_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const part = type => parts.find(item => item.type === type).value;
  return `${part('year')}${part('month')}${part('day')}`;
}

function parsePublishDate(input) {
  if (!input) return dateKeyInShanghai();
  if (!/^\d{8}$/u.test(input)) throw new Error('--date 必须是有效的 YYYYMMDD，例如 20261124。');
  const year = Number(input.slice(0, 4));
  const month = Number(input.slice(4, 6));
  const day = Number(input.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error('--date 必须是有效的日历日期，例如 20261124。');
  }
  return input;
}

function previousDateKey(publishDate) {
  const year = Number(publishDate.slice(0, 4));
  const month = Number(publishDate.slice(4, 6));
  const day = Number(publishDate.slice(6, 8));
  const previous = new Date(Date.UTC(year, month - 1, day - 1));
  return `${String(previous.getUTCFullYear()).padStart(4, '0')}${String(previous.getUTCMonth() + 1).padStart(2, '0')}${String(previous.getUTCDate()).padStart(2, '0')}`;
}

function publicationDateTime(publishDate) {
  return `${publishDate.slice(0, 4)}-${publishDate.slice(4, 6)}-${publishDate.slice(6, 8)} 19:00`;
}

function extractCaption(markdown, filePath) {
  const match = markdown.match(/^#{1,6}\s*视频号文案\s*\r?\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/mu);
  const caption = match?.[1]?.trim();
  if (!caption) throw new Error(`文案文件中缺少非空的“视频号文案”部分：${filePath}`);
  return caption;
}

async function resolveMaterials(publishDate, healthRoot = HEALTH_DIR) {
  const sourceDate = previousDateKey(publishDate).slice(2);
  const videoPath = path.join(healthRoot, 'video', `${sourceDate}.mp4`);
  const copyPath = path.join(healthRoot, 'copy', `${sourceDate}.md`);
  try {
    await access(videoPath);
  } catch {
    throw new Error(`缺少待发布视频：${videoPath}`);
  }
  let markdown;
  try {
    markdown = await readFile(copyPath, 'utf8');
  } catch {
    throw new Error(`缺少视频号文案：${copyPath}`);
  }
  return { videoPath, copyPath, caption: extractCaption(markdown, copyPath) };
}

async function runOpenCli(args, timeout = 30_000) {
  const entry = resolveCli();
  const isJS = /\.m?js$/iu.test(entry);
  try {
    const { stdout, stderr } = await run(isJS ? process.execPath : entry, isJS ? [entry, ...args] : args, {
      shell: false,
      windowsHide: true,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (stderr.trim()) console.error(stderr.trim());
    return stdout.trim();
  } catch (error) {
    const detail = [error.stderr, error.stdout, error.message].filter(Boolean).map(String).join('\n').trim();
    if (/AUTH_REQUIRED|not logged|login required|未登录|请先登录|登录失效/iu.test(detail)) {
      const hint = args[1] === 'login'
        ? '视频号仍未完成登录。请在打开的 Chrome 页面完成扫码/授权，然后重试。'
        : `视频号登录状态已失效，请先运行：node "${path.join(SCRIPT_DIR, 'publish.js')}" login`;
      throw new Error(`${hint}\nOpenCLI 返回：${detail}`);
    }
    if (args[1] === 'login' && /TIMEOUT|timed out|ETIMEDOUT/iu.test(detail)) {
      throw new Error(`登录等待超时。请在打开的 Chrome 视频号助手页面完成扫码登录，并保持此终端运行；然后重试。\nOpenCLI 返回：${detail}`);
    }
    throw new Error(`opencli 执行失败：${detail}`);
  }
}

async function publishThroughPage({ videoPath, caption, schedule }) {
  const cliEntry = resolveCli();
  const packageRoot = path.resolve(path.dirname(cliEntry), '..', '..');
  const browserApiPath = path.join(packageRoot, 'dist', 'src', 'browser', 'index.js');
  const registryApiPath = path.join(packageRoot, 'dist', 'src', 'registry-api.js');
  const adapterPath = path.join(packageRoot, 'clis', 'wechat-channels', 'publish.js');
  const [{ BrowserBridge }, { getRegistry }] = await Promise.all([
    import(pathToFileURL(browserApiPath).href),
    import(pathToFileURL(registryApiPath).href),
  ]);
  await import(pathToFileURL(adapterPath).href);
  const publishCommand = getRegistry().get('wechat-channels/publish');
  if (!publishCommand?.func) throw new Error('找不到视频号网页发布操作程序。');

  const browser = new BrowserBridge();
  try {
    const page = await browser.connect({
      timeout: 45,
      session: `video-channel-publish-${process.pid}-${Date.now()}`,
      windowMode: 'foreground',
      siteSession: 'persistent',
    });
    return await publishCommand.func(page, {
      video: videoPath,
      caption,
      schedule,
      original: true,
      ai: true,
      timeout: 1800,
    });
  } finally {
    await browser.close();
  }
}

function parseJsonResult(raw, action) {
  const candidates = [raw, ...raw.split(/\r?\n/u).reverse()];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed.at(-1) || {};
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Ignore non-JSON status lines from the CLI.
    }
  }
  throw new Error(`无法解析 opencli ${action} 的 JSON 结果：${raw || '(空输出)'}`);
}

export async function login({ qrPath } = {}) {
  const raw = await runOpenCli([
    'browser', 'video-channel-login', 'open',
    'https://channels.weixin.qq.com/login.html?from=assistant',
  ]);
  console.log(raw || '已在 Chrome 打开视频号助手登录页。');
  if (qrPath) {
    await mkdir(path.dirname(qrPath), { recursive: true });
    await runOpenCli(['browser', 'video-channel-login', 'wait', 'time', '5']);
    await runOpenCli(['browser', 'video-channel-login', 'screenshot', qrPath]);
    await access(qrPath);
    console.log(`LOGIN_QR_PATH=${path.resolve(qrPath)}`);
  }
  console.log('请在打开的页面完成扫码/登录。发布命令会根据发布页本身判断登录状态。');
}

export async function checkPublishButton() {
  const session = `video-channel-button-check-${process.pid}-${Date.now()}`;
  await runOpenCli(['browser', session, 'open', 'https://channels.weixin.qq.com/platform/post/create']);
  await runOpenCli(['browser', session, 'wait', 'time', '5']);
  const raw = await runOpenCli(['browser', session, 'eval', PUBLISH_BUTTON_CHECK]);
  const result = parseJsonResult(raw, 'publish-button-check');
  console.log(JSON.stringify(result, null, 2));
  return result;
}

export async function publishNow({ date } = {}) {
  const publishDate = parsePublishDate(date);
  const { videoPath, copyPath, caption } = await resolveMaterials(publishDate);
  console.log(`视频：${videoPath}`);
  console.log(`文案：${copyPath}`);
  console.log(`定时发布时间（上海）：${publicationDateTime(publishDate)}`);

  const result = await publishThroughPage({
    videoPath,
    caption,
    schedule: publicationDateTime(publishDate),
  });
  const publishResult = Array.isArray(result) ? result.at(-1) : result;
  if (!publishResult?.status || !/success|published|scheduled|ok|成功|已发布|已排期/iu.test(String(publishResult.status))) {
    throw new Error(`视频号发布未成功：${publishResult?.detail || publishResult?.status || '网页操作没有返回发布结果'}`);
  }
  console.log(JSON.stringify(result, null, 2));
}

export async function requestWorkerPublish({ date } = {}) {
  const publishDate = parsePublishDate(date);
  const serverRoot = path.resolve(SCRIPT_DIR, '../../manageTime/server');
  const require = createRequire(path.join(serverRoot, 'package.json'));
  const dotenv = require('dotenv');
  const envResult = dotenv.config({ path: path.join(serverRoot, '.env') });
  if (envResult.error && !process.env.AUTOMATION_LOCAL_TOKEN) {
    throw new Error('无法读取 manageTime/server/.env；请检查 Worker 配置。');
  }
  const token = process.env.AUTOMATION_LOCAL_TOKEN;
  if (!token || Buffer.byteLength(token) < 32) throw new Error('AUTOMATION_LOCAL_TOKEN 未配置或长度不足。');
  const port = Number(process.env.PORT) || 3000;
  const response = await fetch(`http://127.0.0.1:${port}/api/automation/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      source: 'manual',
      source_event_id: `video-publish-${randomUUID()}`,
      type: 'video.publish',
      summary: `视频号发布任务：${publishDate}`,
      payload: { date: publishDate },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.code !== 0) {
    throw new Error(`manageTime Worker 未接收任务（HTTP ${response.status}）：${result?.message || '请确认本机 API 和 Worker 已启动。'}`);
  }
  const taskIds = result.data?.task_ids || [];
  if (!taskIds.length) throw new Error('事件已接收，但没有匹配到视频号发布 Worker 规则。');
  console.log(`Worker 已接收视频号发布任务 #${taskIds.join(', ')}；将先发送登录二维码，再发送飞书确认卡。`);
}

function printHelp() {
  console.log(`用法：
  node publish.js login
  node publish.js check-button
  node publish.js publish [--date YYYYMMDD]
  node publish.js publish-now [--date YYYYMMDD]

login 可选参数：--qr-path <path> 保存登录页二维码截图，供 Worker 发送到飞书。

默认按上海时区的运行当天发布，读取前一天的 health/video/YYMMDD.mp4 和 health/copy/YYMMDD.md，提取“视频号文案”部分，并设置当天 19:00 发布。`);
}

async function main() {
  const { positionals, values } = parseArgs({
    options: {
      date: { type: 'string' },
      'qr-path': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });
  if (values.help) return printHelp();
  const [command, ...extra] = positionals;
  if (extra.length || !['login', 'check-button', 'publish', 'publish-now'].includes(command)) {
    printHelp();
    throw new Error('命令必须是 login、check-button、publish 或 publish-now；发布日期通过 --date 指定。');
  }
  if (command === 'login') {
    if (values.date) throw new Error('login 命令不接受 --date。');
    return login({ qrPath: values['qr-path'] });
  }
  if (command === 'check-button') {
    if (values.date || values['qr-path']) throw new Error('check-button 命令不接受日期或二维码路径参数。');
    return checkPublishButton();
  }
  if (command !== 'login' && values['qr-path']) throw new Error(`${command} 命令不接受 --qr-path。`);
  if (command === 'publish') return requestWorkerPublish({ date: values.date });
  return publishNow({ date: values.date });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(`视频号操作失败：${error.message}`);
    process.exitCode = 1;
  });
}

export { dateKeyInShanghai, parsePublishDate, previousDateKey, publicationDateTime, extractCaption, resolveMaterials };
