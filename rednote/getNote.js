import { parseArgs } from 'node:util';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { opencliPage } from '../utils/opencliPage.js';
import { saveJson, delay } from '../utils/scrape.js';

// Read only the current note's rendered carousel. Never select a recommendation image.
function inspect() {
  const visible = el => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const blocked = [...document.querySelectorAll('.login-container, .login-modal, [data-captcha-role="modal"], .captcha-container')].some(visible);
  const root = [...document.querySelectorAll('.note-container')].find(visible);
  const text = s => root?.querySelector(s)?.textContent?.trim() || null;
  const id = location.pathname.match(/\/(?:explore|search_result)\/([a-f0-9]{24})/i)?.[1] || null;
  const author = root?.querySelector('.author-container a[href*="/user/profile/"]');
  const video = root?.querySelector('video');
  const selectors = ['.swiper-slide-active:not(.swiper-slide-duplicate) .img-container img', '.swiper-slide-active .img-container img', '.swiper-slide-active:not(.swiper-slide-duplicate) img'];
  let image, selector;
  for (const s of selectors) { image = root?.querySelector(s); if (image) { selector = s; break; } }
  const slides = [...(root?.querySelectorAll('.swiper-slide:not(.swiper-slide-duplicate)') || [])];
  const active = image?.closest('.swiper-slide');
  const bullet = root?.querySelector('.swiper-pagination-bullet-active');
  const bullets = [...(root?.querySelectorAll('.swiper-pagination-bullet') || [])];
  const rawIndex = active?.getAttribute('data-swiper-slide-index');
  const actual = rawIndex !== null && rawIndex !== undefined && /^\d+$/.test(rawIndex) ? Number(rawIndex) + 1
    : bullet ? bullets.indexOf(bullet) + 1 : active && slides.includes(active) ? slides.indexOf(active) + 1 : null;
  return { blocked, ready: Boolean(root), url: location.href, id,
    unavailable: /笔记不存在|笔记已删除|内容无法展示/.test(document.body?.innerText || ''),
    note: { note_id: id, note_url: location.href, title: text('#detail-title'), author_name: text('.author-container .username'), author_url: author?.href || null, content_type: video ? 'video' : image ? 'image' : null },
    source: video ? video.poster || null : image?.currentSrc || image?.src || null,
    selector: video ? 'video[poster]' : selector || null,
    actual: video?.poster ? 1 : actual, total: video?.poster ? 1 : bullets.length || slides.length || null,
    width: image?.naturalWidth || null, height: image?.naturalHeight || null };
}

export function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return ['png', 'image/png'];
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['jpg', 'image/jpeg'];
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return ['webp', 'image/webp'];
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return ['gif', 'image/gif'];
  throw Object.assign(Error('下载内容不是支持的 PNG/JPEG/WebP/GIF 图片'), { code: 'INVALID_IMAGE' });
}

