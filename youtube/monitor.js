import { withCrawlProgress, saveCrawlProgress } from '../server/src/services/crawlProgress.js';
import { checkpoint, loadLatestItems, loadResumeItems } from './crawlResume.js';
import { parsePublishedTime } from '../utils/publishedTime.js';
import { parseArgs } from 'node:util';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findDankoe, insertDankoe } from '../server/src/services/dankoe.js';
import { pool, query } from '../server/src/db.js';
import { subtitleBrowser, waitPage } from '../utils/subtitles.js';
import { getSubtitles } from './getSubtitles.js';
import { getSubtitlesDownsub } from './getSubtitlesDownsub.js';
import { getSubtitleEntry } from './get-subtitle-entry.js';

const DEFAULT_SAVE_PATH = 'E:/myWorkplace/workplace/knowledgeBases/dankoe/en';
const normalizeTitle = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const normalizeSubtitleStem = value => normalizeTitle(value
  .replace(/^\[English \(auto-generated\)\]\s*/i, '')
  .replace(/\s*\[DownSub\.com\]$/i, ''));

export async function findExistingSubtitle(directory, title) {
  const normalized = normalizeTitle(title);
  if (!normalized) throw new Error('视频标题为空，无法匹配字幕');
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const matches = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
    const stem = entry.name.slice(0, -3);
    const candidate = normalizeSubtitleStem(stem);
    const matchesTitle = candidate.includes(normalized)
      || (normalized.endsWith('s') && candidate.startsWith(normalized.slice(0, -1)));
    if (matchesTitle) {
      const file = path.resolve(directory, entry.name);
      if ((await stat(file)).size === 0) throw new Error(`匹配的字幕为空，请先检查：${file}`);
      matches.push({file, exact:candidate === normalized});
    }
  }
  if (matches.length > 1) {
    const exact = matches.filter(match => match.exact);
    if (exact.length === 1) return exact[0].file;
    throw new Error(`标题匹配多个字幕，无法选择：${matches.map(match => match.file).join(', ')}`);
  }
  return matches[0]?.file || null;
}

async function processItems(items, state, initialProgress, connection, url, directory, provider, options, crawledAt, saveProgress) {
  let progress = initialProgress;
  const results = [];
  for (const item of items) {
    try {
      let textPath = await findExistingSubtitle(directory, item.title);
      console.error(`处理第 ${item.index + 1} 条：${item.title}`);
      console.error(textPath ? `复用已有字幕：${textPath}` : '没有匹配字幕，将下载');
      const existing = await findDankoe({link:item.link});
      if (existing.length) {
        if (saveProgress) {
          progress = await saveCrawlProgress(url, checkpoint(item.index,state,progress),connection);
        }
        results.push({...item, success:true, status:'already-in-database', id:existing[0].id,
          databaseStatus:existing[0].status, publishedTime:existing[0].published_time,
          matchedTextPath:textPath, textPath:existing[0].text_path, downloaded:false, inserted:false});
        continue;
      }

      const reused = !!textPath;
      if (!textPath) {
        const providers = provider === 'downsub'
          ? [['downYt + DownSub', getSubtitleEntry], ['gitmind', getSubtitles]]
          : [['gitmind', getSubtitles], ['downsub', getSubtitlesDownsub]];
        const downloadErrors = [];
        for (const [name, download] of providers) {
          try {
            console.error(`尝试使用 ${name} 下载字幕`);
            const subtitles = await download(item.link, directory, item.title, {
              language:options.language, downloadDir:options.downloadDir,
            });
            if (!subtitles.success || !subtitles.textPath) {
              throw new Error(subtitles.error || '字幕下载未返回字幕文件路径');
            }
            textPath = subtitles.textPath;
            break;
          } catch (error) {
            if (process.env.STARTUP_WORKER_STRICT === '1'
              && /\b429\b|too many requests|rate.?limit|\b403\b|forbidden|cloudflare|just a moment|checking your browser|verify you are human|managed challenge/i.test(error.message)) {
              throw error;
            }
            downloadErrors.push(`${name}: ${error.message}`);
            if (downloadErrors.length < providers.length) {
              console.error(`${name} 下载失败，切换到 ${providers[downloadErrors.length][0]}：${error.message}`);
            }
          }
        }
        if (!textPath) throw new Error(`字幕下载失败（${downloadErrors.join('；')}）`);
      }

      const inserted = await insertDankoe({source:'youtube', link:item.link, title:item.title,
        duration:item.duration, publishedTime:parsePublishedTime(item.published, crawledAt), textPath, status:1});
      const records = await findDankoe({link:item.link});
      if (!records.length) throw new Error('插入后未查到记录，入库未成功');
      const record = records[0];
      if (inserted.inserted && record.text_path !== textPath) throw new Error('入库字幕路径校验失败');
      if (saveProgress) {
        progress = await saveCrawlProgress(url, checkpoint(item.index,state,progress,{downloaded:!reused}),connection);
      }
      results.push({...item, success:true, status:inserted.inserted ? 'inserted' : 'already-in-database',
        id:record.id, databaseStatus:record.status, publishedTime:record.published_time,
        textPath:record.text_path, reused, downloaded:!reused, inserted:inserted.inserted});
    } catch (error) {
      results.push({...item, success:false, status:'failed', error:error.message});
      break; // Keep the failed item pending; never advance beyond a failure.
    }
  }
  return {progress,results};
}

