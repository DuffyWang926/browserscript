import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadLatestItems } from './crawlResume.js';
import { parsePublishedTime } from '../utils/publishedTime.js';
import { subtitleBrowser, waitPage } from '../utils/subtitles.js';
import { delay } from '../utils/scrape.js';

const DEFAULT_LIMIT = 10;

export const ITEMS_EXPRESSION = `(() => {
  const items = [...document.querySelectorAll('ytd-rich-item-renderer,yt-lockup-view-model')].map((el, index) => {
    const anchors = [...el.querySelectorAll('a[href*="/watch?"]')];
    const titleAnchor = el.querySelector('a#video-title,a#video-title-link')
      || anchors.find(a => a.textContent.trim() && !/^\\d+(?::\\d+)+$/.test(a.textContent.trim()));
    const heading = el.querySelector('h3');
    const title = titleAnchor?.getAttribute('title') || heading?.textContent.trim() || titleAnchor?.textContent.trim();
    const href = titleAnchor?.getAttribute('href') || anchors[0]?.getAttribute('href');
    if (!title || !href) return null;
    const videoId = new URL(href, location.origin).searchParams.get('v');
    if (!videoId) return null;
    const lines = el.innerText.split('\\n').map(line => line.trim());
    const duration = el.querySelector('.yt-badge-shape__text,.ytBadgeShapeText,#text.ytd-thumbnail-overlay-time-status-renderer')?.textContent.trim()
      || lines.find(line => /^\\d+(?::\\d+)+$/.test(line)) || null;
    const published = lines.find(line => /ago|前$/.test(line)) || null;
    const membersOnly = /\\bmembers?[- ]?only\\b/i.test(el.innerText);
    return {index, link:'https://www.youtube.com/watch?v=' + videoId, title, duration, published, membersOnly};
  }).filter(Boolean);
  const initial = [];
  const text = value => value?.simpleText || value?.content || value?.runs?.map(run => run.text).join('') || null;
  function walk(value) {
    if (!value || typeof value !== 'object') return;
    const video = value.videoRenderer;
    if (video?.videoId) {
      const membersOnly = (video.badges || []).some(badge => {
        const details = badge.metadataBadgeRenderer || badge.badgeViewModel || {};
        return /members?[- ]?only|BADGE_MEMBERS_ONLY/i.test((details.label || '') + ' ' + (details.badgeText || '') + ' ' + (details.badgeStyle || ''));
      });
      initial.push({index:initial.length, link:'https://www.youtube.com/watch?v=' + video.videoId,
        title:text(video.title), duration:text(video.lengthText), published:text(video.publishedTimeText), membersOnly});
    }
    const lockup = value.lockupViewModel;
    if (lockup?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const metadata = lockup.metadata?.lockupMetadataViewModel;
      const rows = metadata?.metadata?.contentMetadataViewModel?.metadataRows || [];
      const parts = rows.flatMap(row => row.metadataParts || []);
      const membersOnly = rows.some(row => (row.badges || []).some(badge => {
        const details = badge.badgeViewModel || badge.metadataBadgeRenderer || {};
        return details.badgeStyle === 'BADGE_MEMBERS_ONLY' || /members?[- ]?only/i.test((details.badgeText || '') + ' ' + (details.label || ''));
      }));
      const badges = lockup.contentImage?.thumbnailViewModel?.overlays?.flatMap(overlay => overlay.thumbnailBottomOverlayViewModel?.badges || []) || [];
      initial.push({index:initial.length, link:'https://www.youtube.com/watch?v=' + lockup.contentId,
        title:text(metadata?.title), duration:badges.map(badge => badge.thumbnailBadgeViewModel?.text).find(Boolean) || null,
        published:parts.map(part => text(part.text)).find(label => label && /ago|前$/.test(label)) || null, membersOnly});
    }
    Object.values(value).forEach(walk);
  }
  const tabs = window.ytInitialData?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
  const selected = tabs.find(tab => tab.tabRenderer?.selected)?.tabRenderer;
  walk(selected?.content || window.ytInitialData?.contents);
  const candidates = [...initial.filter(item => item.title), ...items];
  const uniqueByLink = new Map();
  for (const item of candidates) {
    const previous = uniqueByLink.get(item.link);
    uniqueByLink.set(item.link, previous
      ? {...previous, ...item, membersOnly:Boolean(previous.membersOnly || item.membersOnly)}
      : item);
  }
  const unique = [...uniqueByLink.values()];
  const height = document.documentElement.scrollHeight;
  const rendered = document.querySelectorAll('ytd-rich-item-renderer,yt-lockup-view-model').length;
  const continuation = document.querySelector('ytd-continuation-item-renderer');
  const busy = [...document.querySelectorAll('[aria-busy="true"],tp-yt-paper-spinner[active]')].some(el => el.getClientRects().length);
  return {ready:unique.length > 0, items:unique, scrollY:window.scrollY,
    atEnd:rendered > 0 && !continuation && !busy && window.scrollY + window.innerHeight >= height - 20};
})()`;

