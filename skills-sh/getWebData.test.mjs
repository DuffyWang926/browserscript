import test from 'node:test';
import assert from 'node:assert/strict';
import { getData } from './getWebData.js';

test('captures a source parse error per listing and honors a failed-item progress hold', async () => {
  const events = [];
  const browser = {
    open: async () => {}, scrollTo: async () => {}, scrollNext: async () => {}, close: async () => {},
    eval: async expression => {
      let scrapePayload;
      if (expression.includes('bodyText')) {
        scrapePayload = { url: 'https://skills.sh/', title: 'Skills', readyState: 'complete', scrollY: 0,
          viewportHeight: 768, scrollHeight: 768, bodyText: '', groupLinkCount: 1, visibleGroupLinkCount: 1,
          anchors: [], groupLinks: [] };
      } else if (expression.includes("document.querySelectorAll('a')")) {
        scrapePayload = [{ href: 'https://skills.sh/example/broken', name: 'broken', repo: 'example/broken',
          installs: 'not-a-number', top: 100 }];
      } else {
        scrapePayload = { scrollY: 0, viewportHeight: 768, scrollHeight: 768 };
      }
      return JSON.stringify({ scrapePayload });
    },
  };
  const result = await getData({ limit: 1, browser, findSkillByName: async () => null,
    progressService: { withCrawlProgress: async (_url, work) => work({ item_index: 0, loaded_count: 0 }, {}),
      saveCrawlProgress: async () => events.push('saved') },
    onBatch: async item => { events.push(`captured:${item.skills[0].name}`); assert.match(item.sourceError, /无法解析页面安装量/); return { accepted: true }; },
    onComplete: async () => ({ items: [{ name: 'broken', status: 'failed' }] }),
    saveProgress: async batchResult => { events.push(`progress-check:${batchResult.items[0].status}`); return false; },
    onProgress: () => {},
  });

  assert.deepEqual(events, ['captured:broken', 'progress-check:failed']);
  assert.equal(result.batchResult.items[0].status, 'failed');
});
