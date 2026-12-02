import { query } from '../../db.js';

const PRODUCT_TABLE = '`choose product`';
const DAILY_TABLE = '`choose product daily`';
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function requirePositiveSafeInteger(value, fieldName) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`${fieldName} 必须是正整数`);
  }
  return number;
}

function requireNonNegativeSafeInteger(value, fieldName) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`${fieldName} 必须是非负整数`);
  }
  return number;
}

function getShanghaiDayTimestamp(timestamp) {
  return Math.floor((timestamp + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS
    - SHANGHAI_OFFSET_MS;
}

function calculateGrowth(start, current) {
  if (start == null || current == null) return null;
  return (BigInt(current) - BigInt(start)).toString();
}

/**
 * 新增一个选品商品。
 * @param {{productName: string, productUrl?: string|null, sourcePlatform?: string, sourceAccountName?: string|null, sourceAccountId?: string|null}} params
 * @returns {Promise<{id: number, createdAt: number}>}
 */
export async function createProduct(params = {}) {
  const productName = typeof params.productName === 'string' ? params.productName.trim() : '';
  if (!productName) throw new Error('商品名称不能为空');
  if (productName.length > 255) throw new Error('商品名称不能超过 255 个字符');

  const productUrl = params.productUrl == null ? null : String(params.productUrl).trim();
  if (productUrl && productUrl.length > 2048) throw new Error('商品链接不能超过 2048 个字符');

  const sourcePlatform = params.sourcePlatform == null ? '小红书' : String(params.sourcePlatform).trim();
  if (!sourcePlatform || sourcePlatform.length > 30) throw new Error('来源平台不能为空且不能超过 30 个字符');

  const sourceAccountName = params.sourceAccountName == null
    ? null
    : String(params.sourceAccountName).trim();
  const sourceAccountId = params.sourceAccountId == null
    ? null
    : String(params.sourceAccountId).trim();
  if (sourceAccountName?.length > 255) throw new Error('来源账号名称不能超过 255 个字符');
  if (sourceAccountId?.length > 128) throw new Error('来源账号 ID 不能超过 128 个字符');

  const now = Date.now();
  const result = await query(
    `INSERT INTO ${PRODUCT_TABLE}
      (source_platform, product_name, product_url, source_account_name, source_account_id, created_at, updated_at)
     VALUES
      (:sourcePlatform, :productName, :productUrl, :sourceAccountName, :sourceAccountId, :createdAt, :updatedAt)`,
    {
      sourcePlatform,
      productName,
      productUrl: productUrl || null,
      sourceAccountName: sourceAccountName || null,
      sourceAccountId: sourceAccountId || null,
      createdAt: now,
      updatedAt: now,
    }
  );

  return { id: Number(result.insertId), createdAt: now };
}

/**
 * 按商品链接查找已有商品。
 * @param {string} productUrl
 * @returns {Promise<object|null>}
 */
export async function findProductByUrl(productUrl, sourcePlatform) {
  const url = typeof productUrl === 'string' ? productUrl.trim() : '';
  if (!url) throw new Error('商品链接不能为空');
  const platform = sourcePlatform == null ? null : String(sourcePlatform).trim();
  if (platform !== null && (!platform || platform.length > 30)) {
    throw new Error('来源平台不能为空且不能超过 30 个字符');
  }
  const platformFilter = platform === null ? '' : ' AND source_platform = :sourcePlatform';
  const values = platform === null
    ? { productUrl: url }
    : { productUrl: url, sourcePlatform: platform };

  const rows = await query(
    `SELECT id, source_platform, product_name, product_url,
            source_account_name, source_account_id, created_at, updated_at
     FROM ${PRODUCT_TABLE}
     WHERE product_url = :productUrl
       ${platformFilter}
     ORDER BY id ASC
     LIMIT 2`,
    values
  );
  if (rows.length > 1) throw new Error(`商品链接匹配到多条记录，请先清理重复数据：${url}`);
  return rows[0] || null;
}

/** 更新商品名称、链接和平台信息。 */
export async function updateProduct(params = {}) {
  const id = requirePositiveSafeInteger(params.id, 'id');
  const productName = typeof params.productName === 'string' ? params.productName.trim() : '';
  if (!productName) throw new Error('商品名称不能为空');
  if (productName.length > 255) throw new Error('商品名称不能超过 255 个字符');

  const productUrl = params.productUrl == null ? null : String(params.productUrl).trim();
  if (productUrl && productUrl.length > 2048) throw new Error('商品链接不能超过 2048 个字符');
  const sourcePlatform = params.sourcePlatform == null ? '小红书' : String(params.sourcePlatform).trim();
  if (!sourcePlatform || sourcePlatform.length > 30) throw new Error('来源平台不能为空且不能超过 30 个字符');

  const updatedAt = Date.now();
  const result = await query(
    `UPDATE ${PRODUCT_TABLE}
     SET source_platform = :sourcePlatform,
         product_name = :productName,
         product_url = :productUrl,
         updated_at = :updatedAt
     WHERE id = :id`,
    { id, sourcePlatform, productName, productUrl: productUrl || null, updatedAt }
  );
  if (!result.affectedRows) throw new Error(`商品不存在，无法更新：${id}`);
  return { id, updatedAt };
}

/**
 * 新增或更新商品当天的数量记录。同一商品同一上海日期只保留一条。
 * @param {{productId: number|string, quantity: number|string, recordTime?: number}} params
 * @returns {Promise<{productId: number, recordDay: number, recordTime: number, quantity: number}>}
 */
export async function upsertDailyQuantity(params = {}) {
  const productId = requirePositiveSafeInteger(params.productId, 'productId');
  const quantity = requireNonNegativeSafeInteger(params.quantity, 'quantity');
  const recordTime = params.recordTime == null
    ? Date.now()
    : requireNonNegativeSafeInteger(params.recordTime, 'recordTime');
  const recordDay = getShanghaiDayTimestamp(recordTime);

  await query(
    `INSERT INTO ${DAILY_TABLE} (product_id, record_day, record_time, quantity)
     VALUES (:productId, :recordDay, :recordTime, :quantity)
     ON DUPLICATE KEY UPDATE
       record_time = VALUES(record_time),
       quantity = VALUES(quantity)`,
    { productId, recordDay, recordTime, quantity }
  );

  return { productId, recordDay, recordTime, quantity };
}

/** 按已有商品链接找到商品，并新增或更新该商品当天的数量。 */
export async function upsertDailyQuantityByProductUrl(params = {}) {
  const product = await findProductByUrl(params.productUrl);
  if (!product) return { found: false, product: null, dailyQuantity: null };

  const dailyQuantity = await upsertDailyQuantity({
    productId: product.id,
    quantity: params.quantity,
    recordTime: params.recordTime,
  });
  return { found: true, product, dailyQuantity };
}

/** 按平台和商品链接查重；更新或新增商品后，写入该商品当天的数量。 */
export async function upsertProductWithDailyQuantity(params = {}) {
  const productName = typeof params.productName === 'string' ? params.productName.trim() : '';
  if (!productName) throw new Error('商品名称不能为空');
  const productUrl = typeof params.productUrl === 'string' ? params.productUrl.trim() : '';
  if (!productUrl) throw new Error('商品链接不能为空');
  const sourcePlatform = params.sourcePlatform == null ? '小红书' : String(params.sourcePlatform).trim();
  if (!sourcePlatform || sourcePlatform.length > 30) throw new Error('来源平台不能为空且不能超过 30 个字符');

  const existing = await findProductByUrl(productUrl, sourcePlatform);
  let product;
  let action;
  if (existing) {
    await updateProduct({ id: existing.id, productName, productUrl, sourcePlatform });
    product = { ...existing, product_name: productName, product_url: productUrl, source_platform: sourcePlatform };
    action = 'updated';
  } else {
    const created = await createProduct({ productName, productUrl, sourcePlatform });
    product = { id: created.id, product_name: productName, product_url: productUrl, source_platform: sourcePlatform };
    action = 'inserted';
  }

  const dailyQuantity = await upsertDailyQuantity({
    productId: product.id,
    quantity: params.quantity,
    recordTime: params.recordTime,
  });
  return { action, product, dailyQuantity };
}

/**
 * 查询商品列表，并附带首日数量、当前数量及累计增长量。
 * @returns {Promise<Array<object>>}
 */
export async function listProducts() {
  const rows = await query(`
    SELECT
      p.id,
      p.source_platform,
      p.product_name,
      p.product_url,
      p.source_account_name,
      p.source_account_id,
      p.created_at,
      p.updated_at,
      first_record.record_day AS start_record_day,
      first_record.quantity AS start_quantity,
      current_record.record_day AS current_record_day,
      current_record.quantity AS current_quantity
    FROM ${PRODUCT_TABLE} AS p
    LEFT JOIN ${DAILY_TABLE} AS first_record
      ON first_record.product_id = p.id
      AND first_record.record_day = (
        SELECT MIN(first_daily.record_day)
        FROM ${DAILY_TABLE} AS first_daily
        WHERE first_daily.product_id = p.id
      )
    LEFT JOIN ${DAILY_TABLE} AS current_record
      ON current_record.product_id = p.id
      AND current_record.record_day = (
        SELECT MAX(current_daily.record_day)
        FROM ${DAILY_TABLE} AS current_daily
        WHERE current_daily.product_id = p.id
      )
    ORDER BY p.created_at DESC, p.id DESC
  `);

  return rows.map((row) => ({
    ...row,
    growth_quantity: calculateGrowth(row.start_quantity, row.current_quantity),
  }));
}

/**
 * 查询单个商品的每日数量趋势，并计算日增长和相对首日的累计增长。
 * @param {number|string} productId
 * @returns {Promise<Array<object>>}
 */
export async function getProductQuantityTrend(productId) {
  const id = requirePositiveSafeInteger(productId, 'productId');
  const rows = await query(
    `SELECT record_day, record_time, quantity
     FROM ${DAILY_TABLE}
     WHERE product_id = :productId
     ORDER BY record_day ASC`,
    { productId: id }
  );

  if (!rows.length) return [];
  const startQuantity = BigInt(rows[0].quantity);

  return rows.map((row, index) => {
    const quantity = BigInt(row.quantity);
    const previousQuantity = index === 0 ? null : BigInt(rows[index - 1].quantity);
    return {
      record_day: row.record_day,
      record_time: row.record_time,
      quantity: quantity.toString(),
      daily_growth: previousQuantity === null ? null : (quantity - previousQuantity).toString(),
      growth_from_start: (quantity - startQuantity).toString(),
    };
  });
}
