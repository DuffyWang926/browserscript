import { parseArgs } from 'node:util';
import { copyFile, mkdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { delay, makeBrowser, resolveCli } from '../utils/scrape.js';

const { values } = parseArgs({
  options: {
    title: { type: 'string', short: 't' },
    output: { type: 'string', short: 'o' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: false,
});

if (values.help) {
  console.log('用法: node git-nine-data.js --title <书名> --output <保存目录>');
  process.exit(0);
}

const bookTitle = values.title?.trim();
const outputDir = values.output && path.resolve(values.output);
if (!bookTitle || !outputDir) {
  console.error('用法: node git-nine-data.js --title <书名> --output <保存目录>');
  process.exit(1);
}

const baseUrl = 'https://9kafe.com';
const browser = makeBrowser(resolveCli(), 60000, `9kafe-download-${process.pid}`);

function parseJson(raw, context) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${context}时 opencli 未返回 JSON 页面数据`);
  }
}

async function evaluate(expression, context) {
  return parseJson(await browser.eval(expression), context);
}

async function waitForPage() {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    try {
      const state = await evaluate(
        '({ready: document.readyState, length: document.body?.innerText?.length || 0})',
        '等待页面加载',
      );
      if (state.ready === 'complete' && state.length > 20) return;
    } catch {}
    await delay(500);
  }
  throw new Error('页面 30 秒内没有加载完成');
}

async function openPage(url) {
  await browser.open(url);
  await waitForPage();
}

function normalizeTitle(value) {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

async function findBook() {
  await openPage(`${baseUrl}/?s=${encodeURIComponent(bookTitle)}`);
  const books = await evaluate(`(() => Array.from(document.querySelectorAll('a[href*="/book/"]'))
    .filter(a => a.querySelector('h3, h2, h1') || a.hasAttribute('title'))
    .map(a => ({title: (a.querySelector('h3, h2, h1')?.textContent || a.getAttribute('title') || a.textContent).trim(), url: a.href}))
    .filter(x => x.title && new URL(x.url).pathname.split('/').filter(Boolean).length === 2))()`, '读取搜索结果');

  if (!books.length) throw new Error(`没有找到《${bookTitle}》的书籍结果`);
  const target = normalizeTitle(bookTitle);
  const exact = books.filter(book => normalizeTitle(book.title) === target);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`搜索结果中有多个同名《${bookTitle}》，无法确定书籍页面`);
  if (books.length === 1) return books[0];
  throw new Error(`搜索到多个相近结果但没有标题完全匹配《${bookTitle}》：${books.map(x => x.title).join('、')}`);
}

async function getVolumePages(bookUrl) {
  await openPage(bookUrl);
  const { value: downloadUrl } = await evaluate(`({value: document.querySelector('a.download-btn[href]')?.href || ''})`, '读取书籍下载入口');
  if (!downloadUrl) throw new Error('书籍详情页没有下载入口');

  await openPage(downloadUrl);
  const pages = await evaluate(`(() => Array.from(document.querySelectorAll('a.download-line[href]'))
    .map((a, index) => ({url: a.href, volume: (a.querySelector('.download-line-title')?.innerText || '').trim() || 'Volume ' + (index + 1), format: (a.querySelector('.download-line-size')?.innerText || a.innerText || '').match(/\\b(epub|pdf)\\b/i)?.[1]?.toLowerCase() || ''}))
    .filter(x => x.url.includes('/download/')))()`, '读取分卷列表');
  if (!pages.length) throw new Error('下载列表页没有找到 EPUB 分卷');
  const unsupported = pages.filter(page => !['epub', 'pdf'].includes(page.format));
  if (unsupported.length) throw new Error(`发现无法识别的资源格式：${unsupported.map(x => x.volume).join('、')}`);
  return pages;
}

async function getEpubUrl(page) {
  await openPage(page.url);
  const { value: url } = await evaluate(`({value: document.querySelector('#download-block a[href]')?.href || document.querySelector('#click-here[href]')?.href || ''})`, `读取${page.volume}的 EPUB 链接`);
  if (!url) throw new Error(`${page.volume}页面没有可用下载链接`);
  return url;
}

function safeName(value) {
  return value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim() || 'book';
}

async function downloadResource(url, page, destination) {
  const id = new URL(url).searchParams.get('id');
  await browser.open(url);
  const result = parseJson(await browser.waitDownload(id || `\\.${page.format}`, 180000), `等待 ${page.format.toUpperCase()} 下载`);
  if (!result.downloaded || result.state !== 'complete' || !result.filename) {
    throw new Error(`浏览器未完成 ${page.format.toUpperCase()} 下载：${JSON.stringify(result)}`);
  }
  if (!String(result.filename).toLowerCase().endsWith(`.${page.format}`)) {
    throw new Error(`下载文件扩展名与列表格式不符（${page.format}）：${result.filename}`);
  }

  const bytes = await readFile(result.filename);
  const validSignature = page.format === 'epub'
    ? bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    : bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === '%PDF';
  if (!validSignature) {
    throw new Error(`下载内容不是有效的 ${page.format.toUpperCase()} 文件：${result.filename}`);
  }
  await copyFile(result.filename, destination);
  await unlink(result.filename);
  return bytes.length;
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  try {
    const book = await findBook();
    console.log(`书籍：${book.title}\n页面：${book.url}`);
    const pages = await getVolumePages(book.url);
    console.log(`找到 ${pages.length} 个分卷资源，开始全部下载。`);

    let completed = 0;
    for (const page of pages) {
      const url = await getEpubUrl(page);
      const filename = `${safeName(book.title)} - ${safeName(page.volume)}.${page.format}`;
      const destination = path.join(outputDir, filename);
      const size = await downloadResource(url, page, destination);
      completed++;
      console.log(`已下载 ${completed}/${pages.length}：${destination} (${(size / 1024).toFixed(0)} KB)`);
    }
    console.log(`完成：${completed} 个资源文件已保存到 ${outputDir}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(error => {
  console.error(`失败：${error.message}`);
  process.exitCode = 1;
});
