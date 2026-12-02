import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { opencliPage } from '../utils/opencliPage.js';
import { pathToFileURL } from 'node:url';


import { saveJson } from '../utils/scrape.js';

export function count(raw) {
  const m = String(raw ?? '').replace(/[,，\s]/g, '').match(/^(\d+(?:\.\d+)?)(万|亿|[kKmM])?(\+)?$/);
  return { raw: raw || null, value: m ? Math.round(Number(m[1]) * ({ 万: 1e4, 亿: 1e8, k: 1e3, m: 1e6 }[m[2]?.toLowerCase()] || 1)) : null, approximate: m ? Boolean(m[2] || m[3]) : null };
}

function readCards() {
  const text = (root, selector) => root.querySelector(selector)?.textContent?.trim() || null;
  const visible = el => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const wall = [...document.querySelectorAll('.login-container, .login-modal, #captcha, .captcha-container')].some(visible);
  const cards = [...document.querySelectorAll('section.note-item')].filter(visible);
  return {
    url: location.href, wall,
    home: location.pathname === '/explore' || location.pathname === '/',
    rows: cards.flatMap(card => {
      const link = card.querySelector('a.cover[href]') || card.querySelector('a[href*="/explore/"]');
      if (!link) return [];
      return [{ note_url: link.href, note_id: link.href.match(/\/(?:explore|search_result)\/([a-f0-9]{24})/i)?.[1] || null,
        title: text(card, '.title'), author_name: text(card, '.author .name'),
        author_url: card.querySelector('a.author')?.href || null,
        cover_image_url: link.querySelector('img')?.currentSrc || link.querySelector('img')?.src || null,
        likes: text(card, '.like-wrapper .count'), content_type: card.querySelector('.play-icon, .video-icon') ? '视频' : null }];
    })
  };
}

