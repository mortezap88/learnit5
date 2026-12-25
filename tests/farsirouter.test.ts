import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonFromModelText } from '../server/farsirouter.ts';

test('parseJsonFromModelText parses plain JSON objects and arrays', () => {
  assert.deepEqual(parseJsonFromModelText('{"ok":true,"count":2}'), { ok: true, count: 2 });
  assert.deepEqual(parseJsonFromModelText('[{"prompt":"Q","answer":"A"}]'), [
    { prompt: 'Q', answer: 'A' },
  ]);
});

test('parseJsonFromModelText strips markdown json code fences', () => {
  const fenced = '```json\n{\n  "summary": "Updated note",\n  "ops": []\n}\n```';
  assert.deepEqual(parseJsonFromModelText(fenced), { summary: 'Updated note', ops: [] });
});

test('parseJsonFromModelText extracts JSON object wrapped in prose', () => {
  const wrapped = 'Here is the JSON result:\n{"chat_summary":"- **Key**: Point","operations":[],"proposed_questions":[]}\nDone.';
  assert.deepEqual(parseJsonFromModelText(wrapped), {
    chat_summary: '- **Key**: Point',
    operations: [],
    proposed_questions: [],
  });
});

test('parseJsonFromModelText throws on invalid non-JSON text', () => {
  assert.throws(() => parseJsonFromModelText('Not JSON at all'), /valid JSON/);
});

test('model normalization supports GPT-6 Luna, GPT-6.2 Sol, and DeepSeek V4.1 Flash 1214 and migrates legacy ids', async () => {
  const { normalizeChatModelId, getModelDisplayLabel } = await import('../shared/learnerLogic.ts');
  const { CHAT_MODEL_OPTIONS } = await import('../shared/types.ts');

  assert.deepEqual(
    CHAT_MODEL_OPTIONS.map((o) => o.id),
    ['gpt-6-luna', 'gpt-6.2-sol', 'deepseek-v4.1-flash-1214']
  );
  assert.equal(normalizeChatModelId('gpt-6-luna'), 'gpt-6-luna');
  assert.equal(normalizeChatModelId('gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(normalizeChatModelId('deepseek-v4.1-flash-1214'), 'deepseek-v4.1-flash-1214');
  assert.equal(normalizeChatModelId('muse-ember-1.1'), 'gpt-6.2-sol');
  assert.equal(getModelDisplayLabel('gpt-6-luna'), 'GPT-6 Luna');
  assert.equal(getModelDisplayLabel('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(getModelDisplayLabel('deepseek-v4.1-flash-1214'), 'DeepSeek V4.1 Flash 1214');
});
