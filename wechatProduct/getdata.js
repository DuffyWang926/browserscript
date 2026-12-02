import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { makeBrowser, resolveCli, positive, delay } from '../utils/scrape.js';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_URL = 'https://store.weixin.qq.com/talent/pool/home';
const DEFAULT_TIMEOUT = 30000;
const MAX_LIMIT = 500;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function printHelp() {
  console.log(`用法:
  node wechatProduct/getdata.js [选项]

默认条件：图书教培、热销优先、月销量1千以上，不限制价格。

参数:
  --category <类目>       类目，默认“图书教培”
  --sort <方式>           sales（热销优先，默认）/ recommend（按推荐顺序）/
                          commission（高佣金优先）/ price-asc / price-desc
  --min-sales <数量>      月销量档位：1000/5000/10000/50000，默认1000；0表示不筛选
  --min-price <价格>      最低价格；默认不设置
  --max-price <价格>      最高价格；默认不设置
  --limit <数量>          最多提取商品数，默认100，范围1-${MAX_LIMIT}
  --url <地址>            商品池页面，默认${DEFAULT_URL}
  --timeout <毫秒>        页面等待上限，默认${DEFAULT_TIMEOUT}
  --opencli <路径>        OpenCLI JS 或 EXE 入口
  --session <名字>        浏览器会话名
  --keep-session          抓取结束后保留浏览器会话
  --out <路径>            JSON 输出路径，默认 wechatProduct/data.json
  -h, --help              显示帮助`);
}

