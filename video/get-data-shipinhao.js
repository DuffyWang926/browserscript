import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import utils from '../utils/utils.js';

const { delay } = utils;
const execFilePromise = promisify(execFile);
const opencliEntry = /\.m?js$/i.test(process.env.OPENCLI_PATH || '')
  ? process.env.OPENCLI_PATH
  : 'E:\\nodejs\\node_modules\\@jackwener\\opencli\\dist\\src\\main.js';
const site = 'https://sph.miuistore.com/';
const session = 'get-data-shipinhao';
const chunkSize = 1024 * 1024;

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    output: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: false,
});

if (values.help) {
  console.log('用法: node get-data-shipinhao.js --url <视频号分享链接> --output <保存目录或.mp4文件路径>');
  process.exit(0);
}

if (!values.url || !values.output) {
  console.error('用法: node get-data-shipinhao.js --url <视频号分享链接> --output <保存目录或.mp4文件路径>');
  process.exit(1);
}

function escapeForPage(value) {
  return Buffer.from(value, 'utf8').toString('base64');
}

async function evalPage(code) {
  return runOpencli(['browser', session, 'eval', code]);
}

async function runOpencli(args) {
  const { stdout } = await execFilePromise(process.execPath, [opencliEntry, ...args], {
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

async function readBrowserRange(start, length) {
  const code = `(() => {
    const output = new Uint8Array(${length});
    const chunks = window.__sphChunks;
    let targetOffset = 0;
    let skip = ${start};
    for (const chunk of chunks) {
      if (skip >= chunk.length) { skip -= chunk.length; continue; }
      const count = Math.min(chunk.length - skip, output.length - targetOffset);
      output.set(chunk.subarray(skip, skip + count), targetOffset);
      targetOffset += count;
      skip = 0;
      if (targetOffset === output.length) break;
    }
    let binary = '';
    for (let i = 0; i < output.length; i += 32768) {
      binary += String.fromCharCode(...output.subarray(i, Math.min(i + 32768, output.length)));
    }
    return btoa(binary);
  })()`;
  return evalPage(code);
}

async function main() {
  await runOpencli(['browser', session, 'open', site]);

  const encodedUrl = escapeForPage(values.url);
  const startCode = `(() => {
    const ad = document.querySelector('#ad_position_box');
    ad?.querySelector('#dismiss-button')?.click();
    const input = document.querySelector('.search-input');
    const button = document.querySelector('.btn-go');
    if (!input || !button) return JSON.stringify({ error: '找不到视频号链接输入框或下载按钮' });
    const videoUrl = new TextDecoder().decode(Uint8Array.from(atob('${encodedUrl}'), c => c.charCodeAt(0)));
    window.__sphChunks = [];
    window.__sphReady = false;
    window.__sphSuggestedName = '';
    window.showSaveFilePicker = async options => {
      window.__sphSuggestedName = options.suggestedName || '';
      return { createWritable: async () => ({
        write: async data => window.__sphChunks.push(data instanceof Uint8Array ? data : new Uint8Array(data)),
        close: async () => { window.__sphReady = true; },
        abort: async () => { window.__sphChunks = []; }
      }) };
    };
    input.value = videoUrl;
    button.click();
    return JSON.stringify({ started: true });
  })()`;
  const startResult = JSON.parse(await evalPage(startCode));
  if (startResult.error) throw new Error(startResult.error);

  let state;
  const timeoutAt = Date.now() + 15 * 60 * 1000;
  while (Date.now() < timeoutAt) {
    state = JSON.parse(await evalPage(`JSON.stringify({
      ad: !!document.querySelector('#ad_position_box'),
      ready: !!window.__sphReady,
      parts: (window.__sphChunks || []).map(chunk => chunk.length),
      name: window.__sphSuggestedName || '',
      dialog: document.querySelector('.modal.show .modal-body')?.innerText || ''
    })`));
    if (state.ad) {
      await evalPage(`document.querySelector('#ad_position_box #dismiss-button')?.click()`);
    }
    if (state.ready) break;
    if (state.dialog && /关键词错误|获取失败|链接无效|无法解析|登录|积分不足/.test(state.dialog)) {
      throw new Error(`下载页面返回：${state.dialog.trim()}`);
    }
    await delay(1000);
  }
  if (!state?.ready) throw new Error('15 分钟内未完成下载；请确认分享链接有效且页面未要求登录或积分。');

  const total = state.parts.reduce((sum, size) => sum + size, 0);
  if (!total) throw new Error('下载结果为空，未写入文件。');

  const requested = path.resolve(values.output);
  const isFilePath = path.extname(requested).toLowerCase() === '.mp4';
  const safeName = path.basename(state.name || 'shipinhao.mp4').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const outputPath = isFilePath ? requested : path.join(requested, safeName);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  const file = await fs.open(outputPath, 'w');
  try {
    for (let offset = 0; offset < total; offset += chunkSize) {
      const length = Math.min(chunkSize, total - offset);
      const base64 = await readBrowserRange(offset, length);
      await file.write(Buffer.from(base64, 'base64'));
    }
  } finally {
    await file.close();
  }

  console.log(`✅ 已保存视频：${outputPath}（${(total / 1024 / 1024).toFixed(2)} MB）`);
}

main().catch(error => {
  console.error(`❌ 下载失败：${error.message}`);
  process.exitCode = 1;
});
