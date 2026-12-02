// Generate an image in the ChatGPT website first, then fall back to the
// original `opencli chatgpt image` command if the browser flow fails.
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');
const os = require('os');

const execFileAsync = promisify(execFile);
const OPENCLI_ENTRY = 'E:\\nodejs\\node_modules\\@jackwener\\opencli\\dist\\src\\main.js';

const PROMPT = process.argv[2];
const SAVE_DIR = process.argv[3];
const FILENAME = process.argv[4];

if (!PROMPT || !SAVE_DIR || !FILENAME) {
  console.error('用法: node chatgpt-image.js "提示词" "保存路径" "文件名"');
  console.error('示例: node chatgpt-image.js "赛博朋克城市" "E:\\myWorkplace\\..." "cover.png"');
  process.exit(1);
}

if (path.basename(FILENAME) !== FILENAME || FILENAME === '.' || FILENAME === '..') {
  console.error('文件名不能包含目录路径。');
  process.exit(1);
}

const resolvedDir = path.resolve(SAVE_DIR);
fs.mkdirSync(resolvedDir, { recursive: true });
const targetPath = path.join(resolvedDir, FILENAME);

function runOpenCli(args, timeout = 30000) {
  return execFileAsync(process.execPath, [OPENCLI_ENTRY, ...args], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function parseJsonOutput(stdout, description) {
  try {
    return JSON.parse(stdout.trim());
  } catch {
    throw new Error(`${description}返回了无法解析的 JSON：${stdout.trim().slice(0, 500)}`);
  }
}

function ensureSuccess(result, description) {
  const data = parseJsonOutput(result.stdout, description);
  if (data?.error) throw new Error(data.error.message || JSON.stringify(data.error));
  return data;
}

async function evaluate(session, expression, timeout = 30000) {
  const result = await runOpenCli(['browser', session, 'eval', expression], timeout);
  return ensureSuccess(result, '浏览器脚本');
}

async function waitForGeneratedImage(session, beforeUrls, timeoutMs = 360000) {
  const startedAt = Date.now();
  let previousKey = '';
  let stableSamples = 0;
  const inspectImages = `(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const images = Array.from(document.querySelectorAll('img'))
      .filter((img) => visible(img) && (img.naturalWidth || img.width) >= 128 && (img.naturalHeight || img.height) >= 128)
      .filter((img) => !img.closest('[data-message-author-role="user"], section[data-turn="user"]'))
      .map((img) => ({ url: img.currentSrc || img.src, alt: img.alt || '' }))
      .filter((img) => img.url && !/avatar|logo|icon/i.test(img.alt + ' ' + img.url));
    const stopButton = Array.from(document.querySelectorAll('button'))
      .some((button) => /stop generating|stop streaming|停止生成/i.test(
        (button.getAttribute('aria-label') || '') + ' ' + (button.innerText || '')
      ) || /stop/i.test(button.getAttribute('data-testid') || ''));
    return { images, generating: stopButton };
  })()`;

  while (Date.now() - startedAt < timeoutMs) {
    const state = await evaluate(session, inspectImages, 30000);
    const images = Array.isArray(state?.images)
      ? state.images.filter((image) => image?.url && !beforeUrls.has(image.url))
      : [];
    const key = images.map((image) => image.url).join('\n');

    if (images.length && !state.generating && key === previousKey) {
      stableSamples += 1;
      if (stableSamples >= 1) return images;
    } else {
      stableSamples = 0;
    }

    previousKey = key;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }

  throw new Error('等待 ChatGPT 图片生成超时，或页面没有出现新的图片。');
}

async function findDownloadButton(session) {
  const css = 'button[aria-label*="Download"], button[title*="Download"], button[aria-label*="下载"], button[title*="下载"]';
  let result = await runOpenCli(['browser', session, 'find', '--css', css, '--limit', '20']);
  let matches = ensureSuccess(result, '查找下载按钮');
  if (Number(matches?.matches_n) > 0) return css;

  // ChatGPT may reveal image actions only after opening the generated image.
  const openImageCss = 'button[aria-label*="Open image"], button[aria-label*="打开图片"]';
  result = await runOpenCli(['browser', session, 'find', '--css', openImageCss, '--limit', '20']);
  matches = ensureSuccess(result, '查找生成图片');
  if (Number(matches?.matches_n) === 0) throw new Error('页面没有提供可打开的图片预览。');

  await runOpenCli(['browser', session, 'click', openImageCss, '--nth', '0']);
  await new Promise((resolve) => setTimeout(resolve, 800));
  result = await runOpenCli(['browser', session, 'find', '--css', css, '--limit', '20']);
  matches = ensureSuccess(result, '查找图片下载按钮');
  if (Number(matches?.matches_n) === 0) throw new Error('图片预览中没有找到下载按钮。');
  return css;
}

async function waitForDownloadedFile(filename, startedAt, timeoutMs = 20000) {
  const downloadsDir = path.join(os.homedir(), 'Downloads');
  const exactPath = path.join(downloadsDir, filename);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (fs.existsSync(exactPath)) {
      const stat = fs.statSync(exactPath);
      if (stat.isFile() && stat.size > 0 && stat.mtimeMs >= startedAt - 2000) return exactPath;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  throw new Error(`浏览器报告已下载，但在下载目录中找不到文件：${exactPath}`);
}

async function generateWithBrowser() {
  const session = `chatgpt-image-${process.pid}-${Date.now()}`;
  const startedAt = Date.now();
  console.log('🌐 首先尝试 ChatGPT 网页流程...');

  await runOpenCli(['browser', session, 'open', 'https://chatgpt.com/', '--window', 'foreground'], 60000);
  await runOpenCli(['browser', session, 'wait', 'selector', 'textarea, [contenteditable="true"]', '--timeout', '30000'], 40000);

  const before = await evaluate(session, `(() => Array.from(document.querySelectorAll('img'))
    .map((img) => img.currentSrc || img.src).filter(Boolean))()`);
  const beforeUrls = new Set(Array.isArray(before) ? before : []);
  const imagePrompt = `Generate an image of: ${PROMPT}`;
  const fillResult = await runOpenCli([
    'browser', session, 'fill', '--role', 'textbox', '--nth', '0', imagePrompt,
  ]);
  const fillData = ensureSuccess(fillResult, '输入图片提示词');
  if (!fillData?.verified) throw new Error('ChatGPT 输入框没有确认收到提示词。');

  await runOpenCli(['browser', session, 'keys', 'Enter']);
  console.log('⏳ 已提交提示词，等待图片生成...');
  const images = await waitForGeneratedImage(session, beforeUrls);

  const downloadCss = await findDownloadButton(session);
  await runOpenCli(['browser', session, 'click', downloadCss, '--nth', '0']);
  const downloadResult = await runOpenCli(
    ['browser', session, 'wait', 'download', '--timeout', '300000'],
    330000,
  );
  const downloadData = ensureSuccess(downloadResult, '等待浏览器下载');
  if (!downloadData?.downloaded || !downloadData.filename) {
    throw new Error(`浏览器下载未完成：${JSON.stringify(downloadData)}`);
  }

  const downloadedPath = await waitForDownloadedFile(downloadData.filename, startedAt);
  if (path.resolve(downloadedPath).toLowerCase() !== path.resolve(targetPath).toLowerCase()) {
    fs.copyFileSync(downloadedPath, targetPath);
  }
  console.log(`✅ 网页流程已保存: ${targetPath}（检测到 ${images.length} 张新图片）`);
}

async function generateWithOriginalMethod() {
  console.log('↪️ 网页流程失败，改用原来的 opencli 图片生成方法...');
  const result = await runOpenCli(
    ['chatgpt', 'image', PROMPT, '--op', resolvedDir, '-f', 'json'],
    600000,
  );
  const data = parseJsonOutput(result.stdout, 'opencli chatgpt image');
  if (!Array.isArray(data) || data.length === 0) throw new Error('原方法返回空结果。');

  const saved = data.find((item) => item?.status && item.status.includes('saved') && item.file);
  if (!saved) throw new Error(`原方法未成功保存图片：${JSON.stringify(data[0])}`);

  let generatedFile = String(saved.file).replace(/^📁\s*/, '').trim();
  if (generatedFile.startsWith('~')) {
    generatedFile = path.join(os.homedir(), generatedFile.slice(1));
  }
  generatedFile = path.resolve(generatedFile);
  if (!fs.existsSync(generatedFile)) throw new Error(`原方法生成的文件不存在：${generatedFile}`);

  if (path.resolve(generatedFile).toLowerCase() !== path.resolve(targetPath).toLowerCase()) {
    fs.copyFileSync(generatedFile, targetPath);
  }
  console.log(`✅ 原方法已保存: ${targetPath}`);
}

(async () => {
  console.log(`📝 提示词: ${PROMPT}`);
  console.log(`📁 保存到: ${targetPath}`);

  try {
    await generateWithBrowser();
  } catch (browserError) {
    console.warn('⚠️ ChatGPT 网页流程失败:', browserError.message);
    try {
      await generateWithOriginalMethod();
    } catch (fallbackError) {
      console.error('❌ 原方法也失败:', fallbackError.message);
      if (fallbackError.stderr) console.error(fallbackError.stderr.toString());
      process.exitCode = 1;
    }
  }
})();
