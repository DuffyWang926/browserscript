import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { makeBrowser, resolveCli, delay, positive } from '../utils/scrape.js';
import utils from '../utils/utils.js';
const { getDataFromOcr } = utils;
const URL = 'https://ttsmaker.com/zh-hk';
const OUTPUT = fileURLToPath(new globalThis.URL('./temp.jpg', import.meta.url));

async function evaluate(browser, expression) {
  const raw = await browser.eval(expression);
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('浏览器返回了无效 JSON'); }
  if (parsed?.error) throw new Error(JSON.stringify(parsed.error));
  for (const value of [parsed, parsed?.result, parsed?.data, parsed?.value]) {
    if (value && Object.hasOwn(value, 'ttsmaker')) return value.ttsmaker;
  }
  throw new Error('浏览器结果缺少 ttsmaker 数据');
}

export async function waitForAudioAndSave(browser, output, { timeout = 600, previousUrl = '' } = {}) {
  const target = path.resolve(output);
  const deadline = Date.now() + positive(timeout, 'timeout', 3600) * 1000;
  console.log('等待语音生成…');
  while (Date.now() < deadline) {
    const state = await evaluate(browser, `(() => {
      const button = document.querySelector('#tts_mp3_download_btn');
      const source = document.querySelector('#tts_mp3_download_player_source');
      const src = source?.getAttribute('src') || '';
      const error = [...document.querySelectorAll('.toast-error, .swal2-popup.swal2-show')]
        .find(e => e.getClientRects().length && (e.matches('.toast-error') || e.querySelector('.swal2-error')));
      return {ttsmaker:{url:src && !src.startsWith('#') ? new window.URL(src, location.href).href : '',
        ready:!!button && !button.hidden && !!button.getClientRects().length,
        error:error?.innerText || ''}};
    })()`);
    if (state.error) throw new Error('网页报告转换失败：' + state.error);
    if (state.ready && state.url && state.url !== previousUrl) {
      const audioUrl = new globalThis.URL(state.url);
      if (!['https:', 'http:'].includes(audioUrl.protocol)) throw new Error('音频链接不是 HTTP(S) 地址');
      const response = await fetch(audioUrl, { signal: AbortSignal.timeout(120000) });
      if (!response.ok) throw new Error(`音频下载失败：HTTP ${response.status}`);
      const type = response.headers.get('content-type') || '';
      if (!/^(audio\/|application\/octet-stream)/i.test(type)) throw new Error(`下载内容不是音频：${type}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || /^\s*[<{]/.test(bytes.subarray(0, 64).toString('utf8'))) throw new Error('下载返回空文件或错误页面');
      await mkdir(path.dirname(target), { recursive: true });
      const temporary = `${target}.${process.pid}.${Date.now()}.part`;
      try {
        await writeFile(temporary, bytes, { flag: 'wx' });
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
      console.log(`语音已保存：${target}（${bytes.length} 字节）`);
      return target;
    }
    await delay(2000);
  }
  throw new Error(`等待语音生成超时（${timeout} 秒），请检查网页验证码校验或排队状态`);
}

export async function waitForManualCaptchaAndConvert(browser) {
    const result = await evaluate(browser, `(() => {
      const field = document.querySelector('#UserInputCaptcha');
      const button = document.querySelector('#tts_order_submit');
      if (!field || !button) throw new Error('找不到验证码输入框或开始转换按钮');
      if (field.value.trim().length !== 4) return {ttsmaker:{clicked:false,reason:'请在网页填写完整的 4 位验证码'}};
      if (button.disabled || button.getAttribute('aria-disabled') === 'true' || !button.getClientRects().length) {
        return {ttsmaker:{clicked:false,reason:'开始转换按钮当前不可用，请检查网页'}};
      }
      const source = document.querySelector('#tts_mp3_download_player_source');
      const src = source?.getAttribute('src') || '';
      const previousUrl = src && !src.startsWith('#') ? new window.URL(src, location.href).href : '';
      button.click();
      return {ttsmaker:{clicked:true,previousUrl}};
    })()`);
    if (result.clicked) {
      console.log('已点击开始转换，请在网页查看验证码校验及语音生成结果。');
      return result;
    }
    console.log(result.reason);
  
}

export async function prepareTts({ input, voice = '1', voiceId, opencli, confirmConversion = false, output, timeout = 600 } = {}) {
  if (!input) throw new Error('请传入 UTF-8 文本文件路径，使用 --help 查看用法');
  if (confirmConversion && !output?.trim()) throw new Error('请通过 --output 指定音频文件保存路径，例如 E:\\音频\\result.mp3');
  positive(timeout, 'timeout', 3600);
  if (output && [path.resolve(input), path.resolve(OUTPUT), fileURLToPath(import.meta.url)].some(p => p.toLowerCase() === path.resolve(output).toLowerCase())) {
    throw new Error('音频输出路径不能覆盖输入文件、脚本或验证码图片');
  }
  const index = positive(voice, 'voice', 10000);
  if (voiceId !== undefined) positive(voiceId, 'voice-id', 1000000);
  const content = (await readFile(path.resolve(input), 'utf8')).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!content.trim()) throw new Error('输入文件为空');
  const browser = makeBrowser(resolveCli(opencli), 30000, 'ttsmaker-prepare');
  await browser.open(URL);
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    ready = await evaluate(browser, `({ttsmaker: !!document.querySelector('#UserInputTextarea') && !!document.querySelector('input[name="RadioUserSelectAnnouncerID"]') && !!document.querySelector('#VerifyCaptchaIMG')?.naturalWidth})`);
    if (ready) break;
    await delay(500);
  }
  if (!ready) throw new Error('等待输入框、声音列表或验证码图片超时');

  const selection = await evaluate(browser, `(() => {
    const radios = [...document.querySelectorAll('input[name="RadioUserSelectAnnouncerID"]')];
    const voiceId = ${JSON.stringify(voiceId ?? null)};
    const target = voiceId === null ? radios[${index - 1}] : radios.find(e => e.value === voiceId);
    if (!target) throw new Error('找不到指定声音；列表共 ' + radios.length + ' 项');
    target.click();
    if (!target.checked) throw new Error('声音选择失败');
    const textarea = document.querySelector('#UserInputTextarea');
    const text = ${JSON.stringify(content)};
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, text);
    textarea.dispatchEvent(new Event('input', {bubbles:true}));
    textarea.dispatchEvent(new Event('change', {bubbles:true}));
    if (textarea.value !== text) throw new Error('正文写入不完整');
    return {ttsmaker:{id:target.value,name:target.dataset.annName,characters:textarea.value.length}};
  })()`);

  // 从当前已加载的图片取像素，避免重新请求验证码导致图片与页面不一致。
  const image = await evaluate(browser, `(() => {
    const img = document.querySelector('#VerifyCaptchaIMG');
    if (!img?.complete || !img.naturalWidth) throw new Error('验证码图片尚未加载');
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    return {ttsmaker:canvas.toDataURL('image/jpeg', 0.95)};
  })()`);
  if (typeof image !== 'string' || !image.startsWith('data:image/jpeg;base64,')) {
    throw new Error('未取得 JPEG 图片数据');
  }
  const bytes = Buffer.from(image.split(',')[1], 'base64');
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('JPEG 数据无效');
  await writeFile(OUTPUT, bytes);
  console.log(`已填入 ${selection.characters} 字符；声音 ${selection.id}：${selection.name}`);
  console.log(`图片已保存：${OUTPUT}`);
  let number = await getDataFromOcr(OUTPUT)
  await evaluate(browser, `(() => {
    const textarea = document.querySelector('#UserInputCaptcha');
    if (!textarea) throw new Error('验证码输入框不存在');

    textarea.value = ${JSON.stringify(String(number))};
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
  let audioOutput;
  if (confirmConversion) {
    const submitted = await waitForManualCaptchaAndConvert(browser);
    if (submitted) audioOutput = await waitForAudioAndSave(browser, output, { timeout, previousUrl: submitted.previousUrl });
  }
  return { ...selection, output: OUTPUT, audioOutput };
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      input: { type: 'string' }, voice: { type: 'string' },
      'voice-id': { type: 'string' }, opencli: { type: 'string' },
      output: { type: 'string', short: 'o' }, timeout: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    }, allowPositionals: true,
  });
  if (values.help) {
    console.log('用法：node getttsmaker.js <UTF-8文件路径> [声音序号，默认1] --output <音频文件路径>\n或：node getttsmaker.js --input <文件路径> [--voice 1 | --voice-id 204] --output <音频文件路径>\n--timeout 等待生成秒数（默认600，最大3600）。音频按网页选择的格式下载，默认MP3；输出应包含文件名。\n图片覆盖保存到脚本目录 temp.jpg；在网页手动填写验证码后，回到终端按回车点击开始转换，输入 q 取消。生成完成后保存音频，覆盖同名输出文件。');
    return;
  }
  if (positionals.length > 2 || (values.input && positionals.length) || (values.voice && positionals[1])) {
    throw new Error('请勿重复传入路径或声音序号');
  }
  if (values['voice-id'] && (values.voice || positionals[1])) throw new Error('--voice 与 --voice-id 不能同时使用');
  await prepareTts({ input: values.input ?? positionals[0], voice: values.voice ?? positionals[1], voiceId: values['voice-id'], opencli: values.opencli, confirmConversion: true, output: values.output, timeout: values.timeout ?? 600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`失败：${error.message}`); process.exitCode = 1; });
}
