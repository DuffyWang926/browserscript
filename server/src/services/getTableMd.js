import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pool, query } from '../db.js';

/**
 * Select the next Dankoe record for the Rednote workflow.
 *
 * Prefer the status=1 row with the earliest published_time after the latest
 * created_at among status=2 rows. If there is no such row (or no status=2
 * rows), fall back to the earliest status=1 row by created_at.
 *
 * @returns {Promise<{id: number, title: string|null, text_path: string|null}|null>}
 */
export async function getTableMd() {
  const [latestDoneRow] = await query(`
    SELECT MAX(UNIX_TIMESTAMP(created_at)) AS latest_status2_created_at
    FROM dankoe
    WHERE status = 2
  `);

  const latestStatus2CreatedAt = latestDoneRow?.latest_status2_created_at;
  const status1Rows = await query(`
    SELECT
      id,
      title,
      text_path,
      published_time,
      UNIX_TIMESTAMP(created_at) AS created_at_epoch
    FROM dankoe
    WHERE status = 1
    ORDER BY created_at ASC, id ASC
  `);

  if (status1Rows.length === 0) return null;

  const hasStatus2Rows = latestStatus2CreatedAt !== null && latestStatus2CreatedAt !== undefined;
  const newerPublishedRows = hasStatus2Rows
    ? status1Rows
        .filter((row) => row.published_time !== null
          && Number(row.published_time) > Number(latestStatus2CreatedAt))
        .sort((a, b) => Number(a.published_time) - Number(b.published_time) || a.id - b.id)
    : [];

  const selected = newerPublishedRows[0] ?? status1Rows[0];
  return {
    id: selected.id,
    title: selected.title,
    text_path: selected.text_path,
  };
}

const isDirectExecution = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  getTableMd()
    .then((record) => {
      if (!record) {
        console.error('没有 status=1 的数据，停止后续流程。');
        process.exitCode = 2;
        return;
      }
      console.log(JSON.stringify(record));
    })
    .catch((error) => {
      console.error(`查询 dankoe 数据失败：${error.message}`);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
