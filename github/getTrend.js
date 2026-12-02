import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import utils from '../utils/utils.js';

const DEFAULT_URL = 'https://github.com/trending';

function validateUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('url 必须是有效的 GitHub Trending 地址');
  }

  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.pathname.replace(/\/$/, '') !== '/trending') {
    throw new Error('url 必须是 https://github.com/trending');
  }
}

function parseAdapterOutput(output) {
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`opencli 未返回有效 JSON：${error.message}`);
  }
}

export async function getTrend(url = DEFAULT_URL, { opencliFile = utils.opencliFile } = {}) {
  validateUrl(url);

  // Use the existing read-only GitHub Trending adapter; the page URL is validated
  // above and is never interpolated into a shell command.
  const output = await opencliFile([
    'github-trending', 'repos', '--limit', '25', '--since', 'daily', '--format', 'json',
  ], { silent: true });
  if (process.env.STARTUP_WORKER_STRICT === '1'
    && /\b403\s+Forbidden\b|\bHTTP\s+403\b|\b429\s+Too Many Requests\b|\bHTTP\s+429\b|just a moment|checking your browser|verify you are human|managed challenge|attention required|enable javascript and cookies|(?:cloudflare|cf-chl-).{0,80}challenge|challenge.{0,80}(?:cloudflare|cf-chl-)/i.test(output)) {
    const error = new Error(`403/Cloudflare challenge at github.com: ${output.slice(0, 500)}`);
    error.blockedHost = 'github.com';
    throw error;
  }
  const rows = parseAdapterOutput(output);
  if (!Array.isArray(rows)) throw new Error('opencli 返回的数据不是列表');

  return rows.map((row, index) => {
    if (!row || typeof row.repo !== 'string' || !Number.isFinite(row.stars) || !Number.isFinite(row.starsSince)) {
      throw new Error(`opencli 第 ${index + 1} 条 Trending 数据缺少仓库名或星标数字`);
    }
    return {
      title: row.repo,
      description: typeof row.description === 'string' ? row.description : '',
      stars: row.stars,
      addedStars: row.starsSince,
    };
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    url: { type: 'string', default: DEFAULT_URL },
  } });

  if (values.help) {
    console.log('node github/getTrend.js [--url https://github.com/trending]\n输出 GitHub Trending 当日仓库列表 JSON。');
    return;
  }

  console.log(JSON.stringify(await getTrend(values.url), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
