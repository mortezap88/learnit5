import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditScopeContamination,
  auditTagHealth,
  buildTagHierarchyTree,
  computePathProximity,
  evaluateTextbookBridge,
  mergeTagsAcrossItems,
  normalizeSubjectPath,
  normalizeTagList,
  renameTagAcrossItems,
  extractTextbookSections,
} from './tagging.ts';
import {
  detectReplyLanguage,
  rankAndFilterStateItems,
  validateReinterpretationOperations,
} from './learnerLogic.ts';
import type { StateItem, Textbook } from './types.ts';

test('normalizes aliases and strips banned noise tags and illegal personal tag', () => {
  const tags = normalizeTagList(['mobo', 'Farsi', 'iphone18pm', 'misc', 'general', 'personal', 'PMIC'], {
    forbidPersonalTag: true,
  });
  assert.deepEqual(tags, ['motherboard', 'persian', 'iphone-18-pro-max', 'power-management-ic']);
});

test('computes strong sibling path proximity between iPhone 18 PM and iPhone 17 PM', () => {
  const exact = computePathProximity(
    'electronics/iphone/18-pro-max/motherboard',
    'electronics/iphone/18-pro-max/motherboard',
  );
  const sibling = computePathProximity(
    'electronics/iphone/18-pro-max/power-rail',
    'electronics/iphone/17-pro-max/power-rail',
  );
  const unrelated = computePathProximity(
    'business/repair-shop/pricing',
    'electronics/iphone/17-pro-max/power-rail',
  );

  assert.equal(exact, 1.0);
  assert.ok(sibling >= 0.78 && sibling < 1.0, `expected sibling bridge >= 0.78, got ${sibling}`);
  assert.equal(unrelated, 0);
});

test('blocks pure textbook facts and personal-tag contamination in My State', () => {
  const pureFact = auditScopeContamination({
    text: 'The PMIC outputs PP_VDD_MAIN at 4.2V nominal.',
    scope: 'personal',
    source_type: 'textbook_reaction',
    tags: ['personal', 'pmic'],
    is_pure_textbook_fact: true,
  });
  assert.equal(pureFact.ok, false);

  const misTaggedReaction = auditScopeContamination({
    text: 'User struggled to trace PP_VDD_MAIN ripple on the 18 Pro Max board.',
    scope: 'personal',
    source_type: 'textbook_reaction',
    tags: ['personal', 'power-rail'],
  });
  assert.equal(misTaggedReaction.ok, false);
  assert.equal(misTaggedReaction.suggestedScope, 'cognitive');

  const cleanPersonal = auditScopeContamination({
    text: 'User prefers concise explanations and dislikes vague academic fluff.',
    scope: 'personal',
    source_type: 'manual',
    tags: ['concise', 'pragmatism'],
  });
  assert.equal(cleanPersonal.ok, true);
});

test('validateReinterpretationOperations drops pure textbook facts and auto-remediates illegal personal scope', () => {
  const activeTb: Textbook = {
    id: 'tb_18pm',
    title: 'iPhone 18 Pro Max Motherboard',
    subject_path: 'electronics/iphone/18-pro-max/motherboard',
    domain_tags: ['motherboard', 'power-management-ic'],
    content: '# Power Rails\nPP_VDD_MAIN specs.',
    archived: false,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };

  const { valid, rejected } = validateReinterpretationOperations(
    [
      {
        op: 'add',
        text: 'PP_VDD_MAIN supplies primary voltage across all downstream buck converters.',
        scope: 'personal',
        stance: 'fact',
        source_type: 'textbook_reaction',
        tags: ['personal', 'vdd-main'],
        is_pure_textbook_fact: true,
      },
      {
        op: 'add',
        text: 'User did not understand how PMIC sequencing triggers after button press on 18 PM.',
        scope: 'personal',
        stance: 'gap',
        source_type: 'textbook_reaction',
        subject_paths: ['electronics/iphone/18-pro-max/power-rail'],
        tags: ['personal', 'pmic', 'misc'],
        section_hint: 'Power Rails',
      },
    ],
    [],
    activeTb,
  );

  assert.equal(rejected.length, 1);
  assert.equal(valid.length, 1);
  assert.equal(valid[0].scope, 'cognitive');
  assert.ok(!valid[0].tags?.includes('personal'));
  assert.ok(!valid[0].tags?.includes('misc'));
  assert.ok(valid[0].tags?.includes('power-management-ic'));
  assert.equal(valid[0].textbook_ref?.textbook_id, 'tb_18pm');
});

