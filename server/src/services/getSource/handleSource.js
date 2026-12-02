import { query } from '../../db.js';

const TABLE = '`get-source`';

const FIELDS = {
  targetUrl: '`target-url`',
  'target-url': '`target-url`',
  title: '`title`',
  url: '`url`',
  description: '`description`',
  cnDescription: '`cn-description`',
  'cn-description': '`cn-description`',
  recordTime: '`recordTime`',
  isRead: '`isRead`',
  score: '`score`',
  stars: '`stars`',
  todayStars: '`today-stars`',
  'today-stars': '`today-stars`',
};

const SELECT_FIELDS =
  'id, `target-url`, title, url, description, `cn-description`, recordTime, isRead, score, stars, `today-stars`';

/**
 * 插入一条 source 记录。recordTime 为毫秒级 Unix 时间戳。
 * @param {object} params 要插入的字段，recordTime 必填
 * @returns {Promise<{inserted: boolean, id: number|null}>}
 */
export async function insertSource(params = {}) {
  if (!Number.isSafeInteger(params.recordTime) || params.recordTime < 0) {
    throw new Error('insertSource: recordTime 必须是非负毫秒级 Unix 时间戳');
  }

  const columns = [];
  const placeholders = [];
  const bindings = {};

  for (const [field, value] of Object.entries(params)) {
    const column = FIELDS[field];
    if (!column || value === undefined) continue;

    const binding = `value${columns.length}`;
    columns.push(column);
    placeholders.push(`:${binding}`);
    bindings[binding] = value;
  }

  const result = await query(
    `INSERT INTO ${TABLE} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
    bindings
  );

  return {
    inserted: result.affectedRows > 0,
    id: result.insertId || null,
  };
}

/**
 * 查询 source 记录。传入字段按 AND 精确匹配，不传参数时返回全部记录。
 * @param {object} params 可选筛选字段
 * @returns {Promise<Array<object>>}
 */
export async function findSource(params = {}) {
  const conditions = [];
  const bindings = {};

  for (const [field, value] of Object.entries(params)) {
    const column = FIELDS[field];
    if (!column || value === undefined) continue;

    if (value === null) {
      conditions.push(`${column} IS NULL`);
    } else {
      const binding = `value${conditions.length}`;
      conditions.push(`${column} = :${binding}`);
      bindings[binding] = value;
    }
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return query(
    `SELECT ${SELECT_FIELDS} FROM ${TABLE} ${where} ORDER BY id`,
    bindings
  );
}

/**
 * 根据 id 删除一条 source 记录。
 * @param {number|string} id 记录 id
 * @returns {Promise<{deleted: boolean, affectedRows: number}>}
 */
export async function deleteSource(id) {
  if (id === undefined || id === null || id === '') {
    throw new Error('deleteSource: id 不能为空');
  }

  const result = await query(`DELETE FROM ${TABLE} WHERE id = :id`, { id });
  return {
    deleted: result.affectedRows > 0,
    affectedRows: result.affectedRows,
  };
}

/**
 * 将指定 URL 对应的记录标记为已读。
 * @param {string} url source URL
 * @returns {Promise<{updated: boolean, affectedRows: number}>}
 */
export async function markSourceRead(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error('markSourceRead: url 不能为空');
  }

  const result = await query(
    `UPDATE ${TABLE} SET \`isRead\` = 1 WHERE \`url\` = :url`,
    { url: url.trim() }
  );
  return {
    updated: result.affectedRows > 0,
    affectedRows: result.affectedRows,
  };
}

/**
 * 删除 recordTime 早于当前时间一个日历月的记录。
 * @returns {Promise<{deleted: boolean, affectedRows: number, cutoffTime: number}>}
 */
export async function deleteExpiredSource() {
  const now = new Date();
  const cutoffDate = new Date(now);
  cutoffDate.setUTCDate(1);
  cutoffDate.setUTCMonth(cutoffDate.getUTCMonth() - 1);
  const daysInCutoffMonth = new Date(
    Date.UTC(cutoffDate.getUTCFullYear(), cutoffDate.getUTCMonth() + 1, 0)
  ).getUTCDate();
  cutoffDate.setUTCDate(Math.min(now.getUTCDate(), daysInCutoffMonth));
  cutoffDate.setUTCHours(
    now.getUTCHours(),
    now.getUTCMinutes(),
    now.getUTCSeconds(),
    now.getUTCMilliseconds()
  );

  const cutoffTime = cutoffDate.getTime();
  const result = await query(
    `DELETE FROM ${TABLE} WHERE \`recordTime\` < :cutoffTime`,
    { cutoffTime }
  );

  return {
    deleted: result.affectedRows > 0,
    affectedRows: result.affectedRows,
    cutoffTime,
  };
}
