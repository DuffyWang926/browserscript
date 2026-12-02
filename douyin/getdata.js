import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { delay, makeBrowser, resolveCli } from '../utils/scrape.js';

const execFileAsync = promisify(execFile);
const VIDEO_EXPRESSION = `(() => {
  const video = [...document.querySelectorAll('video')].find(item => item.currentSrc || item.src);
  return JSON.stringify({
    url: location.href,
    mediaUrl: video?.currentSrc || video?.src || video?.querySelector('source')?.src || '',
    userAgent: navigator.userAgent,
  });
})()`;

function extractDouyinUrl(input) {
  const normalized = String(input).replace(/\\(?=[:/])/g, '');
  const candidates = normalized.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/[),，。.!！?？;；、\]}]+$/g, '');
    try {
      const url = new URL(cleaned);
      const host = url.hostname.toLowerCase();
      if (url.protocol === 'https:' && (host === 'douyin.com' || host.endsWith('.douyin.com'))) return url.href;
    } catch {
      // Ignore malformed candidates and continue looking for a valid Douyin URL.
    }
  }
  throw new Error('--url 中没有找到有效的 HTTPS 抖音链接。');
}

function formatDate(year, month, day) {
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return `${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
}

function getDateName(input, now = new Date()) {
  const shareDate = String(input).match(/(?:^|\s)(\d{1,2})\/(\d{1,2})(?=\s|$)/);
  if (shareDate) {
    const parsed = formatDate(now.getFullYear(), Number(shareDate[1]), Number(shareDate[2]));
    if (parsed) return parsed;
  }
  return formatDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

function parsePageResult(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('opencli eval 未返回可解析的页面信息。');
    return JSON.parse(match[0]);
  }
}

async function readVideo(browser, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = parsePageResult(await browser.eval(VIDEO_EXPRESSION));
    if (result.mediaUrl && /^https?:\/\//i.test(result.mediaUrl)) return result;
    await delay(1000);
  }
  throw new Error('页面中没有出现可下载的视频地址；可能需要登录，或抖音页面结构已变化。');
}

async function downloadVideo({ mediaUrl, referer, userAgent, target }) {
  const args = [
    '-3', '-m', 'yt_dlp',
    '--no-playlist', '--no-overwrites',
    '--referer', referer,
    '--user-agent', userAgent,
    '-o', target,
    mediaUrl,
  ];
  try {
    const { stdout, stderr } = await execFileAsync('py', args, {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (stdout.trim()) console.log(stdout.trim());
    if (stderr.trim()) console.error(stderr.trim());
  } catch (error) {
    const detail = String(error.stderr || error.message).trim();
    throw new Error(`yt-dlp 下载失败：${detail}`);
  }
}

export async function getData({ url: input, output, opencli } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('--url 不能为空。');
  if (typeof output !== 'string' || !output.trim()) throw new Error('--output 保存目录不能为空。');

  const url = extractDouyinUrl(input);
  const outputDir = path.resolve(output);
  const dateName = getDateName(input);
  const target = path.join(outputDir, `${dateName}.%(ext)s`);
  await mkdir(outputDir, { recursive: true });
  const existing = (await readdir(outputDir)).find(name => name.startsWith(`${dateName}.`));
  if (existing) throw new Error(`目标文件已存在，未覆盖：${path.join(outputDir, existing)}`);

  const browser = makeBrowser(resolveCli(opencli), 90000, `douyin-${process.pid}-${Date.now()}`);
  try {
    await browser.open(url);
    const video = await readVideo(browser);
    const pageUrl = new URL(video.url);
    await downloadVideo({
      mediaUrl: video.mediaUrl,
      referer: `${pageUrl.origin}/`,
      userAgent: video.userAgent,
      target,
    });
  } finally {
    await browser.close().catch(error => console.error(`关闭 opencli 会话失败：${error.message}`));
  }

  const savedName = (await readdir(outputDir)).find(name => name.startsWith(`${dateName}.`));
  if (!savedName) throw new Error('yt-dlp 执行结束，但没有找到保存的视频文件。');
  const savedPath = path.join(outputDir, savedName);
  const saved = await stat(savedPath);
  if (!saved.size) throw new Error(`保存的视频文件为空：${savedPath}`);
  console.log(`已保存：${savedPath}`);
  return savedPath;
}

async function main() {
  const { values } = parseArgs({ options: {
    url: { type: 'string' }, output: { type: 'string' }, opencli: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('用法：node getdata.js --url <抖音链接或分享文案> --output <保存文件夹> [--opencli <JS/EXE入口>]');
    console.log('文件名为 YYYYMMDD.mp4；分享文案含 M/D 时按当前年份命名，否则使用下载当天。');
    return;
  }
  await getData({ url: values.url, output: values.output, opencli: values.opencli });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(`抖音视频下载失败：${error.message}`);
    process.exitCode = 1;
  });
}
