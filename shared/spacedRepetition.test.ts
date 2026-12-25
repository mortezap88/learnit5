import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyQuestionReview,
  computeNextReview,
  createQuestionItem,
  deriveStateStanceUpdateFromReview,
  getMasteryStage,
  isQuestionDue,
  previewIntervalLabel,
  summarizeQuestionQueue,
} from './spacedRepetition.ts';

test('createQuestionItem strips illegal personal tags and normalizes paths/aliases', () => {
  const q = createQuestionItem({
    id: 1,
    prompt: 'What is the nominal voltage on PP_VDD_MAIN?',
    answer: 'Typically 3.8V–4.2V fed directly from the battery or charging IC.',
    source: 'textbook_extracted',
    subject_paths: ['Domain: Electronics / iPhone18PM / Power Rail'],
    tags: ['personal', 'pmic', 'misc', 'pp_vdd_main'],
    now: new Date('2026-12-01T00:00:00.000Z'),
  });

  assert.deepEqual(q.subject_paths, ['electronics/iphone-18-pro-max/power-rail']);
  assert.ok(!q.tags.includes('personal'));
  assert.ok(!q.tags.includes('misc'));
  assert.ok(q.tags.includes('power-management-ic'));
  assert.ok(q.tags.includes('vdd-main-rail'));
  assert.equal(getMasteryStage(q), 'new');
});

test('SM-2 scheduler progresses intervals on Good and Easy, resets on Again', () => {
  const start = new Date('2026-12-01T00:00:00.000Z');
  let q = createQuestionItem({
    id: 1,
    prompt: 'Explain PMIC boot sequencing.',
    answer: 'PMIC enables buck rails in ordered timing steps.',
    source: 'manual',
    subject_paths: ['electronics/iphone/18-pro-max/power-rail'],
    tags: ['pmic'],
    now: start,
  });

  // First good -> 1 day
  q = applyQuestionReview(q, 'good', start);
  assert.equal(q.repetitions, 1);
  assert.equal(q.interval_days, 1);
  assert.equal(isQuestionDue(q, start), false);

  // Second good -> 6 days
  const d1 = new Date('2026-12-02T00:00:00.000Z');
  q = applyQuestionReview(q, 'good', d1);
  assert.equal(q.repetitions, 2);
  assert.equal(q.interval_days, 6);

  // Third good -> >= 14 days (mastered!)
  const d7 = new Date('2026-12-08T00:00:00.000Z');
  q = applyQuestionReview(q, 'good', d7);
  assert.equal(q.repetitions, 3);
  assert.ok(q.interval_days >= 14);
  assert.equal(getMasteryStage(q), 'mastered');

  // Missed -> reset reps, increment lapses, 10m retry
  const d30 = new Date('2026-12-30T00:00:00.000Z');
  q = applyQuestionReview(q, 'again', d30);
  assert.equal(q.repetitions, 0);
  assert.equal(q.lapses, 1);
  assert.equal(q.interval_days, 0);
  assert.equal(previewIntervalLabel(q, 'again'), '10m');
});

test('deriveStateStanceUpdateFromReview closes the Question List -> My State feedback loop', () => {
  const start = new Date('2026-12-01T00:00:00.000Z');
  let q = createQuestionItem({
    id: 5,
    prompt: 'How do you isolate a short on PP_VDD_MAIN?',
    answer: 'Inject low voltage with current limit and watch with thermal camera.',
    source: 'textbook_extracted',
    subject_paths: ['electronics/iphone/18-pro-max/power-rail'],
    tags: ['vdd-main-rail'],
    linked_state_id: 2,
    now: start,
  });

  // Missed -> gap
  q = applyQuestionReview(q, 'again', start);
  const missSync = deriveStateStanceUpdateFromReview(q, { stance: 'understood' });
  assert.equal(missSync.shouldUpdate, true);
  assert.equal(missSync.nextStance, 'gap');

  // Good once -> partial
  q = applyQuestionReview(q, 'good', start);
  const partialSync = deriveStateStanceUpdateFromReview(q, { stance: 'gap' });
  assert.equal(partialSync.shouldUpdate, true);
  assert.equal(partialSync.nextStance, 'partial');

  // Mastered -> understood
  q = applyQuestionReview(q, 'good', start);
  q = applyQuestionReview(q, 'easy', start);
  const masterSync = deriveStateStanceUpdateFromReview(q, { stance: 'partial' });
  assert.equal(masterSync.shouldUpdate, true);
  assert.equal(masterSync.nextStance, 'understood');
});

test('summarizeQuestionQueue computes accurate queue counts', () => {
  const now = new Date('2026-12-10T00:00:00.000Z');
  const q1 = createQuestionItem({
    id: 1,
    prompt: 'Q1',
    answer: 'A1',
    source: 'manual',
    subject_paths: ['a/b'],
    tags: [],
    now,
  });
  const q2 = applyQuestionReview(
    createQuestionItem({
      id: 2,
      prompt: 'Q2',
      answer: 'A2',
      source: 'manual',
      subject_paths: ['a/b'],
      tags: [],
      now,
    }),
    'again',
    now,
  );
  const future = computeNextReview({ repetitions: 2, interval_days: 6, ease_factor: 2.5, lapses: 0 }, 'good', now);
  const q3 = {
    ...createQuestionItem({ id: 3, prompt: 'Q3', answer: 'A3', source: 'manual', subject_paths: ['a/b'], tags: [], now }),
    ...future,
    last_grade: 'good' as const,
  };

  const summary = summarizeQuestionQueue([q1, q2, q3], now);
  assert.equal(summary.total, 3);
  assert.equal(summary.due, 1);
  assert.equal(summary.newCount, 1);
  assert.equal(summary.struggling, 1);
  assert.equal(summary.mastered, 1);
});

