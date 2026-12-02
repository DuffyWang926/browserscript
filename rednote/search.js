import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { makeBrowser, resolveCli, saveJson, delay } from '../utils/scrape.js';

const SEARCH_PATH = 'https://www.xiaohongshu.com/search_result';
const SUGGEST_LIMIT_MAX = 10;
const SEARCH_LIMIT_MAX = 100;
const ACTIONS = new Set(['suggest', 'search', 'related', 'all']);

// 筛选参数 → 页面筛选面板上的分组名与选项文案（与 opencli 1.8.8 的 DOM 约定一致）。
const FILTER_DEFS = {
  sort: {
    group: '排序依据',
    defaultValue: 'comprehensive',
    options: {
      comprehensive: '综合',
      latest: '最新',
      'most-liked': '最多点赞',
      'most-commented': '最多评论',
      'most-collected': '最多收藏',
    },
  },
  'note-type': {
    group: '笔记类型',
    defaultValue: 'all',
    options: { all: '不限', video: '视频', image: '图文' },
  },
  'publish-time': {
    group: '发布时间',
    defaultValue: 'anytime',
    options: { anytime: '不限', day: '一天内', week: '一周内', 'half-year': '半年内' },
  },
  scope: {
    group: '搜索范围',
    defaultValue: 'all',
    options: { all: '不限', seen: '已看过', unseen: '未看过', following: '已关注' },
  },
  location: {
    group: '位置距离',
    defaultValue: 'all',
    options: { all: '不限', 'same-city': '同城', nearby: '附近' },
  },
};

class AppError extends Error {
  constructor(stage, code, message) {
    super(message);
    this.name = 'AppError';
    this.stage = stage;
    this.code = code;
  }
}

function printHelp() {
  console.log(`用法:
  node rednote/search.js --query "关键词" [--action search|suggest|related|all]

示例:
  node rednote/search.js --query "知识库" --limit 20
  node rednote/search.js --action suggest --query "知识库管理" --limit 10
  node rednote/search.js --action related --query "知识库"
  node rednote/search.js --action all --query "知识库" --limit 20 --output result.json

参数:
  --query <词>            必填，搜索关键词或下拉前缀
  --action <动作>         search（默认）/ suggest / related / all
  --limit <数量>          search 默认 20（1-100）；suggest 默认 10（最多 10）
  --sort <值>             comprehensive（默认）/ latest / most-liked / most-commented / most-collected
  --note-type <值>        all（默认）/ video / image
  --publish-time <值>     anytime（默认）/ day / week / half-year
  --scope <值>            all（默认）/ seen / unseen / following
  --location <值>         all（默认）/ same-city / nearby
  --search-lite           不点筛选面板，直接读取默认结果（筛选面板结构变化时的兜底）
  --wait-ms <毫秒>        下拉等待时间，默认 1500
  --session <名字>        浏览器会话名，默认 xhs-search
  --keep-session          结束后不关闭浏览器会话，便于连续采集
  --output <路径>         同时把 JSON 写入文件
  -h, --help              显示帮助

说明:
  --action all 时复用同一个页面：先抓搜索结果，再读相关搜索，最后取搜索下拉词。
  输出结构见 rednote/search.contract.md。登录失效、频率限制或筛选面板异常时
  返回 ok:false 并以非零状态退出。`);
}

function buildSearchUrl(query) {
  return `${SEARCH_PATH}?keyword=${encodeURIComponent(query)}&source=web_search_result_notes`;
}

function capturedAt() {
  const shifted = new Date(Date.now() + 8 * 3600 * 1000);
  return shifted.toISOString().replace('Z', '+08:00');
}

function parseEval(raw, action) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new AppError('extract', 'UI_CHANGED', `${action}未返回有效 JSON: ${String(raw).slice(0, 200)}`);
  }
  if (value && typeof value === 'object' && value.error) {
    const detail = value.error.message || JSON.stringify(value.error);
    throw new AppError('extract', 'UI_CHANGED', `${action}失败: ${detail}`);
  }
  return value;
}

async function evalPage(browser, expression, action) {
  return parseEval(await browser.eval(expression), action);
}