async function selectUnstoredItems(items, excludedLinks, limit) {
  const selected = [];
  for (const item of items) {
    if (excludedLinks.has(item.link)) continue;
    const existing = await findDankoe({link:item.link});
    if (existing.length) continue;
    selected.push(item);
    if (selected.length >= limit) break;
  }
  return selected;
}

const ITEMS_EXPRESSION = `(() => {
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
    return {index, link:'https://www.youtube.com/watch?v=' + videoId, title, duration, published};
  }).filter(Boolean);
  // YouTube's newer layout exposes lockupViewModel instead of ytd-rich-item-renderer.
  const initial = [];
  const text = value => value?.simpleText || value?.content || value?.runs?.map(run => run.text).join('') || null;
  function walk(value) {
    if (!value || typeof value !== 'object') return;
    const video = value.videoRenderer;
    if (video?.videoId) initial.push({index:initial.length, link:'https://www.youtube.com/watch?v=' + video.videoId,
      title:text(video.title), duration:text(video.lengthText), published:text(video.publishedTimeText)});
    const lockup = value.lockupViewModel;
    if (lockup?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const metadata = lockup.metadata?.lockupMetadataViewModel;
      const parts = metadata?.metadata?.contentMetadataViewModel?.metadataRows?.flatMap(row => row.metadataParts || []) || [];
      const badges = lockup.contentImage?.thumbnailViewModel?.overlays?.flatMap(overlay => overlay.thumbnailBottomOverlayViewModel?.badges || []) || [];
      initial.push({index:initial.length, link:'https://www.youtube.com/watch?v=' + lockup.contentId,
        title:text(metadata?.title), duration:badges.map(badge => badge.thumbnailBadgeViewModel?.text).find(Boolean) || null,
        published:parts.map(part => text(part.text)).find(label => label && /ago|前$/.test(label)) || null});
    }
    Object.values(value).forEach(walk);
  }
  const tabs = window.ytInitialData?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
  const selected = tabs.find(tab => tab.tabRenderer?.selected)?.tabRenderer;
  walk(selected?.content || window.ytInitialData?.contents);
  const candidates = [...initial.filter(item => item.title), ...items];
  const unique = [...new Map(candidates.map(item => [item.link, item])).values()];
  const height = document.documentElement.scrollHeight;
  const rendered = document.querySelectorAll('ytd-rich-item-renderer,yt-lockup-view-model').length;
  const continuation = document.querySelector('ytd-continuation-item-renderer');
  const busy = [...document.querySelectorAll('[aria-busy="true"],tp-yt-paper-spinner[active]')].some(el => el.getClientRects().length);
  return {ready:unique.length > 0, items:unique, scrollY:window.scrollY,
    atEnd:rendered > 0 && !continuation && !busy && window.scrollY + window.innerHeight >= height - 20};
})()`;

