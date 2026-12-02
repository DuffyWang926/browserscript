import { subtitleOptions, subtitleBrowser, waitPage, downloadSnapshot, waitSubtitleFile,
  saveSubtitle, subtitleFailure, runSubtitleCli } from '../utils/subtitles.js';

export async function getSubtitles(url, savePath, title, options = {}) {
  let browser;
  try {
    const settings = subtitleOptions(url, savePath, title, options);
    browser = subtitleBrowser(settings);
    await browser.open('https://gitmind.com/youtube-transcript-generator');
    await waitPage(browser, `({ready: !!document.querySelector('input[placeholder^="Paste"],textarea[placeholder^="Paste"]')})`, settings.timeout, '等待视频输入框');
    const filled = await browser.evaluate(`(() => {
      const input = document.querySelector('input[placeholder^="Paste"],textarea[placeholder^="Paste"]');
      input.value = ${JSON.stringify(settings.url)};
      input.dispatchEvent(new Event('input', {bubbles:true}));
      input.dispatchEvent(new Event('change', {bubbles:true}));
      return {ready: input.value === ${JSON.stringify(settings.url)}};
    })()`);
    if (!filled.ready) throw new Error('视频地址填写失败');
    await browser.evaluate(`(() => {
      const button = [...document.querySelectorAll('.summary-btn')].find(el => el.textContent.includes('Generate'));
      if (!button) return {error:'找不到 Generate 按钮'};
      button.click(); return {clicked:true};
    })()`);
    await waitPage(browser, `(() => {
      const visible = el => el.getClientRects().length > 0;
      const button = [...document.querySelectorAll('button.caption-action-btn.is-download')].find(el => el.getAttribute('aria-label') === 'Download' && visible(el));
      const alert = [...document.querySelectorAll('[role="alert"],.el-message--error,.error-message')].find(el => visible(el) && el.textContent.trim());
      return {ready:!!button, failure:alert?.textContent.trim() || null};
    })()`, settings.timeout, '生成字幕');
    await browser.evaluate(`(() => {
      const button = [...document.querySelectorAll('button.caption-action-btn.is-download')].find(el => el.getAttribute('aria-label') === 'Download' && el.getClientRects().length);
      button.click(); return {clicked:true};
    })()`);
    await waitPage(browser, `({ready:[...document.querySelectorAll('button.download-menu-item')].some(el => el.textContent.trim() === 'Download txt' && el.getClientRects().length)})`, settings.timeout, '等待 TXT 下载菜单');
    const before = await downloadSnapshot(settings.downloadDir);
    await browser.evaluate(`(() => {
      const button = [...document.querySelectorAll('button.download-menu-item')].find(el => el.textContent.trim() === 'Download txt' && el.getClientRects().length);
      button.click(); return {clicked:true};
    })()`);
    const { content } = await waitSubtitleFile(settings.downloadDir, before, settings.timeout);
    return await saveSubtitle(settings.destination, content);
  } catch (error) {
    return subtitleFailure(error);
  } finally {
    if (browser) await browser.close().catch(error => console.warn(`释放浏览器会话失败：${error.message}`));
  }
}

await runSubtitleCli(import.meta.url, getSubtitles);