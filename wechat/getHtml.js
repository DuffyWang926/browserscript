import utils from '../utils/utils.js';
const { opencli, delay } = utils;

async function waitForPageReady(session, maxMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const raw = await opencli(`browser ${session} eval "({ready: document.readyState, focus: document.hasFocus(), len: document.body.innerHTML.length})"`, { silent: true });
    try {
      const s = JSON.parse(raw.slice(raw.indexOf('{')));
      if (s.ready === 'complete' && s.focus === true && s.len > 1000) {
        return s;
      }
    } catch {}
    await opencli(`browser ${session} click body`, { silent: true });
    await delay(500);
  }
  return null;
}

export async function getHtml(url) {
  const URL = 'http://localhost:3010';
  console.log(URL);

try {
    console.log(`🌐 打开网站: ${URL}`);
    const session = 'getHtml-session';

    const result = await opencli(
        `browser ${session} open "${URL}" --window foreground`
    );

    console.log('📄 open 返回:', result);

    // 等待页面加载
    await delay(5000);
    await opencli(`browser ${session} keys F5`);
    await delay(1500);
    // clipboard.write 要求 document 有焦点；仅 open/foreground 不足，点击 body 才能让 hasFocus() 为 true。
    await opencli(`browser ${session} click body`);
    await delay(500);
    // F5 后页面可能仍在解析/解码图片；等到 readyState=complete 且 hasFocus() 为 true 再复制。
    const ready = await waitForPageReady(session);
    if (!ready) {
      throw new Error('页面在 30 秒内未进入可复制状态（readyState=complete 且 document 有焦点）');
    }
    console.log('📄 页面就绪:', ready);

    await opencli(`browser ${session} eval "(() => { const r = document.createRange(); r.selectNodeContents(document.body); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); })()"`);
    await delay(500);
    await opencli(`browser ${session} eval "navigator.clipboard.write([new ClipboardItem({'text/html': new Blob([document.body.innerHTML], {type:'text/html'})})])"`);

    await delay(1000);

        console.log('✅ 已完成全选和复制操作');

    } catch (error) {
        console.error('❌ 错误:', error.message);

        if (error.stderr) {
            console.error(error.stderr.toString());
        }

        process.exit(1);
    }
}