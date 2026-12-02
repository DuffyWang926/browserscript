import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Parser from 'rss-parser';
import Turndown from 'turndown';
import { load } from 'cheerio';
import { positive } from '../utils/scrape.js';

const DEFAULT_OUTPUT = 'E:/myWorkplace/workplace/auto/officeAccount/ai/example/shuZiShengMing';
const markdown = new Turndown({ headingStyle: 'atx', bulletListMarker: '-' });
markdown.remove(['img', 'picture', 'svg', 'script', 'style', 'iframe', 'video', 'audio']);

export function bodyMarkdown(html) {
  if (typeof html !== 'string' || !html.trim()) throw new Error('订阅源没有全文，请启用 fulltext 模式。');
  const $ = load(html);
  const article = $('#js_content, .rich_media_content').first();
  const body = article.length ? article : $('body');
  body.find('img,picture,svg,script,style,iframe,video,audio').remove();
  const text = body.text().trim();
  if (!text || /^(获取全文失败，请重试[~～]?|获取全文失败|请重试)$/.test(text) ||
      /环境异常.*完成验证|完成验证后即可继续访问|该内容已被发布者删除|此内容因违规无法查看/.test(text)) {
    throw new Error('全文为空、获取失败或返回验证页面，拒绝保存。');
  }
  const result = markdown.turndown(body.html() || '').trim();
  if (!result) throw new Error('全文转换后为空。');
  return result;
}

async function request(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120000), headers: { Accept: 'application/json,application/rss+xml,application/atom+xml' } });
  if (!response.ok) throw new Error(`WeWe RSS 请求失败：HTTP ${response.status}`);
  return response.text();
}

export async function parseFeed(raw) {
  if (raw.trimStart().startsWith('{')) {
    const feed = JSON.parse(raw);
    if (!Array.isArray(feed.items)) throw new Error('不是 JSON Feed：缺少 items。');
    return { title: feed.title, items: feed.items.map(item => ({
      id: item.id, title: item.title, link: item.url,
      date: item.date_published, html: item.content_html,
    })) };
  }
  const feed = await new Parser().parseString(raw);
  return { title: feed.title, items: feed.items.map(item => ({
    id: item.guid || item.id || item.link, title: item.title, link: item.link,
    date: item.isoDate || item.pubDate,
    html: item['content:encoded'] || item.content,
  })) };
}

function safeName(value) {
  const result = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 140);
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(result) ? `_${result}` : result;
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    'base-url': { type: 'string', default: 'http://127.0.0.1:4000' },
    account: { type: 'string', default: '数字生命卡兹克' },
    'feed-url': { type: 'string' }, 'feed-file': { type: 'string' },
    output: { type: 'string', default: DEFAULT_OUTPUT },
    limit: { type: 'string', default: '3' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('用法：node getArticles.js [--base-url http://127.0.0.1:4000] [--account 数字生命卡兹克] [--limit 3] [--output 目录]\n也可指定 --feed-url 单个公众号RSS/Atom/JSON订阅地址，或 --feed-file 已保存的全文订阅文件。\n仅消费 WeWe RSS；不登录微信读书、不直接抓公众号网页。保留已有同名文件，不保存图片。');
    return;
  }
  const limit = positive(values.limit, 'limit', 100);
  if (values['feed-file'] && values['feed-url']) throw new Error('--feed-file 与 --feed-url 不能同时使用。');
  let raw;
  if (values['feed-file']) raw = await readFile(path.resolve(values['feed-file']), 'utf8');
  else {
    let url;
    if (values['feed-url']) {
      url = new URL(values['feed-url']);
      if (!/\/feeds\/(?!all\.)([^/]+)\.(rss|atom|json)$/.test(url.pathname)) throw new Error('请提供 WeWe RSS 单个公众号订阅地址 /feeds/<id>.rss|atom|json。');
    } else {
      const base = new URL(values['base-url']);
      if (!['http:', 'https:'].includes(base.protocol)) throw new Error('base-url 必须为 HTTP(S) 地址。');
      const feeds = JSON.parse(await request(new URL('/feeds', base)));
      if (!Array.isArray(feeds)) throw new Error('WeWe RSS /feeds 未返回订阅列表。');
      const matches = feeds.filter(feed => feed.name === values.account);
      if (matches.length !== 1) throw new Error(`未找到唯一的公众号「${values.account}」，请先在 WeWe RSS 后台添加订阅。`);
      url = new URL(`/feeds/${encodeURIComponent(matches[0].id)}.json`, base);
      const sync = Number(matches[0].syncTime);
      if (sync > 0) console.log(`WeWe RSS 最后同步：${new Date(sync * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('feed-url 必须为 HTTP(S) 地址。');
    url.searchParams.set('mode', 'fulltext');
    url.searchParams.set('limit', String(limit));
    // update=true 在上游是异步更新，不能保证本次响应已经包含新文章。
    // 因此读取后台已同步的数据，不宣称它一定是公众号实时最新数据。
    url.searchParams.delete('update');
    raw = await request(url);
  }
  const feed = await parseFeed(raw);
  if (feed.title !== values.account) throw new Error(`订阅源账号不匹配：预期「${values.account}」，实际「${feed.title}」。`);
  const seen = new Set();
  const items = feed.items.filter(item => {
    const key = item.id || item.link;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const item of items) {
    if (!item.title || !item.date || !Number.isFinite(Date.parse(item.date))) throw new Error('订阅条目缺少标题或有效发布时间。');
    const url = new URL(item.link);
    if (url.hostname !== 'mp.weixin.qq.com' || !['https:', 'http:'].includes(url.protocol)) throw new Error('订阅条目的原文链接不是微信公众号地址。');
  }
  items.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  if (items.length < limit) throw new Error(`订阅源只有 ${items.length} 篇，少于要求的 ${limit} 篇，请先完成同步。`);
  // 转换全部成功才开始落盘，失败全文不会被当成文章保存。
  const articles = items.slice(0, limit).map(item => ({ ...item, body: bodyMarkdown(item.html) }));
  const output = path.resolve(values.output);
  await mkdir(output, { recursive: true });
  let saved = 0;
  let skipped = 0;
  for (const item of articles) {
    const file = path.join(output, `${safeName(item.title)}.md`);
    const date = new Date(item.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    const content = `# ${item.title}\n\n公众号：${feed.title}\n发布时间：${date}（北京时间）\n原文：${item.link}\n\n---\n\n${item.body}\n`;
    try { await writeFile(file, content, { encoding: 'utf8', flag: 'wx' }); saved++; console.log(`已保存：${file}`); }
    catch (error) { if (error.code !== 'EEXIST') throw error; skipped++; console.log(`已有同名文件，保留：${file}`); }
  }
  console.log(`完成：新增 ${saved} 篇，已有同名文件 ${skipped} 篇。数据范围：WeWe RSS 已同步的最新 ${limit} 篇。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`失败：${error.message}`); process.exitCode = 1; });
}
