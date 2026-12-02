import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, stat, readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolveCli, delay, positive } from './scrape.js';

const subtitleNavigationByHost = new Map();
const subtitleCurrentHost = new Map();
const challengeText = /\b403\s+Forbidden\b|\bHTTP\s+403\b|\b429\s+Too Many Requests\b|\bHTTP\s+429\b|just a moment|checking your browser|verify you are human|managed challenge|attention required|enable javascript and cookies|(?:cloudflare|cf-chl-).{0,80}challenge|challenge.{0,80}(?:cloudflare|cf-chl-)/i;


export function subtitleOptions(url, savePath, title, options = {}) {
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('url 必须是 HTTP/HTTPS 视频地址');
  if (typeof savePath !== 'string' || !savePath.trim()) throw new Error('缺少 savePath');
  if (typeof title !== 'string' || !title.trim()) throw new Error('缺少 title');
  const safeTitle = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 150).replace(/[. ]+$/g, '');
  if (!safeTitle || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeTitle)) throw new Error('title 不是有效的文件名');
  const timeout = positive(options.timeout ?? 120000, 'timeout', 600000);
  const windowMode = options.windowMode || 'background';
  if (!['foreground', 'background'].includes(windowMode)) throw new Error('windowMode 必须是 foreground 或 background');
  return { ...options, language: options.language?.trim() || 'English', timeout, url: parsed.href, destination: path.resolve(savePath, `${safeTitle}.md`),
    windowMode, downloadDir: path.resolve(options.downloadDir || path.join(homedir(), 'Downloads')) };
}

export function subtitleBrowser(options) {
  const entry = resolveCli(options.opencli);
  const session = `subtitles-${process.pid}-${Date.now()}`;
  let targetPage = null;
  const cli = async args => {
    const isJS = /\.m?js$/i.test(entry);
    const { stdout, stderr } = await promisify(execFile)(isJS ? process.execPath : entry, isJS ? [entry, ...args] : args,
      { shell: false, windowsHide: true, timeout: Math.min(options.timeout, 30000), maxBuffer: 4 * 1024 * 1024 });
    if (stderr.trim()) console.error(stderr.trim());
    return stdout.trim();
  };
  return {
    async open(url) {
      const host = new URL(url).hostname.toLowerCase();
      if (process.env.STARTUP_WORKER_STRICT === '1') {
        const paused = String(process.env.STARTUP_BLOCKED_HOSTS || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
        if (paused.some(value => host === value || host.endsWith(`.${value}`))) throw new Error(`域名 ${host} 已暂停，跳过访问`);
        const minimum = Math.max(0, Number(process.env.STARTUP_MIN_DOMAIN_DELAY_MS || 5000));
        const previous = subtitleNavigationByHost.get(host) || 0;
        const remaining = previous + minimum - Date.now();
        if (remaining > 0) await delay(remaining);
        subtitleNavigationByHost.set(host, Date.now());
      }
      const result = await cli(['browser', session, 'open', url, '--window', options.windowMode]);
      if (options.pinTab) {
        try { targetPage = JSON.parse(result).page || null; } catch { targetPage = null; }
      }
      if (process.env.STARTUP_WORKER_STRICT === '1') {
        const host = new URL(url).hostname.toLowerCase();
        subtitleCurrentHost.set(session, host);
        const snapshot = await cli(['browser', session, 'eval',
          'JSON.stringify({title:document.title,text:(document.body?.innerText||"").slice(0,2500)})']);
        if (challengeText.test(snapshot)) {
          const status = /\b429\b|too many requests/i.test(snapshot) ? 429 : 403;
          const error = new Error(`${status}/Cloudflare challenge at ${host}: ${snapshot.slice(0, 500)}`);
          error.blockedHost = host;
          throw error;
        }
      }
      return result;
    },
    async evaluate(expression) {
      const args = ['browser', session, 'eval'];
      if (options.pinTab && targetPage) args.push('--tab', targetPage);
      args.push(expression);
      const raw = await cli(args);
      if (process.env.STARTUP_WORKER_STRICT === '1') {
        const host = subtitleCurrentHost.get(session) || 'unknown host';
        const snapshot = await cli(['browser', session, 'eval',
          'JSON.stringify({title:document.title,text:(document.body?.innerText||"").slice(0,2500)})']);
        if (challengeText.test(snapshot)) {
          const status = /\b429\b|too many requests/i.test(snapshot) ? 429 : 403;
          const error = new Error(`${status}/Cloudflare challenge at ${host}: ${snapshot.slice(0, 500)}`);
          error.blockedHost = host;
          throw error;
        }
      }
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start < 0 || end < start) throw new Error('opencli eval 未返回 JSON 对象');
      const result = JSON.parse(raw.slice(start, end + 1));
      if (result.error) throw new Error(typeof result.error === 'string' ? result.error : JSON.stringify(result.error));
      return result;
    },
    close: () => cli(['browser', session, 'close']),
  };
}