export async function monitor(url, savePath = DEFAULT_SAVE_PATH, options = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !/(^|\.)youtube\.com$/.test(parsed.hostname)) throw new Error('url 必须为 HTTPS YouTube 视频列表地址');
  const limit = Number(options.limit ?? 1);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit 必须为正整数');
  const provider = options.provider ?? 'downsub';
  if (!['downsub', 'gitmind'].includes(provider)) throw new Error('provider 必须为 downsub 或 gitmind');
  const latestOnly = options.latestOnly ?? false;
  if (typeof latestOnly !== 'boolean') throw new Error('latestOnly 必须为布尔值');
  const directory = path.resolve(savePath);
  return withCrawlProgress(parsed.href, async (progress, connection) => {
  const browser = subtitleBrowser({timeout:60000});
  try {
    console.error(`阶段：打开 YouTube 列表 ${parsed.href}`);
    await browser.open(parsed.href);
    console.error('阶段：YouTube 列表已打开，等待视频列表加载');
    await waitPage(browser, ITEMS_EXPRESSION, 60000, '等待 YouTube 视频列表');
    const crawledAt = new Date();

    if (latestOnly) {
      console.error(`最新模式：从列表顶部检查最多 ${limit} 条视频`);
      const state = await loadResumeItems(browser, ITEMS_EXPRESSION,
        {item_index:0,scroll_y:0}, limit);
      const candidates = state.items.slice(state.start, state.start + limit);
      const items = await selectUnstoredItems(candidates, new Set(), limit);
      console.error(`最新视频候选 ${candidates.length} 条，未入库 ${items.length} 条，开始字幕处理`);
      const batch = await processItems(items,state,progress,connection,parsed.href,
        directory,provider,options,crawledAt,false);
      const results = batch.results;
      return {success:results.every(result => result.success),url:parsed.href,savePath:directory,
        limit,latestProcessed:results.length,processed:results.length,progress,results};
    }

    console.error(`读取进度：下一条索引 ${progress.item_index}，页码 ${progress.page ?? '无分页'}，已下载 ${progress.loaded_count} 条`);
    // A completed cursor must not suppress a requested batch: start a fresh
    // historical sweep and let the database link check skip known videos.
    const resumeProgress = progress.is_finished
      ? {...progress, item_index:0, scroll_y:0, is_finished:false}
      : progress;
    const resumeFrom = resumeProgress.item_index;
    console.error('阶段：视频列表已加载，查询最新字幕边界');
    const latestRows = await query(`
      SELECT MAX(UNIX_TIMESTAMP(created_at)) AS latest_status2_created_at
      FROM dankoe
      WHERE status = 2
    `);
    const cutoffValue = latestRows[0]?.latest_status2_created_at;
    let results = [];
    let latestLinks = new Set();

    if (cutoffValue !== null && cutoffValue !== undefined) {
      const cutoff = Number(cutoffValue);
      console.error(`阶段：扫描最新视频边界，数据库截止时间 ${cutoff}`);
      const latestState = await loadLatestItems(browser, ITEMS_EXPRESSION, cutoff, crawledAt);
      console.error(`阶段：最新视频边界扫描完成，列表 ${latestState.items.length} 条`);
      const latestItems = await selectUnstoredItems(latestState.items, new Set(), limit);
      console.error(`阶段：最新视频待处理 ${latestItems.length} 条，开始字幕处理`);
      const latestBatch = await processItems(latestItems,latestState,resumeProgress,connection,
        parsed.href,directory,provider,options,crawledAt,false);
      results = latestBatch.results;
      latestLinks = new Set(results.map(item => item.link));
      console.error(`最新发布补抓 ${results.length} 条`);
      if (!results.every(result => result.success)) {
        return {success:false,url:parsed.href,savePath:directory,limit,latestProcessed:results.length,
          processed:results.length,resumeFrom,progress,results};
      }
    }

    const remainingLimit = limit - results.length;
    if (remainingLimit === 0) return {success:true,url:parsed.href,savePath:directory,limit,
      latestProcessed:results.length,processed:results.length,results,progress};

    // Keep loading past already-known or latest-pass videos until the batch is
    // full or the real end of the list is confirmed.
    let requestedCount = remainingLimit + latestLinks.size;
    let state;
    let items;
    let start;
    let batchAttempt = 0;
    for (;;) {
      batchAttempt++;
      console.error(`阶段：恢复列表批次，第 ${batchAttempt} 次加载，请求 ${requestedCount} 条`);
      state = await loadResumeItems(browser, ITEMS_EXPRESSION, resumeProgress, requestedCount);
      start = state.start;
      const candidates = state.items.slice(start, start + requestedCount);
      items = await selectUnstoredItems(candidates, latestLinks, remainingLimit);
      console.error(`阶段：恢复列表批次已加载 ${state.items.length} 条，待处理 ${items.length} 条，列表到底 ${state.finished}`);
      if (items.length >= remainingLimit || state.finished) break;
      requestedCount += remainingLimit - items.length;
    }
    console.error(`阶段：开始处理 ${items.length} 条字幕`);
    const resumedBatch = await processItems(items,state,resumeProgress,connection,parsed.href,
      directory,provider,options,crawledAt,true);
    progress = resumedBatch.progress;
    results = [...results,...resumedBatch.results];

    const reachedListEnd = !items.length || items.at(-1).index === state.items.length - 1;
    if (state.finished && reachedListEnd && resumedBatch.results.every(result => result.success)) {
      progress = await saveCrawlProgress(parsed.href,{item_index:items.length ? items.at(-1).index + 1 : state.items.length,
        page:progress.page,scroll_y:Math.max(0,Math.round(state.scrollY || 0)),loaded_count:progress.loaded_count,is_finished:true},connection);
    }
    return {success:results.every(result => result.success), url:parsed.href, savePath:directory,
      limit, latestProcessed:results.length - resumedBatch.results.length,
      processed:results.length, resumeFrom, progress, results};
  } finally {
    console.error('阶段：关闭 YouTube 列表浏览器会话');
    await browser.close().catch(error => console.warn(`释放列表会话失败：${error.message}`));
  }
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const {values, positionals} = parseArgs({allowPositionals:true, options:{
      url:{type:'string'}, 'save-path':{type:'string'}, limit:{type:'string'}, provider:{type:'string'},
      language:{type:'string'}, 'download-dir':{type:'string'}, 'latest-only':{type:'boolean'},
      help:{type:'boolean',short:'h'},
    }});
    if (values.help) {
      console.log('用法：node monitor.js --url <YouTube列表URL> --save-path <字幕目录> [--limit 1] [--latest-only] [--provider downsub|gitmind] [--language English] [--download-dir <下载目录>]');
      console.log(`也支持：node monitor.js <URL> <保存目录>；默认保存目录：${DEFAULT_SAVE_PATH}；默认从保存位置继续处理1条。--latest-only 从列表顶部检查最多 --limit 条，跳过已入库项，不回扫历史。`);
    } else {
      if (positionals.length > 2) throw new Error('最多输入 URL、保存目录两个位置参数');
      const url = values.url || positionals[0];
      if (!url) throw new Error('缺少 URL，请使用 --url 或第一个位置参数');
      const result = await monitor(url, values['save-path'] || positionals[1] || DEFAULT_SAVE_PATH, {
        limit:values.limit, latestOnly:values['latest-only'], provider:values.provider,
        language:values.language, downloadDir:values['download-dir'],
      });
      console.log(JSON.stringify(result,null,2));
      if (!result.success) process.exitCode = 1;
    }
  } catch (error) {
    console.error(JSON.stringify({success:false,error:error.message}));
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
