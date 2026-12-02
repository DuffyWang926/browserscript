import { parseArgs } from 'node:util';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBrowser, resolveCli, delay } from '../utils/scrape.js';
import { pool } from '../server/src/db.js';
import {
  createGoogleKeyword,
  createGoogleKeywordTable,
} from '../server/src/services/get-Google-keyword/handle-keyword.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const dropdownOutput = path.join(scriptDir, 'data', 'google-dropdowns.jsonl');

function printHelp() {
  console.log(`用法:
  node getGoogleResults.js --keyword <关键词> [--dropdown] [--opencli <路径>]
  node getGoogleResults.js --alphabet-suggestions [--opencli <路径>]

--dropdown 采集单个关键词的 Google 下拉词，并追加保存到 data/google-dropdowns.jsonl
--session 指定可跨脚本调用复用的 OpenCLI 会话
--reuse-page 复用会话当前已打开的 Google 搜索页
--alphabet-suggestions 依次搜索 ai a 到 ai z，将 Google 返回的下拉词写入 MySQL 的 google-keyword 表；本模式只采集提示词，Google 结果数、流量和难度字段留空`);
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      keyword: { type: 'string', short: 'k' },
      dropdown: { type: 'boolean' },
      'alphabet-suggestions': { type: 'boolean' },
      opencli: { type: 'string' },
      session: { type: 'string' },
      'reuse-page': { type: 'boolean' },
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
  if (values['alphabet-suggestions']) {
    if (keyword || values.dropdown) throw new Error('--alphabet-suggestions 不能与 --keyword 或 --dropdown 同时使用。');
    return { alphabetSuggestions: true, opencli: values.opencli, session: values.session };
  }
  if (!keyword) throw new Error('必须通过 --keyword 提供关键词，或使用 --alphabet-suggestions。');
  if (values['reuse-page'] && !values.dropdown) throw new Error('--reuse-page 仅适用于 --dropdown。');
  return {
    keyword,
    dropdown: values.dropdown,
    opencli: values.opencli,
    session: values.session,
    reusePage: values['reuse-page'],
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

async function getVisibleDropdownSuggestions(browser) {
  return evaluate(browser, `(() => [...document.querySelectorAll('#Alh6id [role="option"]')]
    .filter(el => el.checkVisibility())
    .map(el => (el.getAttribute('aria-label') || el.innerText).trim())
    .filter(Boolean))()`);
}

async function getDropdownWords(browser, keyword) {
  await waitFor(
    browser,
    async () => evaluate(browser, `(() => Boolean(document.querySelector('textarea[name="q"]')))()`),
    'Google 搜索首页未就绪。'
  );
  const previousSuggestions = await getVisibleDropdownSuggestions(browser);
  const cleared = await evaluate(browser, `(() => {
    const input = document.querySelector('textarea[name="q"]');
    if (!input) return false;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (cleared !== true) throw new Error('无法清空 Google 搜索框。');
  await waitFor(
    browser,
    async () => evaluate(browser, `(() => document.querySelector('textarea[name="q"]')?.value === '')()`),
    'Google 搜索框未清空。'
  );
  const typed = await evaluate(browser, `(() => {
    const input = document.querySelector('textarea[name="q"]');
    if (!input) return false;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(input, ${JSON.stringify(keyword)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (typed !== true) throw new Error('无法向 Google 搜索框输入关键词。');
  await waitFor(
    browser,
    async () => {
      const suggestions = await getVisibleDropdownSuggestions(browser);
      return Array.isArray(suggestions) && suggestions.length > 0
        && JSON.stringify(suggestions) !== JSON.stringify(previousSuggestions);
    },
    `Google 未显示关键词“${keyword}”的下拉词。`
  );
  const suggestions = await getVisibleDropdownSuggestions(browser);
  return [...new Set(suggestions
    .filter(word => word.toLocaleLowerCase() !== keyword.toLocaleLowerCase()))];
}

async function collectAlphabetSuggestions(browser) {
  await createGoogleKeywordTable();
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  let inserted = 0;
  const summary = [];

  for (const letter of letters) {
    const seedKeyword = `ai ${letter}`;
    await browser.open('https://www.google.com/');
    const dropdownWords = await getDropdownWords(browser, seedKeyword);
    if (!dropdownWords.length) throw new Error(`Google 没有返回“${seedKeyword}”的下拉提示词；已保存 ${inserted} 条记录。`);

    const queryTime = new Date();
    for (const keyword of dropdownWords) {
      await createGoogleKeyword({ keyword, queryTime });
      inserted += 1;
    }
    summary.push({ seedKeyword, count: dropdownWords.length, keywords: dropdownWords });
    console.log(`已保存 ${seedKeyword}：${dropdownWords.length} 条`);
  }

  console.log(JSON.stringify({
    initializedTable: 'google-keyword',
    seedsProcessed: letters.length,
    recordsInserted: inserted,
    metricsDeferred: ['query_result', 'traffic', 'difficulty'],
    results: summary,
  }, null, 2));
}

async function main() {
  const options = parseOptions();
  if (!options) return;

  const session = options.session || `chooseProduct-google-${process.pid}`;
  const browser = makeBrowser(resolveCli(options.opencli), 45000, session);
  if (options.alphabetSuggestions) {
    await collectAlphabetSuggestions(browser);
    return;
  }

  let googleHomeReady = false;
  if (options.reusePage) {
    try {
      googleHomeReady = await evaluate(browser, `(() => location.hostname.endsWith('google.com')
        && Boolean(document.querySelector('textarea[name="q"]')) )()`);
    } catch {}
  }
  if (!googleHomeReady) await browser.open('https://www.google.com/');

  await waitFor(
    browser,
    async () => evaluate(browser, `(() => Boolean(document.querySelector('textarea[name="q"]')))()`),
    'Google 搜索首页未就绪。'
  );

  let dropdownWords;
  if (options.dropdown) {
    dropdownWords = await getDropdownWords(browser, options.keyword);

    await mkdir(path.dirname(dropdownOutput), { recursive: true });
    await appendFile(dropdownOutput, `${JSON.stringify({
      keyword: options.keyword,
      sampledAt: new Date().toISOString(),
      dropdownWords,
    })}\n`, 'utf8');
    console.log(JSON.stringify({ keyword: options.keyword, dropdownWords }, null, 2));
    return;
  } else {
    await browser.type('textarea[name="q"]', options.keyword);
  }

  await browser.click('input[name="btnK"]');

  await waitFor(
    browser,
    async () => evaluate(browser, `(() => location.pathname === '/search' && new URL(location.href).searchParams.get('q')?.trim() === ${JSON.stringify(options.keyword)})()`),
    'Google 搜索结果页未打开。'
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
      const value = await evaluate(browser, `(() => [...document.querySelectorAll('#result-stats')]
        .filter(el => el.innerText.trim())
        .map(el => el.innerText.trim()))()`);
      return Array.isArray(value) && value.some(text => /(?:About\s+)?[\d,]+\s+results?/i.test(text));
    },
    '点击 Tools 后未找到 Google 的可见结果数。'
  );
  await delay(700);

  const stats = await evaluate(browser, `(() => [...document.querySelectorAll('#result-stats')]
    .filter(el => el.innerText.trim())
    .map(el => ({ text: el.innerText.trim(), visible: el.checkVisibility() })))()`);
  const candidates = stats
    .map(stat => ({ ...stat, match: stat.text.match(/(?:About\s+)?([\d,]+)\s+results?/i) }))
    .filter(stat => stat.match);
  const visibleStats = candidates.filter(stat => stat.visible);
  const visibleNonzero = visibleStats.find(stat => Number(stat.match[1].replaceAll(',', '')) > 0);
  const hasOrganicResults = await evaluate(browser, `(() => [...document.querySelectorAll('#search a h3')].some(el => el.checkVisibility()))()`);
  const resultStat = visibleNonzero
    || (hasOrganicResults ? candidates.find(stat => Number(stat.match[1].replaceAll(',', '')) > 0) : null)
    || visibleStats[0]
    || candidates[0];
  const resultText = resultStat?.text;
  const match = resultText?.match(/(?:About\s+)?([\d,]+)\s+results?/i);
  if (!match) throw new Error('Google 结果页上的结果数格式无法识别。');

  console.log(JSON.stringify({
    keyword: options.keyword,
    resultCount: match[1],
    resultText,
    ...(options.dropdown ? { dropdownWords, dropdownSavedTo: dropdownOutput } : {}),
    url: await browser.eval('location.href'),
  }, null, 2));
}

main().catch(error => {
  console.error(`查询失败：${error.message}`);
  process.exitCode = 1;
}).finally(() => pool.end());
