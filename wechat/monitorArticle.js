import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveCli, positive, delay } from '../utils/scrape.js';

const execFileAsync = promisify(execFile);
const ACCOUNT_HOME = 'https://mp.weixin.qq.com/';
const SESSION = 'monitorArticle';
const TIME_ZONE = 'Asia/Shanghai';
const TABLE_MARKER = '<!-- wechat-article-metrics -->';
const TABLE_HEADER = '| 发布日期 | 形态 | 文章标题 | 阅读人数 | 点赞人数 | 分享人数 | 留言条数 |';
const TABLE_SEPARATOR = '|---|---|---|---:|---:|---:|---:|';

function parseDate(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const weekday = text.match(/^星期([一二三四五六日天])\s*(\d{1,2}):(\d{2})$/);
  if (weekday) {
    const map = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
    const target = map[weekday[1]];
    const now = new Date();
    const current = now.getDay();
    const diff = (current - target + 7) % 7;
    const date = new Date(now);
    date.setDate(now.getDate() - diff);
    date.setHours(Number(weekday[2]), Number(weekday[3]), 0, 0);
    if (date.getTime() > now.getTime()) date.setDate(date.getDate() - 7);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const relative = text.match(/^(今天|昨天|前天)\s*(\d{1,2}):(\d{2})$/);
  if (relative) {
    const [, label, hourText, minuteText] = relative;
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date()).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
    const dayOffset = label === '昨天' ? -1 : label === '前天' ? -2 : 0;
    const date = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + dayOffset,
      Number(hourText) - 8, Number(minuteText)));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const match = text.match(/(20\d{2})\s*[年\-/]\s*(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?(?:\D+(\d{1,2}):(\d{2}))?/);
  if (!match) return null;
  const [, year, month, day, hour = '00', minute = '00'] = match;
  const date = new Date(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${minute.padStart(2, '0')}:00+08:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDate(date) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date).replaceAll('/', '-');
}

function formatDateTime(date) {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
  return `${formatDate(date)} ${time}`;
}

function escapeCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ').trim();
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    path: { type: 'string' },
    account: { type: 'string' },
    opencli: { type: 'string' },
    timeout: { type: 'string', default: '60000' },
  }, allowPositionals: false });

  if (values.help) {
    console.log('node monitorArticle.js --path <记录.md> --account <公众号名称> [--timeout 60000] [--opencli <JS或EXE入口>]\n先核对当前登录公众号名称，再读取「已发表」列表最新文章卡片的标题、发布日期、阅读、点赞、分享和留言数据，并追加到 Markdown 数据表。');
    return;
  }
  if (!values.path) throw new Error('必须通过 --path 指定要写入的 Markdown 文件');
  if (!values.account?.trim()) throw new Error('必须通过 --account 指定预期的公众号名称');
  const expectedAccount = values.account.trim().replace(/\s+/g, ' ');
  const outputPath = path.resolve(values.path);
  if (path.extname(outputPath).toLowerCase() !== '.md') throw new Error('--path 必须指向 .md 文件');
  const timeout = positive(values.timeout, 'timeout', 300000);
  const entry = resolveCli(values.opencli);
  const isJsEntry = /\.m?js$/i.test(entry);
  const browserSession = `${SESSION}-${process.pid}`;

  async function cli(args) {
    const command = isJsEntry ? process.execPath : entry;
    const argv = isJsEntry ? [entry, ...args] : args;
    const { stdout, stderr } = await execFileAsync(command, argv, {
      shell: false, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024,
    });
    if (stderr.trim()) console.error(stderr.trim());
    return stdout.trim();
  }

  async function evaluate(expression) {
    const raw = await cli(['browser', browserSession, 'eval', expression]);
    try { return JSON.parse(raw); }
    catch { throw new Error(`opencli eval 未返回 JSON：${raw.slice(0, 300)}`); }
  }

  async function waitForPage() {
    await cli(['browser', browserSession, 'wait', 'time', '2']);
  }

  async function clickLabel(label) {
    const expression = `(() => {
      const label = ${JSON.stringify(label)};
      const visible = el => !!(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      const nodes = Array.from(document.querySelectorAll('a,button,[role="button"],li,span,div'))
        .filter(el => visible(el) && (el.innerText || el.textContent || '').trim() === label)
        .sort((a,b) => (a.innerText || a.textContent || '').length - (b.innerText || b.textContent || '').length);
      if (!nodes.length) return { clicked:false, label, url:location.href };
      nodes[0].click();
      return { clicked:true, label, url:location.href };
    })()`;
    const result = await evaluate(expression);
    if (!result?.clicked) throw new Error(`页面中未找到「${label}」入口；当前 URL: ${String(result?.url || '').replace(/([?&]token=)[^&]+/i, '$1[redacted]')}`);
    await waitForPage();
  }

  try {
    console.log(`打开公众号后台: ${ACCOUNT_HOME}`);
    await cli(['browser', browserSession, 'open', ACCOUNT_HOME, '--window', 'foreground']);
    await waitForPage();

    const initial = await evaluate(`(() => ({url:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,2000)}))()`);
    if (!String(initial?.url || '').startsWith('https://mp.weixin.qq.com/')) {
      throw new Error(`无法打开 mp.weixin.qq.com：${initial?.url || '未知页面'}。请检查浏览器网络后重试。`);
    }
    if (/chrome-error:|ERR_CONNECTION_CLOSED|This site can.t be reached/i.test(`${initial.url} ${initial.text}`)) {
      throw new Error('Chrome 无法连接 mp.weixin.qq.com（ERR_CONNECTION_CLOSED）；未写入统计记录。');
    }
    if (!/token=\d+/.test(initial.url) && /扫码|登录|帐号登录|账号登录|二维码/.test(initial.text || '')) {
      throw new Error('当前公众号后台未登录。请先在打开的 Chrome 页面登录，再重新运行脚本。');
    }

    const accountInfo = await evaluate(`(() => {
      const visible = el => !!(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      const selectors = ['.mp_account_box .weui-desktop-account__info', '.mp_account_box', '.weui-desktop-account__info'];
      const names = [];
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          if (!visible(el)) continue;
          const name = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (name && !names.includes(name)) names.push(name);
        }
        if (names.length) break;
      }
      return { names };
    })()`);
    const currentAccount = Array.isArray(accountInfo?.names) ? accountInfo.names[0] : '';
    if (!currentAccount) {
      throw new Error('无法读取当前公众号名称；未采集或写入数据。请确认后台账号信息栏可见后重试。');
    }
    const normalizedCurrentAccount = currentAccount.trim().replace(/\s+/g, ' ');
    if (normalizedCurrentAccount !== expectedAccount) {
      throw new Error(`公众号账号不匹配：参数为「${expectedAccount}」，当前登录账号为「${normalizedCurrentAccount}」；未采集或写入数据。`);
    }

    const pageText = String(initial.text || '');
    if (!/已发表/.test(pageText)) {
      await clickLabel('内容管理');
      const afterContent = await evaluate(`({text:(document.body?.innerText||'').slice(0,3000)})`);
      if (!/已发表/.test(afterContent?.text || '')) await clickLabel('已发表');
    }

    const articleList = await evaluate(`(() => {
      const visible = el => !!(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      const number = el => {
        if (!el) return null;
        const raw = (el.innerText || el.textContent || '').replace(/[,，\\s]/g, '').trim();
        if (!/^\\d+$/.test(raw)) return null;
        const value = Number(raw);
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
      };
      const rows = [];
      for (const card of document.querySelectorAll('.weui-desktop-mass-media.weui-desktop-mass-appmsg')) {
        if (!visible(card)) continue;
        const titleNode = card.querySelector('.weui-desktop-mass-appmsg__title');
        const title = (titleNode?.querySelector('span')?.innerText || titleNode?.innerText || '').replace(/\\s+/g, ' ').trim();
        const original = (card.querySelector('.weui-desktop-key-tag')?.innerText || '').trim();
        const type = original === '原创' ? '文章（原创）' : original || '文章';
        let time = card.querySelector('.weui-desktop-mass__time');
        if (!time) {
          let parent = card.parentElement;
          for (let depth = 0; parent && depth < 4; depth++, parent = parent.parentElement) {
            time = parent.querySelector('.weui-desktop-mass__time');
            if (time) break;
            if (parent.querySelectorAll('.weui-desktop-mass-appmsg').length > 1) break;
          }
        }
        const dateText = (time?.innerText || time?.textContent || '').replace(/\\s+/g, ' ').trim();
        const metrics = {
          read: number(card.querySelector('.appmsg-view .weui-desktop-mass-media__data__inner')),
          likes: number(card.querySelector('.appmsg-like .weui-desktop-mass-media__data__inner')),
          shares: number(card.querySelector('.appmsg-share .weui-desktop-mass-media__data__inner')),
          comments: number(card.querySelector('.appmsg-comment .weui-desktop-mass-media__data__inner')),
        };
        if (!title || !dateText || Object.values(metrics).some(value => value === null)) continue;
        rows.push({title, type, dateText, ...metrics});
      }
      return {url:location.href, rows, text:(document.body?.innerText||'').slice(0,1200)};
    })()`);
    if (!Array.isArray(articleList?.rows) || articleList.rows.length === 0) {
      throw new Error(`已打开「已发表」页，但没有识别到同时含标题、发布日期、阅读、点赞、分享和留言数据的文章卡片。页面结构可能已变化；未写入数据。当前页摘要：${String(articleList?.text || '').slice(0, 500)}`);
    }

    const dated = articleList.rows.map(row => ({ ...row, date: parseDate(row.dateText) })).filter(row => row.date);
    if (!dated.length) throw new Error('文章列表的发布日期无法解析；未写入数据。');
    dated.sort((a,b) => b.date - a.date);
    const latest = dated[0];
    const publishDate = formatDateTime(latest.date);
    const title = latest.title;
    const row = `| ${publishDate} | ${escapeCell(latest.type)} | ${escapeCell(title)} | ${latest.read} | ${latest.likes} | ${latest.shares} | ${latest.comments} |`;
    await mkdir(path.dirname(outputPath), { recursive: true });
    let existing = '';
    try { existing = await readFile(outputPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!existing.includes(TABLE_MARKER)) {
      const prefix = existing.trim() ? `${existing.trim()}\n\n` : '';
      await appendFile(outputPath, `${prefix}## 微信公众号文章数据\n\n${TABLE_MARKER}\n${TABLE_HEADER}\n${TABLE_SEPARATOR}\n${row}\n`, 'utf8');
    } else {
      const lines = existing.split(/\r?\n/);
      const tableIndex = lines.findIndex(line => line.includes(TABLE_MARKER));
      let tableEnd = tableIndex + 1;
      while (tableEnd < lines.length && /^\|/.test(lines[tableEnd])) tableEnd++;
      const oldRows = lines.slice(tableIndex + 1, tableEnd).filter(line => /^\|\s*20\d{2}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?\s*\|/.test(line));
      const rows = oldRows;
      rows.unshift(row);
      const dateKey = line => {
        const match = line.match(/^\|\s*(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)/);
        return match ? match[1] : '';
      };
      rows.sort((a, b) => dateKey(b).localeCompare(dateKey(a), 'en'));
      const table = [TABLE_MARKER, TABLE_HEADER, TABLE_SEPARATOR, ...rows];
      lines.splice(tableIndex, tableEnd - tableIndex, ...table);
      const updated = lines.join('\n');
      const { writeFile } = await import('node:fs/promises');
      await writeFile(outputPath, `${updated.replace(/\n*$/, '\n')}`, 'utf8');
    }

    console.log(JSON.stringify({
      title, publishDate,
      read: latest.read, likes: latest.likes, shares: latest.shares, comments: latest.comments,
      output: outputPath,
    }, null, 2));
  } finally {
    await cli(['browser', browserSession, 'close']).catch(error => console.error(`关闭浏览器会话失败: ${error.message}`));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(`监控失败: ${error.message}`); process.exitCode = 1; });
}
