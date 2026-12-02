import { createHash } from 'node:crypto';
import { pool } from '../db.js';

export async function withCrawlProgress(url, work, db = pool) {
  const connection = await db.getConnection();
  const lock = 'crawl:' + createHash('sha256').update(url).digest('hex').slice(0, 56);
  let locked = false;
  try {
    const [rows] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [lock]);
    if (rows[0].acquired !== 1) throw new Error('这个 URL 的抓取任务正在运行，请稍后再试');
    locked = true;
    const progress = await ensureCrawlProgress(url, connection);
    return await work(progress, connection);
  } finally {
    try { if (locked) await connection.execute('SELECT RELEASE_LOCK(?)', [lock]); }
    finally { connection.release(); }
  }
}

export async function getCrawlProgress(url, db = pool) {
  const [rows] = await db.execute('SELECT * FROM crawl_progress WHERE url = ?', [url]);
  return rows[0] || null;
}

export async function ensureCrawlProgress(url, db = pool) {
  if (url.length > 768) throw new Error('进度 URL 超过 768 字符');
  await db.execute(`INSERT INTO crawl_progress (url, crawl_type) VALUES (?, 'scroll')
    ON DUPLICATE KEY UPDATE url = url`, [url]);
  return getCrawlProgress(url, db);
}

export async function saveCrawlProgress(url, state, db = pool) {
  for (const field of ['item_index', 'scroll_y', 'loaded_count']) {
    if (!Number.isSafeInteger(state[field]) || state[field] < 0) throw new Error('无效进度字段：' + field);
  }
  const current = await getCrawlProgress(url, db);
  if (!current) throw new Error('抓取进度不存在');
  const crawlType = state.crawl_type ?? current.crawl_type;
  if (!['list','scroll','pagination','cursor'].includes(crawlType)) throw new Error('无效抓取方式');
  const page = state.page == null ? null : String(state.page);
  if (page !== null && (!/^\d+$/.test(page) || !Number.isSafeInteger(Number(page)) || Number(page) < 1)) throw new Error('page 必须为正整数页码或 null');
  if (crawlType !== 'pagination' && page !== null) throw new Error('没有分页时 page 必须为 null');
  if (state.loaded_count < Number(current.loaded_count || 0)) throw new Error('已下载数量不能倒退');
  const changedPage = page !== (current.page == null ? null : String(current.page));
  const itemIndex = changedPage ? 0 : state.item_index;
  const [result] = await db.execute(`UPDATE crawl_progress SET crawl_type=?, item_index=?,
    scroll_y=?, loaded_count=?, page=?, is_finished=?, last_crawled_at=NOW() WHERE url=?`,
    [crawlType, itemIndex, state.scroll_y, state.loaded_count, page, state.is_finished ? 1 : 0, url]);
  if (result.affectedRows !== 1) throw new Error('保存抓取进度失败');
  return getCrawlProgress(url, db);
}
