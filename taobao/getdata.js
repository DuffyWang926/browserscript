import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { makeBrowser, resolveCli, positive, delay } from '../utils/scrape.js';
import { upsertProductWithDailyQuantity } from '../server/src/services/getRedNote/handleNote.js';
import { pool } from '../server/src/db.js';

const SEARCH_URL = 'https://s.taobao.com/search';
const DEFAULT_TIMEOUT = 30000;
const MAX_LIMIT = 100;
const MAX_PAGES = 10;

function printHelp() {
  console.log(`用法:
  node taobao/getdata.js --query "关键词" [--limit 20] [--sort sales|default]

示例:
  node taobao/getdata.js --query "耳机" --sort sales --limit 20
  node taobao/getdata.js --query "收纳盒" --min-sales 1000 --pages 2

参数:
  --query <词>            必填，淘宝商品搜索关键词
  --limit <数量>          返回商品数，默认 20，范围 1-${MAX_LIMIT}
  --sort <方式>           sales（销量优先，默认）/ default（综合排序）
  --min-sales <数量>      按页面显示的付款人数下限筛选
  --pages <数量>          搜索页数，默认 1，范围 1-${MAX_PAGES}
  --timeout <毫秒>        每次页面加载等待上限，默认 ${DEFAULT_TIMEOUT}
  --opencli <路径>        OpenCLI JS 或 EXE 入口
  --session <名字>        浏览器会话名
  --keep-session          抓取结束后保留浏览器会话
  -h, --help              显示帮助

抓取结果会通过 handleNote.js 保存到数据库，只在终端输出插入、更新、跳过和失败数量。
销量按页面“X人付款”文案解析为数值，写入每日数量记录的 quantity 字段。`);
}

function parseCount(text) {
  const match = String(text || '').replaceAll(',', '').match(/([\d.]+)\s*([万千kK]?)\s*\+?\s*人付款/);
  if (!match) return null;
  const multiplier = { '万': 10000, '千': 1000, k: 1000, K: 1000 }[match[2]] || 1;
  const value = Math.round(Number(match[1]) * multiplier);
  return Number.isSafeInteger(value) ? value : null;
}

function buildSearchUrl(query, page, sort) {
  const url = new URL(SEARCH_URL);
  url.searchParams.set('q', query);
  url.searchParams.set('page', String(page));
  url.searchParams.set('tab', 'all');
  if (sort === 'sales') url.searchParams.set('sort', 'sale-desc');
  return url.href;
}

function canonicalProductUrl(itemId) {
  return `https://item.taobao.com/item.htm?id=${encodeURIComponent(itemId)}`;
}

const EXTRACT_JS = String.raw`JSON.stringify((() => {
  const cards = [...document.querySelectorAll('a[id^="item_id_"]')];
  return cards.map((card) => {
    const lines = (card.innerText || '').split(/\n+/).map(value => value.trim()).filter(Boolean);
    const saleLine = lines.find(line => /[\d,.]+\s*[万千kK]?\s*\+?\s*人付款/.test(line)) || '';
    const title = lines.find(line => line !== saleLine && !/^(?:¥|￥|\d+(?:\.\d+)?)$/.test(line)) || '';
    const id = (card.id || '').replace(/^item_id_/, '');
    return { title, salesText: saleLine, productUrl: card.href || '', itemId: id };
  }).filter(row => row.title && row.itemId && row.productUrl);
})())`;

function parseRows(raw, page) {
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error(`第 ${page} 页的淘宝页面数据不是有效 JSON；页面可能发生变化`);
  }
  if (!Array.isArray(rows)) throw new Error(`第 ${page} 页未识别到商品列表`);
  return rows.map(row => {
    const salesEstimate = parseCount(row.salesText);
    return {
      title: String(row.title || '').trim(),
      salesText: String(row.salesText || '').trim() || null,
      salesEstimate,
      productUrl: String(row.productUrl || ''),
      itemId: String(row.itemId || ''),
      page,
    };
  }).filter(row => row.title && row.itemId && row.productUrl);
}

