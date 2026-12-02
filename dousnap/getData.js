import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { delay, makeBrowser, resolveCli, saveJson } from '../utils/scrape.js';

const TOOL_URL = 'https://www.dousnap.com/xiaohongshu-image-ocr';
const DEFAULT_TIMEOUT = 10 * 60 * 1000;

export function extractShareUrl(text) {
  const normalized = String(text).replace(/\\(?=[:/])/g, '');
  const candidates = normalized.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/[),，。.!！?？;；、\]}]+$/g, '');
    try {
      const url = new URL(cleaned);
      const host = url.hostname.toLowerCase();
      if (['xhslink.cn', 'www.xiaohongshu.com', 'xiaohongshu.com'].includes(host)) return url.href;
    } catch {
      // Ignore malformed URL candidates and continue looking for a valid Xiaohongshu link.
    }
  }
  throw new Error('输入文本中没有找到有效的小红书作品链接。');
}

function help() {
  console.log('用法: node getData.js --text "小红书分享文案及链接" [--output <结果.json>] [--timeout <毫秒>] [--opencli <opencli JS/EXE 入口>]');
  console.log('输出 JSON: { "cover": "首张图片 OCR 文案", "article": "其余图片 OCR 文案" }');
}

function parsePageResult(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('opencli eval 未返回可解析的页面结果。');
    value = JSON.parse(match[0]);
  }
  for (const result of [value, value?.result, value?.data, value?.value]) {
    if (result && Array.isArray(result.cards)) return result;
  }
  throw new Error('DouSnap 页面结果结构发生变化，未找到 OCR 卡片。');
}

export async function getData({ text, timeout = DEFAULT_TIMEOUT, opencli } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('--text 不能为空。');
  const url = extractShareUrl(text);
  const browser = makeBrowser(resolveCli(opencli), timeout);
  try {
    await browser.open(TOOL_URL);
    await delay(800);

    const encoded = Buffer.from(url, 'utf8').toString('base64');
    const fillExpression = `(() => { const bytes = Uint8Array.from(atob('${encoded}'), c => c.charCodeAt(0)); const value = new TextDecoder().decode(bytes); const input = document.querySelector('input[placeholder*="小红书图文链接"]'); if (!input) throw new Error('DouSnap 小红书链接输入框未找到'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); return 'filled'; })()`;
    await browser.eval(fillExpression);
    await delay(300);
    await browser.eval(`(() => { const button = [...document.querySelectorAll('button')].find(item => item.innerText.includes('提取文案')); if (!button || button.disabled) throw new Error('DouSnap 提取按钮不可用'); button.click(); return 'submitted'; })()`);

    const readExpression = `(() => { const cards = [...document.querySelectorAll('img[alt^="ocr-"]')].map(img => { const card = img.parentElement?.parentElement; if (!card) return null; const status = card.querySelector('span')?.innerText?.trim() || ''; const content = card.querySelector('p')?.innerText?.trim() || ''; return { status, content }; }).filter(Boolean); const text = document.body.innerText; const error = /(?:链接无效|解析失败|提交失败|任务失败|未找到作品)/.exec(text)?.[0] || ''; return JSON.stringify({ cards, error }); })()`;
    const deadline = Date.now() + timeout;
    let result;
    let complete = false;
    let lastProgress = '';
    while (Date.now() < deadline) {
      await delay(2000);
      result = parsePageResult(await browser.eval(readExpression));
      if (result.error) throw new Error(`DouSnap 提取失败：${result.error}`);
      const progress = `${result.cards.filter(card => card.status === '已完成').length}/${result.cards.length}`;
      if (result.cards.length && progress !== lastProgress) {
        console.error(`OCR 识别进度：${progress}`);
        lastProgress = progress;
      }
      if (result.cards.length && result.cards.every(card => ['已完成', '失败'].includes(card.status))) {
        complete = true;
        break;
      }
    }

    if (!result?.cards.length) throw new Error('DouSnap 没有生成 OCR 结果卡片。');
    if (!complete) throw new Error('OCR 识别超时，仍有图片未完成；可延长 --timeout 后重试。');
    const failed = result.cards.filter(card => card.status !== '已完成');
    if (failed.length) throw new Error(`OCR 有 ${failed.length} 张图片识别失败，未输出不完整结果。`);
    if (result.cards.length < 2) throw new Error('OCR 结果少于两张，无法分别生成 cover 和 article。');
    const cover = result.cards[0].content;
    const article = result.cards.slice(1).map(card => card.content).filter(Boolean).join('\n\n');
    if (!cover) throw new Error('首张图片 OCR 内容为空。');
    if (!article) throw new Error('其余图片 OCR 内容为空。');
    return { cover, article };
  } finally {
    await browser.close().catch(error => console.error(`关闭 opencli 会话失败：${error.message}`));
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    text: { type: 'string' }, output: { type: 'string' }, timeout: { type: 'string' },
    opencli: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return help();
  if (!values.text) throw new Error('必须提供 --text。');
  const timeout = values.timeout === undefined ? DEFAULT_TIMEOUT : Number(values.timeout);
  if (!Number.isSafeInteger(timeout) || timeout < 10000 || timeout > 20 * 60 * 1000) {
    throw new Error('--timeout 必须为 10000 到 1200000 毫秒之间的整数。');
  }
  const data = await getData({ text: values.text, timeout, opencli: values.opencli });
  if (values.output) await saveJson(values.output, data);
  console.log(JSON.stringify(data, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(`抓取失败：${error.message}`); process.exitCode = 1; });
}
