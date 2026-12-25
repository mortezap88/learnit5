import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advancePlanDueAt,
  buildTehranTimePromptBlock,
  DEFAULT_PLAN_REMINDER_MINUTES,
  formatRecurrenceLabel,
  formatReminderOffsetLabel,
  formatTehranDateTime,
  getPlanReminderTriggerMs,
  getTehranTimeContext,
  isPlanOverdue,
  isPlanReminderDue,
  normalizePlanDueAt,
  normalizePlanRecurrence,
  normalizeReminderMinutes,
} from '../shared/time.ts';

test('getTehranTimeContext converts UTC to Asia/Tehran (+03:30)', () => {
  const utc = new Date('2026-12-24T10:00:00.000Z');
  const ctx = getTehranTimeContext(utc);
  assert.equal(ctx.timeZone, 'Asia/Tehran');
  assert.equal(ctx.dateKey, '2026-12-24');
  assert.equal(ctx.isoTehran, '2026-12-24T13:30:00+03:30');
  assert.match(ctx.displayDateTime, /2026-12-24 13:30/);
});

test('getTehranTimeContext rolls over to next day past 20:30 UTC', () => {
  const utc = new Date('2026-12-24T21:15:00.000Z');
  const ctx = getTehranTimeContext(utc);
  assert.equal(ctx.dateKey, '2026-12-25');
  assert.equal(ctx.isoTehran, '2026-12-25T00:45:00+03:30');
});

test('normalizePlanDueAt treats naive datetime as Asia/Tehran', () => {
  const normalized = normalizePlanDueAt('2026-12-25T18:00');
  assert.equal(normalized, '2026-12-25T14:30:00.000Z');
  assert.equal(normalizePlanDueAt('2026-12-25'), '2026-12-25');
  assert.equal(normalizePlanDueAt('not-a-date'), null);
});

test('isPlanOverdue evaluates open plans against Tehran time', () => {
  const now = new Date('2026-12-24T21:00:00.000Z'); // 2026-12-25 00:30 Tehran
  assert.equal(isPlanOverdue('2026-12-24', 'open', now), true);
  assert.equal(isPlanOverdue('2026-12-25', 'open', now), false);
  assert.equal(isPlanOverdue('2026-12-24', 'done', now), false);
  assert.equal(isPlanOverdue('2026-12-24T20:00:00.000Z', 'open', now), true);
  assert.equal(isPlanOverdue('2026-12-24T22:00:00.000Z', 'open', now), false);
});

test('formatTehranDateTime and buildTehranTimePromptBlock include Tehran context', () => {
  const utc = new Date('2026-12-24T10:00:00.000Z');
  assert.equal(formatTehranDateTime('2026-12-24T10:00:00.000Z'), '2026-12-24 13:30');
  const block = buildTehranTimePromptBlock(utc);
  assert.ok(block.includes('Sari, Mazandaran, Iran'));
  assert.ok(block.includes('Asia/Tehran'));
  assert.ok(block.includes('2026-12-24T13:30:00+03:30'));
});

test('default 45-minute reminder and flexible overrides work accurately', () => {
  assert.equal(DEFAULT_PLAN_REMINDER_MINUTES, 45);
  assert.equal(normalizeReminderMinutes(undefined), 45);
  assert.equal(normalizeReminderMinutes(30), 30);
  assert.equal(normalizeReminderMinutes(0), 0);
  assert.equal(normalizeReminderMinutes(null), null);
  assert.equal(formatReminderOffsetLabel(undefined), '45m before');
  assert.equal(formatReminderOffsetLabel(30), '30m before');
  assert.equal(formatReminderOffsetLabel(120), '2h before');
  assert.equal(formatReminderOffsetLabel(1440), '1d before');
  assert.equal(formatReminderOffsetLabel(0), 'At time');
  assert.equal(formatReminderOffsetLabel(null), 'No reminder');

  // 2026-12-24 17:00 Tehran = 13:30Z; 45m before = 12:45Z (16:15 Tehran)
  const dueIso = '2026-12-24T13:30:00.000Z';
  const triggerDefault = getPlanReminderTriggerMs({ due_at: dueIso });
  assert.equal(new Date(triggerDefault!).toISOString(), '2026-12-24T12:45:00.000Z');

  assert.equal(
    isPlanReminderDue({ status: 'open', due_at: dueIso }, new Date('2026-12-24T12:44:00.000Z')),
    false,
  );
  assert.equal(
    isPlanReminderDue({ status: 'open', due_at: dueIso }, new Date('2026-12-24T12:45:00.000Z')),
    true,
  );
  // Custom 30m reminder does not trigger at 45m before
  assert.equal(
    isPlanReminderDue(
      { status: 'open', due_at: dueIso, reminder_minutes_before: 30 },
      new Date('2026-12-24T12:45:00.000Z'),
    ),
    false,
  );
  assert.equal(
    isPlanReminderDue(
      { status: 'open', due_at: dueIso, reminder_minutes_before: 30 },
      new Date('2026-12-24T13:00:00.000Z'),
    ),
    true,
  );
  // Disabled or already reminded or done
  assert.equal(
    isPlanReminderDue(
      { status: 'open', due_at: dueIso, reminder_minutes_before: null },
      new Date('2026-12-24T13:30:00.000Z'),
    ),
    false,
  );
  assert.equal(
    isPlanReminderDue(
      { status: 'open', due_at: dueIso, reminded_at: '2026-12-24T12:45:00.000Z' },
      new Date('2026-12-24T13:00:00.000Z'),
    ),
    false,
  );
  assert.equal(
    isPlanReminderDue({ status: 'done', due_at: dueIso }, new Date('2026-12-24T13:00:00.000Z')),
    false,
  );
});

test('advancePlanDueAt steps daily, weekly, monthly, and yearly in Asia/Tehran', () => {
  assert.equal(normalizePlanRecurrence('WEEKLY'), 'weekly');
  assert.equal(normalizePlanRecurrence('bogus'), 'once');
  assert.equal(formatRecurrenceLabel('yearly'), 'Yearly');

  const now = new Date('2026-12-24T13:40:00.000Z'); // 17:10 Tehran
  const dueIso = '2026-12-24T13:30:00.000Z'; // 17:00 Tehran

  assert.equal(advancePlanDueAt(dueIso, 'daily', now), '2026-12-25T13:30:00.000Z');
  assert.equal(advancePlanDueAt(dueIso, 'weekly', now), '2026-12-31T13:30:00.000Z');
  assert.equal(advancePlanDueAt(dueIso, 'monthly', now), '2027-01-24T13:30:00.000Z');
  assert.equal(advancePlanDueAt(dueIso, 'yearly', now), '2027-12-24T13:30:00.000Z');
  // Date-only stays date-only
  assert.equal(advancePlanDueAt('2026-12-24', 'weekly', now), '2026-12-31');
});
