import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { makeBrowser, resolveCli, positive, delay } from '../utils/scrape.js';
import { insertSource, findSource } from '../server/src/services/getSource/handleSource.js';
import { pool } from '../server/src/db.js';

const DEFAULT_URL = 'https://www.toolify.ai/Best-trending-AI-Tools';

function unwrapPayload(value, key) {
  if (!value || typeof value !== 'object') return undefined;
  if (Object.hasOwn(value, key)) return value[key];
  for (const nested of [value.result, value.data, value.value]) {
    const payload = unwrapPayload(nested, key);
    if (payload !== undefined) return payload;
  }
  return undefined;
}

function parseBrowserResult(raw, key) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('opencli eval 未返回纯 JSON，无法安全解析页面数据');
  }
  if (value?.error) throw new Error(JSON.stringify(value.error));
  const payload = unwrapPayload(value, key);
  if (payload === undefined) throw new Error(`opencli eval 返回格式不兼容，缺少 ${key}`);
  return payload;
}

function normalizeRows(rows, limit) {
  if (!Array.isArray(rows)) throw new Error('Toolify 页面数据结构变化：未找到工具列表');
  const normalized = rows.map(row => {
    const title = String(row.title || '').trim();
    const url = String(row.url || '').trim();
    const description = String(row.description || '').trim();
    const growthText = String(row.growthRate || '').trim();
    const growthMatch = growthText.match(/^([\d,]+(?:\.\d+)?)\s*%$/);
    const growthRate = growthMatch ? Number(growthMatch[1].replaceAll(',', '')) : NaN;
    if (!title || !url || !description || !Number.isFinite(growthRate) || growthRate < 0) {
      throw new Error(`Toolify 工具条目字段无效：${title || '(无标题)'}`);
    }
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'www.toolify.ai') {
      throw new Error(`Toolify 工具详情 URL 不合法：${url}`);
    }
    return { rank: Number(row.rank), title, url, description, growthRate, growthText };
  });
  if (normalized.length < limit) throw new Error(`页面仅提取到 ${normalized.length} 条有效工具，少于要求的 ${limit} 条`);
  return normalized.sort((a, b) => b.growthRate - a.growthRate).slice(0, limit)
    .map((tool, index) => ({ ...tool, rank: index + 1 }));
}

export async function getData({
  url = DEFAULT_URL,
  limit = 10,
  timeout = 30000,
  opencli,
  browser: suppliedBrowser,
} = {}) {
  limit = positive(limit, 'limit', 100);
  timeout = positive(timeout, 'timeout', 300000);
  const page = new URL(url);
  if (page.protocol !== 'https:' || page.hostname !== 'www.toolify.ai' || page.pathname !== '/Best-trending-AI-Tools') {
    throw new Error('--url 必须是 Toolify Best-trending-AI-Tools 榜单 HTTPS 地址');
  }

  const browser = suppliedBrowser || makeBrowser(resolveCli(opencli), timeout);
  try {
    await browser.open(page.href);
    const deadline = Date.now() + timeout;
    let ready = false;
    while (Date.now() < deadline) {
      const state = await browser.state();
      if (process.env.STARTUP_WORKER_STRICT === '1' && /\b403\s+Forbidden\b|\bHTTP\s+403\b|\b429\s+Too Many Requests\b|\bHTTP\s+429\b|just a moment|checking your browser|verify you are human|managed challenge|attention required|enable javascript and cookies|(?:cloudflare|cf-chl-).{0,80}challenge|challenge.{0,80}(?:cloudflare|cf-chl-)/i.test(state)) {
        const error = new Error(`403/Cloudflare challenge at www.toolify.ai: ${state.slice(0, 500)}`);
        error.blockedHost = 'www.toolify.ai';
        throw error;
      }
      if (/Best-trending-AI-Tools/i.test(state) && /Toolify/i.test(state)) {
        ready = true;
        break;
      }
      await delay(300);
    }
    if (!ready) throw new Error('等待 Toolify 榜单加载超时');

    const sortRaw = await browser.eval(`(() => {
      const table = document.querySelector('table.commonTable');
      const header = table && [...table.querySelectorAll('th')].find(th => th.innerText.includes('Growth Rate'));
      const descending = header?.querySelector('.desc');
      if (!table || !descending) return { toolifySort: { ready: false } };
      if (!descending.classList.contains('actived')) descending.click();
      return { toolifySort: { ready: true, active: descending.classList.contains('actived') } };
    })()`);
    const sort = parseBrowserResult(sortRaw, 'toolifySort');
    if (!sort.ready) throw new Error('Toolify 榜单未找到 Growth Rate 降序控件');
    await delay(700);

    const dataRaw = await browser.eval(`(() => {
      const table = document.querySelector('table.commonTable');
      if (!table) return { toolifyRows: null };
      const rows = [...table.querySelectorAll('tbody tr')].map(tr => {
        const cells = [...tr.querySelectorAll('td')];
        const tool = cells[1];
        return {
          rank: cells[0]?.innerText.trim() || '',
          title: tool?.querySelector('a')?.innerText.trim() || '',
          url: tool?.querySelector('a')?.href || '',
          growthRate: cells[4]?.innerText.trim() || '',
          description: cells[5]?.innerText.trim() || ''
        };
      }).filter(row => row.title && row.url);
      return { toolifyRows: rows };
    })()`);
    const rows = parseBrowserResult(dataRaw, 'toolifyRows');
    const tools = normalizeRows(rows, limit);
    return { fetchedAt: new Date().toISOString(), source: page.href, sort: 'growthRate:desc', count: tools.length, tools };
  } finally {
    if (!suppliedBrowser) await browser.close().catch(error => console.error(`关闭浏览器会话失败：${error.message}`));
  }
}

export async function storeData(result) {
  if (!Array.isArray(result?.tools) || result.tools.length === 0) throw new Error('没有可保存的 Toolify 数据');
  const saved = [];
  const skipped = [];
  for (const tool of result.tools) {
    const existing = await findSource({ url: tool.url });
    if (existing.length) {
      skipped.push({ title: tool.title, url: tool.url, reason: 'url_exists', id: existing[0].id });
      continue;
    }
    const inserted = await insertSource({
      targetUrl: result.source,
      title: tool.title,
      url: tool.url,
      description: tool.description,
      recordTime: Date.now(),
      isRead: 0,
      score: tool.growthRate,
    });
    if (!inserted.inserted) throw new Error(`写入失败：${tool.title}`);
    saved.push({ title: tool.title, url: tool.url, growthRate: tool.growthRate, id: inserted.id });
  }
  return { savedCount: saved.length, skippedCount: skipped.length, saved, skipped };
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    url: { type: 'string', default: DEFAULT_URL },
    limit: { type: 'string', default: '10' },
    timeout: { type: 'string', default: '30000' },
    opencli: { type: 'string' },
  } });
  if (values.help) {
    console.log('node toolify/getData.js [--url https://www.toolify.ai/Best-trending-AI-Tools] [--limit 10] [--timeout 30000] [--opencli <JS或EXE入口>]\n按 Growth Rate 降序提取 Toolify 工具并写入 server/src/services/getSource/handleSource.js 对应的 get-source 表；按详情 URL 跳过已有记录。');
    return;
  }
  const result = await getData(values);
  const storage = await storeData(result);
  console.log(JSON.stringify({ ...result, storage }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
