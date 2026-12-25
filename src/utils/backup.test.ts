import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBackupPayload, serializeBackupPayload } from './backup';
import type { LearnerStore } from '../../shared/types';

test('rejects AI Studio Cookie check HTML with actionable error', () => {
  const html = `<!doctype html>
<html lang="en">
  <head><title>Cookie check</title></head>
  <body><h1>Action required to load your app</h1></body>
</html>`;
  assert.throws(
    () => parseBackupPayload(html),
    /Cookie check.*HTML page.*not a JSON backup/i,
  );
});

test('rejects generic HTML and empty files clearly', () => {
  assert.throws(() => parseBackupPayload('   '), /empty/i);
  assert.throws(() => parseBackupPayload('<html><body>hi</body></html>'), /HTML/i);
});

test('rejects invalid JSON and missing required arrays', () => {
  assert.throws(() => parseBackupPayload('{not valid json'), /valid JSON/i);
  assert.throws(() => parseBackupPayload('{"hello":"world"}'), /state_items/i);
  assert.throws(() => parseBackupPayload('[]'), /JSON object/i);
});

test('accepts raw LearnerStore JSON, UTF-8 BOM, and { store } wrapper', () => {
  const store = {
    version: 2,
    state_items: [],
    textbooks: [],
    questions: [],
    sessions: [],
    chat_threads: [],
    active_thread_id: null,
    active_chat: [],
  } as unknown as LearnerStore;

  const serialized = serializeBackupPayload(store);
  assert.equal(parseBackupPayload(serialized).version, 2);
  assert.equal(parseBackupPayload(`\uFEFF${serialized}`).version, 2);
  assert.equal(parseBackupPayload(JSON.stringify({ store })).version, 2);
});