function parseLimit(raw, fallback, max) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new AppError('open', 'ARGUMENT', `--limit 必须是 1-${max} 的整数`);
  }
  return value;
}

function parseCli() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      action: { type: 'string', default: 'search' },
      query: { type: 'string' },
      limit: { type: 'string' },
      sort: { type: 'string', default: 'comprehensive' },
      'note-type': { type: 'string', default: 'all' },
      'publish-time': { type: 'string', default: 'anytime' },
      scope: { type: 'string', default: 'all' },
      location: { type: 'string', default: 'all' },
      'search-lite': { type: 'boolean', default: false },
      'wait-ms': { type: 'string', default: '1500' },
      session: { type: 'string', default: 'xhs-search' },
      'keep-session': { type: 'boolean', default: false },
      output: { type: 'string' },
    },
  });

  if (values.help) return { help: true };

  const action = String(values.action || 'search').toLowerCase();
  if (!ACTIONS.has(action)) {
    throw new AppError('open', 'ARGUMENT', `--action 必须是 ${[...ACTIONS].join(' / ')}`);
  }

  const query = String(values.query || '').trim();
  if (!query) throw new AppError('open', 'ARGUMENT', '缺少必填参数 --query');

  const waitMs = Number(values['wait-ms']);
  if (!Number.isSafeInteger(waitMs) || waitMs < 100 || waitMs > 60000) {
    throw new AppError('open', 'ARGUMENT', '--wait-ms 必须是 100-60000 的整数');
  }

  const filters = {};
  for (const [arg, definition] of Object.entries(FILTER_DEFS)) {
    const value = values[arg] ?? definition.defaultValue;
    if (!Object.hasOwn(definition.options, value)) {
      throw new AppError('open', 'ARGUMENT',
        `--${arg} 必须是 ${Object.keys(definition.options).join(' / ')}，收到 ${JSON.stringify(value)}`);
    }
    filters[arg] = value;
  }

  return {
    help: false,
    action,
    query,
    limit: action === 'suggest'
      ? parseLimit(values.limit, 10, SUGGEST_LIMIT_MAX)
      : parseLimit(values.limit, 20, SEARCH_LIMIT_MAX),
    waitMs,
    searchLite: Boolean(values['search-lite']),
    session: String(values.session || 'xhs-search'),
    keepSession: Boolean(values['keep-session']),
    output: values.output ? String(values.output) : '',
    filters,
  };
}

const PAGE_STATE_JS = String.raw`(() => {
  const visible = (el) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const text = document.body ? (document.body.innerText || '') : '';
  return {
    url: location.href,
    authWall: /登录后查看搜索结果|登录后查看更多|请先登录/.test(text) || visible(document.querySelector('#login-btn')),
    rateLimited: /请求太频繁|访问频次异常|安全限制/.test(text),
    hasInput: visible(document.querySelector('input#search-input.search-input')),
    cards: [...document.querySelectorAll('section.note-item')].filter(visible).length,
    empty: Boolean(document.querySelector('.search-empty-wrapper')),
  };
})()`;

const SUGGEST_CLEAR_JS = String.raw`(() => {
  const el = document.querySelector('input#search-input.search-input');
  if (!el) return { ok: false };
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, '');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return { ok: true };
})()`;

const SUGGEST_JS = String.raw`(() => {
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const items = [...document.querySelectorAll('.sug-box .sug-wrapper > .sug-item')]
    .filter(visible)
    .filter((el) => (el.innerText || '').replace(/\s+/g, '').trim());
  return items.map((el, index) => ({
    rank: index + 1,
    text: (el.innerText || '').replace(/\s+/g, '').trim(),
  }));
})()`;

