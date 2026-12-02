import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

const root = dirname(fileURLToPath(import.meta.url));
const project = resolve(root, '..');
dotenv.config({ path: resolve(project, '.env'), quiet: true });
// Load the user's exported configuration with dotenv already initialized.
// Keep the original config file and its dependencies unchanged.
const source = (await readFile(resolve(project, 'config.js'), 'utf8'))
  .replace(/import\s+dotenv\s+from\s+['"]dotenv['"];?/, '')
  .replace(/dotenv\.config\(\);?/, '');
const { config } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const { host, port, user, password } = config.mysql;
const connection = await mysql.createConnection({ host, port, user, password });
try {
  // Separate schema prevents upstream migrations from touching webdata tables.
  await connection.query('CREATE DATABASE IF NOT EXISTS `wewe_rss` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
  const [rows] = await connection.query('SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = ?', ['wewe_rss']);
  if (rows[0].count > 0) console.log('wewe_rss 数据库已存在，后续只执行未应用的官方迁移。');
  const databaseUrl = `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/wewe_rss?connect_timeout=30&pool_timeout=30&socket_timeout=30`;
  const auth = randomBytes(24).toString('base64url');
  const env = `DATABASE_URL=${JSON.stringify(databaseUrl)}\nDATABASE_TYPE=mysql\nNODE_ENV=production\nHOST=127.0.0.1\nPORT=4000\nSERVER_ORIGIN_URL=http://127.0.0.1:4000\nFEED_MODE=fulltext\nENABLE_CLEAN_HTML=true\nAUTH_CODE=${auth}\nPLATFORM_URL=https://weread.111965.xyz\nCRON_EXPRESSION="35 5,17 * * *"\nUPDATE_DELAY_TIME=60\n`;
  await writeFile(resolve(root, 'wewe-rss/apps/server/.env'), env, { flag: 'wx', encoding: 'utf8' });
  console.log('MySQL 连接成功，独立数据库 wewe_rss 已就绪；服务配置已保存，凭证未输出。');
} finally { await connection.end(); }
