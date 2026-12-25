import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAppSelfKnowledge } from '../shared/appSelfKnowledge.ts';
import { CHAT_MODEL_OPTIONS } from '../shared/types.ts';

test('buildAppSelfKnowledge dynamically reflects all registered models and live runtime state', () => {
  const text = buildAppSelfKnowledge({
    surface: 'chat',
    activeModelLabel: 'DeepSeek V4.1 Flash 1214',
    activeTextbookTitle: 'جلد ۱ — فصل ۲',
    totalStateCount: 42,
    retrievedStateCount: 12,
    openPlansCount: 5,
    overduePlansCount: 2,
    activeTextbookQuestionsCount: 7,
    hasCompactedSummary: true,
    steeringPreset: 'workshop_study',
    retrievalMode: 'strict',
    retrievalCapacity: 300,
    hasWebSearchResults: true,
  });

  // Dynamically includes every model from CHAT_MODEL_OPTIONS
  for (const model of CHAT_MODEL_OPTIONS) {
    assert.ok(text.includes(model.id), `missing model id ${model.id}`);
    assert.ok(text.includes(model.label), `missing model label ${model.label}`);
  }

  // Reflects live runtime stats
  assert.ok(text.includes('surface: chat'));
  assert.ok(text.includes('active model: DeepSeek V4.1 Flash 1214'));
  assert.ok(text.includes('active notebook: جلد ۱ — فصل ۲'));
  assert.ok(text.includes('My State: 12/42 loaded'));
  assert.ok(text.includes('Plans: 5 open (2 overdue)'));
  assert.ok(text.includes('Active notebook questions: 7'));
  assert.ok(text.includes('prior summary: yes'));
  assert.ok(text.includes('preset=workshop_study, mode=strict, cap=300'));
  assert.ok(text.includes('web search: Tavily results attached'));

  // Explains real subsystem mechanics concisely
  assert.ok(text.includes('mnemos_questions'));
  assert.ok(text.includes('mnemos_plans'));
  assert.ok(text.includes('Interpret Session'));
  assert.ok(text.includes('Google Cloud Firestore'));
  assert.ok(text.includes('Thoughts'));
});

test('buildAppSelfKnowledge adapts cleanly to non-chat surfaces with minimal context', () => {
  const text = buildAppSelfKnowledge({
    surface: 'question_review',
    activeModelLabel: 'GPT-6.2 Sol',
  });

  assert.ok(text.includes('surface: question_review'));
  assert.ok(text.includes('active notebook: none'));
  assert.ok(text.includes('Active-Recall Question Tutor'));
  assert.ok(!text.includes('My State: '));
});
