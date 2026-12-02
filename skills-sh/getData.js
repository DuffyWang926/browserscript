import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { makeBrowser, resolveCli, saveJson, positive } from '../utils/scrape.js';

export function normalizeSkills(data, limit) {
  if (!Array.isArray(data.skills)) throw new Error('skills.sh 响应结构变化：缺少 skills 数组');
  const seen = new Set();
  return data.skills.map(skill => {
    const source = String(skill.source || '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(source) || !skill.name) throw new Error('skills.sh 数据缺少合法 source/name');
    const installs = Number(skill.installs);
    if (!Number.isFinite(installs) || installs < 0) throw new Error('无效安装量');
    return { name: skill.name, skillId: skill.skillId || skill.id || null, source,
      githubUrl: `https://github.com/${source}`, installs };
  }).filter(skill => {
    const key = `${skill.source}/${skill.skillId || skill.name}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  }).slice(0, limit);
}
export async function getData(values = {}) {
  values = { query: 'skill', url: 'https://skills.sh/', limit: 20, timeout: 30000, ...values };
  const limit = positive(values.limit, 'limit');
  const url = new URL(values.url);
  if (url.protocol !== 'https:' || !['skills.sh', 'www.skills.sh'].includes(url.hostname)) throw new Error('--url 必须为 skills.sh HTTPS 地址');
  const endpoint = new URL('/api/search', url); endpoint.searchParams.set('q', values.query);
  const browser = makeBrowser(resolveCli(values.opencli), positive(values.timeout, 'timeout', 300000));
  try {
    const skills = normalizeSkills(await browser.json(endpoint.href), limit);
    if (!skills.length) throw new Error('未返回任何技能；未生成成功结果');
    return { fetchedAt: new Date().toISOString(), source: endpoint.href, count: skills.length, skills };
  } finally { await browser.close().catch(error => console.error(`关闭会话失败：${error.message}`)); }
}async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, query: { type: 'string', default: 'skill' },
    url: { type: 'string', default: 'https://skills.sh/' }, limit: { type: 'string', default: '20' },
    output: { type: 'string' }, opencli: { type: 'string' }, timeout: { type: 'string', default: '30000' },
  } });
  if (values.help) { console.log('node skills/getData.js --output <新文件.json> [--query skill] [--limit 20] [--url https://skills.sh/] [--opencli <JS或EXE入口>] [--timeout 30000]\n读取一次搜索响应；limit 只限制返回数量，不保证搜索接口提供全部结果。'); return; }
  if (!values.output) throw new Error('必须指定 --output');
  await saveJson(values.output, await getData(values));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
