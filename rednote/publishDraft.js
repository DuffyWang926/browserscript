import { parseArgs } from 'node:util';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { delay, makeBrowser, resolveCli } from '../utils/scrape.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKPLACE_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');
const REDNOTE_ROOT = path.join(WORKPLACE_ROOT, 'auto', 'redNote');
const TOOL_URL = 'https://creator.xiaohongshu.com/publish/publish';
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const MAX_IMAGES = 18;
const TITLE_SELECTORS = [
  '[contenteditable="true"][placeholder*="标题"]',
  '[contenteditable="true"][placeholder*="赞"]',
  'input[placeholder*="标题"]',
  'input[placeholder*="title" i]',
  '[contenteditable="true"][class*="title"]',
  'input[maxlength="20"]',
  'input[class*="title"]',
  '.title-input input',
  '.note-title input',
  'input[maxlength]',
];
const BODY_SELECTORS = [
  '[contenteditable="true"][class*="content"]',
  '[contenteditable="true"][class*="editor"]',
  '[contenteditable="true"][placeholder*="描述"]',
  '[contenteditable="true"][placeholder*="正文"]',
  '[contenteditable="true"][placeholder*="内容"]',
  '.note-content [contenteditable="true"]',
  '.editor-content [contenteditable="true"]',
  '[contenteditable="true"]:not([placeholder*="标题"]):not([placeholder*="赞"]):not([placeholder*="title" i])',
];

function printHelp() {
  console.log(`用法:
  node publishDraft.js <类型>

示例:
  node publishDraft.js dankoe

脚本会从 redNote/mapping.md 查找项目目录，自动读取最新文案、对应图片与封面，并按 hashtag/hashtag.md 中的频次补充话题标签，再通过创作中心页面保存草稿。`);
}

function parseCliArgs() {
  const { positionals, values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }
  if (positionals.length !== 1 || !positionals[0].trim()) {
    printHelp();
    throw new Error('只传一个笔记类型参数，例如：dankoe。');
  }
  return positionals[0].trim();
}

async function resolveProject(type) {
  const mappingPath = path.join(REDNOTE_ROOT, 'mapping.md');
  const mappingText = await readFile(mappingPath, 'utf8').catch(() => {
    throw new Error(`找不到类型映射文件: ${mappingPath}`);
  });
  const mappings = mappingText.split(/\r?\n/u).flatMap(line => {
    const match = line.match(/^\s*([^:：]+?)\s*[:：]\s*(.+?)\s*$/u);
    return match ? [{ name: match[1].trim(), root: match[2].trim() }] : [];
  });
  const matches = mappings.filter(item => item.name.toLowerCase() === type.toLowerCase());
  if (matches.length !== 1) {
    throw new Error(matches.length > 1
      ? `类型“${type}”在映射文件中出现多次: ${mappingPath}`
      : `类型“${type}”未在映射文件中找到: ${mappingPath}`);
  }

  const projectRoot = path.resolve(matches[0].root);
  const projectInfo = await stat(projectRoot).catch(() => null);
  if (!projectInfo?.isDirectory()) throw new Error(`映射的项目目录不存在: ${projectRoot}`);
  return projectRoot;
}

async function getLatestCopy(projectRoot) {
  const copyDir = path.join(projectRoot, 'copy', 'new');
  const entries = await readdir(copyDir, { withFileTypes: true }).catch(() => {
    throw new Error(`找不到文案目录: ${copyDir}`);
  });
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.md') continue;
    const filePath = path.join(copyDir, entry.name);
    const info = await stat(filePath);
    candidates.push({ filePath, title: path.basename(entry.name, path.extname(entry.name)), mtimeMs: info.mtimeMs });
  }
  if (candidates.length === 0) throw new Error(`目录中没有 Markdown 文案: ${copyDir}`);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.title.localeCompare(b.title, 'zh-CN'));
  const copy = candidates[0];
  const body = (await readFile(copy.filePath, 'utf8')).trim();
  if (!body) throw new Error(`文案内容为空: ${copy.filePath}`);
  let title = copy.title;
  if (isValidYymmdd(title)) {
    const topicPath = path.join(projectRoot, 'topic', `${title}.md`);
    const topicContent = await readFile(topicPath, 'utf8').catch(() => {
      throw new Error(`文案文件名是日期，无法从对应标题文件读取标题: ${topicPath}`);
    });
    title = topicContent.split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => line.replace(/^#{1,6}\s*/u, '').replace(/^(标题|题目)\s*[:：]\s*/u, '').trim())
      .find(Boolean) ?? '';
  }
  if (!title) throw new Error(`无法从文案文件名或标题记录中确定标题: ${copy.filePath}`);
  if (Array.from(title).length > 20) throw new Error(`标题超过小红书 20 字限制: ${copy.filePath}`);
  return { ...copy, title, body };
}

