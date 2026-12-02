import { delay } from './scrape.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const blockedHosts = new Set((process.env.RELIABLE_AI_BLOCKED_HOSTS || '').split(',').map(host => host.trim().toLowerCase()).filter(Boolean));

function hostIsBlocked(host) {
  const value = host.toLowerCase();
  return [...blockedHosts].some(blocked => value === blocked || value.endsWith(`.${blocked}`));
}

function blockedHostError(message, host) {
  const error = new Error(message);
  error.blockedHost = host;
  return error;
}
function datePattern() {
  return /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T ,]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|\s*[+-]\d{2}:?\d{2})?)?\b|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:,?\s+\d{4})?\b|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{4}\b|\b\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?\s+\d{4}\b|\d{4}年\s*\d{1,2}月\s*\d{1,2}日(?:\s*\d{1,2}:\d{2}(?::\d{2})?)?|\b(?:today|yesterday|\d+\s+(?:hours?|days?)\s+ago)\b|(?:今天|昨天|\d+\s*(?:小时|天)前)/i;
}

function parseDate(value, now) {
  if (!value) return null;
  const input = String(value).trim();
  const relative = input.match(/^(\d+)\s*(hours?|days?)\s+ago$/i) || input.match(/^(\d+)\s*(小时|天)前$/);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    return new Date(now.getTime() - amount * (unit.startsWith('h') || unit.startsWith('小') ? 3600000 : DAY_MS));
  }
  if (/^(today|今天)$/i.test(input)) return startShanghaiDay(now);
  if (/^(yesterday|昨天)$/i.test(input)) return new Date(startShanghaiDay(now).getTime() - DAY_MS);
  if (/^(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}$/i.test(input)) return null;

  const chinese = input.match(/^(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日(?:\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (chinese) {
    const [, y, m, d, hh = '0', mm = '0', ss = '0'] = chinese;
    return new Date(`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(2, '0')}:${mm}:${ss}+08:00`);
  }
  const normalized = input
    .replace(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\.(?=\s)/i, '$1')
    .replace(/^(\w+\s+\d{1,2})$/, '$1, ' + now.getFullYear());
  const hasTime = /\d{1,2}:\d{2}|T\d{2}:\d{2}/.test(normalized);
  if (!hasTime) {
    const dateOnly = /^\d{4}[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(normalized);
    const timestamp = dateOnly ? Date.parse(normalized.replace(/[/.]/g, '-') + 'T00:00:00Z') : Date.parse(`${normalized} UTC`);
    if (Number.isFinite(timestamp)) {
      const parsed = new Date(timestamp);
      return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()) - 8 * 3600000);
    }
  }
  const timestamp = Date.parse(normalized);
  if (Number.isFinite(timestamp)) return new Date(timestamp);
  return null;
}

function findPublicationDate(timeValue, text, headingText, dateSource) {
  const dateRe = new RegExp(dateSource, 'i');
  const timeText = String(timeValue || '').trim();
  const relativeDate = /^(?:today|今天)$/i;
  const hasYear = value => /\b\d{4}\b/.test(value);
  if (timeText && dateRe.test(timeText) && (hasYear(timeText) || relativeDate.test(timeText))) return timeText;

  const lines = String(text || '').split(/\n+/).map(line => line.trim()).filter(Boolean);
  const headingIndex = headingText ? lines.findIndex(line => line.includes(headingText)) : -1;
  let headingDate = null;

  for (const [index, line] of lines.entries()) {
    const matches = [...line.matchAll(new RegExp(dateSource, 'gi'))].map(match => match[0].trim());
    for (const value of matches) {
      if (line === value && relativeDate.test(value)
          && (headingIndex < 0 ? index < 3 : Math.abs(index - headingIndex) <= 2)) return value;
      if (!hasYear(value)) continue;
      if (headingIndex < 0 ? index < 3 : Math.abs(index - headingIndex) <= 2) return value;
      const headingOffset = headingText ? line.indexOf(headingText) : -1;
      const dateOffset = line.lastIndexOf(value);
      if (headingOffset >= 0 && line.endsWith(value)
          && dateOffset - headingOffset - headingText.length <= 80) headingDate = value;
    }
  }
  return headingDate;
}

function startShanghaiDay(now) {
  const shanghai = new Date(now.getTime() + 8 * 3600000);
  return new Date(Date.UTC(shanghai.getUTCFullYear(), shanghai.getUTCMonth(), shanghai.getUTCDate()) - 8 * 3600000);
}

function isRecent(article, now) {
  if (!article.dateText) return false;
  if (/^(?:yesterday|\d+\s+(?:hours?|days?)\s+ago|昨天|\d+\s*(?:小时|天)前)$/i.test(article.dateText)) return false;
  const hasYear = /\b\d{4}\b/.test(article.dateText);
  if (!hasYear && !/^(?:today|今天)$/i.test(article.dateText)) return false;
  const hasTime = /\d{1,2}:\d{2}|T\d{2}:\d{2}/.test(article.dateText);
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(article.dateText);
  if (hasTime && !hasTimezone) return false;
  const date = parseDate(article.dateText, now);
  if (!date || date > now) return false;
  const uncertaintyAdjustedDate = hasTime || /^(?:today|今天)$/i.test(article.dateText)
    ? date.getTime()
    : date.getTime() - 6 * 3600000;
  return now.getTime() - uncertaintyAdjustedDate <= 48 * 3600000;
}

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function publicationFields(dateText, now) {
  const parsed = parseDate(dateText, now);
  if (!parsed) return { publishedAt: null, publishedDate: null };

  if (/\d{1,2}:\d{2}|T\d{2}:\d{2}/.test(dateText)
      && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(dateText)) {
    return { publishedAt: parsed.toISOString(), publishedDate: null };
  }

  const hasCalendarDate = /\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{4}年\s*\d{1,2}月\s*\d{1,2}日|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:,?\s+\d{4})?|\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?\s+\d{4}|^(?:today|yesterday|今天|昨天)$/i.test(dateText);
  if (!hasCalendarDate) return { publishedAt: null, publishedDate: null };

  const publishedDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(parsed);
  return { publishedAt: null, publishedDate };
}

