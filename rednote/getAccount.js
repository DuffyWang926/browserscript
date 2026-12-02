import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { opencliPage } from '../utils/opencliPage.js';
import { saveJson } from '../utils/scrape.js';
import { count } from './home.js';

export function parseDate(raw) {
  if (!raw || /编辑/.test(raw)) return null;
  const m = raw.match(/(20\d{2})[-年/.](\d{1,2})[-月/.](\d{1,2})/);
  if (!m) return null;
  const value = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value) ? value : null;
}

async function main() {
  const { values: v } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, input: { type: 'string' }, output: { type: 'string' },
    'account-url': { type: 'string' }, session: { type: 'string' }, profile: { type: 'string' }, 'target-id': { type: 'string' },
    'sample-size': { type: 'string' }, 'include-comments': { type: 'boolean' }, 'comment-limit': { type: 'string' }
  } });
  if (v.help) return console.log(`node getAccount.js --account-url <账号主页链接> [--sample-size 1] [--output account.json]
支持 --input config.json，字段: account_url, session, sample_size, include_comments, comment_limit。
--session xhs-account --include-comments --comment-limit 5
sample_size 默认1，范围1-100。最多滚动20次；未知发布时间不推算、不假装确认最新。
通过 opencli 使用已连接的 Chrome，采集账号公开笔记；不执行登录、点赞或评论发送。`);
  const o = { profile: null, sample_size: 1, include_comments: false, comment_limit: 5,
    ...(v.input ? JSON.parse(await readFile(v.input, 'utf8')) : {}) };
  for (const [k, value] of Object.entries(v)) if (!['input', 'output'].includes(k)) o[k.replaceAll('-', '_')] = value;
  const url = new URL(o.account_url);
  const accountId = url.pathname.match(/^\/user\/profile\/([a-f0-9]{24})\/?$/i)?.[1];
  if (url.protocol !== 'https:' || url.hostname !== 'www.xiaohongshu.com' || !accountId) throw Error('account_url 必须是小红书账号主页完整链接');
  for (const k of ['sample_size', 'comment_limit']) {
    o[k] = Number(o[k]);
    if (!Number.isInteger(o[k]) || o[k] < 1 || o[k] > 100) throw Error(`${k} 必须为1-100整数`);
  }
  if (typeof o.include_comments !== 'boolean') throw Error('include_comments 必须是boolean');
  const out = { status: 'failed', captured_at: new Date().toISOString(), input: o,
    page_check: { target_id: null, page_type: 'unknown', list_type: 'unknown', login_state: 'unknown' },
    account: null, selection: { requested_count: o.sample_size, returned_count: 0, latest_verified: false,
      method: 'published_time_comparison', candidate_count: 0, reason: '' }, notes: [], stop_reason: 'error', warnings: [] };
  let browser;
  try {
    if (o.profile || o.target_id) throw Error('请改用 --session 指定 opencli 会话，不再使用 OpenClaw profile/target_id');
    const sessionName = o.session || 'xhs-account';
    const client = opencliPage(sessionName);
    browser = client.browser;
    const page = client.page;
    const URL = o.account_url;
    await browser.open(URL);
    out.page_check.session = sessionName;
    const guard = async () => {
      const blocked = await page.locator('.login-container, .login-modal, .captcha-container, [data-captcha-role="modal"]').evaluateAll(els => els.some(el => el.getBoundingClientRect().width > 0));
      if (blocked) { out.status = 'blocked'; throw Error('页面出现登录或验证拦截'); }
    };
    await page.waitForSelector('.user-name, .login-container, .login-modal', { timeout: 15000 });
    await guard();
    out.account = await page.evaluate(() => {
      const t = sel => document.querySelector(sel)?.textContent?.trim() || null;
      const metric = label => [...document.querySelectorAll('.user-interactions .info, .data-info .info')].find(el => el.textContent.includes(label))?.querySelector('.count')?.textContent?.trim() || null;
      return { nickname: t('.user-name'), rednote_id: t('.user-redId'), avatar_url: document.querySelector('.user-avatar img, img.user-avatar')?.src || null,
        bio: t('.user-desc'), following: metric('关注'), followers: metric('粉丝'), likes_and_collects: metric('获赞') };
    });
    Object.assign(out.account, { account_id: accountId, account_url: URL });
    for (const k of ['following', 'followers', 'likes_and_collects']) out.account[k] = count(out.account[k]);
    out.account.missing_fields = Object.keys(out.account).filter(k => out.account[k] === null || out.account[k]?.value === null);
    await page.getByText('笔记', { exact: true }).first().click({ timeout: 5000 });
    Object.assign(out.page_check, { page_type: 'account_profile', list_type: 'notes' });
    const candidates = new Map();
    let end = false;
    for (let round = 0; round <= 20; round++) {
      await guard();
      const cards = await page.locator('section.note-item').evaluateAll(els => els.map(el => {
        const a = el.querySelector('a.cover');
        return { note_url: a?.href, note_id: el.getAttribute('data-note-id') || a?.href.match(/\/(?:explore|search_result)\/([a-f0-9]{24})/i)?.[1],
          title: el.querySelector('.title')?.textContent?.trim() || null, is_pinned: /置顶/.test(el.textContent),
          cover_image_url: a?.querySelector('img')?.currentSrc || null };
      }).filter(x => x.note_id && x.note_url));
      for (const c of cards) candidates.set(c.note_id, c);
      end = await page.getByText(/没有更多了|还没有发布过笔记|暂无笔记/).first().isVisible().catch(() => false);
      if (end || [...candidates.values()].filter(x => !x.is_pinned).length >= o.sample_size + 1 || round === 20) break;
      await page.evaluate(() => window.scrollBy(0, innerHeight * .8));
      await page.waitForFunction(n => document.querySelectorAll('section.note-item').length > n, cards.length, { timeout: 2000 }).catch(() => {});
    }
    out.selection.candidate_count = candidates.size;
    for (const c of candidates.values()) {
      if (out.notes.length >= o.sample_size + 10) break;
      try {
        await guard();
        const links = page.locator('section.note-item a.cover');
        const i = await links.evaluateAll((els, id) => els.findIndex(el => el.href.includes(id)), c.note_id);
        if (i < 0) throw Error('候选卡片不在DOM中');
        await links.nth(i).click({ timeout: 5000 });
        await page.waitForSelector('#detail-desc, .note-container .title', { timeout: 8000 });
        await guard();
        const d = await page.evaluate(({ include_comments, comment_limit }) => {
          const root = document.querySelector('.note-detail-mask .note-container, .note-container');
          const t = sel => root?.querySelector(sel)?.textContent?.trim() || null;
          const author = root?.querySelector('.author-container a[href*="/user/profile/"]');
          return { title: t('#detail-title'), author_name: t('.author-container .username'), author_id: author?.href.match(/\/user\/profile\/([a-f0-9]{24})/i)?.[1] || null,
            content_type: root?.querySelector('video') ? 'video' : root?.querySelector('.swiper') ? 'image' : null,
            publish_time_raw: t('.date'), body_text: t('#detail-desc'), tags: [...(root?.querySelectorAll('#detail-desc .tag') || [])].map(el => el.textContent.trim()),
            image_urls: [...new Set([...(root?.querySelectorAll('.swiper-slide:not(.swiper-slide-duplicate) img') || [])].map(el => el.currentSrc || el.src).filter(Boolean))],
            likes: t('.like-wrapper .count'), comments: t('.chat-wrapper .count'), collects: t('.collect-wrapper .count'),
            comment_samples: include_comments ? [...(root?.querySelectorAll('.comment-item') || [])].slice(0, comment_limit).map(el => ({ author_name: el.querySelector('.name')?.textContent?.trim() || null, text: el.querySelector('.content')?.textContent?.trim() || null, time_raw: el.querySelector('.date')?.textContent?.trim() || null, likes: el.querySelector('.like .count')?.textContent?.trim() || null })) : null };
        }, o);
        if (d.author_id !== accountId) throw Error('详情作者无法核对或与目标账号不符');
        const published = parseDate(d.publish_time_raw);
        const note = { ...c, ...d, title: d.title || c.title, published_at: published, published_at_precision: published ? 'date' : null,
          edited_time_raw: /编辑/.test(d.publish_time_raw || '') ? d.publish_time_raw : null };
        for (const k of ['likes', 'comments', 'collects']) note[k] = count(note[k]);
        for (const comment of note.comment_samples || []) comment.likes = count(comment.likes);
        note.missing_fields = Object.keys(note).filter(k => note[k] === null || note[k]?.value === null);
        out.notes.push(note);
      } catch (e) {
        await guard().catch(() => {});
        out.warnings.push({ code: 'DETAIL_FAILED', note_id: c.note_id, message: e.message });
        if (out.status === 'blocked') break;
      } finally {
        const close = page.locator('.close-circle').first();
        if (out.status !== 'blocked' && await close.isVisible().catch(() => false)) await close.click({ timeout: 3000 });
      }
    }
    const verified = end && out.notes.length === candidates.size && out.notes.every(n => n.published_at);
    out.selection.latest_verified = Boolean(verified);
    out.selection.reason = verified ? '已遍历公开列表并按页面发布日期排序；同日顺序沿用列表顺序' : '仅检查有限候选或存在不可解析日期，无法严格确认最近N篇';
    out.notes.sort((a, b) => (b.published_at || '').localeCompare(a.published_at || ''));
    out.notes = out.notes.slice(0, o.sample_size).map((n, i) => ({ rank: i + 1, ...n }));
    if (out.status === 'blocked') out.stop_reason = 'blocked';
    if (out.status !== 'blocked') {
      out.stop_reason = end ? candidates.size ? 'end_of_list' : 'no_public_notes' : out.notes.length >= o.sample_size ? 'sample_size_reached' : 'collection_limit_reached';
      out.status = verified && !out.warnings.length ? 'success' : out.account ? 'partial' : 'failed';
      if (!candidates.size && end) out.status = 'success';
    }
  } catch (e) {
    if (out.status !== 'blocked') out.status = out.account ? 'partial' : 'failed';
    out.stop_reason = out.status === 'blocked' ? 'blocked' : 'error';
    out.warnings.push({ code: 'COLLECTION_ERROR', message: e.message });
    console.error(e.message);
  } finally { if (browser) await browser.close().catch(e => console.error(e.message)); }
  out.notes = out.notes.slice(0, o.sample_size);
  out.selection.returned_count = out.notes.length;
  await saveJson(v.output || 'account.json', out, { overwrite: true });
  console.log(JSON.stringify(out, null, 2));
  if (out.status !== 'success') process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
