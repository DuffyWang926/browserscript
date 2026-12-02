import { makeBrowser, resolveCli, delay } from './scrape.js';

// Small DOM helpers for the two collectors; every operation uses the same opencli session.
export function opencliPage(session) {
  const browser = makeBrowser(resolveCli(), 30000, session);
  const evaluate = async (fn, arg) => {
    const expression = `(() => ({payload: (${fn.toString()})(${JSON.stringify(arg) ?? 'undefined'}) ?? null}))()`;
    const value = JSON.parse(await browser.eval(expression));
    if (value.error) throw Error(JSON.stringify(value.error));
    for (const x of [value, value.result, value.data, value.value]) if (x && Object.hasOwn(x, 'payload')) return x.payload;
    throw Error('opencli eval 输出格式不兼容');
  };
  const waitForFunction = async (fn, arg, { timeout = 15000 } = {}) => {
    const deadline = Date.now() + timeout;
    do { if (await evaluate(fn, arg)) return; await delay(300); } while (Date.now() < deadline);
    throw Error('等待页面条件超时');
  };
  const locator = (selector, index = null, text = null) => {
    const run = (fn, arg) => evaluate(({ selector, index, text, source, arg }) => {
      let els = [...document.querySelectorAll(selector)];
      if (text) els = els.filter(el => text.regex ? new RegExp(text.regex, text.flags).test(el.textContent.trim()) : el.textContent.trim() === text.value);
      if (index !== null) els = els[index] ? [els[index]] : [];
      return (0, eval)(`(${source})`)(els, arg);
    }, { selector, index, text, source: fn.toString(), arg });
    return {
      first: () => locator(selector, 0, text), nth: n => locator(selector, n, text),
      evaluateAll: (fn, arg) => run(fn, arg),
      isVisible: () => run(els => els.some(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)),
      click: async () => {
        const ok = await run(els => {
          const el = els.find(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
          if (!el) return false;
          el.scrollIntoView({ block: 'center' }); el.click(); return true;
        });
        if (!ok) throw Error(`找不到可点击元素: ${selector}`);
      }
    };
  };
  return { browser, page: {
    evaluate, locator, waitForFunction,
    getByText: text => locator('span, a, button, div', null, typeof text === 'string' ? { value: text } : { regex: text.source, flags: text.flags }),
    waitForSelector: (selector, opts) => waitForFunction(s => [...document.querySelectorAll(s)].some(el => el.getBoundingClientRect().width > 0), selector, opts),
    goBack: () => evaluate(() => { history.back(); return true; })
  } };
}