const EXTRACT_JS = String.raw`(() => {
  const HOST = 'www.xiaohongshu.com';
  const normalizeUrl = (href) => {
    if (!href) return '';
    try {
      const parsed = new URL(href, 'https://' + HOST + '/');
      if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== HOST) return '';
      return parsed.href;
    } catch {
      return '';
    }
  };
  const cleanText = (value) => (value || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const collectCards = () => {
    const classMatches = document.querySelectorAll('section.note-item');
    if (classMatches.length > 0) return classMatches;
    const sections = new Set();
    for (const anchor of document.querySelectorAll('a[href*="/search_result/"], a[href*="/explore/"]')) {
      const section = anchor.closest('section');
      if (section) sections.add(section);
    }
    return sections;
  };
  const cards = [...collectCards()];
  const rows = [];
  const seen = new Set();
  for (const card of cards) {
    if (card.classList && card.classList.contains('query-note-item')) continue;
    if (!isVisible(card)) continue;
    const titleEl = card.querySelector('.title, .note-title, a.title, .footer .title span');
    const authorEl = card.querySelector('a.author .name, .author-name, .nick-name, .name');
    const likesEl = card.querySelector('.count, .like-count, .like-wrapper .count');
    const detailEl = card.querySelector('a.cover.mask')
      || card.querySelector('a[href*="/search_result/"]')
      || card.querySelector('a[href*="/explore/"]')
      || card.querySelector('a[href*="/note/"]');
    const authorLinkEl = card.querySelector('a.author, a[href*="/user/profile/"]');
    const url = normalizeUrl(detailEl ? detailEl.getAttribute('href') : '');
    if (!url) continue;
    const key = url.replace(/[?#].*$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    let title = cleanText(titleEl ? titleEl.textContent : '');
    if (!title) {
      const span = detailEl ? detailEl.querySelector('span') : null;
      title = cleanText(span ? span.textContent : '');
    }
    rows.push({
      title,
      author: cleanText(authorEl ? authorEl.textContent : ''),
      likes: cleanText(likesEl ? likesEl.textContent : '0'),
      url,
      author_url: normalizeUrl(authorLinkEl ? authorLinkEl.getAttribute('href') : ''),
    });
  }
  const feed = document.querySelector('.feeds-container');
  const tops = new Set(cards.map((card) => Math.round(card.getBoundingClientRect().top)));
  return {
    url: location.href,
    rows,
    diag: {
      cardCount: cards.length,
      feedClientHeight: feed ? feed.clientHeight : null,
      distinctTops: tops.size,
    },
  };
})()`;

const RELATED_JS = String.raw`(() => {
  const read = (selector) => [...document.querySelectorAll(selector)]
    .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const terms = [];
  const seen = new Set();
  for (const text of [...read('.query-note-wrapper .query-note-item .item-text'), ...read('.query-note-item .item-text')]) {
    if (seen.has(text)) continue;
    seen.add(text);
    terms.push({ rank: terms.length + 1, text });
  }
  return terms;
})()`;

