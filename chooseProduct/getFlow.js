import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { delay, makeBrowser, resolveCli } from '../utils/scrape.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const baselineKeyword = 'gpts';
const trendsUrl = 'https://trends.google.com/explore?geo=Worldwide&q=gpts';

function printHelp() {
  console.log(`用法: node getFlow.js --keyword <关键词> [--output <文件>] [--opencli <路径>]

打开 Google Trends 全球探索页，将输入词与 gpts 对比，并按每个时间点计算：
flow = 关键词搜索热度 ÷ gpts 搜索热度 × 5000

默认将结果以 JSONL 追加到 data/flow.jsonl。`);
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      keyword: { type: 'string', short: 'k' },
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
  if (keyword.toLocaleLowerCase() === baselineKeyword) {
    throw new Error('关键词不能与基准词 gpts 相同。');
  }

  return {
    keyword,
    output: path.resolve(values.output || path.join(scriptDir, 'data', 'flow.jsonl')),
    opencli: values.opencli,
  };
}

async function runCli(cli, session, args) {
  const { stdout } = await run(process.execPath, [cli, 'browser', session, ...args], {
    shell: false,
    windowsHide: true,
    timeout: 45000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.trim();
}

async function evaluate(browser, expression) {
  const raw = await browser.eval(expression);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('opencli eval 未返回 JSON。');
  }
  if (value.error) throw new Error(JSON.stringify(value.error));
  for (const result of [value, value.result, value.data, value.value]) {
    if (result !== null && typeof result === 'object') return result;
  }
  return value;
}

async function waitFor(browser, check, message, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(400);
  }
  throw new Error(message);
}

function inputTermExpression(term) {
  return `(() => [...document.querySelectorAll('input')].some(el => el.value.trim().toLocaleLowerCase() === ${JSON.stringify(term.toLocaleLowerCase())} && el.getAttribute('aria-label')?.toLocaleLowerCase() === ${JSON.stringify(term.toLocaleLowerCase())}))()`;
}

async function selectTerm(browser, term) {
  await browser.click('button[aria-label="添加搜索字词"]');
  await browser.type('input[aria-label="添加搜索字词"]', term);
  await waitFor(browser, async () => {
    const result = await evaluate(browser, `(() => [...document.querySelectorAll('[role="option"]')].some(el => el.getBoundingClientRect().width > 0 && el.innerText.toLocaleLowerCase().includes(${JSON.stringify(term.toLocaleLowerCase())})))()`);
    return result === true;
  }, `Google Trends 未显示关键词“${term}”的搜索建议。`);

  const clicked = await evaluate(browser, `(() => {
    const term = ${JSON.stringify(term.toLocaleLowerCase())};
    const options = [...document.querySelectorAll('[role="option"]')]
      .filter(el => el.getBoundingClientRect().width > 0 && el.innerText.toLocaleLowerCase().includes(term));
    const option = options.find(el => /搜索字词|search term/i.test(el.innerText)) || options[0];
    if (!option) return false;
    option.click();
    return true;
  })()`);
  if (clicked !== true) throw new Error(`无法选择 Google Trends 关键词“${term}”。`);

  await waitFor(browser, async () => {
    const result = await evaluate(browser, inputTermExpression(term));
    return result === true;
  }, `Google Trends 未确认已添加关键词“${term}”。`);

  await waitFor(browser, async () => {
    const result = await evaluate(browser, `(() => {
      const terms = new URL(location.href).searchParams.get('q')?.split(',').map(x => x.trim().toLocaleLowerCase()) || [];
      return terms.includes(${JSON.stringify(baselineKeyword)}) && terms.includes(${JSON.stringify(term.toLocaleLowerCase())});
    })()`);
    return result === true;
  }, 'Google Trends 对比页未完成加载。');
}

function parseBatchBody(body) {
  const clean = body.replace(/^\)\]\}'\s*/, '');
  const batchLine = clean.split(/\r?\n/).find(line => line.startsWith('[[') && line.includes('"wrb.fr"'));
  if (!batchLine) return null;

  let batch;
  try {
    batch = JSON.parse(batchLine);
  } catch {
    return null;
  }

  let payload;
  const visitBatch = value => {
    if (!Array.isArray(value)) return;
    if (value[0] === 'wrb.fr' && typeof value[2] === 'string') {
      try { payload = JSON.parse(value[2]); } catch {}
      return;
    }
    for (const child of value) visitBatch(child);
  };
  visitBatch(batch);
  return payload;
}

