import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_AUTO_TAGS_PER_ITEM,
  appendTextbookTag,
  buildExistingTagVocabulary,
  normalizeSingleTag,
  normalizeTagList,
} from '../shared/tagging.ts';
import {
  buildReinterpretationPrompt,
  buildStateDecisionQuestionBatches,
} from '../shared/learnerLogic.ts';
import type { StateItem } from '../shared/types.ts';

function makeStateItem(overrides: Partial<StateItem> & { id: number; text: string }): StateItem {
  return {
    scope: 'cognitive',
    stance: 'partial',
    source_type: 'textbook_reaction',
    subject_paths: ['electronics/cellular-rf'],
    tags: [],
    updated_at: '2026-12-22T12:00:00.000Z',
    ...overrides,
  };
}

test('normalizeSingleTag canonicalizes chapter/lesson synonyms and hardware aliases', () => {
  assert.equal(normalizeSingleTag('chapter-8'), 'ch-8');
  assert.equal(normalizeSingleTag('chap-8'), 'ch-8');
  assert.equal(normalizeSingleTag('ch8'), 'ch-8');
  assert.equal(normalizeSingleTag('ch-08'), 'ch-8');
  assert.equal(normalizeSingleTag('فصل-۸'), 'ch-8');
  assert.equal(normalizeSingleTag('درس 3'), 'ch-3');
  assert.equal(normalizeSingleTag('bbpmic'), 'bb-pmic');
});

test('appendTextbookTag deduplicates chapter synonyms and caps tags to MAX_AUTO_TAGS_PER_ITEM', () => {
  const tags = appendTextbookTag(
    ['rf-architecture', 'chapter-8', 'fem', 'apt-vpa', 'golden-table', 'bbpmic'],
    'فصل ۸: زیرسیستم‌های ارتباطی',
    { forbidPersonalTag: true, maxTags: MAX_AUTO_TAGS_PER_ITEM },
  );

  assert.equal(tags.length, MAX_AUTO_TAGS_PER_ITEM);
  assert.deepEqual(tags, ['rf-architecture', 'fem', 'apt-vpa', 'ch-8']);

  const capped = normalizeTagList(['a1', 'a2', 'a3', 'a4', 'a5'], { maxTags: 3 });
  assert.deepEqual(capped, ['a1', 'a2', 'a3']);
});

test('buildExistingTagVocabulary ranks reused canonical tags and excludes personal', () => {
  const items = [
    makeStateItem({ id: 1, text: 'a', tags: ['rf-architecture', 'chapter-8', 'fem'] }),
    makeStateItem({ id: 2, text: 'b', tags: ['rf-architecture', 'ch-8', 'personal'] }),
    makeStateItem({ id: 3, text: 'c', tags: ['bbpmic', 'ch-8'] }),
  ];

  const vocab = buildExistingTagVocabulary(items, 10);
  assert.equal(vocab[0], 'ch-8');
  assert.equal(vocab[1], 'rf-architecture');
  assert.ok(vocab.includes('bb-pmic'));
  assert.ok(!vocab.includes('personal'));
});

test('buildStateDecisionQuestionBatches includes [scope | stance] without injecting tags', () => {
  const items = [
    makeStateItem({
      id: 42,
      text: 'User still conflates APT/VPA with the RF amplifier stage.',
      scope: 'cognitive',
      stance: 'partial',
      tags: ['apt-vpa', 'ch-8', 'noise-tag'],
    }),
  ];

  const batches = buildStateDecisionQuestionBatches(items, null);
  assert.equal(batches.length, 1);
  const instructions = batches[0].st_42.instructions;
  assert.ok(instructions.includes('[cognitive | partial]'), instructions);
  assert.ok(instructions.includes('APT/VPA'), instructions);
  assert.ok(!instructions.includes('noise-tag'), instructions);
});

test('buildReinterpretationPrompt injects canonical tag vocabulary and enforces atomic progress-free boundary', () => {
  const prompt = buildReinterpretationPrompt({
    existingSnapshot: '#1 [scope:cognitive | stance:gap]: User confuses BBPMIC and Modem.',
    existingTagVocabulary: ['ch-8', 'rf-architecture', 'bb-pmic'],
    activeChat: [
      { id: 'm1', role: 'user', text: 'الان فرق BBPMIC و Modem را فهمیدم', timestamp: '2026-12-22T12:00:00.000Z' },
    ],
    activeTextbook: null,
  });

  assert.ok(prompt.includes('EXISTING CANONICAL TAGS (REUSE these whenever they fit'), prompt);
  assert.ok(prompt.includes('ch-8, rf-architecture, bb-pmic'), prompt);
  assert.ok(prompt.includes('One concept, one stance per note (ATOMIC)'), prompt);
  assert.ok(prompt.includes('Do NOT put session progress'), prompt);
});
