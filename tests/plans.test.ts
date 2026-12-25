import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseConversationalPlans,
  stripStreamingMetaBlocks,
} from '../shared/learnerLogic.ts';
import type { PlanItem } from '../shared/types.ts';

test('parseConversationalPlans extracts timed plan with default 45m reminder and strips raw block', () => {
  const raw = `Got it — added Mina's free discussion class for today at 5:00 PM Tehran time.

\`\`\`mnemos_plans
[{"op":"add","text":"Mina's free discussion class","due_at":"2026-12-24T17:00:00+03:30","due_label":"today at 5:00 PM","tags":["personal"]}]
\`\`\``;

  const parsed = parseConversationalPlans(raw, []);
  assert.equal(parsed.cleanText, "Got it — added Mina's free discussion class for today at 5:00 PM Tehran time.");
  assert.equal(parsed.operations.length, 1);
  assert.equal(parsed.operations[0].op, 'add');
  assert.equal(parsed.operations[0].text, "Mina's free discussion class");
  assert.equal(parsed.operations[0].due_at, '2026-12-24T13:30:00.000Z');
  assert.equal(parsed.operations[0].recurrence, 'once');
  assert.equal(parsed.operations[0].reminder_minutes_before, 45);
});

test('parseConversationalPlans supports recurring schedules, custom reminders, and updates', () => {
  const existing: PlanItem[] = [
    {
      id: 7,
      text: 'Weekly team sync',
      status: 'open',
      due_at: '2026-12-25T10:00:00.000Z',
      recurrence: 'weekly',
      reminder_minutes_before: 45,
      tags: ['work'],
      created_at: '2026-12-20T00:00:00.000Z',
      updated_at: '2026-12-20T00:00:00.000Z',
    },
  ];
  const raw = `Updated the reminder to 30 minutes before.

\`\`\`mnemos_plans
[
  {"op":"update","id":7,"reminder_minutes_before":30},
  {"op":"add","text":"Yearly checkup","due_at":"2027-05-01T10:00:00+03:30","recurrence":"yearly","reminder_minutes_before":120}
]
\`\`\``;

  const parsed = parseConversationalPlans(raw, existing);
  assert.equal(parsed.operations.length, 2);
  assert.equal(parsed.operations[0].op, 'update');
  assert.equal(parsed.operations[0].id, 7);
  assert.equal(parsed.operations[0].reminder_minutes_before, 30);
  assert.equal(parsed.operations[1].recurrence, 'yearly');
  assert.equal(parsed.operations[1].reminder_minutes_before, 120);
});

test('stripStreamingMetaBlocks removes partial streaming mnemos_plans and mnemos_questions blocks', () => {
  const streaming = `Added it for you!\n\n\`\`\`mnemos_plans\n[{"op":"add","text":"Draft`;
  assert.equal(stripStreamingMetaBlocks(streaming), 'Added it for you!');
});
