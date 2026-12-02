import { parseArgs } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import utils from '../utils/utils.js';

const { delay } = utils;
const execFileAsync = promisify(execFile);
const { values } = parseArgs({
  options: {
    prompt: { type: 'string' },
    type: { type: 'string' },
    output: { type: 'string' },
    image: { type: 'string' },
    session: { type: 'string' },
    filename: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: false,
});

if (values.help) {
  console.log('用法: node getdata.js --prompt <提示词> --type <文字|图片|视频> --output <保存目录> [--image <图片路径>] [--session <浏览器会话>] [--filename <文件名>]');
  process.exit(0);
}

const { prompt, type, output, image, filename, session: requestedSession } = values;
if (!prompt || !type || !output || !['文字', '图片', '视频'].includes(type)) {
  console.error('参数错误。用法: node getdata.js --prompt <提示词> --type <文字|图片|视频> --output <保存目录>');
  process.exit(1);
}
const outputDir = path.resolve(output);
const session = requestedSession || `doubao-gen-${process.pid}-${Date.now()}`;
const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');

async function browser(...args) {
  const entry = process.env.OPENCLI_JS_ENTRY || 'E:\\nodejs\\node_modules\\@jackwener\\opencli\\dist\\src\\main.js';
  const { stdout } = await execFileAsync(process.execPath, [entry, 'browser', session, ...args], {
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

function parseJson(text) {
  const start = text.search(/[\[{]/);
  if (start < 0) throw new Error(`无法解析 opencli 输出: ${text.slice(0, 300)}`);
  const open = text[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === open) depth++;
    else if (char === close && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error(`opencli 输出中的 JSON 不完整: ${text.slice(start, start + 300)}`);
}

async function readMedia(kind, timeoutMs = 10 * 60 * 1000) {
  const start = Date.now();
  let playerActivated = false;
  while (Date.now() - start < timeoutMs) {
    const raw = await browser('eval', kind === 'video'
      ? `Array.from(document.querySelectorAll('main video')).flatMap(el => [el.currentSrc, el.src, ...Array.from(el.querySelectorAll('source[src]')).map(source => source.src)]).filter(Boolean)`
      : `Array.from(document.querySelectorAll('main img')).filter(el => el.complete && el.naturalWidth > 256).map(el => el.currentSrc || el.src)`);
    const urls = parseJson(raw);
    const url = urls.find(value => value && value !== 'about:blank');
    if (url) return url;
    if (kind === 'video' && !playerActivated) {
      const hasVideoCard = await browser('eval', `Boolean(document.querySelector('main [class*="block-video-"]'))`);
      if (hasVideoCard === 'true') {
        await browser('click', 'main [class*="block-video-"]');
        playerActivated = true;
      }
    }
    await delay(3000);
  }
  throw new Error(`${type}生成在 10 分钟内未出现可保存的媒体，请检查豆包页面状态。`);
}

async function confirmVideoGeneration(timeoutMs = 2 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const response = await browser('eval', `Array.from(document.querySelectorAll('[data-testid="receive_message"]')).at(-1)?.innerText || ''`);
    if (response.includes('确认后我再开始生成视频')) {
      const inputSelector = await browser('eval', `document.querySelector('#input-engine-container textarea[data-testid="chat_input_input"]') ? 'textarea[data-testid="chat_input_input"]' : '#input-engine-container [contenteditable="true"]'`);
      const confirmation = parseJson(await browser('fill', inputSelector, '确认'));
      if (!confirmation.verified) throw new Error('未能填写视频生成确认。');
      await delay(500);
      const sendResult = parseJson(await browser('click', '#flow-end-msg-send'));
      if (!sendResult.clicked) throw new Error('未能提交视频生成确认。');
      console.log('已确认豆包返回的视频生成参数。');
      return;
    }
    await delay(2000);
  }
  throw new Error('等待豆包的视频生成参数确认超时。');
}

async function saveMedia(url, filename) {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`媒体地址不是可直接下载的 HTTP 地址: ${url.slice(0, 160)}`);
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载生成文件失败: HTTP ${response.status}`);
  const contentType = response.headers.get('content-type') || '';
  const ext = filename.toLowerCase().endsWith('.mp4') ? '.mp4'
    : contentType.includes('webm') ? '.webm'
    : contentType.includes('jpeg') ? '.jpg'
      : contentType.includes('png') ? '.png'
        : contentType.includes('webp') ? '.webp'
          : type === '视频' ? '.mp4' : '.jpg';
  const file = path.join(outputDir, path.extname(filename) ? filename : `${filename}${ext}`);
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
  console.log(`已保存: ${file}`);
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  console.log(`豆包浏览器会话: ${session}`);
  await browser('open', 'https://www.doubao.com/chat/', '--window', 'foreground');

  if (type === '图片') await browser('click', '--testid', 'skill_bar_button_3');
  if (type === '视频') {
    const videoModeActive = await browser('eval', `Array.from(document.querySelectorAll('[data-testid="skill_input_exit_button"]')).some(el => el.innerText.includes('视频生成'))`);
    if (videoModeActive !== 'true') await browser('click', '--testid', 'skill_bar_button_17');
  }

  if (image) await browser('upload', 'input[data-testid="upload-file-input"]', path.resolve(image));

  const inputResult = parseJson(await browser('type', '#input-engine-container [contenteditable="true"]', prompt));
  if (!inputResult.typed) throw new Error('未能填写生成提示词。');
  const sendResult = parseJson(await browser('click', '#flow-end-msg-send'));
  if (!sendResult.clicked) throw new Error('未能点击豆包的提交按钮。');
  console.log('已点击豆包提交按钮。');

  if (type === '文字') {
    await delay(12000);
    let text = '';
    let previous = '';
    let stable = 0;
    const start = Date.now();
    while (Date.now() - start < 5 * 60 * 1000 && stable < 3) {
      text = await browser('eval', 'document.querySelector("main")?.innerText || document.body.innerText');
      stable = text === previous ? stable + 1 : 0;
      previous = text;
      if (stable < 3) await delay(2000);
    }
    if (!text.trim()) throw new Error('豆包没有返回文字内容。');
    const file = path.join(outputDir, `${timestamp}-文字.txt`);
    await writeFile(file, text, 'utf8');
    console.log(`已保存: ${file}`);
    return;
  }

  if (type === '视频') await confirmVideoGeneration();

  const url = await readMedia(type === '视频' ? 'video' : 'image');
  await saveMedia(url, filename || `${timestamp}-${type}`);
}

main().catch(error => {
  console.error('豆包生成失败:', error.message);
  process.exitCode = 1;
});