function buildApplyFiltersJs(requested) {
  return String.raw`(async () => {
    const requestedFilters = ${JSON.stringify(requested)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const text = (element) => (element ? (element.textContent || '').replace(/\s+/g, '').trim() : '');
    const visible = (element) => {
      if (!element) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const visibleMatches = (root, selector) =>
      [...root.querySelectorAll(selector)].filter(visible);
    const authBlocked = () => /登录后查看搜索结果/.test(document.body ? document.body.innerText || '' : '')
      || visible(document.querySelector('#login-btn'));
    const locationBlocked = () => /请开启浏览器地理位置权限/.test(document.body ? document.body.innerText || '' : '');
    const panels = () => visibleMatches(document, '.search-layout__top > .filter > .filter-panel');
    const triggers = () => visibleMatches(document, '.search-layout__top > .filter');

    const openPanel = async () => {
      let clicked = false;
      for (let attempt = 0; attempt < 16; attempt++) {
        if (authBlocked()) return { status: 'auth', detail: 'login_wall' };
        const currentPanels = panels();
        if (currentPanels.length === 1) return { status: 'ok', panel: currentPanels[0] };
        if (currentPanels.length > 1) return { status: 'layout', detail: 'ambiguous_filter_panel' };
        const currentTriggers = triggers();
        if (currentTriggers.length > 1) return { status: 'layout', detail: 'ambiguous_filter_trigger' };
        if (!clicked && currentTriggers.length === 1) {
          currentTriggers[0].click();
          clicked = true;
        }
        await sleep(100);
      }
      return { status: 'layout', detail: 'filter_panel_not_found' };
    };

    const findOption = (panel, request) => {
      const groups = visibleMatches(panel, '.filters').filter((group) => {
        const label = [...group.children].find((child) => child.tagName === 'SPAN');
        return text(label) === request.group;
      });
      if (groups.length !== 1) {
        return { status: 'layout', detail: groups.length ? 'ambiguous_group' : 'group_not_found' };
      }
      const options = visibleMatches(groups[0], '.tag-container > .tags')
        .filter((option) => text(option) === request.option);
      if (options.length !== 1) {
        return { status: 'layout', detail: options.length ? 'ambiguous_option' : 'option_not_found' };
      }
      return { status: 'ok', option: options[0] };
    };

    const isActive = (option) => option.classList.contains('active');
    const ready = () => visibleMatches(
      document,
      'section.note-item, section:has(a[href*="/search_result/"]), section:has(a[href*="/explore/"]), .search-empty-wrapper',
    ).length > 0;
    const busy = () => visibleMatches(
      document,
      '.search-layout__main [aria-busy="true"], .search-layout__main [class*="skeleton"], .search-layout__main [class*="loading"]',
    ).length > 0;
    const snapshot = () => {
      const rows = visibleMatches(document, 'section.note-item, section:has(a[href*="/search_result/"]), section:has(a[href*="/explore/"])')
        .map((row) => {
          const anchor = row.querySelector('a[href*="/search_result/"], a[href*="/explore/"]');
          return [anchor ? anchor.getAttribute('href') || '' : '', text(row)];
        });
      const feed = document.querySelector('.feeds-container');
      return JSON.stringify([
        rows,
        visibleMatches(document, '.search-empty-wrapper').length,
        document.documentElement ? document.documentElement.scrollHeight || 0 : 0,
        feed ? feed.clientHeight : null,
      ]);
    };

    for (const request of requestedFilters) {
      const opened = await openPanel();
      if (opened.status !== 'ok') return opened;
      let found = findOption(opened.panel, request);
      if (found.status !== 'ok') {
        if (request.capability === 'location') return { status: 'location', detail: found.detail };
        if (request.capability === 'account') return { status: 'capability', detail: found.detail };
        return found;
      }
      if (isActive(found.option)) continue;

      const clickedAt = Date.now();
      found.option.click();
      let becameActive = false;
      while (Date.now() - clickedAt < 2500) {
        if (authBlocked()) return { status: 'auth', detail: 'login_wall' };
        if (locationBlocked()) return { status: 'location', detail: 'geolocation_denied' };
        const currentPanels = panels();
        if (currentPanels.length === 1) {
          found = findOption(currentPanels[0], request);
          if (found.status === 'ok' && isActive(found.option)) {
            becameActive = true;
            break;
          }
        }
        await sleep(100);
      }
      if (!becameActive) {
        if (request.capability === 'location') return { status: 'location', detail: 'chip_not_active' };
        if (request.capability === 'account') return { status: 'capability', detail: 'chip_not_active' };
        return { status: 'inactive', detail: request.group + '/' + request.option };
      }

      let stableSamples = 0;
      let previousSnapshot = '';
      while (Date.now() - clickedAt < 8000) {
        const currentSnapshot = snapshot();
        if (Date.now() - clickedAt >= 1500 && ready() && !busy()) {
          stableSamples = currentSnapshot === previousSnapshot ? stableSamples + 1 : 1;
          previousSnapshot = currentSnapshot;
          if (stableSamples >= 3) break;
        } else {
          stableSamples = 0;
          previousSnapshot = '';
        }
        await sleep(200);
      }
      if (stableSamples < 3) {
        return { status: 'timeout', detail: request.group + '/' + request.option };
      }
      const finalPanels = panels();
      const finalFound = finalPanels.length === 1 ? findOption(finalPanels[0], request) : null;
      if (!finalFound || finalFound.status !== 'ok' || !isActive(finalFound.option)) {
        return { status: 'inactive', detail: request.group + '/' + request.option };
      }
    }
    return { status: 'ok' };
  })()`;
}

function requestedFilters(filters) {
  return Object.entries(FILTER_DEFS).map(([arg, definition]) => ({
    group: definition.group,
    option: definition.options[filters[arg]],
    capability: filters[arg] === definition.defaultValue
      ? ''
      : arg === 'location'
        ? 'location'
        : arg === 'scope'
          ? 'account'
          : '',
  }));
}

