import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkdownListBlock } from '../src/utils/markdown.ts';

test('keeps Persian Q&A ordered list intact across arrow answer sub-lines', () => {
  const lines = [
    '۵) مواد مصرفی و شستشو',
    '1. اون قلعی که برای باز کردن ایمن و کم‌حرارت به کار می‌ره کدومه؟',
    '← قلع دماپایین بیسموت‌دار، `138°C`.',
    '2. فلاکس چه فایده‌ای داره؟',
    '   ← اکسید رو پاک می‌کنه.',
    '1. اون سپر حرارتی اسمش چیه؟',
    '← نوار کپتون.',
    '۶) ابزارهای شستشو',
    '1. ابزارهای شستشو کدومن؟',
    '← برس نرم آنتی‌استاتیک.',
  ];

  assert.equal(parseMarkdownListBlock(lines, 0), null);

  const first = parseMarkdownListBlock(lines, 1);
  assert.ok(first);
  assert.equal(first.kind, 'ol');
  assert.equal(first.start, 1);
  assert.equal(first.items.length, 3);
  assert.deepEqual(first.items[0].continuations, ['← قلع دماپایین بیسموت‌دار، `138°C`.']);
  assert.deepEqual(first.items[1].continuations, ['← اکسید رو پاک می‌کنه.']);
  assert.deepEqual(first.items[2].continuations, ['← نوار کپتون.']);
  assert.equal(first.nextIndex, 7);

  // Section header breaks the list cleanly
  assert.equal(parseMarkdownListBlock(lines, 7), null);

  const second = parseMarkdownListBlock(lines, 8);
  assert.ok(second);
  assert.equal(second.kind, 'ol');
  assert.equal(second.start, 1);
  assert.equal(second.items.length, 1);
  assert.deepEqual(second.items[0].continuations, ['← برس نرم آنتی‌استاتیک.']);
  assert.equal(second.nextIndex, 10);
});

test('keeps loose ordered lists intact and preserves non-1 start numbers', () => {
  const lines = [
    '3. Third item',
    '',
    '4. Fourth item',
    '  indented detail',
    '',
    '5. Fifth item',
    '',
    'Closing paragraph.',
  ];

  const list = parseMarkdownListBlock(lines, 0);
  assert.ok(list);
  assert.equal(list.kind, 'ol');
  assert.equal(list.start, 3);
  assert.equal(list.loose, true);
  assert.equal(list.items.length, 3);
  assert.deepEqual(list.items[1].continuations, ['indented detail']);
  assert.equal(list.nextIndex, 6);
});

test('stops list before headings, tables, and code fences', () => {
  const lines = [
    '- First bullet',
    '  continuation',
    '### Next heading',
    '- Separate bullet',
  ];

  const list = parseMarkdownListBlock(lines, 0);
  assert.ok(list);
  assert.equal(list.kind, 'ul');
  assert.equal(list.items.length, 1);
  assert.deepEqual(list.items[0].continuations, ['continuation']);
  assert.equal(list.nextIndex, 2);
});