async function main() {
  const { values: v } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, input: { type: 'string' }, output: { type: 'string' },
    'sample-size': { type: 'string' }, 'max-scrolls': { type: 'string' },
    'max-detail-pages': { type: 'string' }, 'include-details': { type: 'boolean' },
    'no-details': { type: 'boolean' }, profile: { type: 'string' }, 'target-id': { type: 'string' },
    session: { type: 'string' }, 'topic-filter': { type: 'string', multiple: true },
    'exclude-topics': { type: 'string', multiple: true }, 'account-context': { type: 'string' },
    goal: { type: 'string' }, 'time-window': { type: 'string' }
  } });
  if (v.help) return console.log(`用法: node home.js [--input config.json] [--sample-size 20] [--output home.json]
  --session xhs-home（复用 opencli 会话）
  --max-scrolls 5      --max-detail-pages 2       --no-details
  --topic-filter <词>  --exclude-topics <词>（可重复，匹配标记不删除样本）
  --account-context <定位> --goal <目标> --time-window <时间范围>
通过 opencli 使用已连接的 Chrome；不自动登录。输出缺失字段为 null。
默认补采最多2篇详情；不执行OCR。time_window仅透传，不作时间筛选。`);
  const input = v.input ? JSON.parse(await readFile(v.input, 'utf8')) : {};
  const opts = { profile: null, sample_size: 20, max_scrolls: 5, max_detail_pages: 2,
    include_details: true, topic_filter: [], exclude_topics: [], account_context: null, goal: '找选题', time_window: null, ...input };
  for (const [key, value] of Object.entries(v)) if (!['input', 'output', 'no-details'].includes(key)) opts[key.replaceAll('-', '_')] = value;
  if (v['no-details']) opts.include_details = false;
  for (const [key, min, max] of [['sample_size', 1, 100], ['max_scrolls', 0, 50], ['max_detail_pages', 0, 20]]) {
    opts[key] = Number(opts[key]);
    if (!Number.isInteger(opts[key]) || opts[key] < min || opts[key] > max) throw Error(`${key} 必须是 ${min}-${max} 的整数`);
  }
  for (const key of ['topic_filter', 'exclude_topics']) if (!Array.isArray(opts[key]) || opts[key].some(x => typeof x !== 'string')) throw Error(`${key} 必须是字符串数组`);
  if (typeof opts.include_details !== 'boolean') throw Error('include_details 必须为 boolean');
  const result = { status: 'failed', captured_at: new Date().toISOString(), input: opts,
    page_check: { target_id: null, page_url: null, page_type: 'unknown', login_state: 'unknown' },
    summary: { requested_count: opts.sample_size, collected_count: 0, detail_attempted_count: 0, detail_succeeded_count: 0, scroll_count: 0, stop_reason: null }, items: [], warnings: [] };
  let browser;
  try {
    if (opts.profile || opts.target_id) throw Error('请改用 --session 指定 opencli 会话，不再使用 OpenClaw profile/target_id');
    const sessionName = opts.session || 'xhs-home';
    const client = opencliPage(sessionName);
    browser = client.browser;
    const page = client.page;
    const URL = 'https://www.xiaohongshu.com/explore';
    await browser.open(URL);
    result.page_check.session = sessionName;
    await page.waitForSelector('section.note-item, .login-container, .login-modal, .captcha-container', { timeout: 15000 });
    const seen = new Set();
    for (let round = 0; round <= opts.max_scrolls; round++) {
      const state = await page.evaluate(readCards);
      Object.assign(result.page_check, { page_url: state.url, page_type: state.home ? 'home_feed' : 'other' });
      if (state.wall) { result.status = 'blocked'; throw Error('页面出现登录或验证窗口，请先在 OpenClaw 浏览器完成登录/验证'); }
      if (!state.home) throw Error('当前页面不是首页推荐流');
      for (const row of state.rows) {
        const key = row.note_id || row.note_url.split('?')[0];
        if (seen.has(key)) continue;
        seen.add(key);
        result.items.push({ sample_id: `sample_${String(result.items.length + 1).padStart(3, '0')}`, position: result.items.length + 1,
          ...row, likes: count(row.likes), comments: count(null), collects: count(null), cover_text: null, cover_text_source: null,
          excerpt: null, tags: null, publish_time_raw: null, detail: { status: 'not_attempted', body_text: null, comment_samples: null } });
        if (result.items.length >= opts.sample_size) break;
      }
      if (result.items.length >= opts.sample_size) { result.summary.stop_reason = 'sample_size_reached'; break; }
      if (round === opts.max_scrolls) { result.summary.stop_reason = 'max_scrolls_reached'; break; }
      await page.evaluate(() => window.scrollBy(0, Math.max(200, innerHeight * .8)));
      result.summary.scroll_count++;
      await page.waitForFunction(n => document.querySelectorAll('section.note-item').length > n, state.rows.length, { timeout: 2500 }).catch(() => {});
    }
    // Follow actual homepage cards; never construct a note URL or call a private API.
    for (const item of opts.include_details ? result.items.slice(0, opts.max_detail_pages) : []) {
      result.summary.detail_attempted_count++;
      try {
        const link = page.locator('section.note-item a.cover');
        const index = await link.evaluateAll((els, url) => els.findIndex(el => el.href === url), item.note_url);
        if (index < 0) throw Error('目标卡片已移出DOM');
        await link.nth(index).click({ timeout: 5000 });
        await page.waitForSelector('.note-detail-mask #detail-desc, .note-container #detail-desc', { timeout: 8000 });
        const d = await page.evaluate(() => {
          const root = document.querySelector('.note-detail-mask, .note-container');
          const t = s => root?.querySelector(s)?.textContent?.trim() || null;
          return { body_text: t('#detail-desc'), likes: t('.like-wrapper .count'), comments: t('.chat-wrapper .count'), collects: t('.collect-wrapper .count'), publish_time_raw: t('.date'), tags: [...(root?.querySelectorAll('#detail-desc .tag') || [])].map(el => el.textContent.trim()) };
        });
        Object.assign(item, { excerpt: d.body_text, publish_time_raw: d.publish_time_raw, tags: d.tags });
        for (const key of ['likes', 'comments', 'collects']) if (d[key] !== null) item[key] = count(d[key]);
        item.detail = { status: 'success', body_text: d.body_text, comment_samples: null };
        result.summary.detail_succeeded_count++;
      } catch (e) { item.detail.status = 'failed'; result.warnings.push({ code: 'DETAIL_FAILED', message: e.message, sample_id: item.sample_id }); }
      finally {
        const close = page.locator('.note-detail-mask .close-circle, .note-detail-mask .close, .close-circle').first();
        if (await close.isVisible().catch(() => false)) await close.click({ timeout: 3000 });
        else if (new globalThis.URL(await page.evaluate(() => location.href)).pathname !== '/explore') await page.goBack({ waitUntil: 'domcontentloaded' });
      }
    }
    result.status = result.items.length === opts.sample_size && !result.warnings.length ? 'success' : result.items.length ? 'partial' : 'failed';
  } catch (e) {
    if (result.status !== 'blocked') result.status = result.items.length ? 'partial' : 'failed';
    result.summary.stop_reason = 'error';
    result.warnings.push({ code: 'COLLECTION_ERROR', message: e.message });
    console.error(e.message);
  } finally { if (browser) await browser.close().catch(e => console.error(e.message)); }
  for (const item of result.items) {
    const haystack = `${item.title || ''} ${item.excerpt || ''}`.toLowerCase();
    item.topic_match = !opts.topic_filter.length || opts.topic_filter.some(t => haystack.includes(t.toLowerCase()));
    item.excluded_topic_match = opts.exclude_topics.some(t => haystack.includes(t.toLowerCase()));
    item.missing_fields = Object.keys(item).filter(k => item[k] === null || ['likes', 'comments', 'collects'].includes(k) && item[k].value === null);
  }
  result.summary.collected_count = result.items.length;
  if (opts.time_window) result.warnings.push({ code: 'TIME_WINDOW_NOT_APPLIED', message: 'time_window仅供后续分析，未执行时间过滤' });
  await saveJson(v.output || 'home.json', result, { overwrite: true });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'success') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