export async function getVideos(url, limit = DEFAULT_LIMIT) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !/(^|\.)youtube\.com$/.test(parsed.hostname)) {
    throw new Error('url 必须为 HTTPS YouTube 视频列表地址');
  }
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit 必须为正整数');

  const browser = subtitleBrowser({timeout:60000});
  try {
    await browser.open(parsed.href);
    await waitPage(browser, ITEMS_EXPRESSION, 60000, '等待 YouTube 视频列表');
    const items = new Map();
    for (let attempt = 0; attempt < 80 && items.size < limit; attempt++) {
      const state = await browser.evaluate(ITEMS_EXPRESSION);
      for (const item of state.items) if (!item.membersOnly && item.title && item.link) items.set(item.link, item);
      if (items.size >= limit || state.atEnd) break;
      await delay(Math.max(5000, Number(process.env.RELIABLE_AI_MIN_DOMAIN_DELAY_MS || 5000)));
      await browser.evaluate('(() => {window.scrollTo(0,document.documentElement.scrollHeight);return {scrolled:true};})()');
    }
    return [...items.values()].slice(0, limit);
  } finally {
    await browser.close().catch(error => console.warn(`释放列表会话失败：${error.message}`));
  }
}

export async function getVideosSince(url, cutoff, reference = new Date(), options = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !/(^|\.)youtube\.com$/.test(parsed.hostname)) {
    throw new Error('url 必须为 HTTPS YouTube 视频列表地址');
  }
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) throw new Error('cutoff 必须是非负秒级 Unix 时间戳');
  if (!(reference instanceof Date) || !Number.isFinite(reference.getTime())) throw new Error('reference 必须是有效日期');

  const browser = subtitleBrowser({timeout:60000, opencli:options.opencli});
  try {
    await browser.open(parsed.href);
    await waitPage(browser, ITEMS_EXPRESSION, 60000, '等待 YouTube 视频列表');
    const state = await loadLatestItems(browser, ITEMS_EXPRESSION, cutoff, reference);
    return state.items.map(item => ({...item, publishedAtEstimate:parsePublishedTime(item.published, reference)}));
  } finally {
    await browser.close().catch(error => console.warn(`释放列表会话失败：${error.message}`));
  }
}

export async function getVideosWithinDays(url, days, reference = new Date(), options = {}) {
  const durationDays = Number(days);
  if (!Number.isFinite(durationDays) || durationDays <= 0 || durationDays > 365) {
    throw new Error('days 必须大于 0 且不超过 365');
  }
  if (!(reference instanceof Date) || !Number.isFinite(reference.getTime())) throw new Error('reference 必须是有效日期');
  const cutoff = Math.floor((reference.getTime() - durationDays * 86400000) / 1000);
  return getVideosSince(url, cutoff, reference, options);
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals:true, options:{
    url:{type:'string'}, limit:{type:'string'}, days:{type:'string'}, opencli:{type:'string'}, help:{type:'boolean',short:'h'},
  }});
  if (values.help) {
    console.log('用法：node get_video.js --url <YouTube频道/列表URL> [--days 2] [--limit 10] [--opencli <JS/EXE入口>]');
    return;
  }
  const url = values.url || positionals[0];
  if (!url) throw new Error('缺少 URL，请使用 --url 或第一个位置参数');
  const result = values.days !== undefined
    ? await getVideosWithinDays(url, values.days, new Date(), {opencli:values.opencli})
    : await getVideos(url, Number(values.limit || DEFAULT_LIMIT));
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(JSON.stringify({success:false,error:error.message}));
    process.exitCode = 1;
  });
}