test('ranks sibling iPhone 18 PM gap high when studying iPhone 17 PM textbook', () => {
  const items: StateItem[] = [
    {
      id: 1,
      text: 'User struggled with PMIC power-rail boot sequencing.',
      scope: 'cognitive',
      stance: 'gap',
      source_type: 'textbook_reaction',
      subject_paths: ['electronics/iphone/18-pro-max/power-rail'],
      tags: ['power-management-ic', 'vdd-main-rail'],
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 2,
      text: 'User dislikes waking up early without coffee.',
      scope: 'personal',
      stance: 'dislike',
      source_type: 'manual',
      subject_paths: ['lifestyle/routine'],
      tags: ['coffee', 'morning'],
      updated_at: '2026-12-01T00:00:00.000Z',
    },
  ];

  const tb17: Textbook = {
    id: 'tb_17pm',
    title: 'iPhone 17 Pro Max Motherboard',
    subject_path: 'electronics/iphone/17-pro-max/power-rail',
    domain_tags: ['power-management-ic'],
    content: '# Boot Sequencing\nMain rail check.',
    archived: false,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };

  const ranked = rankAndFilterStateItems(
    items,
    {
      st_1: { type: 'noul', noul: 0.56 },
      st_2: { type: 'noul', noul: 0.12 },
    },
    'strict',
    300,
    tb17,
    false,
  );

  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, 1);
  assert.ok(ranked[0].bridge_reason.includes('Sibling'));
});

test('tag tree, health audit, rename, and merge work deterministically', () => {
  const items: StateItem[] = [
    {
      id: 1,
      text: 'User knows BGA rework basics.',
      scope: 'cognitive',
      stance: 'strength',
      source_type: 'manual',
      subject_paths: ['electronics/iphone/18-pro-max/motherboard'],
      tags: ['mobo', 'bga-rework'],
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 2,
      text: 'User has a gap in charging IC diagnostics.',
      scope: 'cognitive',
      stance: 'gap',
      source_type: 'textbook_reaction',
      subject_paths: ['electronics/iphone/17-pro-max/charging'],
      tags: ['tristar', 'misc'],
      updated_at: '2026-12-01T00:00:00.000Z',
    },
  ];

  const tree = buildTagHierarchyTree(items);
  assert.equal(tree[0].segment, 'electronics');
  assert.equal(tree[0].count, 2);
  assert.equal(tree[0].gapCount, 1);
  assert.equal(tree[0].understoodCount, 1);

  const health = auditTagHealth(items);
  assert.ok(health.issues.some((i) => i.type === 'noise_tag'));
  assert.ok(health.issues.some((i) => i.type === 'alias_drift'));

  const renamed = renameTagAcrossItems(items, 'mobo', 'motherboard');
  assert.ok(renamed[0].tags.includes('motherboard'));

  const merged = mergeTagsAcrossItems(renamed, ['tristar', 'misc'], 'charging-ic');
  assert.deepEqual(merged[1].tags, ['charging-ic']);
});

test('extracts textbook sections and detects Persian/English reply language', () => {
  const sections = extractTextbookSections('# Intro\nHello world\n## Power Rail\nCheck PP_VDD_MAIN.');
  assert.equal(sections.length, 2);
  assert.equal(sections[1].heading, 'Power Rail');

  assert.equal(
    detectReplyLanguage([
      { id: '1', role: 'user', text: 'تفاوت تغذیه ۱۷ و ۱۸ چیه؟', timestamp: '2026-12-01T00:00:00.000Z' },
    ]),
    'Persian',
  );
  assert.equal(
    detectReplyLanguage([
      { id: '1', role: 'user', text: 'Explain the PMIC sequencing.', timestamp: '2026-12-01T00:00:00.000Z' },
    ]),
    'English',
  );
});

test('normalizeSubjectPath handles messy user inputs', () => {
  assert.equal(
    normalizeSubjectPath('Domain: Electronics / iPhone18PM / Mobo '),
    'electronics/iphone-18-pro-max/motherboard',
  );
});

test('evaluateTextbookBridge falls back gracefully when no textbook is active', () => {
  const res = evaluateTextbookBridge(
    { subject_paths: ['lifestyle/routine'], tags: ['coffee'], stance: 'like' },
    null,
    [],
  );
  assert.equal(res.proximity, 0);
  assert.ok(res.reason.includes('no active textbook'));
});
