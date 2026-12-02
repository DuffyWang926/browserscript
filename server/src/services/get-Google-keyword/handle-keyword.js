import { pathToFileURL } from 'node:url';
import { pool, query } from '../../db.js';

const TABLE = '`google-keyword`';
const METRIC_FIELDS = new Set(['query_result', 'traffic', 'difficulty']);

export async function createGoogleKeywordTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      keyword VARCHAR(512) NOT NULL,
      query_time DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      query_result BIGINT UNSIGNED NULL,
      traffic BIGINT UNSIGNED NULL,
      difficulty DECIMAL(5,2) NULL,
      PRIMARY KEY (id),
      KEY idx_google_keyword_keyword (keyword),
      KEY idx_google_keyword_query_time (query_time)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

function normalizeKeyword(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('keyword 不能为空');
  }
  const keyword = value.trim().toLocaleLowerCase();
  if (keyword.length > 512) throw new Error('keyword 不能超过 512 个字符');
  return keyword;
}

function validateId(id) {
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('id 必须是正整数');
  return value;
}

function validateMetric(field, value) {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${field} 必须是非负数或 null`);
  if (field === 'query_result' || field === 'traffic') {
    if (!Number.isSafeInteger(number)) throw new Error(`${field} 必须是非负整数或 null`);
  }
  if (field === 'difficulty' && number > 100) throw new Error('difficulty 必须在 0 到 100 之间');
  return number;
}

/** 新增一条关键词采集记录；不按关键词去重，以保留重复提示词及采集历史。 */
export async function createGoogleKeyword(params = {}) {
  const keyword = normalizeKeyword(params.keyword);
  const queryTime = params.query_time ?? params.queryTime ?? null;
  const values = {};
  for (const field of METRIC_FIELDS) {
    const camelField = field.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
    values[field] = validateMetric(field, params[field] ?? params[camelField] ?? null);
  }

  const result = await query(
    `INSERT INTO ${TABLE} (keyword, query_time, query_result, traffic, difficulty)
     VALUES (:keyword, COALESCE(:queryTime, CURRENT_TIMESTAMP(3)), :queryResult, :traffic, :difficulty)`,
    {
      keyword,
      queryTime,
      queryResult: values.query_result,
      traffic: values.traffic,
      difficulty: values.difficulty,
    }
  );
  return { id: Number(result.insertId), keyword, inserted: result.affectedRows > 0 };
}

/** 按 id 读取一条关键词记录。 */
export async function getGoogleKeywordById(id) {
  const rows = await query(`SELECT * FROM ${TABLE} WHERE id = :id LIMIT 1`, { id: validateId(id) });
  return rows[0] || null;
}

/** 按关键词筛选记录，不传筛选条件时返回全部记录。 */
export async function listGoogleKeywords(filters = {}) {
  const conditions = [];
  const bindings = {};
  if (filters.keyword !== undefined) {
    conditions.push('keyword = :keyword');
    bindings.keyword = normalizeKeyword(filters.keyword);
  }
  if (filters.query_time !== undefined || filters.queryTime !== undefined) {
    conditions.push('query_time = :queryTime');
    bindings.queryTime = filters.query_time ?? filters.queryTime;
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return query(`SELECT * FROM ${TABLE} ${where} ORDER BY query_time DESC, id DESC`, bindings);
}

/** 更新关键词或指标字段；未提供的字段不变，指标可设为 null。 */
export async function updateGoogleKeyword(id, fields = {}) {
  const assignments = [];
  const bindings = { id: validateId(id) };
  if (fields.keyword !== undefined) {
    assignments.push('keyword = :keyword');
    bindings.keyword = normalizeKeyword(fields.keyword);
  }
  if (fields.query_time !== undefined || fields.queryTime !== undefined) {
    assignments.push('query_time = :queryTime');
    bindings.queryTime = fields.query_time ?? fields.queryTime;
  }
  for (const field of METRIC_FIELDS) {
    const camelField = field.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
    const value = fields[field] !== undefined ? fields[field] : fields[camelField];
    if (value === undefined) continue;
    const binding = field.replace('_', '');
    assignments.push(`\`${field}\` = :${binding}`);
    bindings[binding] = validateMetric(field, value);
  }
  if (!assignments.length) throw new Error('没有可更新的字段');
  const result = await query(`UPDATE ${TABLE} SET ${assignments.join(', ')} WHERE id = :id`, bindings);
  return { id: bindings.id, updated: result.affectedRows > 0, affectedRows: result.affectedRows };
}

/** 按 id 删除一条关键词记录。 */
export async function deleteGoogleKeyword(id) {
  const result = await query(`DELETE FROM ${TABLE} WHERE id = :id`, { id: validateId(id) });
  return { deleted: result.affectedRows > 0, affectedRows: result.affectedRows };
}

async function runCli(args) {
  const [command] = args;
  if (command === 'init') {
    await createGoogleKeywordTable();
    console.log(JSON.stringify({ initialized: true, table: 'google-keyword' }));
    return;
  }
  throw new Error('用法: node handle-keyword.js <init>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2))
    .catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