export async function waitPage(browser, expression, timeout, label) {
  const deadline = Date.now() + timeout;
  do {
    const state = await browser.evaluate(expression);
    if (state.failure) throw new Error(state.failure);
    if (state.ready) return state;
    await delay(1000);
  } while (Date.now() < deadline);
  throw new Error(`${label}超时（${timeout}ms），可能无字幕、需要登录/验证码或页面结构已变化`);
}

export async function downloadSnapshot(directory) {
  const files = new Map();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(directory, entry.name);
    try {
      const info = await stat(file);
      files.set(file, `${info.size}:${info.mtimeMs}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return files;
}

export async function waitSubtitleFile(directory, before, timeout) {
  const deadline = Date.now() + timeout;
  const stable = new Map();
  do {
    const now = await downloadSnapshot(directory);
    const candidates = [...now].filter(([file, signature]) => /\.txt$/i.test(file) && before.get(file) !== signature);
    if (candidates.length > 1) throw new Error('发现多个新 TXT 文件，无法确定本次字幕；请使用独立下载目录重试');
    for (const [file, signature] of candidates) {
      if (now.has(`${file}.crdownload`) || now.has(`${file}.part`)) continue;
      const previous = stable.get(file);
      if (previous?.signature === signature && Date.now() - previous.since >= 1500) {
        const content = await readFile(file, 'utf8');
        if (!content.trim()) throw new Error('下载的字幕文件为空');
        if (/^\s*(?:<!doctype html|<html\b)/i.test(content)) throw new Error('下载内容是 HTML 错误页，不是字幕');
        return { file, content };
      }
      if (previous?.signature !== signature) stable.set(file, { signature, since: Date.now() });
    }
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error('字幕下载超时：未发现新且完整的非空 TXT 文件，请检查浏览器下载目录或下载确认弹窗');
}

export async function saveSubtitle(destination, content) {
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, content, { encoding: 'utf8', flag: 'wx' });
  if (await readFile(destination, 'utf8') !== content) throw new Error('字幕保存后校验失败');
  return { success: true, textPath: destination, error: null };
}

export function subtitleFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`字幕获取失败：${message}`);
  return { success: false, textPath: null, error: message };
}

export async function runSubtitleCli(moduleUrl, getSubtitles) {
  if (!process.argv[1] || pathToFileURL(path.resolve(process.argv[1])).href !== moduleUrl) return;
  try {
    const { values } = parseArgs({ options: {
      url: { type: 'string' }, 'save-path': { type: 'string' }, title: { type: 'string' },
      'download-dir': { type: 'string' }, language: { type: 'string' }, timeout: { type: 'string' }, window: { type: 'string' },
      opencli: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
      console.log('用法：node <脚本.js> --url <视频地址> --save-path <保存目录> --title <标题> [--download-dir <浏览器下载目录>] [--language <字幕语言名称，如 English>] [--timeout <毫秒，默认120000>] [--window <foreground|background>] [--opencli <JS/EXE入口>]');
      return;
    }
    if (!values.url || !values['save-path'] || !values.title) throw new Error('必须提供 --url、--save-path、--title；使用 --help 查看用法');
    const result = await getSubtitles(values.url, values['save-path'], values.title, {
      downloadDir: values['download-dir'], language: values.language,
      timeout: values.timeout, opencli: values.opencli, windowMode: values.window,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.success) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify(subtitleFailure(error), null, 2));
    process.exitCode = 1;
  }
}
