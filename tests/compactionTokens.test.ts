import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyThreadCompaction,
  estimateMessagesTokens,
  estimateTokens,
  formatCompactedSummaryMarkdown,
  formatTokenCount,
} from '../shared/learnerLogic.ts';
import type { ChatMessage, ChatThread } from '../shared/types.ts';

function msg(id: string, role: 'user' | 'assistant', text: string, timestamp: string): ChatMessage {
  return { id, role, text, timestamp };
}

function makeThread(messages: ChatMessage[], createdAt = '2026-12-20T09:00:00.000Z'): ChatThread {
  return {
    id: 'chat_test',
    title: 'Test chat',
    textbook_id: null,
    textbook_ids: [],
    messages,
    last_activity_at: messages[messages.length - 1]?.timestamp ?? createdAt,
    interpretation_markers: [],
    created_at: createdAt,
    updated_at: createdAt,
  };
}

test('estimateTokens handles empty, English, Persian, and mixed technical text', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('   \n  '), 0);

  const en = estimateTokens('Hello world this is a simple test sentence about RF amplifiers.');
  assert.ok(en > 10 && en < 30, `unexpected English estimate: ${en}`);

  const fa = estimateTokens('سلام، این یک پیام آزمایشی فارسی درباره تقویت‌کننده سیگنال رادیویی است.');
  assert.ok(fa > 15 && fa < 50, `unexpected Persian estimate: ${fa}`);

  // Same char length of Persian should weigh more tokens than pure ASCII English
  const ascii40 = 'a'.repeat(40);
  const persian40 = 'ب'.repeat(40);
  assert.ok(estimateTokens(persian40) > estimateTokens(ascii40));

  assert.equal(formatTokenCount(5400), '5,400');
  assert.equal(formatTokenCount(-10), '0');
});

test('applyThreadCompaction accumulates original raw tokens across sessions without double-counting prior summary', () => {
  const s1Messages = [
    msg('m1', 'user', 'تفاوت بین PA و FEM در گوشی موبایل دقیقاً چیست؟'.repeat(8), '2026-12-20T10:00:00.000Z'),
    msg('m2', 'assistant', 'PA وظیفه تقویت سیگنال را دارد و FEM ماژول فیزیکی شامل چندین بخش RF است.'.repeat(10), '2026-12-20T10:01:00.000Z'),
  ];
  const s1RawTokens = estimateMessagesTokens(s1Messages);
  const s1Summary = '## RF\n- **PA vs FEM**: PA amplifies signal; FEM is the front-end physical module.';

  const r1 = applyThreadCompaction(makeThread(s1Messages), {
    lastInterpretedMsgId: 'm2',
    summaryText: s1Summary,
    sessionId: 1,
    nowIso: '2026-12-20T10:30:00.000Z',
  });
  assert.equal(r1.applied, true);
  if (!r1.applied) return;

  assert.equal(r1.compactedCount, 2);
  assert.equal(r1.addedOriginalTokens, s1RawTokens);
  assert.equal(r1.cumulativeOriginalTokens, s1RawTokens);
  assert.equal(r1.compactedTokens, estimateTokens(s1Summary));
  assert.equal(r1.thread.compacted_summary?.original_tokens, s1RawTokens);
  assert.equal(r1.thread.compacted_summary?.compacted_tokens, estimateTokens(s1Summary));
  assert.equal(r1.thread.messages.length, 0);

  // Session #2 adds new raw messages AND a concurrent trailing message after cursor
  const s2Messages = [
    msg('m3', 'user', 'نقش باس RFFE و APT/VPA در کنترل تغذیه PA چیست؟'.repeat(6), '2026-12-21T10:00:00.000Z'),
    msg('m4', 'assistant', 'APT/VPA ولتاژ تغذیه PA را تنظیم می‌کند و RFFE خط فرمان دو سیمه است.'.repeat(8), '2026-12-21T10:01:00.000Z'),
    msg('m5', 'user', 'سؤال بعدی که همزمان ارسال شد', '2026-12-21T10:02:00.000Z'),
  ];
  const s2RawTokens = estimateMessagesTokens(s2Messages.slice(0, 2));
  const threadBeforeS2: ChatThread = {
    ...r1.thread,
    messages: s2Messages,
  };
  const s2Summary = '## RF\n- **PA vs FEM**: PA amplifies; FEM is the module.\n- **APT/VPA**: Adjusts PA supply voltage.\n- **RFFE**: Two-wire control bus.';

  const r2 = applyThreadCompaction(threadBeforeS2, {
    lastInterpretedMsgId: 'm4',
    summaryText: s2Summary,
    sessionId: 2,
    nowIso: '2026-12-21T10:30:00.000Z',
  });
  assert.equal(r2.applied, true);
  if (!r2.applied) return;

  assert.equal(r2.compactedCount, 2);
  assert.equal(r2.addedOriginalTokens, s2RawTokens);
  // Cumulative raw tokens MUST be strictly s1Raw + s2Raw (NOT including s1Summary!)
  assert.equal(r2.cumulativeOriginalTokens, s1RawTokens + s2RawTokens);
  assert.equal(r2.thread.compacted_summary?.compacted_message_count, 4);
  assert.equal(r2.thread.compacted_summary?.original_tokens, s1RawTokens + s2RawTokens);
  assert.equal(r2.thread.compacted_summary?.compacted_tokens, estimateTokens(s2Summary));
  assert.deepEqual(r2.thread.messages.map((m) => m.id), ['m5']);
});