function hasNonDefaultFilters(filters) {
  return Object.entries(FILTER_DEFS).some(([arg, definition]) => filters[arg] !== definition.defaultValue);
}

function requireFiltersApplied(result) {
  if (result && result.status === 'ok') return;
  const status = result && result.status ? result.status : 'layout';
  const detail = result && result.detail ? result.detail : 'unknown';
  if (status === 'auth') {
    throw new AppError('auth', 'AUTH_REQUIRED', '应用筛选需要登录，当前浏览器会话未登录');
  }
  if (status === 'timeout') {
    throw new AppError('wait', 'TIMEOUT', `筛选 ${detail} 未在 8 秒内生效`);
  }
  if (status === 'location') {
    throw new AppError('extract', 'UI_CHANGED', `位置筛选不可用（${detail}），请开启浏览器地理位置权限`);
  }
  if (status === 'capability') {
    throw new AppError('extract', 'UI_CHANGED', `账号维度筛选不可用（${detail}），请确认登录态`);
  }
  if (status === 'inactive') {
    throw new AppError('extract', 'UI_CHANGED', `筛选 ${detail} 未变为选中状态`);
  }
  throw new AppError('extract', 'UI_CHANGED',
    `筛选面板结构与预期不符（${detail}）；可加 --search-lite 直接读取默认结果`);
}

function assertNotBlocked(state) {
  if (state.rateLimited) {
    throw new AppError('wait', 'RATE_LIMITED', '页面出现频率限制（请求太频繁 / 访问频次异常 / 安全限制），已停止');
  }
  if (state.authWall) {
    throw new AppError('auth', 'AUTH_REQUIRED', '小红书被登录墙拦截，请先在浏览器中登录 www.xiaohongshu.com');
  }
}

async function readPageState(browser) {
  return evalPage(browser, PAGE_STATE_JS, '读取页面状态');
}

async function waitFor(browser, predicate, action, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readPageState(browser);
    assertNotBlocked(state);
    if (predicate(state)) return state;
    await delay(300);
  }
  throw new AppError('wait', 'TIMEOUT', `${action}在 ${Math.round(timeoutMs / 1000)} 秒内未完成`);
}

function waitForInput(browser, timeoutMs = 20000) {
  return waitFor(browser, (state) => state.hasInput, '搜索页搜索框', timeoutMs);
}

function waitForResults(browser, timeoutMs = 20000) {
  return waitFor(browser, (state) => state.cards > 0 || state.empty, '搜索结果', timeoutMs);
}

async function waitForSuggestions(browser, waitMs) {
  const deadline = Date.now() + waitMs;
  let items = [];
  while (Date.now() < deadline) {
    items = await evalPage(browser, SUGGEST_JS, '读取搜索下拉词');
    if (Array.isArray(items) && items.length) return items;
    await delay(150);
  }
  return Array.isArray(items) ? items : [];
}

async function collectSuggestions(browser, opts) {
  const state = await readPageState(browser);
  assertNotBlocked(state);
  if (!state.hasInput) {
    throw new AppError('focus', 'UI_CHANGED', '页面中没有找到搜索框 input#search-input.search-input');
  }

  let items = [];
  for (let attempt = 0; attempt < 2 && items.length === 0; attempt++) {
    const cleared = await evalPage(browser, SUGGEST_CLEAR_JS, '清空搜索框');
    if (!cleared || !cleared.ok) {
      throw new AppError('focus', 'UI_CHANGED', '搜索框无法聚焦或清空');
    }
    await delay(150);
    const typed = parseEval(await browser.type('input#search-input.search-input', opts.query), '输入搜索词');
    if (!typed || !typed.typed) {
      throw new AppError('type', 'UI_CHANGED', '搜索框未能输入关键词');
    }
    items = await waitForSuggestions(browser, opts.waitMs);
  }

  const suggestions = items.slice(0, opts.limit).map((item, index) => ({
    rank: index + 1,
    text: item.text,
  }));
  const result = {
    ok: true,
    query: opts.query,
    source: 'search_box_dropdown',
    captured_at: capturedAt(),
    suggestions,
    count: suggestions.length,
    url: buildSearchUrl(opts.query),
  };
  if (suggestions.length === 0) result.reason = 'no_suggestions';
  return result;
}

