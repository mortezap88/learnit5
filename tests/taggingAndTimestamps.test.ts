import assert from 'node:assert/strict';
import test from 'node:test';
import { appendTextbookTag, deriveTextbookTag } from '../shared/tagging.ts';
import { compareByLastModifiedAsc, formatItemTimestamp } from '../src/utils/timestamps.ts';

test('deriveTextbookTag extracts concise chapter tags from Persian and English titles', () => {
  assert.equal(
    deriveTextbookTag('فصل ۸: زیرسیستم‌های ارتباطی و جانبی (تصویر، شبکه، صدا، دوربین و حسگرها)'),
    'ch-8',
  );
  assert.equal(deriveTextbookTag('فصل 12 - تعمیرات برد'), 'ch-12');
  assert.equal(deriveTextbookTag('Chapter 3: Power Rails & PMIC'), 'ch-3');
  assert.equal(deriveTextbookTag('Ch. 5 Charging Circuit'), 'ch-5');
  assert.equal(deriveTextbookTag('درس ۴: بک‌لایت'), 'ch-4');
  assert.equal(deriveTextbookTag('iPhone Power Rails Overview'), 'iphone-power-rails');
  assert.equal(deriveTextbookTag(''), null);
  assert.equal(deriveTextbookTag(null), null);
});

test('appendTextbookTag uses exact textbook title, drops chapter aliases, and enforces forbidPersonalTag', () => {
  assert.deepEqual(
    appendTextbookTag(['power-amplifier', 'personal', 'ch-8', 'chapter-8'], 'فصل ۸: RF', {
      forbidPersonalTag: true,
    }),
    ['power-amplifier', 'فصل ۸: RF'],
  );
});

test('compareByLastModifiedAsc sorts oldest first so newest modified sits at bottom', () => {
  const items = [
    { id: 3, updated_at: '2026-12-22T10:00:00.000Z' },
    { id: 1, updated_at: '2026-12-20T10:00:00.000Z' },
    { id: 2, updated_at: '2026-12-22T12:00:00.000Z' },
  ];
  items.sort(compareByLastModifiedAsc);
  assert.deepEqual(
    items.map((x) => x.id),
    [1, 3, 2],
  );
});

test('formatItemTimestamp returns compact readable label and handles invalid input', () => {
  const now = new Date('2026-12-22T12:00:00.000Z');
  const label = formatItemTimestamp('2026-12-22T09:30:00.000Z', now);
  assert.ok(label.length > 0);
  assert.equal(formatItemTimestamp('', now), '');
  assert.equal(formatItemTimestamp('not-a-date', now), '');
});
