import { query } from '../db.js';

const TABLE = '`Crawl APP progress`';

const FILTER_FIELDS = new Set([
  'id',
  'app_name',
  'keyword',
  'crawl_date',
  'processed_count',
  'item_index',
  'status',
  'last_error',
  'last_crawled_at',
  'created_at',
  'updated_at',
]);

const WRITABLE_FIELDS = new Set([
  'app_name',
  'keyword',
  'crawl_date',
  'processed_count',
  'item_index',
  'status',
  'last_error',
  'last_crawled_at',
]);

const OPERATORS = new Map([
  ['eq', '='],
  ['ne', '<>'],
  ['gt', '>'],
  ['gte', '>='],
  ['lt', '<'],
  ['lte', '<='],
  ['like', 'LIKE'],
]);

function assertObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} 必须是对象`);
  }
}

function assertAllowedFields(fields, allowlist, name) {
  for (const field of Object.keys(fields)) {
    if (!allowlist.has(field)) throw new Error(`${name} 不支持字段：${field}`);
  }
}

function buildWhere(filters, bindings, prefix = 'filter') {
  assertObject(filters, '查询条件');
  assertAllowedFields(filters, FILTER_FIELDS, '查询条件');

  const conditions = [];
  let index = 0;

  for (const [field, value] of Object.entries(filters)) {
    const column = `\`${field}\``;
    const binding = `${prefix}${index++}`;

    if (value === null) {
      conditions.push(`${column} IS NULL`);
      continue;
    }

    if (Array.isArray(value)) {
      if (value.length === 0) {
        conditions.push('1 = 0');
      } else {
        const placeholders = value.map((item, itemIndex) => {
          const itemBinding = `${binding}_${itemIndex}`;
          bindings[itemBinding] = item;
          return `:${itemBinding}`;
        });
        conditions.push(`${column} IN (${placeholders.join(', ')})`);
      }
      continue;
    }

    if (typeof value === 'object') {
      const operators = Object.entries(value);
      if (operators.length === 0) throw new Error(`查询条件 ${field} 不能为空`);

      for (const [operator, operand] of operators) {
        if (operator === 'in') {
          if (!Array.isArray(operand)) throw new Error(`${field}.in 必须是数组`);
          if (operand.length === 0) {
            conditions.push('1 = 0');
          } else {
            const placeholders = operand.map((item, itemIndex) => {
              const itemBinding = `${binding}_in_${itemIndex}`;
              bindings[itemBinding] = item;
              return `:${itemBinding}`;
            });
            conditions.push(`${column} IN (${placeholders.join(', ')})`);
          }
          continue;
        }

        if (operator === 'isNull') {
          if (typeof operand !== 'boolean') throw new Error(`${field}.isNull 必须是布尔值`);
          conditions.push(`${column} IS ${operand ? '' : 'NOT '}NULL`);
          continue;
        }

        const sqlOperator = OPERATORS.get(operator);
        if (!sqlOperator) throw new Error(`${field} 不支持查询操作符：${operator}`);
        if (operand === null) {
          conditions.push(`${column} ${operator === 'ne' ? 'IS NOT' : 'IS'} NULL`);
          continue;
        }

        const operatorBinding = `${binding}_${operator}`;
        bindings[operatorBinding] = operand;
        conditions.push(`${column} ${sqlOperator} :${operatorBinding}`);
      }
      continue;
    }

    bindings[binding] = value;
    conditions.push(`${column} = :${binding}`);
  }

  return conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
}

function pickWritableFields(values, name) {
  assertObject(values, name);
  assertAllowedFields(values, WRITABLE_FIELDS, name);
  const entries = Object.entries(values).filter(([, value]) => value !== undefined);
  if (entries.length === 0) throw new Error(`${name} 至少需要一个有效字段`);
  return entries;
}

/**
 * 按任意字段组合查询进度。标量表示等值；数组表示 IN；对象可用
 * eq/ne/gt/gte/lt/lte/like/in/isNull 操作符。空条件会返回全部记录。
 * @example findCrawlAppProgress({ app_name: 'rednote', status: ['pending', 'failed'] })
 * @example findCrawlAppProgress({ crawl_date: { gte: '2026-10-01', lte: '2026-10-20' } })
 */
