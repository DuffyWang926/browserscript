import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import utils from '../utils/utils.js';

const { delay } = utils;
const execFileAsync = promisify(execFile);
const session = `petalark-get-data-${Date.now()}`;
const siteUrl = 'https://petalark.com/zh';
const opencliMain = 'E:\\nodejs\\node_modules\\@jackwener\\opencli\\dist\\src\\main.js';

function help() {
  console.log(`用法: node getData.js --input <输入.txt> --coverPath <封面目录> --imagesPath <图片目录> [--output <输出.json>]\n\n输入文件包含一条小红书分享文字或笔记链接；默认输出到同目录同名 JSON。\ncoverPath 保存首张图，imagesPath 保存其余图片；JSON 字段: title, copy, hashtag, cover, images`);
}

const { values } = parseArgs({
  options: {
    input: { type: 'string' },
    output: { type: 'string' },
    coverPath: { type: 'string' },
    imagesPath: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: false,
});

if (values.help) {
  help();
  process.exit(0);
}
if (!values.input || !values.coverPath || !values.imagesPath) {
  help();
  process.exit(1);
}

const inputPath = path.resolve(values.input);
const outputPath = path.resolve(values.output ?? path.join(path.dirname(inputPath), `${path.basename(inputPath, path.extname(inputPath))}.json`));
const coverDir = path.resolve(values.coverPath);
const imagesDir = path.resolve(values.imagesPath);

function encodeForPage(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

async function browser(args) {
  const { stdout } = await execFileAsync(process.execPath, [opencliMain, 'browser', session, ...args], {
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

async function evalPage(expression) {
  return browser(['eval', expression]);
}

async function main() {
  const shareText = (await readFile(inputPath, 'utf8')).replace(/^\uFEFF/, '').trim();
  if (!shareText) throw new Error(`输入文件为空: ${inputPath}`);
  if (shareText.length > 2000) throw new Error('输入内容超过 Petalark 支持的 2000 字符上限。');

  await browser(['open', siteUrl, '--window', 'background']);
  await delay(700);

  // Clear a previous result if this browser session is being reused.
  await evalPage(`(() => { const b = document.querySelector('#another'); if (b && !b.hidden) b.click(); return 'ready'; })()`);

  const encoded = encodeForPage(shareText);
  const submitExpression = `(() => { const bytes = Uint8Array.from(atob('${encoded}'), c => c.charCodeAt(0)); const value = new TextDecoder().decode(bytes); const input = document.querySelector('#note-text'); const form = document.querySelector('#parse-form'); if (!input || !form) throw new Error('Petalark 输入表单未找到'); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); form.requestSubmit(); return 'submitted'; })()`;
  await evalPage(submitExpression);

  const readResultExpression = `(() => { const first = (...selectors) => selectors.map(s => document.querySelector(s)).find(Boolean); const title = first('#note-title')?.innerText?.trim() || ''; const copy = first('#note-description')?.innerText?.trim() || ''; const tagsText = first('#note-tags')?.innerText?.trim() || ''; return JSON.stringify({ title, copy, hashtag: [...new Set((tagsText.match(/#[^\\s#]+/g) || []))], status: document.querySelector('#result-status')?.innerText?.trim() || '', demo: Boolean(document.querySelector('#demo-notice') && !document.querySelector('#demo-notice').hidden) }); })()`;

  let result;
  for (let attempt = 0; attempt < 24; attempt += 1) {
    await delay(750);
    const raw = await evalPage(readResultExpression);
    const json = raw.match(/\{[\s\S]*\}/)?.[0];
    if (!json) continue;
    try {
      const candidate = JSON.parse(json);
      if (candidate.status || (candidate.title && candidate.copy && !candidate.demo)) {
        result = candidate;
        break;
      }
    } catch {
      // A transient browser response can arrive while Petalark is still updating the result.
    }
  }

  if (!result) throw new Error('Petalark 未返回解析结果；请确认输入是有效的公开小红书分享文本或链接。');
  if (result.status) throw new Error(`Petalark 解析失败: ${result.status}`);
  if (result.demo || !result.title) throw new Error('没有获得真实笔记数据；请检查链接是否公开且有效。');

  // Use Petalark's own "copy selected links" action; select-all is enabled by default.
  await evalPage(`(() => { const button = document.querySelector('#copy-links'); if (!button) throw new Error('Petalark 图片链接按钮未找到'); button.click(); return 'copied'; })()`);
  await delay(350);
  const copiedLinksExpression = `(() => JSON.stringify({ text: document.querySelector('#copy-fallback')?.value || '', status: document.querySelector('#result-status')?.innerText?.trim() || '' }))()`;
  const copiedLinksRaw = await evalPage(copiedLinksExpression);
  const copiedLinksJson = copiedLinksRaw.match(/\{[\s\S]*\}/)?.[0];
  if (!copiedLinksJson) throw new Error('Petalark 未返回复制链接结果。');
  const copiedLinks = JSON.parse(copiedLinksJson);
  const links = [...new Set(copiedLinks.text.split(/\r?\n/).map(link => link.trim()).filter(Boolean))]
    .map(link => new URL(link, siteUrl).href);
  if (!links.length) throw new Error(copiedLinks.status || '没有从 Petalark 的“复制所选链接”结果中读取到图片链接。');

  async function downloadImage(url, directory, filename) {
    const response = await fetch(url, {
      headers: {
        referer: 'https://www.xiaohongshu.com/',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      },
    });
    if (!response.ok) throw new Error(`图片下载失败 (${response.status}): ${url}`);
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || '';
    const extByType = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif' };
    const suffix = new URL(url).pathname.match(/\.(jpe?g|png|webp|gif|avif)$/i)?.[0]?.replace(/^\.jpeg$/i, '.jpg');
    const extension = extByType[contentType] || suffix || (url.includes('webp') ? '.webp' : '.jpg');
    const filePath = path.join(directory, `${filename}${extension}`);
    return { filePath, bytes: Buffer.from(await response.arrayBuffer()) };
  }

  await Promise.all([mkdir(coverDir, { recursive: true }), mkdir(imagesDir, { recursive: true })]);
  const coverName = path.basename(imagesDir) || 'cover';
  const downloadedCover = await downloadImage(links[0], coverDir, coverName);
  await writeFile(downloadedCover.filePath, downloadedCover.bytes);
  const downloadedImages = await Promise.all(links.slice(1).map((url, index) => downloadImage(url, imagesDir, String(index + 1).padStart(2, '0'))));
  await Promise.all(downloadedImages.map(({ filePath, bytes }) => writeFile(filePath, bytes)));
  result.cover = downloadedCover.filePath;
  result.images = downloadedImages.map(({ filePath }) => filePath);

  delete result.status;
  delete result.demo;
  await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(`已保存: ${outputPath}`);
}

main().catch(error => {
  console.error(`抓取失败: ${error.message}`);
  process.exitCode = 1;
});