function toArticle(raw, vendor, source, now) {
  if (!raw?.url || !raw.title || !isRecent(raw, now)) return null;
  const publication = publicationFields(raw.dateText, now);
  let articleUrl;
  try {
    articleUrl = new URL(raw.url, source.url).href;
  } catch {
    return null;
  }
  const host = new URL(articleUrl).hostname.toLowerCase();
  const sourceHost = new URL(source.url).hostname.toLowerCase();
  const rootHost = sourceHost.split('.').slice(-2).join('.');
  if (host !== sourceHost && !host.endsWith(`.${rootHost}`)) return null;
  return {
    vendor,
    source: source.name,
    sourceUrl: source.url,
    title: cleanText(raw.title).slice(0, 500),
    ...publication,
    publishedDateLabel: cleanText(raw.dateText),
    url: articleUrl,
    summary: cleanText(raw.summary).slice(0, 1200) || null,
  };
}

async function extractPage(browser, source) {
  const sourceHost = new URL(source.url).hostname.toLowerCase();
  if (hostIsBlocked(sourceHost)) throw blockedHostError(`域名 ${sourceHost} 已暂停，跳过本来源`, sourceHost);
  const minDelay = Number(process.env.RELIABLE_AI_MIN_DOMAIN_DELAY_MS || 5000);
  await delay(Math.max(source.waitMs ?? 0, minDelay));
  await browser.open(source.url);
  const extract = function (dateSource, sourceUrl, preferredTitleSelector, findDate) {
    const dateRe = new RegExp(dateSource, 'i');
    const ignoredPath = /\/(?:category|categories|tag|tags|topic|topics|author|authors|search|about)(?:\/|$)/i;
    const entries = [];
    const seen = new Set();
    const clean = value => (value || '').replace(/\s+/g, ' ').trim();
    const extractCard = card => {
      const wrapperLink = card.closest('a[href]');
      const content = wrapperLink || card;
      const text = content.innerText || content.textContent || '';
      const heading = (preferredTitleSelector && content.querySelector(preferredTitleSelector))
        || content.querySelector('h1,h2,h3,h4,h5,[class*=title],[class*=headline],img[alt]');
      const headingText = clean(heading?.innerText || heading?.textContent || heading?.getAttribute('alt'));
      const time = content.querySelector('time[datetime],time,[datetime]');
      const timeValue = time?.getAttribute('datetime') || time?.innerText?.trim();
      const dateText = findDate(timeValue, text, headingText, dateSource);
      if (!dateText) return;
      const links = [...content.querySelectorAll('a[href]')].filter(anchor => {
        const label = clean(anchor.innerText || anchor.textContent);
        const url = new URL(anchor.href, location.href);
        return !ignoredPath.test(url.pathname) && !(url.pathname === location.pathname && url.hash);
      });
      const linkLabel = anchor => clean(anchor?.getAttribute('aria-label') || anchor?.title || anchor?.innerText || anchor?.textContent).replace(/^Go to\s+/i, '');
      const lines = (text || '').split(/\n+/).map(clean).filter(Boolean);
      const dateIndex = lines.findIndex(line => dateRe.test(line));
      if (!links.length && !wrapperLink && !headingText && dateIndex < 0) return;
      const link = links.find(anchor => heading && anchor.contains(heading))
        || links.find(anchor => linkLabel(anchor).includes(headingText) && headingText.length > 0)
        || links.sort((a, b) => linkLabel(b).length - linkLabel(a).length)[0]
        || wrapperLink;
      const url = link?.href || card.getAttribute('data-url') || card.getAttribute('data-href') || sourceUrl;
      if (seen.has(url)) return;
      const title = headingText || card.getAttribute('data-title') || linkLabel(link)
        || lines.slice(0, dateIndex < 0 ? lines.length : dateIndex).find(line => line.length >= 12 && !dateRe.test(line))
        || lines.slice(dateIndex + 1).find(line => line.length >= 12 && !dateRe.test(line));
      if (!title || /^skip to |^(announcements?|news|research|product|blog|read more|learn more)$/i.test(title)) return;
      const summary = [...content.querySelectorAll('p')].map(p => clean(p.innerText || p.textContent)).find(p => p && p !== title) || '';
      entries.push({ title, url, dateText, summary });
      seen.add(url);
    };

    const articleCards = [...document.querySelectorAll('article')].filter(card => !card.querySelector('article'));
    if (articleCards.length) articleCards.forEach(extractCard);
    else {
      const listCards = [...document.querySelectorAll('li')].filter(card => {
        const text = card.innerText || card.textContent || '';
        return dateRe.test(text) && text.length < 2500;
      });
      if (listCards.length) listCards.forEach(extractCard);
      else {
        for (const anchor of document.querySelectorAll('a[href]')) {
          const label = clean(anchor.innerText || anchor.textContent);
          const url = new URL(anchor.href, location.href);
          if (label.length < 12 || ignoredPath.test(url.pathname) || (url.pathname === location.pathname && url.hash)) continue;
          let context = '';
          let node = anchor.parentElement;
          for (let i = 0; node && i < 4; i++, node = node.parentElement) {
            const candidate = node.innerText || node.textContent || '';
            const matches = [...candidate.matchAll(new RegExp(dateSource, 'gi'))];
            if (matches.length === 1 && candidate.length < 1600) { context = candidate; break; }
          }
          const dateText = findDate('', context, label.split(/\n+/)[0], dateSource);
          if (!dateText || seen.has(url.href)) continue;
          const lines = (context || label).split(/\n+/).map(clean).filter(Boolean);
          const dateIndex = lines.findIndex(line => dateRe.test(line));
          const title = lines.slice(dateIndex + 1).find(line => line.length >= 12 && !dateRe.test(line)) || label.split(/\n+/)[0];
          if (/^skip to |^(announcements?|news|research|product|blog|read more|learn more)$/i.test(title)) continue;
          const summary = lines.filter(line => line !== title && !dateRe.test(line)).join(' ').slice(0, 1200);
          entries.push({ title, url: url.href, dateText, summary });
          seen.add(url.href);
        }
      }
    }
    const cardCandidates = [...document.querySelectorAll('section,div,li,article')]
      .filter(card => {
        const text = card.innerText || card.textContent || '';
        return text.length > 0 && text.length < 1800 && dateRe.test(text)
          && (card.querySelector('a[href]') || card.closest('a[href]'));
      })
      .sort((a, b) => (a.innerText || a.textContent || '').length - (b.innerText || b.textContent || '').length);
    cardCandidates.forEach(extractCard);
    return { title: document.title, url: location.href, bodyText: (document.body?.innerText || '').slice(0, 500), articles: entries };
  };
  const expression = `(${extract.toString()})(${JSON.stringify(datePattern().source)},${JSON.stringify(source.url)},${JSON.stringify(source.titleSelector || '')},${findPublicationDate.toString()})`;
  const raw = await browser.eval(expression);
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('opencli eval 未返回可解析的 JSON 页面结果'); }
  if (parsed.error) throw new Error(typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error));
  const payload = [parsed, parsed.result, parsed.data, parsed.value].find(x => x && Array.isArray(x.articles));
  if (!payload) throw new Error('opencli eval 返回格式不兼容，缺少 articles');
  const pageText = `${payload.title || ''} ${payload.bodyText || ''}`;
  if (/\b403\b|forbidden|\b429\b|too many requests|cloudflare|just a moment|checking your browser|verify you are human|managed challenge/i.test(pageText)) {
    throw blockedHostError(`官网返回访问限制：${cleanText(pageText).slice(0, 160)}`, sourceHost);
  }
  if (payload.articles.length === 0) throw new Error('页面中未识别到带发布时间的文章链接，可能需要更新页面解析规则');
  return payload.articles;
}

export async function collectVendor(browser, { id, name, sources }, now = new Date()) {
  const articles = [];
  const failures = [];
  for (const source of sources) {
    const host = new URL(source.url).hostname.toLowerCase();
    if (hostIsBlocked(host)) {
      failures.push({ vendor: id, source: source.name, url: source.url, blocked: true, blockedHost: host, error: `域名 ${host} 已暂停，跳过本来源` });
      continue;
    }
    try {
      const rows = await extractPage(browser, source);
      for (const row of rows) {
        const article = toArticle(row, name, source, now);
        if (article) articles.push(article);
      }
    } catch (error) {
      if (error.blockedHost) blockedHosts.add(error.blockedHost);
      failures.push({ vendor: id, source: source.name, url: source.url, blocked: Boolean(error.blockedHost), blockedHost: error.blockedHost || null, error: error.message });
    }
  }
  return { id, name, articles, failures };
}

export function shanghaiDate(value = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
}

export function isRecentPublishedAt(value, now = new Date()) {
  return isRecent({ dateText: value }, now);
}

export { datePattern, findPublicationDate, publicationFields };
