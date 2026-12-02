import { parseArgs } from 'node:util';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBrowser, resolveCli, delay } from '../utils/scrape.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultOutput = path.join(scriptDir, 'data', 'traffic.jsonl');
const checkerUrl = 'https://ahrefs.com/traffic-checker/';

function printHelp() {
  console.log(`用法: node get_traffic.js --domain <域名或网址> [--output <文件>] [--opencli <路径>]

在 Ahrefs Website Traffic Checker 查询目标，并采集页面展示的预估自然流量、流量价值、热门国家、热门关键词和热门页面。
结果以 JSONL 追加保存，默认路径为 data/traffic.jsonl。`);
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      domain: { type: 'string', short: 'd' },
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

  const domain = values.domain?.trim();
  if (!domain) throw new Error('必须通过 --domain 提供域名或网址。');

  return {
    domain,
    output: path.resolve(values.output || defaultOutput),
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

async function waitFor(browser, check, message, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(500);
  }
  throw new Error(message);
}

function extractRows(lines, startLabel, endLabel, columns, headers) {
  const start = lines.indexOf(startLabel);
  if (start < 0) return [];
  const end = endLabel ? lines.indexOf(endLabel, start + 1) : lines.length;
  const section = lines.slice(start + 1, end < 0 ? lines.length : end);
  while (section.length && columns.includes(section[0])) section.shift();

  // The country label is displayed above the column headers in these tables.
  if (section.length && !columns.includes(section[0]) && !/^https?:\/\//i.test(section[0])) {
    section.shift();
  }

  while (section.length && headers.includes(section[0])) section.shift();
  const rows = [];
  for (let i = 0; i + columns.length - 1 < section.length; i += columns.length) {
    const values = section.slice(i, i + columns.length);
    if (values.length === columns.length) {
      rows.push(Object.fromEntries(columns.map((column, index) => [column, values[index]])));
    }
  }
  return rows;
}

function extractResult(pageData, requestedDomain) {
  const { title, text } = pageData;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  function valueAfter(label) {
    const index = lines.indexOf(label);
    return index >= 0 ? lines[index + 1] || null : null;
  }

  const countryEnd = lines.indexOf('Top keywords');
  const countryStart = lines.indexOf('Top countries');
  const countryLines = countryStart >= 0
    ? lines.slice(countryStart + 1, countryEnd >= 0 ? countryEnd : lines.length)
    : [];
  const topCountries = [];
  for (let i = 0; i + 1 < countryLines.length; i += 2) {
    topCountries.push({ country: countryLines[i], share: countryLines[i + 1] });
  }

  const keywordCountry = lines[lines.indexOf('Top keywords') + 1] || null;
  const pageCountry = lines[lines.indexOf('Top pages') + 1] || null;

  return {
    domain: requestedDomain,
    title,
    organicTrafficMonthly: valueAfter('Organic traffic'),
    trafficValue: valueAfter('Traffic value'),
    topCountries,
    keywordCountry,
    topKeywords: extractRows(lines, 'Top keywords', 'Top pages', ['keyword', 'position', 'volume'], ['Position', 'Volume']),
    pageCountry,
    topPages: extractRows(lines, 'Top pages', null, ['page', 'traffic', 'share'], ['Traffic']),
    source: checkerUrl,
    estimated: true,
    sampledAt: new Date().toISOString(),
  };
}

async function main() {
  const options = parseOptions();
  if (!options) return;

  const session = `chooseProduct-ahrefs-traffic-${process.pid}`;
  const browser = makeBrowser(resolveCli(options.opencli), 60000, session);
  await browser.open(checkerUrl);

  await waitFor(
    browser,
    async () => evaluate(browser, `(() => Boolean(document.querySelector('input[placeholder="Enter domain or URL"]') && document.querySelector('form button[type="submit"]')))()`),
    'Ahrefs 流量查询表单未就绪。'
  );

  const submitExpression = `(() => {
    const input = document.querySelector('input[placeholder="Enter domain or URL"]');
    const form = input?.closest('form');
    if (!input || !form) return { submitted: false, reason: 'form-not-found' };
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, ${JSON.stringify(options.domain)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    form.requestSubmit();
    return { submitted: true, value: input.value };
  })()`;
  const submitted = await evaluate(browser, submitExpression);
  if (submitted?.submitted !== true) throw new Error('无法向 Ahrefs 查询表单提交域名。');

  await waitFor(
    browser,
    async () => evaluate(browser, `(() => {
      const url = new URL(location.href);
      const hasQuery = url.searchParams.get('input') === ${JSON.stringify(options.domain)};
      const hasResult = [...document.querySelectorAll('h2')].some(el => el.innerText.trim().startsWith('Organic traffic of '));
      const message = document.body.innerText;
      const blocked = /unusual traffic|verify you are human|captcha|access denied/i.test(message);
      return hasQuery && (hasResult || blocked);
    })()`),
    'Ahrefs 未返回流量数据；可能需要验证、访问受限或页面结构已变化。'
  );

  const pageData = await evaluate(browser, `(() => {
    const heading = [...document.querySelectorAll('h2')]
      .find(el => el.innerText.trim().startsWith('Organic traffic of '));
    if (!heading) return null;
    let card = heading;
    for (let i = 0; i < 4 && card.parentElement; i++) card = card.parentElement;
    return { title: heading.innerText.trim(), text: card.innerText.trim() };
  })()`);
  if (!pageData?.text) throw new Error('Ahrefs 没有展示可读取的流量结果。');

  const record = extractResult(pageData, options.domain);
  await mkdir(path.dirname(options.output), { recursive: true });
  await appendFile(options.output, `${JSON.stringify(record)}\n`, 'utf8');
  console.log(JSON.stringify({ ...record, savedTo: options.output }, null, 2));
}

main().catch(error => {
  console.error(`采集失败：${error.message}`);
  process.exitCode = 1;
});