async function runSuggest(browser, opts) {
  await browser.open(buildSearchUrl(opts.query));
  await waitForInput(browser);
  return collectSuggestions(browser, opts);
}

function noteIdFromUrl(url) {
  const match = String(url || '').match(/\/(?:search_result|explore|note)\/([0-9a-f]{24})(?=[?#/]|$)/i);
  return match ? match[1].toLowerCase() : '';
}

function publishedAtFromNoteId(noteId) {
  if (!/^[0-9a-f]{24}$/i.test(noteId || '')) return '';
  const timestamp = parseInt(noteId.slice(0, 8), 16);
  if (!timestamp || timestamp < 1000000000 || timestamp > 4000000000) return '';
  return new Date((timestamp + 8 * 3600) * 1000).toISOString().slice(0, 10);
}

function parseLikes(raw) {
  const text = String(raw || '').replace(/[,，\s]/g, '');
  const match = text.match(/^(\d+(?:\.\d+)?)(万|亿)?$/);
  if (!match) return null;
  const factor = match[2] === '万' ? 10000 : match[2] === '亿' ? 100000000 : 1;
  const value = Math.round(Number(match[1]) * factor);
  return Number.isSafeInteger(value) ? value : null;
}

function hasToken(url) {
  return /[?&]xsec_token=/.test(String(url || ''));
}

function mergeRow(acc, row) {
  const noteId = noteIdFromUrl(row.url);
  if (!noteId) return;
  const existing = acc.get(noteId);
  if (!existing) {
    acc.set(noteId, {
      note_id: noteId,
      title: row.title || '',
      author: row.author || '',
      author_url: row.author_url || '',
      likes: row.likes || '',
      url: row.url,
    });
    return;
  }
  if (!hasToken(existing.url) && hasToken(row.url)) existing.url = row.url;
  if (!existing.title && row.title) existing.title = row.title;
  if (!existing.author && row.author) existing.author = row.author;
  if (!existing.author_url && row.author_url) existing.author_url = row.author_url;
  if ((!existing.likes || existing.likes === '0') && row.likes) existing.likes = row.likes;
}

function usableRows(acc) {
  return [...acc.values()].filter((row) => row.title && row.url);
}

async function harvestResults(browser, limit) {
  const budgetMs = 10000 + Math.ceil(((limit - 1) * 35000) / 99);
  const startedAt = Date.now();
  const acc = new Map();
  let plateau = 0;
  let lastCount = -1;
  let round = 0;
  let payload = null;

  while (true) {
    payload = await evalPage(browser, EXTRACT_JS, '读取搜索结果');
    if (!payload || !Array.isArray(payload.rows)) {
      throw new AppError('extract', 'UI_CHANGED', '搜索结果提取结构异常');
    }
    for (const row of payload.rows) mergeRow(acc, row);
    const usable = usableRows(acc).length;
    if (usable >= limit) break;
    if (Date.now() - startedAt >= budgetMs || round >= 30) break;

    if (usable === lastCount) {
      plateau += 1;
      if (plateau >= 3) break;
    } else {
      plateau = 0;
      lastCount = usable;
    }
    round += 1;
    await browser.scrollNext();
    await delay(500);
  }

  const rows = usableRows(acc).slice(0, limit);
  const collapsed = Boolean(payload && payload.diag && payload.diag.cardCount > 1
    && payload.diag.feedClientHeight === 0 && payload.diag.distinctTops <= 1);
  return { rows, url: payload && payload.url ? payload.url : '', collapsed };
}

function buildResults(payload, opts, filtersApplied) {
  const results = payload.rows.map((row, index) => {
    const likesNum = parseLikes(row.likes);
    return {
      rank: index + 1,
      note_id: row.note_id,
      title: row.title,
      author: row.author,
      author_url: row.author_url,
      likes: row.likes,
      likes_num: likesNum,
      published_at: publishedAtFromNoteId(row.note_id),
      url: row.url,
    };
  });

  const output = {
    ok: true,
    query: opts.query,
    filters: {
      sort: opts.filters.sort,
      note_type: opts.filters['note-type'],
      publish_time: opts.filters['publish-time'],
      scope: opts.filters.scope,
      location: opts.filters.location,
    },
    filters_applied: filtersApplied,
    captured_at: capturedAt(),
    count: results.length,
    results,
    url: payload.url || buildSearchUrl(opts.query),
  };
  if (results.length === 0) output.reason = 'no_results';
  return output;
}

async function collectSearch(browser, opts) {
  await waitForResults(browser);
  let filtersApplied = true;

  if (opts.searchLite) {
    filtersApplied = false;
  } else if (hasNonDefaultFilters(opts.filters)) {
    const applied = parseEval(await browser.eval(buildApplyFiltersJs(requestedFilters(opts.filters))), '应用筛选');
    requireFiltersApplied(applied);
    await waitForResults(browser);
  }

  let payload = await harvestResults(browser, opts.limit);
  if (payload.collapsed && payload.rows.length < opts.limit) {
    // 瀑布流折叠时换一次页面重试；仍失败则明确报错，不返回残缺结果冒充成功。
    await browser.open(buildSearchUrl(opts.query));
    await waitForResults(browser);
    if (!opts.searchLite && hasNonDefaultFilters(opts.filters)) {
      const reapplied = parseEval(await browser.eval(buildApplyFiltersJs(requestedFilters(opts.filters))), '重新应用筛选');
      requireFiltersApplied(reapplied);
      await waitForResults(browser);
    }
    payload = await harvestResults(browser, opts.limit);
    if (payload.collapsed) {
      throw new AppError('extract', 'UI_CHANGED', '瀑布流折叠（RENDER_COLLAPSED）：结果未展开，请重试');
    }
  }

  return buildResults(payload, opts, filtersApplied);
}

async function runSearch(browser, opts) {
  await browser.open(buildSearchUrl(opts.query));
  return collectSearch(browser, opts);
}

function buildRelated(terms, query) {
  const output = {
    ok: true,
    query,
    source: 'search_results_related',
    captured_at: capturedAt(),
    related_terms: terms,
    count: terms.length,
  };
  if (terms.length === 0) output.reason = 'no_related';
  return output;
}

async function collectRelated(browser, query) {
  const terms = await evalPage(browser, RELATED_JS, '读取相关搜索');
  if (!Array.isArray(terms)) {
    throw new AppError('extract', 'UI_CHANGED', '相关搜索提取结构异常');
  }
  return buildRelated(terms.map((item, index) => ({ rank: index + 1, text: item.text })), query);
}

async function runRelated(browser, opts) {
  await browser.open(buildSearchUrl(opts.query));
  await waitForResults(browser);
  return collectRelated(browser, opts.query);
}

async function runAll(browser, opts) {
  await browser.open(buildSearchUrl(opts.query));
  const search = await collectSearch(browser, opts);
  const related = await collectRelated(browser, opts.query);
  const suggest = await collectSuggestions(browser, opts);
  return {
    ok: true,
    query: opts.query,
    captured_at: capturedAt(),
    suggest,
    search,
    related,
  };
}

async function main() {
  const opts = parseCli();
  if (opts.help) {
    printHelp();
    return;
  }

  const browser = makeBrowser(resolveCli(), 120000, opts.session);
  try {
    let output;
    if (opts.action === 'suggest') output = await runSuggest(browser, opts);
    else if (opts.action === 'related') output = await runRelated(browser, opts);
    else if (opts.action === 'all') output = await runAll(browser, opts);
    else output = await runSearch(browser, opts);

    console.log(JSON.stringify(output, null, 2));
    if (opts.output) await saveJson(opts.output, output, { overwrite: true });
  } finally {
    if (!opts.keepSession) {
      await browser.close().catch((error) => console.error(`关闭浏览器会话失败: ${error.message}`));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const stage = error instanceof AppError ? error.stage : 'open';
    const code = error instanceof AppError ? error.code : 'UI_CHANGED';
    const message = error.message || String(error);
    console.log(JSON.stringify({ ok: false, stage, error: { code, message } }, null, 2));
    console.error(`搜索失败: ${message}`);
    process.exitCode = 1;
  });
}
