import { delay } from '../utils/scrape.js';
import { parsePublishedTime } from '../utils/publishedTime.js';

// item_index is the zero-based next position within the current page/list.
export function resumeIndex(items, progress) {
  return Number(progress.item_index || 0);
}

export function checkpoint(index, state, progress, {downloaded=false, finished=false} = {}) {
  return {item_index:index + 1, page:progress.page ?? null,
    scroll_y:Math.max(0,Math.round(state.scrollY || 0)),
    loaded_count:Number(progress.loaded_count || 0) + (downloaded ? 1 : 0), is_finished:finished};
}

// Accumulate the current page/list while scrolling; page is never used as a video anchor.
export async function loadResumeItems(browser, expression, progress, count) {
  const known = new Map();
  let state;
  let idle = 0;
  let confirmedEnd = 0;
  await browser.evaluate(`(() => {window.scrollTo(0,${Number(progress.scroll_y || 0)});return {restored:true};})()`);
  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await browser.evaluate(expression);
    const before = known.size;
    for (const item of current.items) known.set(item.link, item);
    state = {...current, items:[...known.values()].map((item,index) => ({...item,index}))};
    console.error(`恢复列表滚动 ${attempt + 1}/80：已加载 ${state.items.length} 条，请求 ${count} 条；页面到底 ${current.atEnd}`);
    const start = resumeIndex(state.items, progress);
    if (start !== null && state.items.length >= start + count) return {...state,start,finished:false};
    confirmedEnd = current.atEnd && known.size === before ? confirmedEnd + 1 : 0;
    if (confirmedEnd >= 3) {
      if (start > state.items.length) throw new Error('保存的位置超过当前列表长度；保留原进度');
      return {...state,start,finished:true};
    }
    idle = known.size === before ? idle + 1 : 0;
    if (idle >= 12) throw new Error('滚动后列表没有新增数据，无法确认已到底；保留原进度，请重试');
    await browser.evaluate('(() => {window.scrollTo(0,document.documentElement.scrollHeight);return {scrolled:true};})()');
    await delay(process.env.STARTUP_WORKER_STRICT === '1'
      ? Math.max(5000, Number(process.env.STARTUP_MIN_DOMAIN_DELAY_MS || 5000)) : 1500);
  }
  throw new Error('恢复抓取位置超过滚动上限；保留原进度');
}

// Scan newest-first from the top until the first item at or before the DB cutoff.
export async function loadLatestItems(browser, expression, cutoff, reference = new Date()) {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) throw new Error('最新抓取边界必须是非负秒级 Unix 时间戳');

  const known = new Map();
  let state;
  let idle = 0;
  let confirmedEnd = 0;
  await browser.evaluate('(() => {window.scrollTo(0,0);return {restored:true};})()');

  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await browser.evaluate(expression);
    const before = known.size;
    for (const item of current.items) known.set(item.link, item);
    state = {...current, items:[...known.values()].map((item,index) => ({...item,index}))};
    console.error(`最新边界滚动 ${attempt + 1}/80：已加载 ${state.items.length} 条；页面到底 ${current.atEnd}`);

    for (let index = 0; index < state.items.length; index++) {
      const item = state.items[index];
      let publishedTime;
      try {
        publishedTime = parsePublishedTime(item.published, reference);
      } catch (error) {
        throw new Error(`无法判断最新视频边界（第 ${index + 1} 条：${item.title}）：${error.message}`);
      }
      if (publishedTime === null) {
        throw new Error(`无法判断最新视频边界：第 ${index + 1} 条没有发布时间（${item.title}）`);
      }
      if (publishedTime <= cutoff) {
        return {...state, items:state.items.slice(0,index), start:0, boundaryItem:item, finished:false};
      }
    }

    confirmedEnd = current.atEnd && known.size === before ? confirmedEnd + 1 : 0;
    if (confirmedEnd >= 3) return {...state,start:0,boundaryItem:null,finished:true};
    idle = known.size === before ? idle + 1 : 0;
    if (idle >= 12) throw new Error('滚动后列表没有新增数据，无法确认最新抓取边界；保留原进度，请重试');

    await browser.evaluate('(() => {window.scrollTo(0,document.documentElement.scrollHeight);return {scrolled:true};})()');
    await delay(process.env.STARTUP_WORKER_STRICT === '1'
      ? Math.max(5000, Number(process.env.STARTUP_MIN_DOMAIN_DELAY_MS || 5000)) : 1500);
  }

  throw new Error('查找最新视频边界超过滚动上限；保留原进度');
}
