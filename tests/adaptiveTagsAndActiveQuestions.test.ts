import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveTextbookTag,
  mergeTagsAcrossItems,
  reconcileQuestionTagsWithTextbooks,
  reconcileStateTagsWithTextbooks,
  renameTagAcrossItems,
  syncTagsOnTextbookRename,
} from '../shared/tagging.ts';
import {
  buildTriStateSystemInstruction,
  selectActiveTextbookQuestions,
  toCarriedQuestionMatches,
} from '../shared/learnerLogic.ts';
import type { PreAnswerDecisionPlan, QuestionItem, StateItem, Textbook } from '../shared/types.ts';

function makeTextbook(overrides: Partial<Textbook> = {}): Textbook {
  return {
    id: 'tb_8',
    title: 'فصل ۸: زیرسیستم‌های ارتباطی',
    subject_path: 'electronics/mobile-repair/rf',
    domain_tags: ['mobile-repair', 'rf-network', 'ch-8'],
    content: 'RF transceiver and modem basics.',
    archived: false,
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeQuestion(overrides: Partial<QuestionItem> = {}): QuestionItem {
  return {
    id: 1,
    prompt: 'مودم و RF Transceiver چه تفاوتی دارند؟',
    answer: 'مودم بخش دیجیتال است و ترنسیور رابط RF است.',
    subject_paths: ['electronics/mobile-repair/rf'],
    tags: ['mobile-repair', 'rf-network', 'ch-8'],
    textbook_ref: {
      textbook_id: 'tb_8',
      textbook_title: 'فصل ۸: زیرسیستم‌های ارتباطی',
    },
    source: 'chat_extracted',
    ease_factor: 2.5,
    interval_days: 0,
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

function makePlan(): PreAnswerDecisionPlan {
  return {
    retrieval_mode: { value: 'strict', confidence: 0.9, probabilities: {} },
    retrieval_capacity: { value: 300, confidence: 0.9, probabilities: {} },
    thinking_level: { value: 'medium', confidence: 0.9, probabilities: {} },
    response_style: { value: 'balanced', confidence: 0.9, probabilities: {} },
    response_stance: { value: 'direct_answer', confidence: 0.9, probabilities: {} },
    advisory_rigor: { value: 'objective_mentor', confidence: 0.9, probabilities: {} },
    full_profile_score: 0.1,
    full_profile_triggered: false,
    textbook_bridge_score: 0.4,
    web_search_score: 0.1,
    web_search_triggered: false,
    persian_sources_score: 0.1,
    web_search_language: 'en',
    steering_preset_applied: 'auto',
    decision_latency_ms: 120,
  };
}

test('deriveTextbookTag handles Persian digits, colons, English chapters, and plain titles', () => {
  assert.equal(deriveTextbookTag('فصل ۸: زیرسیستم‌های ارتباطی'), 'ch-8');
  assert.equal(deriveTextbookTag('کتاب:فصل ۸'), 'ch-8');
  assert.equal(deriveTextbookTag('Chapter 8: RF'), 'ch-8');
  assert.equal(deriveTextbookTag('Ch. 03 - Charging'), 'ch-3');
  assert.equal(deriveTextbookTag('Power Rails Overview'), 'power-rails-overview');
});

test('reconcileQuestionTagsWithTextbooks collapses duplicate chapter aliases and syncs exact textbook title tag', () => {
  const tb = makeTextbook({ id: 'tb_8', title: 'فصل ۹: صوت' });
  const staleQ = makeQuestion({
    id: 54,
    tags: ['mobile-repair', 'chapter-8', 'rf-network', 'ch-8'],
    textbook_ref: {
      textbook_id: 'tb_8',
      textbook_title: 'فصل ۸: زیرسیستم‌های ارتباطی',
    },
  });
  const unlinkedDupQ = makeQuestion({
    id: 55,
    tags: ['mobile-repair', 'chapter-8', 'rf-network', 'ch-8'],
    textbook_ref: undefined,
  });

  const { questions, changed } = reconcileQuestionTagsWithTextbooks([staleQ, unlinkedDupQ], [tb]);
  assert.equal(changed, true);
  assert.deepEqual(questions[0].tags, ['mobile-repair', 'rf-network', 'فصل ۹: صوت']);
  assert.equal(questions[0].textbook_ref?.textbook_title, 'فصل ۹: صوت');
  assert.deepEqual(questions[1].tags, ['mobile-repair', 'ch-8', 'rf-network']);

  // Idempotent on second run
  const second = reconcileQuestionTagsWithTextbooks(questions, [tb]);
  assert.equal(second.changed, false);
  assert.equal(second.questions, questions);
});

test('reconcileQuestionTagsWithTextbooks auto-binds unlinked ch-8 questions only when one non-archived ch-8 textbook exists', () => {
  const fullTitle = 'فصل ۸: زیرسیستم‌های ارتباطی و جانبی (تصویر، شبکه، صدا، دوربین و حسگرها)';
  const ch8Tb = makeTextbook({ id: 'tb_real_8', title: fullTitle, archived: false });
  const archivedCh8Tb = makeTextbook({ id: 'tb_arch_8', title: 'Chapter 8 Old', archived: true });
  const dupCh8Tb = makeTextbook({ id: 'tb_dup_8', title: 'Chapter 8 Copy', archived: false });

  const unlinkedCh8 = makeQuestion({
    id: 7,
    tags: ['chapter-8', 'oled', 'display-pmic'],
    textbook_ref: undefined,
  });
  const unlinkedOther = makeQuestion({
    id: 27,
    tags: ['mobile-repair', 'rf-architecture'],
    textbook_ref: undefined,
  });

  // Unique non-archived match binds automatically, ignores archived duplicate, and replaces ch-8 with exact full title
  const bound = reconcileQuestionTagsWithTextbooks([unlinkedCh8, unlinkedOther], [ch8Tb, archivedCh8Tb]);
  assert.equal(bound.changed, true);
  assert.deepEqual(bound.questions[0].textbook_ref, {
    textbook_id: 'tb_real_8',
    textbook_title: fullTitle,
  });
  assert.deepEqual(bound.questions[0].tags, ['oled', 'display-pmic', fullTitle]);
  assert.equal(bound.questions[1].textbook_ref, undefined);
  assert.deepEqual(bound.questions[1].tags, ['mobile-repair', 'rf-architecture']);

  // Once bound, renaming the textbook updates tag + title seamlessly to exact new title
  const renamed = syncTagsOnTextbookRename(
    bound.questions,
    'tb_real_8',
    fullTitle,
    'فصل ۹: صوت',
    '2026-12-23T01:20:00.000Z',
    { ensureNewTag: true },
  );
  assert.equal(renamed.changed, true);
  assert.equal(renamed.items[0].textbook_ref?.textbook_title, 'فصل ۹: صوت');
  assert.deepEqual(renamed.items[0].tags, ['oled', 'display-pmic', 'فصل ۹: صوت']);

  // Ambiguous case: two non-archived ch-8 textbooks -> do NOT guess
  const ambiguous = reconcileQuestionTagsWithTextbooks([unlinkedCh8], [ch8Tb, dupCh8Tb]);
  assert.equal(ambiguous.questions[0].textbook_ref, undefined);
  assert.deepEqual(ambiguous.questions[0].tags, ['ch-8', 'oled', 'display-pmic']);
});

test('syncTagsOnTextbookRename updates linked questions and state items without churning untouched items', () => {
  const now = '2026-12-23T01:00:00.000Z';
  const linkedQ = makeQuestion({
    id: 1,
    tags: ['mobile-repair', 'chapter-8', 'rf-network', 'ch-8'],
    updated_at: '2026-12-20T00:00:00.000Z',
  });
  const otherQ = makeQuestion({
    id: 2,
    tags: ['power', 'ch-3'],
    textbook_ref: { textbook_id: 'tb_3', textbook_title: 'Chapter 3: Power' },
    updated_at: '2026-12-20T00:00:00.000Z',
  });

  const qRes = syncTagsOnTextbookRename(
    [linkedQ, otherQ],
    'tb_8',
    'فصل ۸: زیرسیستم‌های ارتباطی',
    'فصل ۹: صوت',
    now,
    { ensureNewTag: true },
  );
  assert.equal(qRes.changed, true);
  assert.deepEqual(qRes.items[0].tags, ['mobile-repair', 'rf-network', 'فصل ۹: صوت']);
  assert.equal(qRes.items[0].textbook_ref?.textbook_title, 'فصل ۹: صوت');
  assert.equal(qRes.items[0].updated_at, now);
  // Untouched item preserves exact reference and timestamp
  assert.equal(qRes.items[1], otherQ);
  assert.equal(qRes.items[1].updated_at, '2026-12-20T00:00:00.000Z');

  // State items with ensureNewTag: false keep tag absence if they didn't have the old tag
  const stateWithoutOldTag: StateItem = {
    id: 10,
    text: 'I need more practice with RX path.',
    scope: 'cognitive',
    stance: 'gap',
    source_type: 'textbook_reaction',
    subject_paths: ['electronics/mobile-repair/rf'],
    tags: ['rf-network'],
    textbook_ref: { textbook_id: 'tb_8', textbook_title: 'فصل ۸: زیرسیستم‌های ارتباطی' },
    updated_at: '2026-12-20T00:00:00.000Z',
  };
  const stateWithOldTag: StateItem = {
    ...stateWithoutOldTag,
    id: 11,
    tags: ['rf-network', 'chapter-8'],
  };

  const sRes = syncTagsOnTextbookRename(
    [stateWithoutOldTag, stateWithOldTag],
    'tb_8',
    'فصل ۸: زیرسیستم‌های ارتباطی',
    'فصل ۹: صوت',
    now,
    { ensureNewTag: false },
  );
  assert.equal(sRes.changed, true);
  assert.deepEqual(sRes.items[0].tags, ['rf-network']);
  assert.equal(sRes.items[0].textbook_ref?.textbook_title, 'فصل ۹: صوت');
  assert.deepEqual(sRes.items[1].tags, ['rf-network', 'فصل ۹: صوت']);
  assert.equal(sRes.items[1].textbook_ref?.textbook_title, 'فصل ۹: صوت');
});

test('selectActiveTextbookQuestions carries 2005+ questions with no cap, excludes other textbooks, and handles legacy fallback', () => {
  const activeTb = makeTextbook({ id: 'tb_8', title: 'فصل ۸: زیرسیستم‌های ارتباطی' });
  const batch: QuestionItem[] = [];
  for (let i = 2005; i >= 1; i -= 1) {
    batch.push(
      makeQuestion({
        id: i,
        prompt: `Question ${i}?`,
        answer: `Answer ${i}.`,
      }),
    );
  }
  // Explicitly linked to another textbook even if it happens to share tag #ch-8
  const otherTbQuestion = makeQuestion({
    id: 3000,
    tags: ['ch-8'],
    textbook_ref: { textbook_id: 'tb_other', textbook_title: 'Another Book Ch 8' },
  });
  // Legacy question without textbook_ref matched by canonical tag
  const legacyByTag = makeQuestion({
    id: 3001,
    tags: ['chapter-8', 'rf-network'],
    textbook_ref: undefined,
  });
  // Legacy question without textbook_id matched by exact title
  const legacyByTitle = makeQuestion({
    id: 3002,
    tags: ['rf-network'],
    textbook_ref: { textbook_id: '', textbook_title: 'فصل ۸: زیرسیستم‌های ارتباطی' },
  });

  const all = [...batch, otherTbQuestion, legacyByTag, legacyByTitle];
  const carried = selectActiveTextbookQuestions(all, activeTb);

  assert.equal(carried.length, 2007);
  assert.equal(carried[0].id, 1);
  assert.equal(carried[2004].id, 2005);
  assert.equal(carried[2005].id, 3001);
  assert.equal(carried[2006].id, 3002);
  assert.equal(carried.some((q) => q.id === 3000), false);
  assert.deepEqual(selectActiveTextbookQuestions(all, null), []);

  const traceMatches = toCarriedQuestionMatches([carried[0]], activeTb);
  assert.equal(traceMatches[0].decision_score, 1);
  assert.ok(traceMatches[0].bridge_reason.startsWith('Active textbook'));
});

test('buildTriStateSystemInstruction embeds verbatim Q, A, Hint, and tags for carried questions and explicit 0-question block', () => {
  const tb = makeTextbook();
  const promptWithQuestions = buildTriStateSystemInstruction({
    activeModelLabel: 'GPT-6.2 Sol',
    activeTextbook: tb,
    retrievedState: [],
    matchingQuestions: [
      {
        id: 54,
        prompt: 'مودم و RF Transceiver چه تفاوتی دارند؟',
        answer: 'مودم دیجیتال است و ترنسیور رابط RF است.',
        hint: 'تفاوت دیجیتال و آنالوگ',
        tags: ['mobile-repair', 'rf-network', 'ch-8'],
        lapses: 0,
        repetitions: 1,
        due: true,
      },
    ],
    plan: makePlan(),
    operatingRules: '',
    targetLanguage: 'Persian',
  });

  assert.ok(promptWithQuestions.includes('COMPLETE ACTIVE TEXTBOOK BANK (1 QUESTIONS, UNFILTERED, ALWAYS CARRIED)'));
  assert.ok(promptWithQuestions.includes('Q: مودم و RF Transceiver چه تفاوتی دارند؟'));
  assert.ok(promptWithQuestions.includes('A: مودم دیجیتال است و ترنسیور رابط RF است.'));
  assert.ok(promptWithQuestions.includes('Hint: تفاوت دیجیتال و آنالوگ'));
  assert.ok(promptWithQuestions.includes('tags:mobile-repair, rf-network, ch-8'));

  const promptEmpty = buildTriStateSystemInstruction({
    activeModelLabel: 'GPT-6.2 Sol',
    activeTextbook: tb,
    retrievedState: [],
    matchingQuestions: [],
    plan: makePlan(),
    operatingRules: '',
    targetLanguage: 'Persian',
  });

  assert.ok(promptEmpty.includes('COMPLETE ACTIVE TEXTBOOK BANK (0 QUESTIONS)'));
  assert.ok(promptEmpty.includes('0 saved questions'));
});

test('reconcileStateTagsWithTextbooks syncs exact title, keeps conceptual/personal tags, auto-binds safely, and preserves final title after textbook deletion', () => {
  const fullTitle = 'فصل ۸: زیرسیستم‌های ارتباطی و جانبی (تصویر، شبکه، صدا، دوربین و حسگرها)';
  const tb = makeTextbook({ id: 'tb_8', title: fullTitle });

  const linkedCognitive: StateItem = {
    id: 1,
    text: 'I still mix up RX and TX paths.',
    scope: 'cognitive',
    stance: 'gap',
    source_type: 'textbook_reaction',
    subject_paths: ['electronics/mobile-repair/rf'],
    tags: ['backlight', 'lcd', 'rf', 'chapter-8', 'ch-8'],
    textbook_ref: { textbook_id: 'tb_8', textbook_title: 'فصل ۸: قدیمی' },
    updated_at: '2026-12-20T00:00:00.000Z',
  };

  const unlinkedCognitive: StateItem = {
    id: 2,
    text: 'Need to re-check OLED PMIC rails.',
    scope: 'cognitive',
    stance: 'partial',
    source_type: 'chat_inferred',
    subject_paths: ['electronics/display'],
    tags: ['oled', 'ch-8'],
    updated_at: '2026-12-20T00:00:00.000Z',
  };

  const unlinkedPersonal: StateItem = {
    id: 3,
    text: 'I prefer short Persian explanations while studying ch-8.',
    scope: 'personal',
    stance: 'like',
    source_type: 'manual',
    subject_paths: ['preferences'],
    tags: ['personal', 'ch-8'],
    updated_at: '2026-12-20T00:00:00.000Z',
  };

  const linkedPersonal: StateItem = {
    id: 4,
    text: 'My personal note on this notebook.',
    scope: 'personal',
    stance: 'fact',
    source_type: 'manual',
    subject_paths: ['personal/study'],
    tags: ['personal', 'ch-8'],
    textbook_ref: { textbook_id: 'tb_8', textbook_title: 'فصل ۸: قدیمی' },
    updated_at: '2026-12-20T00:00:00.000Z',
  };

  const reconciled = reconcileStateTagsWithTextbooks(
    [linkedCognitive, unlinkedCognitive, unlinkedPersonal, linkedPersonal],
    [tb],
  );
  assert.equal(reconciled.changed, true);

  // Linked cognitive item swaps stale title & aliases for exact full title while keeping conceptual tags
  assert.equal(reconciled.items[0].textbook_ref?.textbook_title, fullTitle);
  assert.deepEqual(reconciled.items[0].tags, ['backlight', 'lcd', 'rf', fullTitle]);

  // Unlinked non-personal item auto-binds to the unique non-archived textbook
  assert.equal(reconciled.items[1].textbook_ref?.textbook_id, 'tb_8');
  assert.equal(reconciled.items[1].textbook_ref?.textbook_title, fullTitle);
  assert.deepEqual(reconciled.items[1].tags, ['oled', fullTitle]);

  // Unlinked personal note is NOT auto-bound by chapter alias, keeps personal tag intact
  assert.equal(reconciled.items[2].textbook_ref, undefined);
  assert.deepEqual(reconciled.items[2].tags, ['personal', 'ch-8']);

  // Linked personal note preserves 'personal' conceptual tag AND gets exact full title tag
  assert.equal(reconciled.items[3].textbook_ref?.textbook_title, fullTitle);
  assert.deepEqual(reconciled.items[3].tags, ['personal', fullTitle]);

  // After renaming tb_8 -> newTitle, linked items adopt newTitle
  const renamedTitle = 'فصل ۸: ارتباطات نهایی';
  const renamed = syncTagsOnTextbookRename(
    reconciled.items,
    'tb_8',
    fullTitle,
    renamedTitle,
    '2026-12-23T01:30:00.000Z',
    { ensureNewTag: true },
  );
  assert.equal(renamed.changed, true);
  assert.deepEqual(renamed.items[0].tags, ['backlight', 'lcd', 'rf', renamedTitle]);
  assert.deepEqual(renamed.items[3].tags, ['personal', renamedTitle]);

  // After DELETING the textbook (empty textbooks array), items remain and preserve the FINAL exact title
  const afterDelete = reconcileStateTagsWithTextbooks(
    [
      { ...renamed.items[0], tags: ['backlight', 'lcd', 'rf', 'ch-8', renamedTitle] },
      renamed.items[3],
    ],
    [],
  );
  assert.equal(afterDelete.items.length, 2);
  assert.equal(afterDelete.items[0].textbook_ref?.textbook_title, renamedTitle);
  assert.deepEqual(afterDelete.items[0].tags, ['backlight', 'lcd', 'rf', renamedTitle]);
  assert.equal(afterDelete.items[1].textbook_ref?.textbook_title, renamedTitle);
  assert.deepEqual(afterDelete.items[1].tags, ['personal', renamedTitle]);

  // Conceptual tag rename/merge never mangles exact Persian textbook-title tags
  const afterRenameConcept = renameTagAcrossItems(afterDelete.items, 'rf', 'rf-network', []);
  assert.deepEqual(afterRenameConcept[0].tags, ['backlight', 'lcd', 'rf-network', renamedTitle]);
  const afterMergeConcept = mergeTagsAcrossItems(afterRenameConcept, ['lcd', 'backlight'], 'display', []);
  assert.deepEqual(afterMergeConcept[0].tags, ['display', 'rf-network', renamedTitle]);
});

