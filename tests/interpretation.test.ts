import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  INTERPRET_IDLE_MS,
  applyThreadCompaction,
  buildChatRenderEntries,
  buildDecisionInput,
  buildReinterpretationPrompt,
  buildTriStateSystemInstruction,
  getThreadLastActivityMs,
  getUninterpretedMessages,
  isThreadDueForAutoInterpret,
  validateReinterpretationOperations,
} from '../shared/learnerLogic.ts';
import type {
  ChatMessage,
  ChatThread,
  InterpretationMarker,
  PreAnswerDecisionPlan,
  Textbook,
} from '../shared/types.ts';

const mkMsg = (id: string, role: 'user' | 'assistant', timestamp: string, text = 'hello'): ChatMessage => ({
  id,
  role,
  text,
  timestamp,
});

const mkThread = (overrides: Partial<ChatThread>): ChatThread => ({
  id: 'chat_1',
  title: 'Test chat',
  messages: [],
  created_at: '2026-12-20T10:00:00.000Z',
  updated_at: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

describe('per-chat non-destructive interpretation helpers', () => {
  it('returns only messages strictly after interpreted_through_message_id', () => {
    const m1 = mkMsg('m1', 'user', '2026-12-20T10:00:00.000Z');
    const m2 = mkMsg('m2', 'assistant', '2026-12-20T10:01:00.000Z');
    const m3 = mkMsg('m3', 'user', '2026-12-20T10:40:00.000Z');
    const thread = mkThread({ messages: [m1, m2, m3] });

    assert.deepEqual(
      getUninterpretedMessages(thread).map((m) => m.id),
      ['m1', 'm2', 'm3'],
    );
    assert.deepEqual(
      getUninterpretedMessages({ ...thread, interpreted_through_message_id: 'm2' }).map((m) => m.id),
      ['m3'],
    );
    assert.deepEqual(
      getUninterpretedMessages({ ...thread, interpreted_through_message_id: 'm3' }),
      [],
    );
  });

  it('evaluates 30-minute inactivity per thread independently', () => {
    const baseMs = Date.parse('2026-12-20T10:00:00.000Z');
    const threadA = mkThread({
      id: 'chat_a',
      messages: [mkMsg('a1', 'user', new Date(baseMs).toISOString())],
      last_activity_at: new Date(baseMs).toISOString(),
    });
    const threadB = mkThread({
      id: 'chat_b',
      messages: [mkMsg('b1', 'user', new Date(baseMs + 25 * 60_000).toISOString())],
      last_activity_at: new Date(baseMs + 25 * 60_000).toISOString(),
    });

    const checkAt = baseMs + INTERPRET_IDLE_MS + 1000;
    assert.equal(isThreadDueForAutoInterpret(threadA, checkAt), true);
    assert.equal(isThreadDueForAutoInterpret(threadB, checkAt), false);

    // Already interpreted thread should never re-trigger until a new message arrives
    const alreadyInterpreted = { ...threadA, interpreted_through_message_id: 'a1' };
    assert.equal(isThreadDueForAutoInterpret(alreadyInterpreted, checkAt), false);
  });

  it('uses last_activity_at and last message timestamp, ignoring stale updated_at', () => {
    const thread = mkThread({
      messages: [mkMsg('m1', 'assistant', '2026-12-20T10:00:00.000Z')],
      last_activity_at: '2026-12-20T10:05:00.000Z',
      updated_at: '2026-12-20T11:30:00.000Z',
    });
    assert.equal(getThreadLastActivityMs(thread), Date.parse('2026-12-20T10:05:00.000Z'));
  });

  it('interleaves inline interpretation markers accurately even when user messages are hidden', () => {
    const m1 = mkMsg('m1', 'user', '2026-12-20T10:00:00.000Z', 'first question');
    const m2 = mkMsg('m2', 'assistant', '2026-12-20T10:01:00.000Z', 'first answer');
    const m3 = mkMsg('m3', 'user', '2026-12-20T11:00:00.000Z', 'second question');
    const m4 = mkMsg('m4', 'assistant', '2026-12-20T11:01:00.000Z', 'second answer');
    const markers: InterpretationMarker[] = [
      {
        id: 'im_1',
        after_message_id: 'm1',
        session_id: 1,
        timestamp: '2026-12-20T10:31:00.000Z',
        added_count: 1,
        updated_count: 0,
      },
      {
        id: 'im_2',
        after_message_id: 'm4',
        session_id: 2,
        timestamp: '2026-12-20T11:31:00.000Z',
        added_count: 0,
        updated_count: 1,
      },
    ];

    const hiddenEntries = buildChatRenderEntries([m1, m2, m3, m4], markers, true);
    assert.deepEqual(
      hiddenEntries.map((e) => (e.kind === 'message' ? e.msg.id : e.marker.id)),
      ['im_1', 'm2', 'm4', 'im_2'],
    );
  });

  it('preserves personal scope even when a textbook is attached while protecting against textbook contamination', () => {
    const textbook: Textbook = {
      id: 'tb_1',
      title: 'iPhone Power Rail',
      subject_path: 'electronics/iphone/power-rail',
      domain_tags: ['power-rail'],
      content: 'PP_VDD_MAIN info',
      archived: false,
      created_at: '2026-12-20T10:00:00.000Z',
      updated_at: '2026-12-20T10:00:00.000Z',
    };

    const { valid, rejected } = validateReinterpretationOperations(
      [
        {
          op: 'add',
          text: 'User values deep focus and separating work stress from rest time.',
          scope: 'personal',
          stance: 'belief',
          subject_paths: ['mindset/balance'],
          tags: ['focus', 'rest'],
        },
        {
          op: 'add',
          text: 'User struggled to trace PP_VDD_MAIN short paths with thermal imaging.',
          scope: 'personal',
          stance: 'gap',
          source_type: 'textbook_reaction',
          tags: ['personal', 'vdd-main'],
        },
        {
          op: 'add',
          text: 'PP_VDD_MAIN nominal voltage is 3.8V to 4.2V.',
          scope: 'domain',
          stance: 'fact',
          is_pure_textbook_fact: true,
        },
      ],
      [],
      textbook,
    );

    assert.equal(valid.length, 2);
    assert.equal(valid[0].scope, 'personal');
    assert.equal(valid[0].source_type, 'reinterpreted');
    assert.equal(valid[1].scope, 'cognitive');
    assert.equal(valid[1].tags?.includes('personal') ?? false, false);
    assert.equal(rejected.length, 1);
  });
});

describe('per-chat adaptive rolling compaction', () => {
  const samplePlan: PreAnswerDecisionPlan = {
    retrieval_mode: { value: 'strict', confidence: 0.9, probabilities: { strict: 0.9 } },
    retrieval_capacity: { value: 300, confidence: 0.8, probabilities: { c300: 0.8 } },
    thinking_level: { value: 'medium', confidence: 0.8, probabilities: { medium: 0.8 } },
    response_style: { value: 'balanced', confidence: 0.8, probabilities: { balanced: 0.8 } },
    response_stance: { value: 'direct_answer', confidence: 0.8, probabilities: { direct_answer: 0.8 } },
    advisory_rigor: { value: 'objective_mentor', confidence: 0.8, probabilities: { objective_mentor: 0.8 } },
    full_profile_score: 0.1,
    full_profile_triggered: false,
    textbook_bridge_score: 0.2,
    web_search_score: 0.1,
    web_search_triggered: false,
    persian_sources_score: 0.05,
    web_search_language: 'en',
    steering_preset_applied: 'auto',
    decision_latency_ms: 100,
  };

  it('deletes interpreted messages, stores summary, clears cursor, and resets idle state', () => {
    const m1 = mkMsg('m1', 'user', '2026-12-20T10:00:00.000Z', 'Initial question');
    const m2 = mkMsg('m2', 'assistant', '2026-12-20T10:01:00.000Z', 'Detailed answer');
    const thread = mkThread({
      messages: [m1, m2],
      interpreted_through_message_id: 'm1',
      interpretation_markers: [
        {
          id: 'im_old',
          after_message_id: 'm1',
          session_id: 1,
          timestamp: '2026-12-20T10:31:00.000Z',
          added_count: 1,
          updated_count: 0,
        },
      ],
      last_activity_at: '2026-12-20T10:01:00.000Z',
    });

    const result = applyThreadCompaction(thread, {
      lastInterpretedMsgId: 'm2',
      summaryText: '  User asked X; resolved Y with value 3.8V.  ',
      sessionId: 2,
      nowIso: '2026-12-20T11:00:00.000Z',
    });

    assert.equal(result.applied, true);
    assert.equal(result.compactedCount, 2);
    assert.equal(result.thread.messages.length, 0);
    assert.equal(result.thread.interpretation_markers?.length, 0);
    assert.equal(result.thread.interpreted_through_message_id, undefined);
    assert.deepEqual(result.thread.compacted_summary, {
      text: 'User asked X; resolved Y with value 3.8V.',
      updated_at: '2026-12-20T11:00:00.000Z',
      session_id: 2,
      compacted_message_count: 2,
    });

    // Immediately after compaction, nothing is due until a new message arrives
    const laterMs = Date.parse('2026-12-20T12:00:00.000Z');
    assert.deepEqual(getUninterpretedMessages(result.thread), []);
    assert.equal(isThreadDueForAutoInterpret(result.thread, laterMs), false);

    // Once a new message arrives and goes idle, it becomes due again
    const withNewMsg: ChatThread = {
      ...result.thread,
      messages: [mkMsg('m3', 'user', '2026-12-20T11:10:00.000Z', 'Follow-up question')],
      last_activity_at: '2026-12-20T11:10:00.000Z',
    };
    assert.deepEqual(
      getUninterpretedMessages(withNewMsg).map((m) => m.id),
      ['m3'],
    );
    assert.equal(isThreadDueForAutoInterpret(withNewMsg, laterMs), true);
  });

  it('accumulates counts across re-interpretations and keeps concurrently arrived newer messages', () => {
    const m3 = mkMsg('m3', 'user', '2026-12-20T11:10:00.000Z', 'New turn 1');
    const m4 = mkMsg('m4', 'assistant', '2026-12-20T11:11:00.000Z', 'New turn 2');
    const m5 = mkMsg('m5', 'user', '2026-12-20T11:12:00.000Z', 'Arrived mid-interpretation');
    const thread = mkThread({
      id: 'chat_a',
      messages: [m3, m4, m5],
      compacted_summary: {
        text: 'Earlier compacted summary.',
        updated_at: '2026-12-20T11:00:00.000Z',
        session_id: 1,
        compacted_message_count: 6,
      },
      interpretation_markers: [
        {
          id: 'im_drop',
          after_message_id: 'm3',
          session_id: 1,
          timestamp: '2026-12-20T11:10:30.000Z',
          added_count: 0,
          updated_count: 0,
        },
        {
          id: 'im_keep',
          after_message_id: 'm5',
          session_id: 2,
          timestamp: '2026-12-20T11:12:30.000Z',
          added_count: 1,
          updated_count: 0,
        },
      ],
    });
    const otherThread = mkThread({
      id: 'chat_b',
      messages: [mkMsg('b1', 'user', '2026-12-20T10:00:00.000Z', 'Unrelated chat')],
    });

    const result = applyThreadCompaction(thread, {
      lastInterpretedMsgId: 'm4',
      summaryText: 'Unified consolidated summary.',
      sessionId: 3,
      nowIso: '2026-12-20T11:30:00.000Z',
      auto: true,
    });

    assert.equal(result.applied, true);
    assert.equal(result.compactedCount, 2);
    assert.deepEqual(result.thread.messages.map((m) => m.id), ['m5']);
    assert.deepEqual(result.thread.interpretation_markers?.map((m) => m.id), ['im_keep']);
    assert.equal(result.thread.compacted_summary?.compacted_message_count, 8);
    assert.equal(result.thread.compacted_summary?.auto, true);
    // Original thread object & unrelated thread stay untouched
    assert.equal(thread.messages.length, 3);
    assert.equal(otherThread.messages.length, 1);
    assert.equal(otherThread.compacted_summary, undefined);
  });

  it('refuses empty summary or missing cursor without deleting raw messages', () => {
    const thread = mkThread({
      messages: [mkMsg('m1', 'user', '2026-12-20T10:00:00.000Z', 'Keep me safe')],
    });

    const emptyRes = applyThreadCompaction(thread, {
      lastInterpretedMsgId: 'm1',
      summaryText: '   \n\t  ',
      sessionId: 1,
      nowIso: '2026-12-20T11:00:00.000Z',
    });
    assert.deepEqual(emptyRes, { applied: false, reason: 'empty_summary' });
    assert.equal(thread.messages.length, 1);

    const missingRes = applyThreadCompaction(thread, {
      lastInterpretedMsgId: 'does_not_exist',
      summaryText: 'Valid summary',
      sessionId: 1,
      nowIso: '2026-12-20T11:00:00.000Z',
    });
    assert.deepEqual(missingRes, { applied: false, reason: 'cursor_not_found' });
    assert.equal(thread.messages.length, 1);
  });

  it('separates older compacted past from newer raw messages on re-interpretation prompt', () => {
    const firstPrompt = buildReinterpretationPrompt({
      existingSnapshot: '',
      activeChat: [mkMsg('m1', 'user', '2026-12-20T10:00:00.000Z', 'Hello topic')],
      activeTextbook: null,
    });
    assert.match(firstPrompt, /CONVERSATION TO INTERPRET & COMPACT:/);
    assert.doesNotMatch(firstPrompt, /OLDER COMPACTED PAST/);
    assert.match(firstPrompt, /Do NOT enforce a rigid percentage length limit/);

    const repeatPrompt = buildReinterpretationPrompt({
      existingSnapshot: '#1 [personal/fact] User likes concise docs.',
      activeChat: [mkMsg('m2', 'user', '2026-12-20T11:00:00.000Z', 'Correction: actually use 4.2V.')],
      activeTextbook: null,
      priorSummary: 'Earlier draft used 3.8V.',
    });
    assert.match(repeatPrompt, /OLDER COMPACTED PAST/);
    assert.match(repeatPrompt, /Earlier draft used 3\.8V\./);
    assert.match(repeatPrompt, /NEWER RAW MESSAGES/);
    assert.match(repeatPrompt, /Correction: actually use 4\.2V\./);
    assert.match(repeatPrompt, /RE-INTERPRETATION/);
  });

  it('injects the entire compacted summary verbatim without truncation into systemInstruction and includes it in Decision 2 input', () => {
    const longMarker = 'END_OF_SUMMARY_MARKER_987654';
    const longSummary = `${'Key technical detail about PP_VDD_MAIN rail 3.8V. '.repeat(80)}${longMarker}`;
    assert.ok(longSummary.length > 3500);

    const sysPrompt = buildTriStateSystemInstruction({
      activeModelLabel: 'GPT-6.2 Sol',
      activeTextbook: null,
      retrievedState: [],
      plan: samplePlan,
      operatingRules: '',
      targetLanguage: 'Persian',
      compactedSummary: longSummary,
    });
    assert.ok(sysPrompt.includes(longSummary));
    assert.ok(sysPrompt.includes(longMarker));

    const decisionInput = buildDecisionInput(
      [mkMsg('m9', 'user', '2026-12-20T12:00:00.000Z', 'Next step?')],
      null,
      [],
      longSummary,
    );
    assert.match(decisionInput, /PRIOR COMPACTED CONVERSATION SUMMARY \(THIS CHAT\):/);
    assert.ok(decisionInput.includes('Key technical detail about PP_VDD_MAIN rail 3.8V.'));
  });
});
