import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import utils from '../utils/utils.js';

const DEFAULT_URL = 'https://www.producthunt.com/?bc=1';
const SESSION = 'producthunt-today-data';

function validateUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('url 必须是有效的 Product Hunt 首页地址');
  }

  if (url.protocol !== 'https:' || url.hostname !== 'www.producthunt.com' || url.pathname !== '/' || url.searchParams.get('bc') !== '1') {
    throw new Error('url 必须是 https://www.producthunt.com/?bc=1');
  }
  return DEFAULT_URL;
}

const pageExpression = `JSON.stringify([...document.querySelectorAll('a')].filter(anchor => anchor.getAttribute('href')?.startsWith('/products/')).map(anchor => { const card = anchor.closest('section'); if (!card) return null; const url = new URL(anchor.getAttribute('href'), location.origin); if (url.search || url.hash) return null; const description = [...card.querySelectorAll('span')].find(element => element.classList.contains('text-secondary') && element.classList.contains('text-base')); const topic = [...card.querySelectorAll('a')].find(link => link.getAttribute('href')?.startsWith('/topics/') && link.textContent.trim()); return { title: anchor.textContent.trim().replace(/^\\d+\\.\\s*/, ''), link: url.href, description: description?.textContent.trim() || '', tag: topic?.textContent.trim() || '' }; }).filter(Boolean))`;

function parsePageResult(output) {
  for (let start = output.lastIndexOf('['); start >= 0; start = output.lastIndexOf('[', start - 1)) {
    try {
      const result = JSON.parse(output.slice(start).trim());
      if (Array.isArray(result)) return result;
    } catch {
      // Keep looking; opencli's session and wait messages may contain brackets.
    }
  }
  throw new Error('opencli 未返回有效的 Product Hunt 数据列表');
}

export async function getTodayData(url = DEFAULT_URL, { opencli = utils.opencli } = {}) {
  const pageUrl = validateUrl(url);
  const command = [
    `browser ${SESSION} open "${pageUrl}" --window background`,
    `opencli browser ${SESSION} wait selector "section" --timeout 20000`,
    `opencli browser ${SESSION} eval "${pageExpression}"`,
  ].join(' && ');

  const raw = await opencli(command, { silent: true });
  if (process.env.STARTUP_WORKER_STRICT === '1' && /\b403\s+Forbidden\b|\bHTTP\s+403\b|\b429\s+Too Many Requests\b|\bHTTP\s+429\b|just a moment|checking your browser|verify you are human|managed challenge|attention required|enable javascript and cookies|(?:cloudflare|cf-chl-).{0,80}challenge|challenge.{0,80}(?:cloudflare|cf-chl-)/i.test(raw)) {
    const error = new Error(`403/Cloudflare challenge at www.producthunt.com: ${raw.slice(0, 500)}`);
    error.blockedHost = 'www.producthunt.com';
    throw error;
  }
  const rows = parsePageResult(raw);
  if (!rows.length) throw new Error('Product Hunt 页面没有找到产品数据');

  return rows.map((row, index) => {
    if (!row || typeof row.title !== 'string' || typeof row.link !== 'string'
      || typeof row.description !== 'string' || typeof row.tag !== 'string') {
      throw new Error(`Product Hunt 第 ${index + 1} 条产品数据缺少必要字段`);
    }
    return row;
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    url: { type: 'string', default: DEFAULT_URL },
  } });

  if (values.help) {
    console.log('node productHunt/getTodayData.js [--url "https://www.producthunt.com/?bc=1"]\n输出 Product Hunt 今日产品列表 JSON。');
    return;
  }

  console.log(JSON.stringify(await getTodayData(values.url), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