function findSeries(payload, requestedTerms) {
  const found = new Map();
  const terms = new Set(requestedTerms.map(term => term.toLocaleLowerCase()));
  const visit = value => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === 'string' && terms.has(value[0].trim().toLocaleLowerCase()) && Array.isArray(value[4])) {
      const points = value[4]
        .filter(point => Array.isArray(point) && Array.isArray(point[2]) && point[2].length > 0)
        .map(point => {
          const timestamp = Number(point[2][0]?.[0]);
          const index = Number(point[0]);
          return Number.isFinite(timestamp) && Number.isFinite(index)
            ? { timestamp, index }
            : null;
        })
        .filter(Boolean);
      if (points.length) found.set(value[0].trim().toLocaleLowerCase(), points);
    }
    for (const child of value) visit(child);
  };
  visit(payload);
  return found;
}

async function getComparisonSeries(cli, session, keyword) {
  const networkText = await runCli(cli, session, ['network', '--since', '3m']);
  let network;
  try {
    network = JSON.parse(networkText);
  } catch {
    throw new Error('opencli network 未返回有效 JSON。');
  }

  const candidates = (network.entries || [])
    .filter(entry => entry.url?.includes('batchexecute') && entry.status === 200 && entry.size > 0)
    .reverse();
  for (const entry of candidates) {
    const detailText = await runCli(cli, session, ['network', '--detail', entry.key]);
    let detail;
    try { detail = JSON.parse(detailText); } catch { continue; }
    if (typeof detail.body !== 'string') continue;
    const payload = parseBatchBody(detail.body);
    if (!payload) continue;
    const series = findSeries(payload, [baselineKeyword, keyword]);
    if (series.has(baselineKeyword) && series.has(keyword)) return series;
  }

  throw new Error('未能从 Google Trends 响应中提取 gpts 和目标关键词的时间序列；可能是页面结构或接口已变化。');
}

function buildRecord(keyword, series) {
  const baseline = new Map(series.get(baselineKeyword).map(point => [point.timestamp, point.index]));
  const keywordPoints = series.get(keyword.toLocaleLowerCase());
  const points = keywordPoints
    .filter(point => baseline.has(point.timestamp))
    .map(point => {
      const baselineIndex = baseline.get(point.timestamp);
      const flow = baselineIndex === 0 ? null : (point.index / baselineIndex) * 5000;
      return {
        date: new Date(point.timestamp * 1000).toISOString().slice(0, 10),
        keywordIndex: point.index,
        gptsIndex: baselineIndex,
        flow: flow === null ? null : Number(flow.toFixed(2)),
      };
    });

  if (!points.length) throw new Error('Google Trends 返回的两个关键词没有可对齐的时间点。');
  const validFlows = points.map(point => point.flow).filter(Number.isFinite);
  const averageFlow = validFlows.length
    ? Number((validFlows.reduce((sum, value) => sum + value, 0) / validFlows.length).toFixed(2))
    : null;

  return {
    keyword,
    baselineKeyword,
    region: 'Worldwide',
    period: '过去 1 年（Google Trends 页面默认范围）',
    formula: 'flow = keywordIndex / gptsIndex * 5000',
    sampledAt: new Date().toISOString(),
    averageFlow,
    points,
  };
}

async function main() {
  const options = parseOptions();
  if (!options) return;

  const cli = resolveCli(options.opencli);
  const session = `chooseProduct-trends-${process.pid}`;
  const browser = makeBrowser(cli, 45000, session);

  await browser.open(trendsUrl);
  await waitFor(browser, async () => {
    const result = await evaluate(browser, `(() => Boolean(document.querySelector('input[aria-label="gpts"]') || document.querySelector('button[aria-label="添加搜索字词"]')))()`);
    return result === true;
  }, 'Google Trends 页面未就绪，请确认网络及 Google 账号状态。');

  const baselineSelected = await evaluate(browser, inputTermExpression(baselineKeyword));
  if (baselineSelected !== true) {
    await selectTerm(browser, baselineKeyword);
  }

  await selectTerm(browser, options.keyword);
  await delay(1800);

  const series = await getComparisonSeries(cli, session, options.keyword);
  const record = buildRecord(options.keyword, series);

  await mkdir(path.dirname(options.output), { recursive: true });
  await appendFile(options.output, `${JSON.stringify(record)}\n`, 'utf8');
  console.log(JSON.stringify({ ...record, savedTo: options.output }, null, 2));
}

main().catch(error => {
  console.error(`采集失败：${error.message}`);
  process.exitCode = 1;
});