test('formatCompactedSummaryMarkdown turns flattened || and bullet walls into structured Markdown lists', () => {
  const wall =
    'وضعیت فصل ۸-۱ و ۸-۲ — بخش ۸-۱ کامل است. سؤال# ۴۵ اضافه شد. || ## تفکیک‌های کلیدی (۸-۲) — • PA در برابر FEM: PA یک مدار است. • APT/VPA (نکتهٔ مهم — قبلاً خلط شد): فقط ولتاژ تغذیه PA را تنظیم می‌کند. || ## جدول طلایی — (1) عدم شناسایی سیم‌کارت: بررسی پین‌ها. (2) نبود IMEI: بررسی بیس‌بند.';

  const formatted = formatCompactedSummaryMarkdown(wall);

  assert.ok(formatted.includes('## وضعیت فصل ۸-۱ و ۸-۲\nبخش ۸-۱ کامل است.'), formatted);
  assert.ok(formatted.includes('## تفکیک‌های کلیدی (۸-۲)\n- PA در برابر FEM: PA یک مدار است.'), formatted);
  assert.ok(formatted.includes('\n- APT/VPA (نکتهٔ مهم — قبلاً خلط شد): فقط ولتاژ تغذیه PA را تنظیم می‌کند.'), formatted);
  assert.ok(formatted.includes('## جدول طلایی\n- (1) عدم شناسایی سیم‌کارت: بررسی پین‌ها.\n- (2) نبود IMEI: بررسی بیس‌بند.'), formatted);
  assert.ok(!formatted.includes('||'), 'should not retain flattened || separators');
  assert.ok(!formatted.includes('•'), 'should normalize unicode • to Markdown - ');
});

test('formatCompactedSummaryMarkdown preserves already-formatted bullets, tables, and fenced code blocks', () => {
  const clean = [
    '## Summary',
    '- **Point A**: Value `1 || 2`',
    '- **Point B**: Keep bullet',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```js',
    'const x = a || b; // • keep',
    '```',
  ].join('\n');

  assert.equal(formatCompactedSummaryMarkdown(clean), clean);
});

test('applyThreadCompaction marks original_tokens_partial only when compacting on top of legacy pre-tracking summaries', () => {
  const legacyThread: ChatThread = {
    ...makeThread([
      msg('m23', 'user', 'پیام جدید بعد از فشرده‌سازی قدیمی'.repeat(5), '2026-12-22T12:00:00.000Z'),
      msg('m24', 'assistant', 'پاسخ جدید برای سشن بعدی'.repeat(5), '2026-12-22T12:01:00.000Z'),
    ]),
    compacted_summary: {
      text: '## Prior\n- Legacy compacted summary without original_tokens.',
      updated_at: '2026-12-22T11:00:00.000Z',
      session_id: 3,
      compacted_message_count: 22,
    },
  };

  const result = applyThreadCompaction(legacyThread, {
    lastInterpretedMsgId: 'm24',
    summaryText: '## Merged\n- Updated point.',
    sessionId: 4,
    nowIso: '2026-12-22T12:30:00.000Z',
  });
  assert.equal(result.applied, true);
  if (!result.applied) return;

  assert.equal(result.thread.compacted_summary?.original_tokens_partial, true);
  assert.equal(result.thread.compacted_summary?.compacted_message_count, 24);
  assert.ok((result.thread.compacted_summary?.original_tokens ?? 0) > 0);
});
