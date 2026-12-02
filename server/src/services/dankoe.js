import { query } from '../db.js';

const ALLOWED_FIELDS = [
  'id',
  'source',
  'link',
  'title',
  'duration',
  'category',
  'status',
  'published_time',
  'text_path',
  'cn_path',
  'video_path',
  'video_cn_path',
];

const SELECT_FIELDS = `
  id, source, link, title, duration, category, status, published_time,
  text_path, cn_path, video_path, video_cn_path,
  created_at, updated_at
`;

/**
 * 根据 params 里任意字段查询 dankoe
 * - 不传参数 → 查全部
 * - 传多个 → AND 组合
 * @param {Object} params  例：{ source: 'youtube', category: 'mindset' }
 * @returns {Promise<Array>}
 */
export async function findDankoe(params = {}) {
  const conditions = [];
  const bindings = {};

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (!ALLOWED_FIELDS.includes(key)) continue;

    if (value === null) {
      conditions.push(`${key} IS NULL`);
    } else {
      conditions.push(`${key} = :${key}`);
      bindings[key] = value;
    }
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const sql = `
    SELECT ${SELECT_FIELDS}
    FROM dankoe
    ${where}
    ORDER BY id
  `;

  return await query(sql, bindings);
}

/**
 * 插入一条 dankoe 记录
 * - link 重复时自动跳过（依赖 uk_link 唯一索引）
 * - 只插入 params 里明确传了的字段，其余走数据库默认值
 * @param {Object} params
 * @returns {Promise<{ inserted: boolean, id: number|null }>}
 */
export async function insertDankoe(params = {}) {
  const {
    source = 'unknown',
    link,
    title = null,
    duration = null,
    category = null,
    publishedTime = null,
    textPath = null,
    cnPath = null,
    videoPath = null,
    videoCnPath = null,
    status = cnPath ? 3 : textPath ? 1 : 0,
  } = params;

  if (!link) {
    throw new Error('insertDankoe: link is required');
  }

  if (!Number.isInteger(status) || status < 0 || status > 10) {
    throw new Error('status 必须是 0–10 的整数');
  }
  if (publishedTime !== null && (!Number.isSafeInteger(publishedTime) || publishedTime < 0)) {
    throw new Error('publishedTime 必须是非负秒级 Unix 时间戳或 null');
  }
  const result = await query(
    `INSERT IGNORE INTO dankoe
       (source, link, title, duration, category, status, published_time,
        text_path, cn_path, video_path, video_cn_path)
     VALUES
       (:source, :link, :title, :duration, :category, :status, :publishedTime,
        :textPath, :cnPath, :videoPath, :videoCnPath)`,
    {
      source,
      link,
      title,
      duration,
      category,
      status,
      publishedTime,
      textPath,
      cnPath,
      videoPath,
      videoCnPath,
    }
  );

  return {
    inserted: result.affectedRows > 0,
    id: result.insertId || null,
  };
}