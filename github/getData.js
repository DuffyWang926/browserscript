import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const GITHUB_REQUEST_MAX_ATTEMPTS = 3;

function positive(value, name, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error(`${name} 必须为 1-${max} 的整数`);
  return number;
}

export async function requestGithub(url, { timeout = 30000, token = process.env.GITHUB_TOKEN, fetchImpl = fetch } = {}) {
  const host = new URL(url).hostname.toLowerCase();
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'skill-platform-fetcher' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  for (let attempt = 1; attempt <= GITHUB_REQUEST_MAX_ATTEMPTS; attempt++) {
    if (process.env.STARTUP_WORKER_STRICT === '1') {
      const minimum = Math.max(0, Number(process.env.STARTUP_MIN_DOMAIN_DELAY_MS || 5000));
      const previous = githubRequestByHost.get(host) || 0;
      const remaining = previous + minimum - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
      githubRequestByHost.set(host, Date.now());
    }
    try {
      response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeout) });
      break;
    } catch (error) {
      const code = error.cause?.code || error.code || error.message;
      if (code !== 'ECONNRESET' || attempt === GITHUB_REQUEST_MAX_ATTEMPTS) {
        throw new Error(`GitHub API 请求失败: ${url} (${code}; 尝试 ${attempt}/${GITHUB_REQUEST_MAX_ATTEMPTS})`);
      }
      const delay = attempt * 1000;
      console.warn(`GitHub API ECONNRESET：${url}；${delay}ms 后重试（${attempt + 1}/${GITHUB_REQUEST_MAX_ATTEMPTS}）`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const retryAfter = response.headers?.get?.('retry-after');
    const error = new Error(`GitHub API HTTP ${response.status}${retryAfter ? ` Retry-After=${retryAfter}` : ''}: ${body.message || response.statusText}`);
    error.status = response.status;
    error.blockedHost = new URL(url).hostname.toLowerCase();
    throw error;
  }
  return response.json();
}

const githubRequestByHost = new Map();

export function parseGithubUrl(input) {
  const url = new URL(input);
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || parts.length !== 2 || !parts.every(p => /^[\w.-]+$/.test(p))) throw new Error('需要 https://github.com/owner/repo 格式的仓库 URL');
  return { owner: parts[0], repo: parts[1].replace(/\.git$/, '') };
}
export function installCommand(text) {
  return text.match(/(?:^|\n)\s*((?:npm install|npx|yarn add|pnpm add|pip install|cargo install|go install) [^\r\n`]+)/)?.[1].trim() || null;
}
export function calcLog(stars) {
  if (!stars || stars <= 0) return 0;
  return Math.log10(stars);
}
export function parseSkill(text, filePath) {
  const body = text.replace(/^\uFEFF/, '');
  const front = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const content = front ? body.slice(front[0].length) : body;
  const scalar = key => front?.[1].match(new RegExp(`^${key}:\\s*([^\\r\\n]+)`, 'm'))?.[1].trim().replace(/^['"]|['"]$/g, '');
  // Keep raw content: complex YAML is deliberately not claimed as fully parsed.
  const description = scalar('description');
  return { path: filePath, name: scalar('name') || content.match(/^#\s+(.+)$/m)?.[1] || filePath,
    description: description && !/^[>|][-+0-9]?$/.test(description) ? description : content.split(/\r?\n\s*\r?\n/).find(p => p.trim() && !p.trim().startsWith('#'))?.trim() || '', raw: text };
}
export async function getData(values = {}) {
  values = { 'max-skills': 20, timeout: 30000, ...values };
  const { owner, repo } = parseGithubUrl(values.url);
  const limit = positive(values['max-skills'], 'max-skills', 100);
  const timeout = positive(values.timeout, 'timeout', 300000);
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const read = suffix => requestGithub(base + suffix, { timeout, token: values.token ?? process.env.GITHUB_TOKEN });
    const info = await read('');
    if (!Number.isSafeInteger(info.stargazers_count) || !info.default_branch) throw new Error('GitHub 仓库响应结构无效');
    const starsLog = Math.round(calcLog(info.stargazers_count) * 10000) / 10000;
    let readme = null;
    const warnings = [];
    try { const result = await read('/readme'); readme = Buffer.from(result.content, 'base64').toString('utf8'); }
    catch (error) {
      if (process.env.STARTUP_WORKER_STRICT === '1' && (error.status === 403 || error.status === 429)) throw error;
      warnings.push(`README 获取失败：${error.message}`);
    }
    const tree = await read(`/git/trees/${encodeURIComponent(info.default_branch)}?recursive=1`);
    if (!Array.isArray(tree.tree)) throw new Error('GitHub tree 响应结构无效');
    const allFiles = tree.tree.filter(f => f.type === 'blob' && /(^|\/)skill\.md$/i.test(f.path));
    const rootSkill = allFiles.find(f => /^skill\.md$/i.test(f.path));
    // 对应旧 scripts：根目录有 SKILL.md 时，作为单技能处理。
    const files = rootSkill ? [rootSkill] : allFiles;
    const children = [];
    for (const file of files.slice(0, limit)) {
      const blob = await read(`/git/blobs/${file.sha}`);
      if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error(`无效 blob：${file.path}`);
      children.push(parseSkill(Buffer.from(blob.content, 'base64').toString('utf8'), file.path));
    }
    // README 可能列举别的仓库的安装命令；技能仓库使用自身实际地址。
    const skillRepo = new URL(info.html_url).pathname.replace(/^\//, '');
    const installCmd = files.length ? `npx skills add ${skillRepo}` : readme ? installCommand(readme) : null;
    return { fetchedAt: new Date().toISOString(),
      main: { name: info.full_name, githubUrl: info.html_url, github_id: String(info.id),
        description: rootSkill ? children[0]?.description || info.description || null : info.description || null,
        creator_id: null, category_id: null, type: 'free', price: 0,
        content_type: null, api_endpoint: null, mcp_config: null, parent_id: null, download_count: null,
        stars: info.stargazers_count, stars_log: starsLog,
        language: info.language, updated_at: info.updated_at, install_cmd: installCmd,
        owner, repo, isCollection: !rootSkill && files.length > 0 },
      children: rootSkill ? [] : children.map(child => ({ ...child, githubUrl: info.html_url, github_id: String(info.id),
        creator_id: null, category_id: null, type: 'free', price: 0, content_type: null,
        api_endpoint: null, mcp_config: null, parent_id: null, install_cmd: installCmd,
        stars_log: starsLog,
        download_count: null })), truncated: Boolean(tree.truncated) || files.length > limit, warnings,
    };
}
async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, url: { type: 'string' },
    'max-skills': { type: 'string', default: '20' },
    timeout: { type: 'string', default: '30000' },
  } });
  if (values.help) { console.log('node github/getData.js --url https://github.com/owner/repo [--max-skills 20] [--timeout 30000]\nNode fetch 直接请求 GitHub API；可通过 GITHUB_TOKEN 环境变量认证。输出 JSON。'); return; }
  if (!values.url) throw new Error('必须指定 --url');
  console.log(JSON.stringify(await getData(values), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
