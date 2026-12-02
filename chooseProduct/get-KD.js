import { parseArgs } from 'node:util';
import { makeBrowser, resolveCli, delay } from '../utils/scrape.js';

const checkerUrl = 'https://ahrefs.com/keyword-difficulty';

function printHelp() {
  console.log(`用法: node get-KD.js --keyword <关键词> [--opencli <路径>]

查询 Ahrefs Keyword Difficulty Checker，并返回 0–100 的 KD 值。默认地区为网页当前选择的地区。`);
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      keyword: { type: 'string', short: 'k' },
      opencli: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    printHelp();
    return null;
  }

  const keyword = values.keyword?.trim();
  if (!keyword) throw new Error('必须通过 --keyword 提供关键词。');
  return { keyword, opencli: values.opencli };
}

async function evaluate(browser, expression) {
  const raw = await browser.eval(expression);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('opencli eval 未返回 JSON。');
  }
  if (value?.error) throw new Error(JSON.stringify(value.error));
  for (const result of [value, value?.result, value?.data, value?.value]) {
    if (result !== null && typeof result === 'object') return result;
  }
  return value;
}

async function waitFor(browser, check, message, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(500);
  }
  throw new Error(message);
}

async function main() {
  const options = parseOptions();
  if (!options) return;

  const session = `chooseProduct-ahrefs-kd-${process.pid}`;
  const browser = makeBrowser(resolveCli(options.opencli), 60000, session);
  await browser.open(checkerUrl);

  await waitFor(
    browser,
    async () => evaluate(browser, `(() => Boolean(document.querySelector('input[placeholder="Enter keyword"]') && document.querySelector('form')))()`),
    'Ahrefs 关键词难度查询表单未就绪。'
  );

  const submitExpression = `(() => {
    const input = document.querySelector('input[placeholder="Enter keyword"]');
    const form = input?.closest('form');
    if (!input || !form) return { submitted: false };
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, ${JSON.stringify(options.keyword)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    form.requestSubmit();
    return { submitted: true };
  })()`;
  const submitted = await evaluate(browser, submitExpression);
  if (submitted?.submitted !== true) throw new Error('无法向 Ahrefs 查询表单提交关键词。');

  const result = await (async () => {
    let found;
    await waitFor(
      browser,
      async () => {
        found = await evaluate(browser, `(() => {
          const url = new URL(location.href);
          if (url.searchParams.get('input') !== ${JSON.stringify(options.keyword)}) return null;
          const lines = document.body.innerText.split(/\\r?\\n/).map(line => line.trim()).filter(Boolean);
          const titleIndex = lines.findIndex(line => line.startsWith('Keyword Difficulty for '));
          const overviewIndex = lines.indexOf('SERP overview');
          if (titleIndex < 0 || overviewIndex <= titleIndex) return null;
          const section = lines.slice(titleIndex + 1, overviewIndex);
          const scoreIndex = section.findIndex(line => /^\\d{1,3}$/.test(line) && Number(line) <= 100);
          if (scoreIndex < 0) return null;
          return {
            keyword: ${JSON.stringify(options.keyword)},
            kd: Number(section[scoreIndex]),
            assessment: section[scoreIndex + 1] || null,
            updated: section.find(line => line.startsWith('SERP & KD updated')) || null,
            url: location.href,
          };
        })()`);
        return Boolean(found);
      },
      'Ahrefs 未返回关键词 KD 值；可能需要验证、访问受限或页面结构已变化。'
    );
    return found;
  })();

  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => {
  console.error(`查询失败：${error.message}`);
  process.exitCode = 1;
});