async function main() {
  const { values: v } = parseArgs({ options: { help: { type: 'boolean', short: 'h' }, input: { type: 'string' },
    'note-url': { type: 'string' }, session: { type: 'string' }, 'image-index': { type: 'string' },
    'image-url': { type: 'string' }, download: { type: 'boolean' }, 'no-download': { type: 'boolean' }, 'output-dir': { type: 'string' }, output: { type: 'string' } } });
  if (v.help) return console.log(`node getNote.js --note-url <完整链接> --output-dir <图片目录> [--image-index 1] [--image-url <图片地址>] [--output result.json]
也可 --input config.json，字段: note_url, session, image_index, image_url, download, output_dir, output。
默认 session=xhs-cover、image_index=1、download=true。--no-download 仅提取地址。
使用 opencli 已连接的 Chrome；不处理验证码。JSON默认输出stdout。
保留原图片格式；暂支持 PNG/JPEG/WebP/GIF，其他格式明确报错。`);
  const o = { session: 'xhs-cover', image_index: 1, download: true, output_dir: null, output: null,
    ...(v.input ? JSON.parse(await readFile(v.input, 'utf8')) : {}) };
  for (const [k, value] of Object.entries(v)) if (!['input', 'no-download'].includes(k)) o[k.replaceAll('-', '_')] = value;
  if (v['no-download']) o.download = false;
  const out = { status: 'failed', captured_at: new Date().toISOString(), input: o,
    page_check: { session: o.session, page_url: null, page_type: 'unknown', note_id_verified: false, blocked: false },
    note: null, image: null, stop_reason: 'error', warnings: [], error: null };
  let browser;
  try {
    const url = new globalThis.URL(o.note_url);
    const id = url.pathname.match(/^\/(?:explore|search_result)\/([a-f0-9]{24})\/?$/i)?.[1];
    if (url.protocol !== 'https:' || url.hostname !== 'www.xiaohongshu.com' || !id) throw Error('note_url 必须为小红书笔记完整链接，保留访问参数');
    o.image_index = Number(o.image_index);
    if (!Number.isSafeInteger(o.image_index) || o.image_index < 1) throw Error('image_index 必须为正整数');
    if (typeof o.download !== 'boolean' || o.download && !o.output_dir) throw Error('download必须为boolean；下载时必须提供output_dir');
    const client = opencliPage(o.session); browser = client.browser;
    const { page } = client;
    const URL = o.note_url;
    await browser.open(URL);
    let state;
    for (let attempt = 0; attempt < 20; attempt++) {
      state = await page.evaluate(inspect);
      if (state.blocked || state.unavailable || state.source) break;
      await delay(300);
    }
    const check = () => {
      Object.assign(out.page_check, { page_url: state.url, page_type: state.ready ? 'note_detail' : 'unknown', blocked: state.blocked, note_id_verified: state.ready && state.id === id });
      if (state.blocked) { out.status = 'blocked'; throw Object.assign(Error('遇到登录或验证码，请在浏览器完成验证'), { code: 'ACCESS_BLOCKED' }); }
      if (state.unavailable) throw Object.assign(Error('笔记不存在或不可访问'), { code: 'NOTE_UNAVAILABLE' });
      if (!out.page_check.note_id_verified) throw Object.assign(Error('无法核对目标笔记身份'), { code: 'NOTE_MISMATCH' });
    };
    check(); out.note = state.note;
    if (state.total && o.image_index > state.total) throw Object.assign(Error('请求图片序号超过图片总数'), { code: 'IMAGE_INDEX_OUT_OF_RANGE' });
    if (state.actual !== o.image_index && !o.image_url) {
      const switched = await page.evaluate(index => {
        const root = [...document.querySelectorAll('.note-container')].find(el => el.getBoundingClientRect().width > 0);
        const bullet = root?.querySelectorAll('.swiper-pagination-bullet')[index - 1];
        if (!bullet) return false; bullet.click(); return true;
      }, o.image_index);
      if (switched) {
        for (let attempt = 0; attempt < 12; attempt++) {
          state = await page.evaluate(inspect); check();
          if (state.actual === o.image_index && state.source && state.width) break;
          await delay(250);
        }
      }
    }
    const source = o.image_url || state.source;
    if (!source) throw Object.assign(Error('没有可用图片或明确的视频封面'), { code: 'IMAGE_NOT_FOUND' });
    const verified = Boolean(o.image_url) || state.actual === o.image_index;
    out.image = { requested_index: o.image_index, actual_index: o.image_url ? o.image_index : state.actual, total_images: state.total, index_verified: verified,
      role: o.image_index === 1 ? 'cover' : 'image', source_url: source, source_key: new globalThis.URL(source).pathname.split('/').pop()?.split('!')[0] || null,
      selector_used: state.selector, width: state.width, height: state.height, mime_type: null,
      download_status: 'not_requested', local_path: null, file_size_bytes: null };
    if (!verified) throw Object.assign(Error('已读取当前图片，但无法确认其序号符合请求；未下载'), { code: 'IMAGE_INDEX_UNVERIFIED' });
    if (o.download) {
      out.image.download_status = 'failed';
      const response = await fetch(source, { headers: { Referer: o.note_url }, signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw Error(`图片下载HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const [ext, mime] = imageFormat(bytes);
      const file = path.resolve(o.output_dir, `${id}-${String(o.image_index).padStart(2, '0')}.${ext}`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      Object.assign(out.image, { mime_type: mime, local_path: file, file_size_bytes: bytes.length, download_status: 'success' });
    }
    out.status = 'success'; out.stop_reason = o.download ? 'image_saved' : 'image_extracted';
  } catch (e) {
    if (out.status !== 'blocked') out.status = out.image ? 'partial' : 'failed';
    out.stop_reason = out.status === 'blocked' ? 'blocked' : 'error';
    out.error = { code: e.code || 'COLLECTION_ERROR', message: e.message };
    console.error(e.message);
  } finally { if (browser) await browser.close().catch(e => out.warnings.push({ code: 'SESSION_CLOSE_FAILED', message: e.message })); }
  if (o.output) await saveJson(o.output, out, { overwrite: true });
  console.log(JSON.stringify(out, null, 2));
  if (out.status !== 'success') process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
