import test from 'node:test';
import assert from 'node:assert/strict';
import { findPublicationDate, isRecentPublishedAt, publicationFields } from './officialNews.js';

const dateSource = String.raw`\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T ,]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|\s*[+-]\d{2}:?\d{2})?)?\b|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:,?\s+\d{4})?\b|\b(?:today|yesterday|\d+\s+(?:hours?|days?)\s+ago)\b`;

test('keeps exact source timestamps as timestamps', () => {
  assert.deepEqual(publicationFields('2026-11-04T09:35:00+08:00', new Date('2026-11-05T00:00:00Z')), {
    publishedAt: '2026-11-04T01:35:00.000Z',
    publishedDate: null,
  });
});

test('keeps date-only source values date-only', () => {
  assert.deepEqual(publicationFields('Nov 4, 2026', new Date('2026-11-05T00:00:00Z')), {
    publishedAt: null,
    publishedDate: '2026-11-04',
  });
});

test('does not turn a relative age into an exact publication timestamp', () => {
  assert.deepEqual(publicationFields('2 hours ago', new Date('2026-11-05T00:00:00Z')), {
    publishedAt: null,
    publishedDate: null,
  });
});

test('does not assign minute precision to a timestamp with no source timezone', () => {
  assert.deepEqual(publicationFields('Nov 4, 2026 10:35', new Date('2026-11-05T00:00:00Z')), {
    publishedAt: null,
    publishedDate: '2026-11-04',
  });
});

test('does not treat Today in article copy as its publication date', () => {
  assert.equal(findPublicationDate('', 'Open call for investigators\nToday, we are inviting researchers to apply.', 'Open call for investigators', dateSource), null);
});

test('accepts Today only when it is an article date label', () => {
  assert.equal(findPublicationDate('', 'Open call for investigators\nToday', 'Open call for investigators', dateSource), 'Today');
  assert.deepEqual(publicationFields('Today', new Date('2026-11-16T02:29:37.475Z')), {
    publishedAt: null,
    publishedDate: '2026-11-16',
  });
});

test('does not keep relative hour labels without a persistent publication date', () => {
  assert.equal(findPublicationDate('2 hours ago', '', 'Open call for investigators', dateSource), null);
  assert.equal(isRecentPublishedAt('2 hours ago', new Date('2026-11-16T02:29:37.475Z')), false);
});

test('accepts a publication date shown with the article heading', () => {
  assert.equal(findPublicationDate('', 'A new research update Nov 15, 2026', 'A new research update', dateSource), 'Nov 15, 2026');
});

test('does not infer a publication year from a month and day alone', () => {
  assert.equal(findPublicationDate('', 'A new research update Nov 15', 'A new research update', dateSource), null);
  assert.equal(isRecentPublishedAt('Nov 15', new Date('2026-11-16T02:29:37.475Z')), false);
});

test('applies an exact 48-hour cutoff to date-only labels and rejects vague multi-day ages', () => {
  const now = new Date('2026-11-16T02:29:37.475Z');
  assert.equal(isRecentPublishedAt('2026-11-14T02:29:37.475Z', now), true);
  assert.equal(isRecentPublishedAt('2026-11-14T02:29:36.475Z', now), false);
  assert.equal(isRecentPublishedAt('Nov 15, 2026', now), true);
  assert.equal(isRecentPublishedAt('Nov 14, 2026', now), false);
  assert.equal(isRecentPublishedAt('2026-11-15T10:35:00', now), false);
  assert.equal(isRecentPublishedAt('2 days ago', now), false);
  assert.equal(isRecentPublishedAt('yesterday', now), false);
});
