import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatStateTimeTag,
  normalizeStateTemporalFields,
} from '../shared/time';
import {
  buildStateDecisionQuestionBatches,
  estimateTokens,
  formatStateItemForPrompt,
  validateReinterpretationOperations,
} from '../shared/learnerLogic';
import type { StateItem } from '../shared/types';

function makeNote(overrides: Partial<StateItem> = {}): StateItem {
  return {
    id: 1,
    text: 'User prefers direct, pragmatic explanations.',
    scope: 'personal',
    stance: 'fact',
    source_type: 'manual',
    subject_paths: ['profile/style'],
    tags: ['morteza', 'pragmatism'],
    updated_at: '2026-12-24T10:00:00.000Z',
    ...overrides,
  };
}

test('normalizeStateTemporalFields keeps timeless notes completely sparse', () => {
  assert.deepEqual(normalizeStateTemporalFields({}), {});
  assert.deepEqual(
    normalizeStateTemporalFields({ time_precision: 'timeless', time_ref: '2026-12-24' }),
    {},
  );
  assert.deepEqual(
    normalizeStateTemporalFields({ time_precision: null, time_ref: null }),
    {},
  );
});

test('normalizeStateTemporalFields handles Tehran day-level and hour-level anchors', () => {
  assert.deepEqual(
    normalizeStateTemporalFields({ time_precision: 'date', time_ref: '2026-12-24' }),
    { time_precision: 'date', time_ref: '2026-12-24' },
  );

  // UTC 11:00 -> Tehran 14:30
  const fromUtc = normalizeStateTemporalFields({
    time_precision: 'date',
    time_ref: '2026-12-24T11:00:00.000Z',
  });
  assert.deepEqual(fromUtc, { time_precision: 'date', time_ref: '2026-12-24' });

  const dt = normalizeStateTemporalFields({
    time_precision: 'datetime',
    time_ref: '2026-12-24T14:30:00+03:30',
  });
  assert.equal(dt.time_precision, 'datetime');
  assert.equal(dt.time_ref, '2026-12-24T11:00:00.000Z');

  // Auto-anchor to fallback when precision is given without ref
  const autoDate = normalizeStateTemporalFields(
    { time_precision: 'date' },
    '2026-12-24T11:00:00.000Z',
  );
  assert.deepEqual(autoDate, { time_precision: 'date', time_ref: '2026-12-24' });
});

test('formatStateTimeTag emits compact Tehran tags only when timely', () => {
  assert.equal(formatStateTimeTag({}), '');
  assert.equal(
    formatStateTimeTag({ time_precision: 'timeless', time_ref: '2026-12-24' }),
    '',
  );
  assert.equal(
    formatStateTimeTag({ time_precision: 'date', time_ref: '2026-12-24' }),
    '2026-12-24',
  );
  assert.equal(
    formatStateTimeTag({ time_precision: 'datetime', time_ref: '2026-12-24T11:00:00.000Z' }),
    '2026-12-24 14:30',
  );
});

test('formatStateItemForPrompt strips internal retrieval noise and prepends time only when timely', () => {
  const timeless = formatStateItemForPrompt(makeNote());
  assert.equal(
    timeless,
    '- [#1 | personal/fact | morteza, pragmatism] User prefers direct, pragmatic explanations.',
  );
  assert.doesNotMatch(timeless, /decision:|bridge:|paths:|scope:|stance:|tags:/);

  const dayTimely = formatStateItemForPrompt(
    makeNote({
      id: 14,
      scope: 'project',
      tags: ['repair-shop', 'plan'],
      time_precision: 'date',
      time_ref: '2026-12-24',
      text: 'User plans to open a mobile repair shop next year.',
    }),
  );
  assert.equal(
    dayTimely,
    '- [2026-12-24 | #14 | project/fact | repair-shop, plan] User plans to open a mobile repair shop next year.',
  );

  const hourTimely = formatStateItemForPrompt(
    makeNote({
      id: 22,
      tags: ['health'],
      time_precision: 'datetime',
      time_ref: '2026-12-24T11:00:00.000Z',
      text: 'User feels exhausted after fixing phones all morning.',
    }),
  );
  assert.equal(
    hourTimely,
    '- [2026-12-24 14:30 | #22 | personal/fact | health] User feels exhausted after fixing phones all morning.',
  );

  // Confirm substantial token savings vs legacy verbose format
  const legacy =
    '- [#14 | scope:project | stance:fact | paths:business/repair-shop/execution | tags:repair-shop, plan | decision:0.87 | bridge:direct]\n  User plans to open a mobile repair shop next year.';
  assert.ok(estimateTokens(dayTimely) < estimateTokens(legacy));
});

test('buildStateDecisionQuestionBatches includes time tag only for timely notes', () => {
  const batches = buildStateDecisionQuestionBatches(
    [
      makeNote({ id: 1 }),
      makeNote({
        id: 2,
        scope: 'project',
        time_precision: 'date',
        time_ref: '2026-12-24',
        text: 'User plans to visit Tehran supplier this week.',
      }),
    ],
    null,
  );
  assert.match(batches[0].st_1.instructions, /\[personal \| fact\] "/);
  assert.match(batches[0].st_2.instructions, /\[2026-12-24 \| project \| fact\] "/);
});

test('validateReinterpretationOperations preserves timely tags and supports promoting back to timeless', () => {
  const existing = [
    makeNote({
      id: 10,
      time_precision: 'date',
      time_ref: '2026-12-01',
      text: 'User is temporarily pausing Chapter 10.',
    }),
  ];
  const { valid } = validateReinterpretationOperations(
    [
      {
        op: 'add',
        text: 'User is waiting on a supplier call this afternoon.',
        scope: 'project',
        stance: 'fact',
        tags: ['supplier'],
        time_precision: 'datetime',
        time_ref: '2026-12-24T15:00:00+03:30',
      },
      {
        op: 'replace',
        id: 10,
        text: 'User prefers hardware mastery before deep software study.',
        scope: 'preference',
        stance: 'belief',
        tags: ['study'],
        time_precision: 'timeless',
        time_ref: null,
      },
    ],
    existing,
    null,
  );
  assert.equal(valid.length, 2);
  assert.equal(valid[0].time_precision, 'datetime');
  assert.equal(valid[0].time_ref, '2026-12-24T11:30:00.000Z');
  assert.equal(valid[1].time_precision, 'timeless');
  assert.equal(valid[1].time_ref, null);
});
