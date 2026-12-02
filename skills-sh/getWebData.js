import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { makeBrowser, resolveCli, positive, delay } from '../utils/scrape.js';
const { hasCrawledData } = createRequire(import.meta.url)('../../openclawSkills/backend/services/import-scraped-data.js');

// 页面显示值如 3.7M 为近似数。
export function parseInstalls(value) {
  const match = String(value).replaceAll(',', '').trim().match(/^(\d+(?:\.\d+)?)\s*([KMB])?$/i);
  if (!match) throw new Error('无法解析页面安装量: ' + value);
  const number = Math.round(Number(match[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[match[2]?.toUpperCase()] || 1));
  if (!Number.isSafeInteger(number)) throw new Error('安装量超出范围');
  return number;
}

async function readEvalPayload(browser, expression) {
  let value;
  try { value = JSON.parse(await browser.eval(expression)); }
  catch { throw new Error('opencli eval 未返回纯 JSON；请检查当前版本的输出格式。'); }
  if (value?.error) throw new Error(JSON.stringify(value.error));
  for (const result of [value, value?.result, value?.data, value?.value]) {
    if (result && Object.hasOwn(result, 'scrapePayload')) return result.scrapePayload;
  }
  throw new Error('opencli eval 返回格式不兼容，缺少 scrapePayload。');
}

// Read loaded skill cards from the live DOM, including cards just outside the viewport.
// Their DOM order is the order used here; ranking labels are ignored.
async function readVisibleSkills(browser) {
  const payload = await readEvalPayload(browser, `(() => ({ scrapePayload: Array.from(document.querySelectorAll('a')).flatMap(link => {
    const name = link.querySelector('h3')?.textContent?.trim() || '';
    const repo = link.querySelector('p')?.textContent?.trim() || '';
    const classes = link.className?.toString?.() || '';
    if (!name || !repo || (!classes.split(/\\s+/).includes('group') && !link.matches('a.group'))) return [];
    const rect = link.getBoundingClientRect();
    const install = link.querySelector('span.font-mono')?.textContent?.trim() ||
      Array.from(link.children).filter(child => child.tagName === 'DIV').at(-1)?.querySelector('span')?.textContent?.trim() || '';
    return [{ href: link.href, name, repo, installs: install, top: rect.top }];
  }).sort((a, b) => a.top - b.top).map(({ top, ...skill }) => skill) }))()`);
  if (!Array.isArray(payload)) throw new Error('DOM 查询未返回技能数组');
  return payload.map(skill => {
    const result = { ...skill, githubUrl: /^[\w.-]+\/[\w.-]+$/.test(skill.repo)
      ? 'https://github.com/' + skill.repo : null };
    return result;
  });
}

async function readScrollMetrics(browser) {
  const payload = await readEvalPayload(browser, `(() => ({ scrapePayload: {
    scrollY: Math.round(window.scrollY),
    viewportHeight: window.innerHeight,
    scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0)
  } }))()`);
  if (!payload || !Number.isFinite(payload.scrollY) || !Number.isFinite(payload.viewportHeight) ||
      !Number.isFinite(payload.scrollHeight)) throw new Error('DOM 查询未返回有效滚动位置');
  return payload;
}

async function readPageDiagnostics(browser) {
  return readEvalPayload(browser, `(() => ({ scrapePayload: {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    scrollY: Math.round(window.scrollY),
    viewportHeight: window.innerHeight,
    scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
    bodyText: (document.body?.innerText || '').slice(0, 800),
    groupLinkCount: document.querySelectorAll('a.group').length,
    visibleGroupLinkCount: Array.from(document.querySelectorAll('a.group')).filter(link => {
      const rect = link.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }).length,
    anchors: Array.from(document.querySelectorAll('a')).slice(0, 20).map(link => {
      const rect = link.getBoundingClientRect();
      return {
        href: link.href,
        text: (link.innerText || '').trim().slice(0, 240),
        className: String(link.className || '').slice(0, 240),
        h3: link.querySelector('h3')?.textContent?.trim() || '',
        p: link.querySelector('p')?.textContent?.trim() || '',
        visible: rect.bottom > 0 && rect.top < window.innerHeight,
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom)
      };
    }),
    groupLinks: Array.from(document.querySelectorAll('a.group')).slice(0, 20).map(link => {
      const rect = link.getBoundingClientRect();
      let parent = link.parentElement;
      const scrollParents = [];
      while (parent && scrollParents.length < 5) {
        const style = getComputedStyle(parent);
        if (/(auto|scroll)/.test(style.overflowY + ' ' + style.overflow)) {
          scrollParents.push({ tag: parent.tagName, className: String(parent.className || '').slice(0, 180),
            scrollTop: parent.scrollTop, clientHeight: parent.clientHeight, scrollHeight: parent.scrollHeight });
        }
        parent = parent.parentElement;
      }
      return {
        href: link.href,
        h3: link.querySelector('h3')?.textContent?.trim() || '',
        p: link.querySelector('p')?.textContent?.trim() || '',
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        visible: rect.bottom > 0 && rect.top < window.innerHeight,
        scrollParents
      };
    })
  } }))()`).then(payload => {
    if (!payload || typeof payload !== 'object') throw new Error('DOM 诊断未返回对象');
    return payload;
  });
}

function skillIdentity(skill) {
  const name = String(skill.name || '').trim().toLocaleLowerCase();
  if (skill.githubUrl) return JSON.stringify([name, String(skill.githubUrl).trim().toLocaleLowerCase()]);
  return name;
}

export async function getData({ url = 'https://www.skills.sh/', limit = 20, timeout = 30000, opencli, findSkillByName, onProgress, onBatch, onComplete, progressService, browser: suppliedBrowser, saveProgress = true, canSkip = hasCrawledData } = {}) {
  limit = positive(limit, 'limit');
  timeout = positive(timeout, 'timeout', 300000);
  const page = new URL(url);
  if (page.protocol !== 'https:' || !['skills.sh', 'www.skills.sh'].includes(page.hostname) || page.pathname.startsWith('/api/'))
    throw new Error('--url 必须为 skills.sh HTTPS 网页地址');
  const browser = suppliedBrowser || makeBrowser(resolveCli(opencli), timeout);
  const progressApi = progressService || await import('../server/src/services/crawlProgress.js');
  const logProgress = message => {
    if (onProgress) onProgress(message);
    else console.error(`[skills.sh ${new Date().toISOString()}] ${message}`);
  };
  let ownedPool;
  try {
    return await progressApi.withCrawlProgress(page.href, async (progress, connection) => {
    // item_index is a cumulative scanned-card count; it is not a page rank.
    const startIndex = Number(progress.item_index || 0);
    if (!Number.isSafeInteger(startIndex) || startIndex < 0) throw new Error('无效历史条目位置');
    const requestedScrollY = Number(progress.scroll_y || 0);
    logProgress(`开始打开页面 ${page.href}`);
    const openStartedAt = Date.now();
    await browser.open(page.href);
    logProgress(`页面打开完成，耗时 ${Date.now() - openStartedAt}ms`);
    logProgress(`开始恢复滚动位置 ${requestedScrollY}px`);
    const scrollStartedAt = Date.now();
    await browser.scrollTo(requestedScrollY);
    const waitStartedAt = Date.now();
    const deadline = waitStartedAt + timeout;
    logProgress(`滚动恢复完成，实际耗时 ${waitStartedAt - scrollStartedAt}ms；从此刻开始等待技能卡片，超时 ${timeout}ms`);
    let skills = [];
    let domChecks = 0;
    do {
      skills = await readVisibleSkills(browser);
      domChecks += 1;
      if (skills.length) break;
      const elapsed = Date.now() - waitStartedAt;
      if (elapsed >= timeout) {
        logProgress(`等待技能卡片超时；检查 ${domChecks} 次，已耗时 ${elapsed}ms，滚动位置 ${requestedScrollY}px`);
        try {
          const diagnostics = await readPageDiagnostics(browser);
          logProgress(`超时 DOM 诊断: ${JSON.stringify(diagnostics)}`);
        } catch (diagnosticError) {
          logProgress(`超时 DOM 诊断读取失败: ${diagnosticError.message}`);
        }
        throw new Error('页面未出现技能列表，请检查页面结构或浏览器连接');
      }
      if (domChecks === 1 || domChecks % 10 === 0) {
        logProgress(`尚未发现技能卡片；检查 ${domChecks} 次，已等待 ${elapsed}ms`);
      }
      await delay(500);
    } while (true);
    logProgress(`已发现 ${skills.length} 张已加载技能卡片；等待耗时 ${Date.now() - waitStartedAt}ms，检查 ${domChecks} 次`);
    try {
      const diagnostics = await readPageDiagnostics(browser);
      logProgress(`成功匹配时 DOM 诊断: ${JSON.stringify(diagnostics)}`);
    } catch (diagnosticError) {
      logProgress(`成功匹配时 DOM 诊断读取失败: ${diagnosticError.message}`);
    }
    if (!findSkillByName) {
      const require = createRequire(import.meta.url);
      const service = require('../../openclawSkills/backend/services/import-scraped-data.js');
      ownedPool = require('../../openclawSkills/backend/config/database.js');
      findSkillByName = (name, githubUrl) => service.findSkillByName(name, { pool: ownedPool, githubUrl });
    }
    const skipped = [];
    const records = [];
    let scanned = 0;
    let acceptedCount = 0;
    let stopReason = null;
    const seen = new Set();
    let metrics = await readScrollMetrics(browser);
    let bottomStalls = 0;
    const processVisibleSkills = async currentSkills => {
      for (const skill of currentSkills) {
        if (acceptedCount >= limit) break;
        const identity = skillIdentity(skill);
        if (!identity || seen.has(identity)) continue;
        seen.add(identity);
        scanned += 1;
        let existing = null;
        let nameLookupError = null;
        try { existing = await findSkillByName(skill.name, skill.githubUrl); }
        catch (error) {
          nameLookupError = error.message;
          onProgress?.(`名称去重查询失败，继续处理 ${skill.name}：${error.message}`);
        }
        if (canSkip(existing)) {
          skipped.push({ name: skill.name, reason: 'name_exists', id: existing.id });
          onProgress?.('跳过已有技能: ' + skill.name);
          continue;
        }
        let downloadCount = 0;
        let sourceError = null;
        try { downloadCount = parseInstalls(skill.installs); }
        catch (error) { sourceError = error.message; }
        const record = {
          name: skill.name, description: null, github_id: null, githubUrl: skill.githubUrl || null,
          creator_id: null, category_id: null, type: 'free', price: 0,
          content_type: null, api_endpoint: null, mcp_config: null, parent_id: null,
          install_cmd: null, stars_log: 0, download_count: downloadCount,
        };
        if (onBatch) {
          const outcome = await onBatch({ fetchedAt: new Date().toISOString(), source: page.href,
            scanned: 1, count: 1, skills: [record], skipped: [], nameLookupError, sourceError });
          if (typeof outcome?.accepted !== 'boolean') throw new Error('onBatch 必须返回 accepted 布尔值');
          if (outcome.accepted) { acceptedCount += 1; records.push(record); }
          if (outcome.skipped) skipped.push(outcome.skipped);
        } else {
          acceptedCount += 1;
          records.push(record);
        }
      }
    };

    await processVisibleSkills(skills);
    while (acceptedCount < limit) {
      if (Date.now() >= deadline) { stopReason = 'timeout'; break; }
      const before = metrics;
      await browser.scrollNext();
      await delay(500);
      metrics = await readScrollMetrics(browser);
      skills = await readVisibleSkills(browser);
      const scannedBefore = scanned;
      await processVisibleSkills(skills);
      const atBottom = metrics.scrollY + metrics.viewportHeight >= metrics.scrollHeight - 2;
      if (atBottom && scanned === scannedBefore) bottomStalls += 1;
      else bottomStalls = 0;
      if (bottomStalls >= 2) { stopReason = 'end_of_list'; break; }
      if (metrics.scrollY === before.scrollY && !atBottom && scanned === scannedBefore) await delay(500);
    }
    const scroll_y = metrics.scrollY;
    const result = { fetchedAt: new Date().toISOString(), source: page.href, scanned,
      count: acceptedCount, skills: records, skipped, targetReached: acceptedCount >= limit,
      stopReason: acceptedCount >= limit ? null : stopReason || 'end_of_list' };
    result.checkpoint = { url: page.href,
      before: { item_index: startIndex, loaded_count: Number(progress.loaded_count || 0) },
      after: { crawl_type: 'scroll', item_index: startIndex + scanned, scroll_y,
        loaded_count: Number(progress.loaded_count || 0) + acceptedCount, page: null, is_finished: false } };
    // 不把当前已加载列表末尾当作全站完成。此抓取器尚未证明全站列表已遍历。
    const batchResult = onComplete ? await onComplete(result) : undefined;
    const shouldSaveProgress = typeof saveProgress === 'function' ? await saveProgress(batchResult, result) : saveProgress;
    if (shouldSaveProgress) await progressApi.saveCrawlProgress(page.href, { crawl_type: 'scroll', item_index: startIndex + scanned,
      scroll_y, loaded_count: Number(progress.loaded_count || 0) + acceptedCount,
      page: null, is_finished: false }, connection);
    return batchResult === undefined ? result : { ...result, batchResult };
    });
  } finally {
    // Keep the single browser session alive until page parsing and the awaited batch handler finish.
    await browser.close().catch(error => console.error(`关闭会话失败：${error.message}`));
    if (ownedPool) await ownedPool.end();
  }
}
async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, url: { type: 'string', default: 'https://www.skills.sh/' },
    limit: { type: 'string', default: '20' }, timeout: { type: 'string', default: '30000' },
 opencli: { type: 'string' },
  } });
  if (values.help) {
    console.log('node skills-sh/getWebData.js [--limit 20] [--url https://www.skills.sh/] [--timeout 30000] [--opencli JS/EXE入口]\n滚动首页并从当前视口的实时 DOM 提取技能卡片。仅提取已加载列表，不保证全站数据。');
    return;
  }
  try { console.log(JSON.stringify(await getData(values), null, 2)); }
  finally { const { pool } = await import('../server/src/db.js'); await pool.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
