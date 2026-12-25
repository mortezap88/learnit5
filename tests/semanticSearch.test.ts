import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSemanticQuestionSearchBatches,
  buildSemanticQuestionSearchInput,
  buildSemanticSearchInput,
  buildSemanticStateSearchBatches,
  CREATIVE_THRESHOLD,
  rankAndFilterQuestions,
  rankAndFilterStateItems,
  rankSemanticQuestionMatches,
  rankSemanticStateMatches,
  SEMANTIC_SEARCH_THRESHOLD,
  STRICT_THRESHOLD,
} from '../shared/learnerLogic.ts';
import type { QuestionItem, StateItem, Textbook } from '../shared/types.ts';

function makeStateItem(overrides: Partial<StateItem> & { id: number; text: string }): StateItem {
  return {
    scope: 'personal',
    stance: 'fact',
    source_type: 'manual',
    subject_paths: [],
    tags: [],
    updated_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeQuestion(overrides: Partial<QuestionItem> & { id: number; prompt: string }): QuestionItem {
  return {
    answer: 'Answer',
    source: 'manual',
    subject_paths: [],
    tags: [],
    interval_days: 1,
    ease_factor: 2.5,
    repetitions: 0,
    lapses: 0,
    due_at: '2026-12-20T00:00:00.000Z',
    last_reviewed_at: null,
    last_grade: null,
    review_history: [],
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

const sampleTextbook: Textbook = {
  id: 'tb-1',
  title: 'iPhone Power',
  subject_path: 'hardware/iphone/power',
  domain_tags: ['pmic'],
  content: 'Power rails overview',
  archived: false,
  created_at: '2026-12-20T00:00:00.000Z',
  updated_at: '2026-12-20T00:00:00.000Z',
};

test('retrieval mode thresholds match Strict (70%+), Creative (50%+), and My State search (60%+)', () => {
  assert.equal(STRICT_THRESHOLD, 0.7);
  assert.equal(CREATIVE_THRESHOLD, 0.5);
  assert.equal(SEMANTIC_SEARCH_THRESHOLD, 0.6);
});

test('buildSemanticSearchInput preserves English and Persian meaning-search queries', () => {
  const input = buildSemanticSearchInput('  something negative about myself  ');
  assert.match(input, /SEARCH_QUERY: something negative about myself/);
  assert.match(input, /English or Persian/);

  const fa = buildSemanticSearchInput('حرف‌هایی که درباره دوستانم زدم');
  assert.match(fa, /حرف‌هایی که درباره دوستانم زدم/);
});

test('buildSemanticStateSearchBatches creates independent note-only noul questions and respects batchSize', () => {
  const items = [
    makeStateItem({
      id: 1,
      text: 'User struggles with self-doubt after failed repairs.',
      scope: 'personal',
      stance: 'gap',
      tags: ['mindset', 'confidence'],
    }),
    makeStateItem({
      id: 2,
      text: 'User values loyal close friends over large social circles.',
      scope: 'personal',
      stance: 'fact',
      tags: ['friends'],
    }),
    makeStateItem({
      id: 3,
      text: 'User wants shorter troubleshooting checklists.',
      scope: 'preference',
      stance: 'like',
      tags: ['style'],
    }),
  ];

  const batches = buildSemanticStateSearchBatches(items, 2);
  assert.equal(batches.length, 2);
  assert.deepEqual(Object.keys(batches[0]), ['st_1', 'st_2']);
  assert.deepEqual(Object.keys(batches[1]), ['st_3']);
  assert.equal(batches[0].st_1.type, 'noul');
  assert.match(batches[0].st_1.instructions, /struggles with self-doubt/);
  assert.doesNotMatch(batches[0].st_1.instructions, /scope:/);
  assert.doesNotMatch(batches[0].st_1.instructions, /tags:/);
});

test('rankSemanticStateMatches strictly filters My State search to 60% and above', () => {
  const items = [
    makeStateItem({ id: 1, text: 'Note A' }),
    makeStateItem({ id: 2, text: 'Note B' }),
    makeStateItem({ id: 3, text: 'Note C' }),
    makeStateItem({ id: 4, text: 'Note D' }),
    makeStateItem({ id: 5, text: 'Note E' }),
  ];

  const ranked = rankSemanticStateMatches(items, {
    st_1: { type: 'noul', noul: 0.6 },
    st_2: { type: 'noul', noul: 0.94 },
    st_3: { type: 'noul', noul: 0.59 },
    st_4: { type: 'noul', noul: 0.49 },
    st_5: { type: 'noul', noul: 0.72 },
  });

  assert.deepEqual(ranked, [
    { id: 2, score: 0.94 },
    { id: 5, score: 0.72 },
    { id: 1, score: 0.6 },
  ]);
});

test('rankAndFilterStateItems enforces Creative >= 50%, Strict >= 70%, and drops < 50% even on path match', () => {
  const items = [
    makeStateItem({ id: 1, text: 'Below 50 same path', scope: 'domain', subject_paths: ['hardware/iphone/power'], tags: ['pmic'] }),
    makeStateItem({ id: 2, text: 'Creative band 55%', scope: 'domain', subject_paths: ['hardware/iphone/power'] }),
    makeStateItem({ id: 3, text: 'Strict band 70%', scope: 'domain', subject_paths: ['hardware/iphone/power'] }),
  ];

  const answers = {
    st_1: { type: 'noul' as const, noul: 0.45 },
    st_2: { type: 'noul' as const, noul: 0.55 },
    st_3: { type: 'noul' as const, noul: 0.7 },
  };

  assert.deepEqual(
    rankAndFilterStateItems(items, answers, 'creative', 300, sampleTextbook, false).map((m) => m.id),
    [3, 2],
  );
  assert.deepEqual(
    rankAndFilterStateItems(items, answers, 'strict', 300, sampleTextbook, false).map((m) => m.id),
    [3],
  );
});

test('rankAndFilterQuestions enforces Creative >= 50% and Strict >= 70% with no sub-50% leak', () => {
  const questions = [
    makeQuestion({ id: 1, prompt: 'Q1', subject_paths: ['hardware/iphone/power'], tags: ['pmic'] }),
    makeQuestion({ id: 2, prompt: 'Q2', subject_paths: ['hardware/iphone/power'] }),
    makeQuestion({ id: 3, prompt: 'Q3', subject_paths: ['hardware/iphone/power'] }),
  ];

  const answers = {
    ql_1: { type: 'noul' as const, noul: 0.42 },
    ql_2: { type: 'noul' as const, noul: 0.63 },
    ql_3: { type: 'noul' as const, noul: 0.71 },
  };

  assert.deepEqual(
    rankAndFilterQuestions(questions, answers, 'creative', sampleTextbook).map((m) => m.id),
    [3, 2],
  );
  assert.deepEqual(
    rankAndFilterQuestions(questions, answers, 'strict', sampleTextbook).map((m) => m.id),
    [3],
  );
});

test('rankAndFilterQuestions returns all relevant cards beyond the old hardcoded 6-card cap', () => {
  const questions = Array.from({ length: 20 }, (_, i) =>
    makeQuestion({ id: i + 1, prompt: `Chapter 8 Q${i + 1}`, subject_paths: ['hardware/display'] }),
  );
  const answers = Object.fromEntries(
    questions.map((q) => [`ql_${q.id}`, { type: 'noul' as const, noul: 0.85 }]),
  );

  const ranked = rankAndFilterQuestions(questions, answers, 'strict', sampleTextbook);
  assert.equal(ranked.length, 20);
});

test('rankAndFilterStateItems returns all 31 notes when fullProfileTriggered is true', () => {
  const items = Array.from({ length: 31 }, (_, i) =>
    makeStateItem({ id: i + 1, text: `Saved note #${i + 1}`, scope: 'cognitive' }),
  );
  const answers = Object.fromEntries(
    items.map((item) => [`st_${item.id}`, { type: 'noul' as const, noul: 0.25 }]),
  );

  const ranked = rankAndFilterStateItems(items, answers, 'strict', 300, sampleTextbook, true);
  assert.equal(ranked.length, 31);
  assert.deepEqual(
    ranked.map((r) => r.id).sort((a, b) => a - b),
    items.map((item) => item.id),
  );
});

test('buildSemanticQuestionSearchInput and batches include prompt, answer, and hint', () => {
  const input = buildSemanticQuestionSearchInput('تفاوت PA و FEM');
  assert.match(input, /SEARCH_QUERY: تفاوت PA و FEM/);
  assert.match(input, /Question List/);

  const qs = [
    makeQuestion({ id: 10, prompt: 'RF Transceiver چه تبدیلی انجام می‌دهد؟', answer: 'تبدیل دیجیتال و رادیویی', hint: 'WTR' }),
    makeQuestion({ id: 11, prompt: 'تست چراغ‌قوه چیست؟', answer: 'تشخیص خرابی بک‌لایت LCD' }),
  ];
  const batches = buildSemanticQuestionSearchBatches(qs, 1);
  assert.equal(batches.length, 2);
  assert.deepEqual(Object.keys(batches[0]), ['ql_10']);
  assert.match(batches[0].ql_10.instructions, /RF Transceiver/);
  assert.match(batches[0].ql_10.instructions, /تبدیل دیجیتال/);
  assert.match(batches[0].ql_10.instructions, /Hint: "WTR"/);
  assert.doesNotMatch(batches[1].ql_11.instructions, /Hint:/);
});

test('rankSemanticQuestionMatches filters at 60% and sorts descending by score', () => {
  const qs = [
    makeQuestion({ id: 1, prompt: 'Q1' }),
    makeQuestion({ id: 2, prompt: 'Q2' }),
    makeQuestion({ id: 3, prompt: 'Q3' }),
  ];
  const matches = rankSemanticQuestionMatches(qs, {
    ql_1: { type: 'noul', noul: 0.6 },
    ql_2: { type: 'noul', noul: 0.91 },
    ql_3: { type: 'noul', noul: 0.59 },
  });
  assert.deepEqual(matches, [
    { id: 2, score: 0.91 },
    { id: 1, score: 0.6 },
  ]);
});



