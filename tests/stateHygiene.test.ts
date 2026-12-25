import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStateProvenanceMap,
  detectStateHygieneIssues,
} from '../shared/stateHygiene.ts';
import { validateReinterpretationOperations } from '../shared/learnerLogic.ts';
import type { ReinterpretationSession, StateItem } from '../shared/types.ts';

function makeState(
  id: number,
  text: string,
  overrides: Partial<StateItem> = {},
): StateItem {
  return {
    id,
    text,
    scope: 'cognitive',
    stance: 'fact',
    source_type: 'reinterpreted',
    subject_paths: [],
    tags: [],
    updated_at: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

test('buildStateProvenanceMap resolves live titles, deleted threads, and subsequent updates', () => {
  const sessions: ReinterpretationSession[] = [
    {
      session_id: 2,
      timestamp: '2026-12-24T12:00:00.000Z',
      thread_id: 'th_1',
      thread_title: 'Old Title',
      textbook_id: null,
      textbook_title: null,
      added: [],
      changed: [
        { id: 10, old_text: 'a', new_text: 'b', scope: 'personal', stance: 'fact' },
      ],
      removed: [],
      rejected: [],
      proposed_questions: [],
      compacted_message_count: 2,
    },
    {
      session_id: 1,
      timestamp: '2026-12-24T10:00:00.000Z',
      thread_id: 'th_1',
      thread_title: 'Original Title',
      textbook_id: null,
      textbook_title: null,
      added: [
        { id: 10, text: 'a', scope: 'personal', stance: 'fact', subject_paths: [] },
      ],
      changed: [],
      removed: [],
      rejected: [],
      proposed_questions: [],
      compacted_message_count: 3,
    },
    {
      session_id: 3,
      timestamp: '2026-12-24T14:00:00.000Z',
      thread_id: 'th_deleted',
      thread_title: 'Deleted Chat',
      textbook_id: null,
      textbook_title: null,
      added: [
        { id: 11, text: 'c', scope: 'personal', stance: 'like', subject_paths: [] },
      ],
      changed: [],
      removed: [],
      rejected: [],
      proposed_questions: [],
      compacted_message_count: 1,
    },
  ];

  const map = buildStateProvenanceMap(sessions, [
    { id: 'th_1', title: 'Renamed Live Chat' },
  ]);

  const p10 = map.get(10);
  assert.ok(p10);
  assert.equal(p10.createdSessionId, 1);
  assert.equal(p10.lastSessionId, 2);
  assert.equal(p10.threadId, 'th_1');
  assert.equal(p10.threadTitle, 'Renamed Live Chat');
  assert.equal(p10.threadExists, true);

  const p11 = map.get(11);
  assert.ok(p11);
  assert.equal(p11.createdSessionId, 3);
  assert.equal(p11.threadTitle, 'Deleted Chat');
  assert.equal(p11.threadExists, false);
});

test('detectStateHygieneIssues finds duplicates and conflicts across English and Persian without false positives', () => {
  const items: StateItem[] = [
    // Exact/near duplicate in Persian (Arabic Yeh/Kaf variant)
    makeState(1, 'کاربر توضیح مرحله به مرحله و کوتاه را ترجیح میدهد', { scope: 'preference' }),
    makeState(2, 'كاربر توضيح مرحله به مرحله و كوتاه را ترجيح ميدهد', { scope: 'preference' }),
    // Stance conflict on same technical topic
    makeState(3, 'User understands I2C pull-up resistor voltage behavior well.', {
      scope: 'cognitive',
      stance: 'understood',
      subject_paths: ['electronics/i2c'],
    }),
    makeState(4, 'User has a gap in I2C pull-up resistor voltage behavior.', {
      scope: 'cognitive',
      stance: 'gap',
      subject_paths: ['electronics/i2c'],
    }),
    // Negation conflict in English
    makeState(5, 'User prefers long theory lectures before practical repair steps.', {
      scope: 'preference',
      stance: 'preference' as StateItem['stance'],
    }),
    makeState(6, 'User does not prefer long theory lectures before practical repair steps.', {
      scope: 'preference',
      stance: 'fact',
    }),
    // Completely unrelated note
    makeState(7, 'User lives in Sari and works mornings at the repair shop.', {
      scope: 'personal',
      stance: 'fact',
    }),
  ];

  const report = detectStateHygieneIssues(items);
  assert.ok(report.duplicates.some((p) => p.leftId === 1 && p.rightId === 2));
  assert.ok(report.conflicts.some((p) => p.leftId === 3 && p.rightId === 4));
  assert.ok(report.conflicts.some((p) => p.leftId === 5 && p.rightId === 6));
  assert.equal(report.flaggedIds.has(7), false);
});

test('validateReinterpretationOperations accepts string-encoded IDs for remove and replace', () => {
  const existing: StateItem[] = [
    makeState(12, 'Old duplicate note'),
    makeState(15, 'Old gap note', { stance: 'gap' }),
  ];
  const { valid } = validateReinterpretationOperations(
    [
      { op: 'remove', id: '12' },
      { op: 'replace', id: '15', text: 'User now understands the concept clearly.', scope: 'cognitive', stance: 'understood' },
      { op: 'remove', id: '999' },
    ],
    existing,
    null,
  );
  assert.equal(valid.length, 2);
  assert.deepEqual(valid[0], { op: 'remove', id: 12 });
  assert.equal(valid[1].op, 'replace');
  assert.equal(valid[1].id, 15);
});
