import { parseArgs } from 'node:util';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBrowser, resolveCli, delay } from '../utils/scrape.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const outputFile = path.join(scriptDir, 'data', 'kgr.jsonl');

function printHelp() {
  console.log(`用法: node getKGR.js --keyword <关键词> --volume <估算月搜索量> [--opencli <路径>]

查询 Google allintitle 结果数并计算 KGR：
KGR = allintitle 搜索结果数 ÷ 估算月搜索量

判定参考：低于 0.25 较有优势；0.25–1 中等；超过 1 不建议新手优先投入。
结果以 JSONL 追加保存到 data/kgr.jsonl。`);
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      keyword: { type: 'string', short: 'k' },
      volume: { type: 'string', short: 'v' },
      output: { type: 'string', short: 'o' },
      opencli: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    printHelp();
    return null;
  }

  const keyword = values.keyword?.trim();
  if (!keyword) throw new Error('必须通过 --keyword 提供关键词。');

  const volume = Number(values.volume);
  if (!values.volume || !Number.isFinite(volume) || volume <= 0) {
    throw new Error('--volume 必须是大于 0 的估算月搜索量。');
  }

  return {
    keyword,
    volume,
    output: path.resolve(values.output || outputFile),
    opencli: values.opencli,
  };
}

async function evaluate(browser, expression) {
  const raw = await browser.eval(expression);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('opencli eval 未返回 JSON。');
  }
  if (value?.error) throw new Error(JSON.stringify(value.error));
  for (const result of [value, value?.result, value?.data, value?.value]) {
    if (result !== null && typeof result === 'object') return result;
  }
  return value;
}

async function waitFor(browser, check, message, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(400);
  }
  throw new Error(message);
}

function classifyKgr(kgr) {
  if (kgr < 0.25) return '较有优势';
  if (kgr <= 1) return '中等';
  return '不建议新手优先投入';
}

async function main() {
  const options = parseOptions();
  if (!options) return;

  const query = `allintitle:${options.keyword}`;
  const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
  const session = `chooseProduct-kgr-${process.pid}`;
  const browser = makeBrowser(resolveCli(options.opencli), 45000, session);

  await browser.open(searchUrl);
  await waitFor(
    browser,
    async () => evaluate(browser, `(() => location.pathname === '/search' && new URL(location.href).searchParams.get('q')?.startsWith('allintitle:'))()`),
    'Google allintitle 搜索结果页未打开。'
  );
  await waitFor(
    browser,
    async () => evaluate(browser, `(() => Boolean(document.querySelector('#hdtb-tls')))()`),
    '结果页没有找到 Tools 控件。'
  );
  await browser.click('#hdtb-tls');
  await waitFor(
    browser,
    async () => {
      const stats = await evaluate(browser, `(() => [...document.querySelectorAll('#result-stats')]
        .filter(el => el.innerText.trim())
        .map(el => el.innerText.trim()))()`);
      return Array.isArray(stats) && stats.some(text => /(?:About\s+)?[\d,]+\s+results?/i.test(text));
    },
    '点击 Tools 后未找到 Google 的 allintitle 结果数。'
  );

  const stats = await evaluate(browser, `(() => [...document.querySelectorAll('#result-stats')]
    .filter(el => el.innerText.trim())
    .map(el => ({ text: el.innerText.trim(), visible: el.checkVisibility() })))()`);
  const candidates = stats
    .map(stat => ({ ...stat, match: stat.text.match(/(?:About\s+)?([\d,]+)\s+results?/i) }))
    .filter(stat => stat.match);
  const resultStat = candidates.find(stat => stat.visible) || candidates[0];
  if (!resultStat) throw new Error('Google allintitle 结果数格式无法识别。');

  const resultCount = Number(resultStat.match[1].replaceAll(',', ''));
  const kgr = resultCount / options.volume;
  const record = {
    keyword: options.keyword,
    query,
    allintitleResultCount: resultCount,
    allintitleResultText: resultStat.text,
    estimatedMonthlySearchVolume: options.volume,
    formula: 'allintitle 搜索结果数 ÷ 估算月搜索量',
    kgr: Number(kgr.toFixed(4)),
    assessment: classifyKgr(kgr),
    thresholds: { advantageBelow: 0.25, moderateThrough: 1 },
    sampledAt: new Date().toISOString(),
    url: await browser.eval('location.href'),
  };

  await mkdir(path.dirname(options.output), { recursive: true });
  await appendFile(options.output, `${JSON.stringify(record)}\n`, 'utf8');
  console.log(JSON.stringify({ ...record, savedTo: options.output }, null, 2));
}

main().catch(error => {
  console.error(`查询失败：${error.message}`);
  process.exitCode = 1;
});
