import { pathToFileURL } from 'node:url';
import { query, pool } from '../../db.js';

const TABLE = '`novel`';
const ALLOWED_FIELDS = new Set(['novel_name', 'platform', 'crawl_date']);

export async function createNovelTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      novel_name VARCHAR(255) NOT NULL,
      platform VARCHAR(100) NOT NULL,
      crawl_date DATE NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_novel_name_platform (novel_name, platform)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} 不能为空`);
  }
  return value.trim();
}

function shanghaiDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export async function createNovel({ novelName, platform, crawlDate = shanghaiDate() } = {}) {
  const name = requireText(novelName, 'novelName');
  const source = requireText(platform, 'platform');
  const date = requireText(crawlDate, 'crawlDate');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('crawlDate 必须使用 YYYY-MM-DD 格式');
  }

  const result = await query(
    `INSERT INTO ${TABLE} (novel_name, platform, crawl_date)
     VALUES (:novelName, :platform, :crawlDate)`,
    { novelName: name, platform: source, crawlDate: date }
  );
  return { inserted: result.affectedRows > 0, id: result.insertId || null };
}

export async function getNovelById(id) {
  if (id === undefined || id === null || id === '') throw new Error('id 不能为空');
  const rows = await query(
    `SELECT id, novel_name AS novelName, platform, DATE_FORMAT(crawl_date, '%Y-%m-%d') AS crawlDate
     FROM ${TABLE} WHERE id = :id LIMIT 1`,
    { id }
  );
  return rows[0] || null;
}

export async function findNovel(novelName, platform) {
  const name = requireText(novelName, 'novelName');
  const source = requireText(platform, 'platform');
  const rows = await query(
    `SELECT id, novel_name AS novelName, platform, DATE_FORMAT(crawl_date, '%Y-%m-%d') AS crawlDate
     FROM ${TABLE} WHERE novel_name = :novelName AND platform = :platform LIMIT 1`,
    { novelName: name, platform: source }
  );
  return rows[0] || null;
}

export async function listNovels(filters = {}) {
  const conditions = [];
  const bindings = {};
  for (const [field, value] of Object.entries(filters)) {
    if (!ALLOWED_FIELDS.has(field) || value === undefined) continue;
    const binding = `value${conditions.length}`;
    conditions.push(`\`${field}\` = :${binding}`);
    bindings[binding] = value;
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return query(
    `SELECT id, novel_name AS novelName, platform, DATE_FORMAT(crawl_date, '%Y-%m-%d') AS crawlDate
     FROM ${TABLE} ${where} ORDER BY id`,
    bindings
  );
}

export async function updateNovel(id, fields = {}) {
  if (id === undefined || id === null || id === '') throw new Error('id 不能为空');
  const assignments = [];
  const bindings = { id };
  for (const [field, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(field) || value === undefined) continue;
    const binding = `value${assignments.length}`;
    assignments.push(`\`${field}\` = :${binding}`);
    bindings[binding] = value;
  }
  if (!assignments.length) throw new Error('没有可更新的字段');
  const result = await query(
    `UPDATE ${TABLE} SET ${assignments.join(', ')} WHERE id = :id`,
    bindings
  );
  return { updated: result.affectedRows > 0, affectedRows: result.affectedRows };
}

export async function deleteNovel(id) {
  if (id === undefined || id === null || id === '') throw new Error('id 不能为空');
  const result = await query(`DELETE FROM ${TABLE} WHERE id = :id`, { id });
  return { deleted: result.affectedRows > 0, affectedRows: result.affectedRows };
}

function getOption(args, name) {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

async function runCli(args) {
  const [command, ...options] = args;
  if (command === 'init') {
    await createNovelTable();
    console.log(JSON.stringify({ initialized: true }));
    return;
  }
  if (command === 'check') {
    const novel = await findNovel(getOption(options, 'title'), getOption(options, 'platform'));
    console.log(JSON.stringify(novel));
    return;
  }
  if (command === 'save') {
    const result = await createNovel({
      novelName: getOption(options, 'title'),
      platform: getOption(options, 'platform'),
      crawlDate: getOption(options, 'crawl-date'),
    });
    console.log(JSON.stringify(result));
    return;
  }
  throw new Error('用法: handle-novel.js <init|check|save> [--title NAME] [--platform SOURCE] [--crawl-date YYYY-MM-DD]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