function isValidYymmdd(value) {
  if (!/^\d{6}$/u.test(value)) return false;
  const year = 2000 + Number(value.slice(0, 2));
  const month = Number(value.slice(2, 4));
  const day = Number(value.slice(4, 6));
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

async function findDatedCoverFiles(coverRoot, date) {
  const entries = await readdir(coverRoot, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  return entries
    .filter(entry => entry.isFile() &&
      IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) &&
      path.basename(entry.name, path.extname(entry.name)) === date)
    .map(entry => path.join(coverRoot, entry.name))
    .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' }));
}

async function findLatestDatedDir(imageRoot) {
  const entries = await readdir(imageRoot, { withFileTypes: true }).catch(() => null);
  if (!entries) return null;
  const datedDirs = entries
    .filter(entry => entry.isDirectory() && isValidYymmdd(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a));
  return datedDirs.length ? { date: datedDirs[0], dir: path.join(imageRoot, datedDirs[0]) } : null;
}

async function getLatestImageDir(projectRoot, type) {
  const imageRoot = path.join(projectRoot, 'image');
  const isDankoe = type.toLowerCase() === 'dankoe' || path.basename(projectRoot).toLowerCase() === 'dankoe';
  const candidates = isDankoe
    ? [imageRoot]
    : [path.join(imageRoot, 'new'), imageRoot];
  for (const candidate of candidates) {
    const latest = await findLatestDatedDir(candidate);
    if (latest) return latest;
  }
  throw new Error(`没有 YYMMDD 日期图片目录: ${candidates.join(' 或 ')}`);
}

async function listImagesByCreationTime(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => {
    throw new Error(`找不到图片文件夹: ${dir}`);
  });
  const images = [];
  for (const entry of entries) {
    if (!entry.isFile() || !IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    const filePath = path.join(dir, entry.name);
    const info = await stat(filePath);
    images.push({ filePath, birthtimeMs: info.birthtimeMs });
  }
  images.sort((a, b) => a.birthtimeMs - b.birthtimeMs || path.basename(a.filePath).localeCompare(path.basename(b.filePath), 'zh-CN', { numeric: true, sensitivity: 'base' }));
  return images.map(image => image.filePath);
}

async function getTopics(projectRoot) {
  const hashtagPath = path.join(projectRoot, 'hashtag', 'hashtag.md');
  const content = await readFile(hashtagPath, 'utf8').catch(() => {
    throw new Error(`找不到话题频次文件: ${hashtagPath}`);
  });
  const topics = [];
  for (const [index, line] of content.split(/\r?\n/u).entries()) {
    const match = line.match(/^\s*\|\s*(\d+)\s*\|\s*#?([^|]+?)\s*\|\s*(\d+)\s*\|/u);
    if (!match) continue;
    const topic = match[2].trim().replace(/^#+/u, '');
    if (topic) topics.push({ topic, count: Number(match[3]), rank: Number(match[1]), index });
  }
  if (topics.length === 0) throw new Error(`话题频次文件中没有可读取的标签表格: ${hashtagPath}`);
  topics.sort((a, b) => b.count - a.count || a.rank - b.rank || a.index - b.index);
  return topics.map(item => item.topic);
}

function parseBrowserJson(raw, action) {
  try {
    const value = JSON.parse(raw);
    if (value?.error) throw new Error(value.error.message || JSON.stringify(value.error));
    return value;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${action}未返回有效 JSON: ${raw.slice(0, 300)}`);
    throw new Error(`${action}失败: ${error.message}`);
  }
}

async function evaluatePage(browser, expression, action) {
  return parseBrowserJson(await browser.eval(expression), action);
}

async function findVisibleSelector(browser, selectors, fieldName) {
  const result = await evaluatePage(browser, `
    (selectors => {
      for (const selector of selectors) {
        const element = [...document.querySelectorAll(selector)].find(item => item && item.offsetParent !== null);
        if (element) return { selector };
      }
      return { selector: '' };
    })(${JSON.stringify(selectors)})
  `, `查找${fieldName}输入框`);
  if (!result.selector) throw new Error(`页面中没有找到${fieldName}输入框。`);
  return result.selector;
}

async function typePageField(browser, selectors, value, fieldName) {
  const selector = await findVisibleSelector(browser, selectors, fieldName);
  const result = parseBrowserJson(await browser.type(selector, value), `输入${fieldName}`);
  if (!result.typed) throw new Error(`页面未能输入${fieldName}。`);
}

async function selectImageTextTab(browser) {
  const result = await evaluatePage(browser, `
    (() => {
      const visible = element => element && element.offsetParent !== null;
      const nodes = [...document.querySelectorAll('button,[role="tab"],[role="button"],a,label,div,span,li')];
      for (const wanted of ['上传图文', '图文', '图片']) {
        const target = nodes.find(element => visible(element) &&
          !((element.innerText || element.textContent || '').includes('视频')) &&
          (element.innerText || element.textContent || '').trim() === wanted);
        if (target) {
          (target.closest('button,[role="tab"],[role="button"],a,label') || target).click();
          return { selected: true, label: wanted };
        }
      }
      return { selected: false };
    })()
  `, '切换到上传图文');
  if (!result.selected) throw new Error('页面中没有找到“上传图文”入口。');
  await delay(800);
}

async function waitForEditor(browser, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await evaluatePage(browser, `
      (() => {
        const selectors = ${JSON.stringify(TITLE_SELECTORS)};
        return selectors.some(selector => [...document.querySelectorAll(selector)]
          .some(element => element && element.offsetParent !== null));
      })()
    `, '等待笔记编辑表单');
    if (result === true) return;
    await delay(1000);
  }
  throw new Error('图片上传后，页面没有出现标题/正文编辑表单。');
}

async function waitForAllImages(browser, expectedCount, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let stablePolls = 0;
  let lastState = { mediaCount: 0, activeUploads: 0, unloadedImages: 0 };
  while (Date.now() < deadline) {
    lastState = await evaluatePage(browser, `
      (() => {
        const visible = element => element && element.offsetParent !== null;
        const visibleMedia = element => {
          if (!visible(element)) return false;
          const rect = element.getBoundingClientRect();
          return rect.width >= 48 && rect.height >= 48;
        };
        const titleSelectors = ${JSON.stringify(TITLE_SELECTORS)};
        const title = titleSelectors.map(selector => [...document.querySelectorAll(selector)])
          .flat().find(visible);
        const imageInput = document.querySelector('input[type="file"][accept*=".jpg"]');
        const roots = [];
        const addRoot = root => { if (root && !roots.includes(root)) roots.push(root); };
        const addAnchorRoot = anchor => {
          if (!anchor) return;
          for (const selector of ['[class*="publish"]', '[class*="editor"]', 'form', '[class*="note"]']) {
            const root = anchor.closest(selector);
            if (root) { addRoot(root); return; }
          }
        };
        addAnchorRoot(imageInput);
        addAnchorRoot(title);
        const media = new Set();
        for (const root of roots) {
          for (const element of root.querySelectorAll('img,video,canvas,[style*="background-image"]')) {
            if (visibleMedia(element)) media.add(element);
          }
        }
        const activeUploads = [...document.querySelectorAll(
          '[class*="upload"][class*="progress"], [class*="uploading"], [class*="loading"][class*="image"]'
        )].filter(visible).length;
        const unloadedImages = [...media].filter(element => element.tagName === 'IMG' &&
          (!element.complete || element.naturalWidth === 0)).length;
        return { mediaCount: media.size, activeUploads, unloadedImages };
      })()
    `, '检查图片上传进度');

    if (lastState.mediaCount >= expectedCount && lastState.activeUploads === 0 && lastState.unloadedImages === 0) {
      stablePolls += 1;
      if (stablePolls >= 2) return;
    } else {
      stablePolls = 0;
    }
    await delay(1500);
  }
  throw new Error(
    `等待图片上传超时：已显示 ${lastState.mediaCount}/${expectedCount} 张，` +
    `上传中 ${lastState.activeUploads} 项，未完成加载 ${lastState.unloadedImages} 张。`,
  );
}

async function saveDraftOnPage(browser) {
  const result = await evaluatePage(browser, `
    (() => {
      const visible = element => {
        if (!element || element.offsetParent === null) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      for (const host of [...document.querySelectorAll('xhs-publish-btn')].filter(visible)) {
        for (const name of ['_onSave', '_onSaveDraft', '_onDraft']) {
          if (typeof host[name] === 'function') {
            host[name]();
            return { triggered: true, via: name };
          }
        }
      }
      for (const button of document.querySelectorAll('button,[role="button"]')) {
        const text = (button.innerText || button.textContent || '').trim();
        if (visible(button) && !button.disabled && ['暂存离开', '存草稿', '保存草稿'].some(label => text.includes(label))) {
          button.click();
          return { triggered: true, via: text };
        }
      }
      return { triggered: false };
    })()
  `, '保存草稿');
  if (!result.triggered) throw new Error('页面上没有找到“暂存离开/存草稿”按钮。');

  await delay(4000);
  const verification = await evaluatePage(browser, `
    (() => {
      const url = location.href;
      const markers = ['草稿已保存', '暂存成功', '保存成功', '保存于', '图文笔记('];
      const message = [...document.querySelectorAll('*')]
        .filter(element => element.tagName !== 'STYLE' && element.tagName !== 'SCRIPT' && element.children.length === 0)
        .map(element => (element.innerText || '').trim())
        .find(text => text && text.length <= 200 && markers.some(marker => text.includes(marker))) || '';
      return { url, message, navigatedAway: !url.includes('/publish/publish') };
    })()
  `, '检查草稿保存结果');
  if (!verification.message && !verification.navigatedAway) {
    throw new Error('已触发页面暂存，但没有检测到保存成功提示或离开编辑页；请检查浏览器页面。');
  }
  return verification;
}

async function main() {
  const type = parseCliArgs();
  const projectRoot = await resolveProject(type);
  const copy = await getLatestCopy(projectRoot);
  const imageDir = await getLatestImageDir(projectRoot, type);
  let images = await listImagesByCreationTime(imageDir.dir);
  if (images.length === 0) throw new Error(`日期图片目录中没有支持的图片: ${imageDir.dir}`);

  const coverRoot = path.join(projectRoot, 'cover');
  const datedCoverFiles = await findDatedCoverFiles(coverRoot, imageDir.date);
  const datedCoverDir = path.join(coverRoot, imageDir.date);
  const coverCandidates = await listImagesByCreationTime(datedCoverDir).catch(error => {
    if (error.message.startsWith('找不到图片文件夹:')) return [];
    throw error;
  });
  const cover = datedCoverFiles[0] ?? coverCandidates[0] ?? images[0];
  const orderedImages = [cover, ...images.filter(file => path.resolve(file) !== path.resolve(cover))];
  if (orderedImages.length > MAX_IMAGES) {
    throw new Error(`本轮共需上传 ${orderedImages.length} 张图片（含封面），超过当前配置的 ${MAX_IMAGES} 张上限: ${imageDir.dir}`);
  }
  const topics = await getTopics(projectRoot);

  console.log(`类型: ${type} (${projectRoot})`);
  console.log(`标题: ${copy.title}`);
  console.log(`文案: ${copy.filePath}`);
  console.log(`图片目录: ${imageDir.dir}（按创建时间升序）`);
  console.log(`封面: ${cover}`);
  console.log(`话题（按频次降序）: ${topics.map(topic => `#${topic}`).join(' ')}`);

  const browser = makeBrowser(resolveCli(), 10 * 60 * 1000);
  try {
    await browser.open(TOOL_URL);
    await delay(800);
    const currentUrl = await evaluatePage(browser, 'JSON.stringify(location.href)', '检查创作中心登录状态');
    if (typeof currentUrl !== 'string' || !currentUrl.includes('creator.xiaohongshu.com')) {
      throw new Error(`未能进入小红书创作中心，当前页面: ${currentUrl || '未知'}。请先登录。`);
    }

    await selectImageTextTab(browser);
    const upload = parseBrowserJson(
      await browser.upload('input[type="file"][accept*=".jpg"]', orderedImages),
      '上传图片',
    );
    if (!upload.uploaded || upload.files !== orderedImages.length) {
      throw new Error(`图片上传控件未确认全部文件: ${JSON.stringify(upload)}`);
    }
    await waitForAllImages(browser, orderedImages.length);
    await waitForEditor(browser);

    await typePageField(browser, TITLE_SELECTORS, copy.title, '标题');
    await delay(500);
    const existingTopics = new Set([...copy.body.matchAll(/#([^\s#]+)/gu)].map(match => match[1]));
    const additionalTopics = topics.filter(topic => !existingTopics.has(topic));
    const body = additionalTopics.length
      ? `${copy.body}\n\n${additionalTopics.map(topic => `#${topic}`).join(' ')}`
      : copy.body;
    await typePageField(browser, BODY_SELECTORS, body, '正文');
    await delay(500);

    const saved = await saveDraftOnPage(browser);
    console.log(`✅ 草稿已由页面暂存: ${saved.message || saved.url}`);
  } finally {
    await browser.close().catch(error => console.warn(`释放浏览器会话失败: ${error.message}`));
  }
}

main().catch(error => {
  const details = [error.stderr, error.stdout].filter(Boolean).join('\n').trim();
  console.error(`❌ 保存草稿失败: ${error.message}${details ? `\n${details}` : ''}`);
  process.exitCode = 1;
});