function parseOptions(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: 'boolean', short: 'h' },
      query: { type: 'string' },
      limit: { type: 'string', default: '20' },
      sort: { type: 'string', default: 'sales' },
      'min-sales': { type: 'string' },
      pages: { type: 'string', default: '1' },
      timeout: { type: 'string', default: String(DEFAULT_TIMEOUT) },
      opencli: { type: 'string' },
      session: { type: 'string' },
      'keep-session': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });
  if (values.help) return { help: true };
  const query = String(values.query || '').trim();
  if (!query) throw new Error('缺少必填参数 --query');
  const limit = positive(values.limit, 'limit', MAX_LIMIT);
  const pages = positive(values.pages, 'pages', MAX_PAGES);
  const timeout = positive(values.timeout, 'timeout', 300000);
  const sort = String(values.sort || '').toLowerCase();
  if (!['sales', 'default'].includes(sort)) throw new Error('--sort 必须是 sales 或 default');
  let minSales;
  if (values['min-sales'] !== undefined) {
    minSales = Number(values['min-sales']);
    if (!Number.isSafeInteger(minSales) || minSales < 0) throw new Error('--min-sales 必须是非负整数');
  }
  return {
    query, limit, pages, timeout, sort, minSales,
    opencli: values.opencli,
    session: values.session ? String(values.session) : `taobao-search-${process.pid}`,
    keepSession: Boolean(values['keep-session']),
  };
}

export async function getData({ query, limit = 20, pages = 1, timeout = DEFAULT_TIMEOUT,
  sort = 'sales', minSales, opencli, session, keepSession = false, browser: suppliedBrowser } = {}) {
  query = String(query || '').trim();
  if (!query) throw new Error('query 不能为空');
  limit = positive(limit, 'limit', MAX_LIMIT);
  pages = positive(pages, 'pages', MAX_PAGES);
  timeout = positive(timeout, 'timeout', 300000);
  if (!['sales', 'default'].includes(sort)) throw new Error('sort 必须是 sales 或 default');
  if (minSales !== undefined && (!Number.isSafeInteger(Number(minSales)) || Number(minSales) < 0))
    throw new Error('minSales 必须是非负整数');

  const browser = suppliedBrowser || makeBrowser(resolveCli(opencli), timeout, session);
  const all = new Map();
  try {
    for (let page = 1; page <= pages; page += 1) {
      const url = buildSearchUrl(query, page, sort);
      await browser.open(url);
      const deadline = Date.now() + timeout;
      let rows = [];
      while (Date.now() < deadline) {
        const raw = await browser.eval(EXTRACT_JS);
        rows = parseRows(raw, page);
        if (rows.length) break;
        const state = await browser.state();
        if (/登录|验证码|安全验证|访问频繁|安全校验/.test(state)) {
          throw new Error('淘宝要求登录或安全验证，请在浏览器中完成验证后重试');
        }
        await delay(400);
      }
      if (!rows.length) {
        if (page === 1) throw new Error('等待淘宝商品列表超时，页面可能要求登录/验证或结构已变化');
        break;
      }
      for (const row of rows) all.set(row.itemId, row);
    }
  } finally {
    if (!suppliedBrowser && !keepSession) {
      await browser.close().catch(error => console.error(`关闭浏览器会话失败：${error.message}`));
    }
  }

  let products = [...all.values()];
  if (minSales !== undefined) products = products.filter(item => item.salesEstimate !== null && item.salesEstimate >= Number(minSales));
  if (sort === 'sales') products.sort((a, b) => (b.salesEstimate ?? -1) - (a.salesEstimate ?? -1));
  products = products.slice(0, limit);

  const storage = { insertedCount: 0, updatedCount: 0, skippedCount: 0, failedCount: 0, failures: [] };
  for (const product of products) {
    if (product.salesEstimate === null) {
      storage.skippedCount += 1;
      continue;
    }
    try {
      const saved = await upsertProductWithDailyQuantity({
        sourcePlatform: '淘宝',
        productName: product.title,
        productUrl: canonicalProductUrl(product.itemId),
        quantity: product.salesEstimate,
      });
      if (saved.action === 'inserted') storage.insertedCount += 1;
      else storage.updatedCount += 1;
    } catch (error) {
      storage.failedCount += 1;
      storage.failures.push({ itemId: product.itemId, message: error.message });
    }
  }

  return {
    fetchedAt: new Date().toISOString(),
    query,
    source: buildSearchUrl(query, 1, sort),
    sort: sort === 'sales' ? 'sales:desc' : 'default',
    fetchedCount: products.length,
    savedCount: storage.insertedCount + storage.updatedCount,
    ...storage,
  };
}

async function main() {
  try {
    const options = parseOptions();
    if (options.help) return printHelp();
    const result = await getData(options);
    console.log(JSON.stringify(result, null, 2));
    if (result.failedCount > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