export async function findCrawlAppProgress(filters = {}) {
  const bindings = {};
  const where = buildWhere(filters, bindings);
  return query(
    `SELECT * FROM ${TABLE} ${where} ORDER BY crawl_date DESC, id DESC`,
    bindings,
  );
}

/** 插入进度记录；数据库默认值负责初始化状态、计数和时间戳。 */
export async function insertCrawlAppProgress(values = {}) {
  const entries = pickWritableFields(values, '插入数据');
  const row = Object.fromEntries(entries);
  for (const required of ['app_name', 'keyword', 'crawl_date']) {
    if (row[required] == null || row[required] === '') {
      throw new Error(`insertCrawlAppProgress: ${required} 是必填字段`);
    }
  }

  const bindings = {};
  const columns = entries.map(([field]) => `\`${field}\``);
  const placeholders = entries.map(([field, value], index) => {
    const binding = `value${index}`;
    bindings[binding] = value;
    return `:${binding}`;
  });
  const result = await query(
    `INSERT INTO ${TABLE} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
    bindings,
  );
  return { inserted: result.affectedRows > 0, id: result.insertId || null };
}

/**
 * 新建或更新 APP、关键词、爬取日期对应的进度记录。
 * 依赖这三个字段的唯一索引；重复任务会更新传入的进度字段。
 */
export async function saveCrawlAppProgress(values = {}) {
  const entries = pickWritableFields(values, '进度数据');
  const row = Object.fromEntries(entries);
  const keyFields = ['app_name', 'keyword', 'crawl_date'];
  for (const required of keyFields) {
    if (row[required] == null || row[required] === '') {
      throw new Error(`saveCrawlAppProgress: ${required} 是必填字段`);
    }
  }

  const insertEntries = [...entries];
  if (!Object.hasOwn(row, 'last_crawled_at')) insertEntries.push(['last_crawled_at', undefined]);

  const bindings = {};
  const columns = insertEntries.map(([field]) => `\`${field}\``);
  const placeholders = insertEntries.map(([field, value], index) => {
    if (field === 'last_crawled_at' && value === undefined) return 'NOW()';
    const binding = `value${index}`;
    bindings[binding] = value;
    return `:${binding}`;
  });
  const updates = entries
    .filter(([field]) => !keyFields.includes(field))
    .map(([field], index) => `\`${field}\` = :update${index}`);
  entries
    .filter(([field]) => !keyFields.includes(field))
    .forEach(([, value], index) => { bindings[`update${index}`] = value; });
  updates.push('`last_crawled_at` = NOW()');

  await query(
    `INSERT INTO ${TABLE} (${columns.join(', ')})
     VALUES (${placeholders.join(', ')})
     ON DUPLICATE KEY UPDATE ${updates.join(', ')}`,
    bindings,
  );
  const rows = await findCrawlAppProgress({
    app_name: row.app_name,
    keyword: row.keyword,
    crawl_date: row.crawl_date,
  });
  return rows[0] || null;
}

/** 按动态筛选条件更新；不允许空条件，避免误更新整张表。 */
export async function updateCrawlAppProgress(filters, values) {
  assertObject(filters, '更新条件');
  if (Object.keys(filters).length === 0) throw new Error('更新条件不能为空');

  const entries = pickWritableFields(values, '更新数据');
  const bindings = {};
  const assignments = entries.map(([field, value], index) => {
    const binding = `set${index}`;
    bindings[binding] = value;
    return `\`${field}\` = :${binding}`;
  });
  const where = buildWhere(filters, bindings);
  const result = await query(
    `UPDATE ${TABLE} SET ${assignments.join(', ')} ${where}`,
    bindings,
  );
  return { affectedRows: result.affectedRows };
}

/** 按动态筛选条件删除；不允许空条件，避免误删整张表。 */
export async function deleteCrawlAppProgress(filters) {
  assertObject(filters, '删除条件');
  if (Object.keys(filters).length === 0) throw new Error('删除条件不能为空');

  const bindings = {};
  const where = buildWhere(filters, bindings);
  const result = await query(`DELETE FROM ${TABLE} ${where}`, bindings);
  return { affectedRows: result.affectedRows };
}