import { rankAndFilterQuestions } from './learnerLogic.ts';
import { buildQuestionHierarchyTree } from './tagging.ts';

test('permanent Question List participates in sibling-bridge Decision 2 retrieval and builds Subject Tree', () => {
  const now = new Date('2026-12-10T00:00:00.000Z');
  const q18 = applyQuestionReview(
    createQuestionItem({
      id: 10,
      prompt: 'Check PMIC boot rail sequence on 18 PM.',
      answer: 'Verify PP_VDD_MAIN then RTC then bucks.',
      source: 'textbook_extracted',
      subject_paths: ['electronics/iphone/18-pro-max/power-rail'],
      tags: ['pmic'],
      now,
    }),
    'again',
    now,
  );
  const qOther = createQuestionItem({
    id: 11,
    prompt: 'How do you price screen replacements?',
    answer: 'Parts + labor + warranty buffer.',
    source: 'manual',
    subject_paths: ['business/repair-shop/pricing'],
    tags: ['pricing'],
    now,
  });

  const tb17 = {
    id: 'tb_17',
    title: 'iPhone 17 Pro Max Power Rail',
    subject_path: 'electronics/iphone/17-pro-max/power-rail',
    domain_tags: ['power-management-ic'],
    content: '# Power Rail',
    archived: false,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  };

  const ranked = rankAndFilterQuestions(
    [q18, qOther],
    {
      ql_10: { type: 'noul', noul: 0.52 },
      ql_11: { type: 'noul', noul: 0.08 },
    },
    'strict',
    tb17,
    now,
  );
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, 10);
  assert.ok(ranked[0].bridge_reason.includes('Sibling'));

  const qTree = buildQuestionHierarchyTree([q18, qOther], now);
  assert.equal(qTree.length, 2);
  const electronics = qTree.find((n) => n.segment === 'electronics');
  assert.ok(electronics);
  assert.equal(electronics.count, 1);
});

import {
  applyQuestionStage,
  formatDurationUntil,
  getQuestionStage,
  QUESTION_STAGES,
  summarizeQuestionStages,
} from './spacedRepetition.ts';

test('time-based stages default new questions to 2m due now and schedule exact durations', () => {
  const start = new Date('2026-12-19T10:00:00.000Z');
  let q = createQuestionItem({
    id: 42,
    prompt: 'What voltage is PP_VDD_MAIN?',
    answer: '3.8V–4.2V',
    source: 'chat_extracted',
    subject_paths: [],
    tags: [],
    now: start,
  });

  assert.equal(getQuestionStage(q), '2m');
  assert.equal(isQuestionDue(q, start), true);
  assert.equal(QUESTION_STAGES.length, 9);

  // Move to 20m -> not due at 19m, due at 20m
  q = applyQuestionStage(q, '20m', start);
  assert.equal(getQuestionStage(q), '20m');
  assert.equal(isQuestionDue(q, new Date(start.getTime() + 19 * 60_000)), false);
  assert.equal(isQuestionDue(q, new Date(start.getTime() + 20 * 60_000)), true);

  // Move to 1mo -> not due at 29d, due at 30d
  q = applyQuestionStage(q, '1mo', start);
  assert.equal(getQuestionStage(q), '1mo');
  assert.equal(isQuestionDue(q, new Date(start.getTime() + 29 * 86_400_000)), false);
  assert.equal(isQuestionDue(q, new Date(start.getTime() + 30 * 86_400_000)), true);

  // Move to mastered -> never due again
  q = applyQuestionStage(q, 'mastered', start);
  assert.equal(getQuestionStage(q), 'mastered');
  assert.equal(isQuestionDue(q, new Date('2035-01-01T00:00:00.000Z')), false);
});

test('summarizeQuestionStages and formatDurationUntil report accurate counts and wait labels', () => {
  const start = new Date('2026-12-19T10:00:00.000Z');
  const q1 = createQuestionItem({ id: 1, prompt: 'Q1', answer: 'A1', source: 'manual', subject_paths: [], tags: [], now: start });
  const q2 = applyQuestionStage(
    createQuestionItem({ id: 2, prompt: 'Q2', answer: 'A2', source: 'manual', subject_paths: [], tags: [], now: start }),
    '2h',
    start,
  );
  const q3 = applyQuestionStage(
    createQuestionItem({ id: 3, prompt: 'Q3', answer: 'A3', source: 'manual', subject_paths: [], tags: [], now: start }),
    'mastered',
    start,
  );

  const summary = summarizeQuestionStages([q1, q2, q3], new Date(start.getTime() + 30_000));
  const s2m = summary.find((s) => s.stage === '2m')!;
  const s2h = summary.find((s) => s.stage === '2h')!;
  const sMaster = summary.find((s) => s.stage === 'mastered')!;

  assert.equal(s2m.total, 1);
  assert.equal(s2m.due, 1);
  assert.equal(s2h.total, 1);
  assert.equal(s2h.due, 0);
  assert.ok(s2h.nextDueAt);
  assert.equal(sMaster.total, 1);
  assert.equal(sMaster.due, 0);

  assert.equal(formatDurationUntil(new Date(start.getTime() + 90_000).toISOString(), start), '1m 30s');
  assert.equal(formatDurationUntil(new Date(start.getTime() + 3 * 3_600_000).toISOString(), start), '3h');
  assert.equal(formatDurationUntil(new Date(start.getTime() + 2 * 86_400_000).toISOString(), start), '2d');
});

