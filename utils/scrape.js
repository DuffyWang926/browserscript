import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import utils from './utils.js';
const run = promisify(execFile);
export const { delay } = utils;
const lastStartupNavigationByHost = new Map();
const startupHostBySession = new Map();
const challengeText = /\b403\s+Forbidden\b|\bHTTP\s+403\b|\b429\s+Too Many Requests\b|\bHTTP\s+429\b|just a moment|checking your browser|verify you are human|managed challenge|attention required|enable javascript and cookies|(?:cloudflare|cf-chl-).{0,80}challenge|challenge.{0,80}(?:cloudflare|cf-chl-)/i;

function startupHostIsPaused(host) {
  if (process.env.STARTUP_WORKER_STRICT !== '1') return false;
  const paused = String(process.env.STARTUP_BLOCKED_HOSTS || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  return paused.some(value => host === value || host.endsWith(`.${value}`));
}

async function guardStartupInteraction(cli, session) {
  if (process.env.STARTUP_WORKER_STRICT !== '1') return;
  const host = startupHostBySession.get(session);
  if (!host) return;
  const minimum = Math.max(0, Number(process.env.STARTUP_MIN_DOMAIN_DELAY_MS || 5000));
  const previous = lastStartupNavigationByHost.get(host) || 0;
  const remaining = previous + minimum - Date.now();
  if (remaining > 0) await delay(remaining);
  lastStartupNavigationByHost.set(host, Date.now());
}

async function inspectStartupPage(cli, session, host) {
  const snapshot = await cli(['browser', session, 'eval',
    'JSON.stringify({title:document.title,text:(document.body?.innerText||"").slice(0,2500)})']);
  if (challengeText.test(snapshot)) {
    const status = /\b429\b|too many requests/i.test(snapshot) ? 429 : 403;
    const error = new Error(`${status}/Cloudflare challenge at ${host}: ${snapshot.slice(0, 500)}`);
    error.blockedHost = host;
    throw error;
  }
}

async function guardStartupNavigation(host) {
  if (process.env.STARTUP_WORKER_STRICT !== '1') return;
  const minimum = Math.max(0, Number(process.env.STARTUP_MIN_DOMAIN_DELAY_MS || 5000));
  const previous = lastStartupNavigationByHost.get(host) || 0;
  const remaining = previous + minimum - Date.now();
  if (remaining > 0) await delay(remaining);
  lastStartupNavigationByHost.set(host, Date.now());
}

// Resolve npm's JS entry instead of passing untrusted arguments through cmd.exe.
export function resolveCli(explicit) {
  explicit = explicit || process.env.OPENCLI_PATH;
  const dirs = (process.env.PATH || '').split(path.delimiter);
  const candidates = explicit ? [path.resolve(explicit)] : dirs.flatMap(d => [path.join(d, 'opencli.cmd'), path.join(d, 'opencli')]);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (/\.(?:m?js|exe)$/i.test(candidate)) return candidate;
    const packageFile = path.join(path.dirname(candidate), 'node_modules', '@jackwener', 'opencli', 'package.json');
    if (existsSync(packageFile)) {
      const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));
      const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.opencli;
      if (bin && existsSync(path.resolve(path.dirname(packageFile), bin))) return path.resolve(path.dirname(packageFile), bin);
    }
  }
  throw new Error('找不到 opencli。安装后重试，或用 --opencli 指定其 JS/EXE 入口（不通过 shell 执行 .cmd）。');
}
export function makeBrowser(entry, timeout = 30000, sessionName) {
  // sessionName 允许调用方复用同一个 opencli 会话；不传时保持原有的一次性会话行为。
  const session = sessionName || `scrape-${process.pid}-${Date.now()}`;
  const cli = async args => {
    const isJS = /\.m?js$/i.test(entry);
    const { stdout, stderr } = await run(isJS ? process.execPath : entry, isJS ? [entry, ...args] : args,
      { shell: false, windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 });
    if (stderr.trim()) console.error(stderr.trim());
    return stdout.trim();
  };
  return {
    async open(url) {
      const host = new URL(url).hostname.toLowerCase();
      if (startupHostIsPaused(host)) throw new Error(`域名 ${host} 已暂停，跳过访问`);
      await guardStartupNavigation(host);
      const result = await cli(['browser', session, 'open', url]);
      startupHostBySession.set(session, host);
      if (process.env.STARTUP_WORKER_STRICT === '1') {
        lastStartupNavigationByHost.set(host, Date.now());
        await inspectStartupPage(cli, session, host);
      }
      return result;
    },
    waitDownload: (pattern, timeout = 180000) => cli(['browser', session, 'wait', 'download', pattern, '--timeout', String(timeout)]),
    state: () => cli(['browser', session, 'state']),
    click: (...args) => cli(['browser', session, 'click', ...args]),
    keys: key => cli(['browser', session, 'keys', key]),
    async eval(expression) {
      const host = startupHostBySession.get(session);
      if (process.env.STARTUP_WORKER_STRICT === '1' && /window\.scroll(?:To|By)\s*\(/.test(expression) && host) {
        await guardStartupInteraction(cli, session);
      }
      const output = await cli(['browser', session, 'eval', expression]);
      if (process.env.STARTUP_WORKER_STRICT === '1') {
        const state = await cli(['browser', session, 'state']);
        const match = state.match(/https?:\/\/[^\s"'<>]+/i);
        await inspectStartupPage(cli, session, match ? new URL(match[0]).hostname.toLowerCase() : 'unknown host');
      }
      return output;
    },
    type: (target, text) => cli(['browser', session, 'type', target, text]),
    upload: (target, files) => cli(['browser', session, 'upload', target, ...files]),
    async scrollTo(y) {
      await guardStartupInteraction(cli, session);
      const result = await cli(['browser', session, 'eval', `window.scrollTo(0, ${Number(y)})`]);
      if (process.env.STARTUP_WORKER_STRICT === '1') await inspectStartupPage(cli, session, startupHostBySession.get(session));
      return result;
    },
    async scrollBottom() {
      await guardStartupInteraction(cli, session);
      const result = await cli(['browser', session, 'eval', 'window.scrollTo(0, document.documentElement.scrollHeight)']);
      if (process.env.STARTUP_WORKER_STRICT === '1') await inspectStartupPage(cli, session, startupHostBySession.get(session));
      return result;
    },
    async scrollNext() {
      await guardStartupInteraction(cli, session);
      const result = await cli(['browser', session, 'eval', 'window.scrollBy(0, Math.max(200, Math.round(window.innerHeight * 0.7)))']);
      if (process.env.STARTUP_WORKER_STRICT === '1') await inspectStartupPage(cli, session, startupHostBySession.get(session));
      return result;
    },
    async scrollY() {
      const value = JSON.parse(await cli(['browser', session, 'eval', '({scrollY: Math.round(window.scrollY)})']));
      for (const result of [value, value.result, value.data, value.value]) {
        if (Number.isSafeInteger(result?.scrollY) && result.scrollY >= 0) return result.scrollY;
      }
      throw new Error('无法读取滚动位置');
    },
    async json(url) {
      await cli(['browser', session, 'open', url]);
      // 导航已取得 JSON，直接读取页面，避免再发一次浏览器 fetch 请求。
      const expression = `(() => { const text = document.querySelector('pre')?.textContent || document.body.innerText; const data = JSON.parse(text); if (data && typeof data === 'object' && typeof data.message === 'string' && !data.id && !data.tree && !data.skills && !data.content) throw new Error(data.message); return {scrapePayload: data}; })()`;
      const raw = await cli(['browser', session, 'eval', expression]);
      let value;
      try { value = JSON.parse(raw); } catch { throw new Error('opencli eval 未返回纯 JSON；请检查当前版本的输出格式。'); }
      if (value.error) throw new Error(JSON.stringify(value.error));
      // Fail closed rather than interpreting logs as data.
      for (const result of [value, value.result, value.data, value.value]) {
        if (result && Object.hasOwn(result, 'scrapePayload')) return result.scrapePayload;
      }
      throw new Error('opencli eval 返回格式不兼容，缺少 scrapePayload。');
    },
    close: () => cli(['browser', session, 'close']),
  };
}
export async function saveJson(file, data, { overwrite = false } = {}) {
  const target = path.resolve(file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: overwrite ? 'w' : 'wx' });
  console.error(`已保存：${target}`);
}
export function positive(value, name, max = 10000) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error(`${name} 必须为 1-${max} 的整数`);
  return number;
}
