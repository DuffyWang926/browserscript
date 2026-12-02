import { subtitleOptions, subtitleBrowser, waitPage, downloadSnapshot, waitSubtitleFile,
  saveSubtitle, subtitleFailure, runSubtitleCli } from '../utils/subtitles.js';

async function clickDownload(browser) {
  const result = await browser.evaluate(`(() => {
    const button = document.querySelector('button[type="submit"][title="Download"]');
    if (!button) return {error:'找不到 DownSub Download 按钮'};
    button.click(); return {clicked:true};
  })()`);
  if (result.error) throw new Error(result.error);
  if (!result.clicked) throw new Error('未能点击 DownSub Download 按钮');
}

async function waitForTxtButtons(browser, timeout) {
  const startedAt = Date.now();
  const deadline = startedAt + timeout;
  const retryAt = startedAt + Math.min(5000, Math.max(1000, Math.floor(timeout / 3)));
  let retried = false;
  do {
    const state = await browser.evaluate(`(() => {
      const visible = el => el.getClientRects().length > 0;
      const buttons = [...document.querySelectorAll('button.download-button[data-title]')]
        .filter(el => visible(el) && el.getAttribute('data-title').startsWith('[TXT]'));
      const alert = [...document.querySelectorAll('[role="alert"],.v-alert.error,.v-snack__content')]
        .find(el => visible(el) && /^(?:error\\b|failed\\b)|no subtitles (?:found|available)|subtitles (?:not found|unavailable)|invalid (?:url|link)|错误|失败/i.test(el.textContent));
      return {ready:buttons.length > 0, failure:alert?.textContent.trim() || null};
    })()`);
    if (state.failure) throw new Error(state.failure);
    if (state.ready) return;
    if (!retried && Date.now() >= retryAt) {
      await clickDownload(browser);
      retried = true;
      console.info('DownSub 暂未显示字幕选项，已再次点击 Download');
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  } while (Date.now() < deadline);
  throw new Error(`DownSub 提取字幕超时（${timeout}ms），可能无字幕、需要登录/验证码或页面结构已变化`);
}

export async function getSubtitlesDownsub(url, savePath, title, options = {}) {
  let browser;
  try {
    const settings = subtitleOptions(url, savePath, title, options);
    browser = subtitleBrowser({ ...settings, pinTab: true });
    await browser.open('https://downsub.com/');
    await waitPage(browser, `({ready:!!document.querySelector('input[placeholder^="Enter a link"]')})`, settings.timeout, '等待 DownSub 输入框');
    const filled = await browser.evaluate(`(() => {
      const input = document.querySelector('input[placeholder^="Enter a link"]');
      if (!input) return {error:'找不到 DownSub 输入框'};
      input.value = ${JSON.stringify(settings.url)};
      input.dispatchEvent(new Event('input', {bubbles:true}));
      input.dispatchEvent(new Event('change', {bubbles:true}));
      return {ready:input.value === ${JSON.stringify(settings.url)}};
    })()`);
    if (filled.error) throw new Error(filled.error);
    if (!filled.ready) throw new Error('视频地址填写失败');
    await clickDownload(browser);
    await waitForTxtButtons(browser, settings.timeout);
    const before = await downloadSnapshot(settings.downloadDir);
    const selected = await browser.evaluate(`(() => {
      const buttons = [...document.querySelectorAll('button.download-button[data-title]')].filter(el => el.getClientRects().length && el.getAttribute('data-title').startsWith('[TXT]'));
      const language = ${JSON.stringify(settings.language)};
      const button = buttons.find(el => el.getAttribute('data-title').slice(5).trim().toLowerCase() === language.toLowerCase())
        || buttons.find(el => el.getAttribute('data-title').slice(5).trim().toLowerCase() === (language + ' (auto-generated)').toLowerCase());
      if (!button) return {error:'找不到指定语言的 TXT 字幕：' + language};
      const label = button.getAttribute('data-title');
      button.click(); return {language:label.slice(5).trim(), clicked:true};
    })()`);
    if (selected.error) throw new Error(selected.error);
    if (!selected.clicked) throw new Error('未能选择指定语言的 TXT 字幕');
    const { content } = await waitSubtitleFile(settings.downloadDir, before, settings.timeout);
    return { ...await saveSubtitle(settings.destination, content), language: selected.language };
  } catch (error) {
    return subtitleFailure(error);
  } finally {
    if (browser) await browser.close().catch(error => console.warn(`释放浏览器会话失败：${error.message}`));
  }
}

export { getSubtitlesDownsub as getSubtitles };
await runSubtitleCli(import.meta.url, getSubtitlesDownsub);