function parseMoney(value, name) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} 必须是非负数字`);
  return number;
}

function parseOptions(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: 'boolean', short: 'h' },
      category: { type: 'string', default: '图书教培' },
      sort: { type: 'string', default: 'sales' },
      'min-sales': { type: 'string', default: '1000' },
      'min-price': { type: 'string' },
      'max-price': { type: 'string' },
      limit: { type: 'string', default: '100' },
      url: { type: 'string', default: DEFAULT_URL },
      timeout: { type: 'string', default: String(DEFAULT_TIMEOUT) },
      opencli: { type: 'string' },
      session: { type: 'string' },
      'keep-session': { type: 'boolean', default: false },
      out: { type: 'string', default: path.join(SCRIPT_DIR, 'data.json') },
    },
    allowPositionals: false,
  });
  if (values.help) return { help: true };
  const sort = String(values.sort).toLowerCase();
  const sorts = { sales: '热销优先', recommend: '按推荐顺序', commission: '高佣金优先', 'price-asc': '价格由低到高', 'price-desc': '价格由高到低' };
  if (!Object.hasOwn(sorts, sort)) throw new Error('--sort 必须是 sales、recommend、commission、price-asc 或 price-desc');
  const minSales = Number(values['min-sales']);
  if (!Number.isSafeInteger(minSales) || minSales < 0) throw new Error('--min-sales 必须是非负整数');
  if (![0, 1000, 5000, 10000, 50000].includes(minSales)) throw new Error('--min-sales 仅支持页面档位：0、1000、5000、10000、50000');
  const minPrice = parseMoney(values['min-price'], '--min-price');
  const maxPrice = parseMoney(values['max-price'], '--max-price');
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) throw new Error('--min-price 不能大于 --max-price');
  return {
    category: String(values.category).trim(), sort, sortLabel: sorts[sort], minSales,
    minPrice, maxPrice, limit: positive(values.limit, 'limit', MAX_LIMIT),
    timeout: positive(values.timeout, 'timeout', 300000), url: String(values.url),
    opencli: values.opencli, session: values.session,
    keepSession: Boolean(values['keep-session']), out: String(values.out),
  };
}

const PAGE_SNAPSHOT = String.raw`JSON.stringify((() => {
  const root = document.querySelector('micro-app')?.shadowRoot;
  const page = root?.querySelector('micro-app-body');
  if (!page) return {error: '商品列表 Shadow DOM 尚未加载'};
  const cards = [...page.querySelectorAll('.item-container')].map(card => {
    const text = selector => card.querySelector(selector)?.textContent?.trim() || '';
    const money = value => { const n = Number(String(value).replace(/[^\d.]/g, '')); return Number.isFinite(n) ? n : null; };
    const saleText = text('.sales');
    const m = saleText.match(/月销\s*([\d,.]+)\s*([万千kK]?)\s*(\+?)/);
    const multiplier = {万: 10000, 千: 1000, k: 1000, K: 1000}[m?.[2]] || 1;
    const sales = m ? Math.round(Number(m[1].replaceAll(',', '')) * multiplier) : null;
    return {
      title: text('.item-name'),
      salesText: saleText,
      sales,
      shop: text('.shop-name'),
      rating: money(text('.shop-rank')),
      commission: text('.rate-wrap'),
      image: card.querySelector('.item-image')?.src || '',
      price: money(card.querySelector('.sell .money')?.textContent || ''),
    };
  }).filter(item => item.title);
  const activeCategory = [...page.querySelectorAll('.tag.actived')].map(el => el.textContent.trim())[0] || '';
  const sort = [...page.querySelectorAll('span[title]')].find(el => ['热销优先','按推荐顺序','高佣金优先','价格由低到高','价格由高到低'].includes(el.title))?.title || '';
  const inputs = [...page.querySelectorAll('input[placeholder^="¥"]')].map(el => el.value);
  const checkedSales = [...page.querySelectorAll('li.checked')].map(el => el.textContent.trim()).find(text => /\d+[千kK万]?以上/.test(text)) || '';
  const scrollers=[...root.querySelectorAll('*')].filter(el=>el.scrollHeight>el.clientHeight+80).map(el=>({el,range:el.scrollHeight-el.clientHeight})).sort((a,b)=>b.range-a.range);
  return {url: location.href, activeCategory, sort, inputs, checkedSales, cards, scrollRange:scrollers[0]?.range||0};
})())`;

function parseSnapshot(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error('opencli eval 未返回纯 JSON，无法解析商品列表'); }
  for (const result of [value, value?.result, value?.data, value?.value]) {
    if (result && Object.hasOwn(result, 'activeCategory') && Array.isArray(result.cards)) return result;
    if (result?.error) throw new Error(result.error);
  }
  throw new Error('opencli 页面数据格式异常，缺少商品列表');
}

function clickInAppExpression(expression) {
  return `(() => { const page=document.querySelector('micro-app')?.shadowRoot?.querySelector('micro-app-body'); if(!page) return {ok:false,error:'商品池页面未加载'}; ${expression} })()`;
}

async function waitForCards(browser, timeout) {
  const deadline = Date.now() + timeout;
  let snapshot;
  while (Date.now() < deadline) {
    snapshot = parseSnapshot(await browser.eval(PAGE_SNAPSHOT));
    if (snapshot.cards.length) return snapshot;
    const state = await browser.state();
    if (/登录|验证码|安全验证|访问频繁/.test(state)) throw new Error('微信小店要求登录或安全验证，请在打开的浏览器中完成后重试');
    await delay(400);
  }
  throw new Error(`等待商品卡片超时（${snapshot?.activeCategory || '页面类目未就绪'}），页面可能未加载完成或结构已变化`);
}

async function readAllLoaded(browser, options) {
  const products = new Map();
  let previousCount = -1;
  let unchanged = 0;
  const maxRounds = 40;
  for (let round = 0; round < maxRounds; round += 1) {
    const snapshot = await waitForCards(browser, options.timeout);
    for (const card of snapshot.cards) products.set(card.title, card);
    if (products.size >= options.limit || snapshot.scrollRange <= 0) break;
    if (products.size === previousCount) unchanged += 1;
    else unchanged = 0;
    if (unchanged >= 3) break;
    previousCount = products.size;
    await browser.eval(`(() => { const root=document.querySelector('micro-app')?.shadowRoot; const b=root?.querySelector('micro-app-body'); const el=[...root.querySelectorAll('*')].filter(node=>node.scrollHeight>node.clientHeight+80).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0]; if(el) { el.scrollTop=el.scrollHeight; el.dispatchEvent(new Event('scroll',{bubbles:true})); } if(b) { b.scrollTop=b.scrollHeight; b.dispatchEvent(new Event('scroll',{bubbles:true})); } window.scrollTo(0,document.documentElement.scrollHeight); window.dispatchEvent(new Event('scroll')); return true; })()`);
    await delay(800);
  }
  return [...products.values()];
}

async function selectCategory(browser, category) {
  let snapshot = parseSnapshot(await browser.eval(PAGE_SNAPSHOT));
  if (snapshot.activeCategory === category) return;
  const categoryJson = JSON.stringify(category);
  let result = JSON.parse(await browser.eval(clickInAppExpression(`const item=[...page.querySelectorAll('.tag')].find(el=>el.textContent.trim()===${categoryJson}); if(!item) { const more=[...page.querySelectorAll('.tag')].find(el=>el.textContent.trim()==='更多'); more?.click(); return {ok:false,openedMore:!!more}; } item.click(); return {ok:true};`)));
  if (!result.ok && result.openedMore) {
    await delay(200);
    result = JSON.parse(await browser.eval(clickInAppExpression(`const item=[...page.querySelectorAll('.tag')].find(el=>el.textContent.trim()===${categoryJson}); if(!item) return {ok:false}; item.click(); return {ok:true};`)));
  }
  if (!result.ok) throw new Error(`找不到类目“${category}”，请检查 --category`);
  await delay(600);
}

async function applyFilters(browser, options) {
  const result = JSON.parse(await browser.eval(clickInAppExpression(`
    const sortText=${JSON.stringify(options.sortLabel)};
    const sort=[...page.querySelectorAll('li span')].find(el=>el.textContent.trim()===sortText);
    if(!sort && [...page.querySelectorAll('span[title]')].some(el=>el.title===sortText)===false) return {ok:false,error:'找不到排序选项 '+sortText};
    if(sort) sort.click();
    const salesText=${JSON.stringify(({1000:'1千以上',5000:'5千以上',10000:'1万以上',50000:'5万以上'})[options.minSales] || '')};
    const sales=[...page.querySelectorAll('li span')].find(el=>el.textContent.trim()===salesText);
    const checked=[...page.querySelectorAll('li.checked')].some(el=>el.textContent.trim().includes(salesText));
    if(salesText && sales && !checked) sales.click();
    const priceInputs=[...page.querySelectorAll('input[placeholder^="¥"]')];
    const set=(input,value)=>{ if(!input)return; const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; setter.call(input,value); input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('change',{bubbles:true})); input.dispatchEvent(new KeyboardEvent('keyup',{bubbles:true,key:'Enter'})); };
    if(${options.minPrice !== undefined}) set(priceInputs[0],String(${JSON.stringify(options.minPrice ?? '')}));
    if(${options.maxPrice !== undefined}) set(priceInputs[1],String(${JSON.stringify(options.maxPrice ?? '')}));
    return {ok:true,hasSalesOption:!!sales || !salesText};
  `)));
  if (!result.ok) throw new Error(result.error);
  if (options.minSales && !result.hasSalesOption) throw new Error(`页面没有月销量“${options.minSales}以上”选项`);
  await delay(500);
}

export async function getData(options = {}) {
  const normalized = { ...parseOptions([]), ...options };
  const browser = makeBrowser(resolveCli(normalized.opencli), normalized.timeout,
    normalized.session || `wechat-product-${process.pid}-${Date.now()}`);
  try {
    await browser.open(normalized.url);
    await waitForCards(browser, normalized.timeout);
    await selectCategory(browser, normalized.category);
    await applyFilters(browser, normalized);
    await delay(400);
    const snapshot = await waitForCards(browser, normalized.timeout);
    if (!snapshot || snapshot.activeCategory !== normalized.category || snapshot.sort !== normalized.sortLabel) {
      throw new Error('筛选条件未生效，请检查当前页面状态后重试');
    }
    let allProducts = await readAllLoaded(browser, normalized);
    allProducts = allProducts.filter(item => (normalized.minSales === 0 || item.sales === null || item.sales >= normalized.minSales)
      && (normalized.minPrice === undefined || (item.price !== null && item.price >= normalized.minPrice))
      && (normalized.maxPrice === undefined || (item.price !== null && item.price <= normalized.maxPrice)));
    const products = allProducts.slice(0, normalized.limit);
    return {
      fetchedAt: new Date().toISOString(), source: snapshot.url,
      filters: { category: normalized.category, sort: normalized.sortLabel, minSales: normalized.minSales || null, minPrice: normalized.minPrice ?? null, maxPrice: normalized.maxPrice ?? null },
      fetchedCount: products.length, products,
    };
  } finally {
    if (!normalized.keepSession) await browser.close().catch(error => console.error(`关闭浏览器会话失败：${error.message}`));
  }
}

async function main() {
  try {
    const options = parseOptions();
    if (options.help) return printHelp();
    const result = await getData(options);
    const output = path.resolve(options.out);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(result, null, 2) + '\n', 'utf8');
    console.error(`已保存：${output}`);
    console.log(JSON.stringify({ ...result, products: result.products.map(({ title, sales, price, shop }) => ({ title, sales, price, shop })) }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
