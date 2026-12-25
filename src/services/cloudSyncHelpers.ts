import type {
  AppSettings,
  ChatMessage,
  ChatThread,
  LearnerStore,
  PlanItem,
  QuestionItem,
  ReinterpretationSession,
  StateItem,
  Textbook,
} from '../../shared/types';
import {
  reconcileQuestionTagsWithTextbooks,
  reconcileStateTagsWithTextbooks,
} from '../../shared/tagging';

const ID_RE = /^[a-zA-Z0-9_-]+$/;

export function toSafeDocId(raw: string, fallbackPrefix = 'item'): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return cleaned && ID_RE.test(cleaned) ? cleaned : `${fallbackPrefix}_${Date.now()}`;
}

export interface CloudCollectionSnapshot {
  hasSettings: boolean;
  hasTextbooks: boolean;
  hasStateItems: boolean;
  hasPlans: boolean;
  hasQuestions: boolean;
  hasSessions: boolean;
  hasChatThreads: boolean;
  hasAnyCloudData: boolean;
}

export interface StoreSyncFingerprints {
  settings: string;
  textbooks: Map<string, string>;
  stateItems: Map<string, string>;
  plans: Map<string, string>;
  questions: Map<string, string>;
  sessions: Map<string, string>;
  threads: Map<string, string>;
  messages: Map<string, Map<string, string>>;
}

export interface StoreSyncDiff {
  hasAnyChange: boolean;
  settingsChanged: boolean;
  upsertTextbookIds: Set<string>;
  deletedTextbookIds: string[];
  upsertStateItemIds: Set<string>;
  deletedStateItemIds: string[];
  upsertPlanIds: Set<string>;
  deletedPlanIds: string[];
  upsertQuestionIds: Set<string>;
  deletedQuestionIds: string[];
  upsertSessionIds: Set<string>;
  deletedSessionIds: string[];
  upsertThreadIds: Set<string>;
  deletedThreadIds: string[];
  newMessagesByThread: Map<string, Set<string>>;
  updatedMessagesByThread: Map<string, Set<string>>;
  deletedMessagesByThread: Map<string, string[]>;
}

function stableJson(value: unknown): string {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function stableSettingsKey(store: LearnerStore): string {
  const s: AppSettings = store.settings;
  const activeTbIds = Array.isArray(store.active_textbook_ids)
    ? store.active_textbook_ids.slice(0, 20).map((id) => toSafeDocId(id, 'tb'))
    : store.active_textbook_id
      ? [toSafeDocId(store.active_textbook_id, 'tb')]
      : [];
  const activeThreadId = store.active_thread_id ? toSafeDocId(store.active_thread_id, 'chat') : '';
  return JSON.stringify([
    s.retrieval_capacity === 100 || s.retrieval_capacity === 500 ? s.retrieval_capacity : 300,
    s.mode === 'creative' ? 'creative' : 'strict',
    (s.selected_model || 'gpt-6.2-sol').trim().slice(0, 64),
    s.steering_preset || 'auto',
    (s.operating_rules || '').slice(0, 1200),
    Number.isFinite(s.font_scale) ? Math.max(80, Math.min(150, s.font_scale)) : 100,
    Boolean(s.hide_user_messages),
    Boolean(s.hide_thoughts),
    s.theme === 'light' ? 'light' : 'dark',
    activeTbIds,
    activeThreadId,
    Number.isFinite(store.next_state_id) ? Math.max(1, store.next_state_id) : 1,
    Number.isFinite(store.next_plan_id) ? Math.max(1, store.next_plan_id) : 1,
    Number.isFinite(store.next_question_id) ? Math.max(1, store.next_question_id) : 1,
    Number.isFinite(store.next_session_id) ? Math.max(1, store.next_session_id) : 1,
  ]);
}

function stableTextbookKey(tb: Textbook): string {
  return JSON.stringify([
    (tb.title || 'Untitled').trim().slice(0, 160),
    (tb.subject_path || '').slice(0, 200),
    Array.isArray(tb.domain_tags) ? tb.domain_tags.slice(0, 20) : [],
    (tb.content || '').slice(0, 400_000),
    Boolean(tb.archived),
  ]);
}

function stableStateItemKey(item: StateItem): string {
  return JSON.stringify([
    item.id,
    (item.text || '').trim().slice(0, 600),
    item.scope,
    item.stance,
    item.source_type,
    Array.isArray(item.subject_paths) ? item.subject_paths.slice(0, 12) : [],
    Array.isArray(item.tags) ? item.tags.slice(0, 20) : [],
    item.textbook_ref ? stableJson(item.textbook_ref) : '',
    typeof item.confidence === 'number' && Number.isFinite(item.confidence) ? item.confidence : '',
    item.time_precision ?? '',
    item.time_ref ?? '',
  ]);
}

function stablePlanKey(plan: PlanItem): string {
  return JSON.stringify([
    plan.id,
    (plan.text || '').trim().slice(0, 600),
    plan.status,
    plan.due_at ?? '',
    plan.due_label ?? '',
    plan.recurrence ?? 'once',
    plan.reminder_minutes_before === null
      ? 'none'
      : typeof plan.reminder_minutes_before === 'number'
        ? plan.reminder_minutes_before
        : 45,
    plan.reminded_at ?? '',
    plan.last_completed_at ?? '',
    Array.isArray(plan.tags) ? plan.tags.slice(0, 20) : [],
    plan.source_thread_id ?? '',
  ]);
}

function stableQuestionKey(q: QuestionItem): string {
  return JSON.stringify([
    q.id,
    (q.prompt || '').trim().slice(0, 1200),
    (q.answer || '').trim().slice(0, 4000),
    q.hint?.trim() ? q.hint.trim().slice(0, 500) : '',
    q.source,
    Array.isArray(q.subject_paths) ? q.subject_paths.slice(0, 12) : [],
    Array.isArray(q.tags) ? q.tags.slice(0, 20) : [],
    q.textbook_ref ? stableJson(q.textbook_ref) : '',
    typeof q.linked_state_id === 'number' && Number.isFinite(q.linked_state_id)
      ? q.linked_state_id
      : '',
    q.stage ?? '',
    q.repetitions,
    q.interval_days,
    q.ease_factor,
    q.lapses,
    q.due_at,
    q.last_reviewed_at ?? '',
    q.last_grade ?? '',
    Array.isArray(q.review_history) ? stableJson(q.review_history) : '[]',
  ]);
}

function stableSessionKey(session: ReinterpretationSession): string {
  return stableJson({
    session_id: session.session_id,
    timestamp: session.timestamp,
    thread_id: session.thread_id ?? null,
    thread_title: session.thread_title ?? null,
    auto: Boolean(session.auto),
    textbook_id: session.textbook_id ?? null,
    textbook_title: session.textbook_title ?? null,
    added: session.added ?? [],
    changed: session.changed ?? [],
    removed: session.removed ?? [],
    rejected: session.rejected ?? [],
    proposed_questions: session.proposed_questions ?? [],
    compacted_message_count: session.compacted_message_count ?? 0,
    original_tokens: session.original_tokens ?? null,
    cumulative_original_tokens: session.cumulative_original_tokens ?? null,
    compacted_tokens: session.compacted_tokens ?? null,
  });
}

function stableThreadKey(t: ChatThread): string {
  const cs = t.compacted_summary;
  const tbIds = Array.isArray(t.textbook_ids)
    ? t.textbook_ids.slice(0, 20).map((id) => toSafeDocId(id, 'tb'))
    : t.textbook_id
      ? [toSafeDocId(t.textbook_id, 'tb')]
      : [];
  return JSON.stringify([
    (t.title || 'New chat').trim().slice(0, 120),
    t.kind ?? 'general',
    t.textbook_id ? toSafeDocId(t.textbook_id, 'tb') : '',
    tbIds,
    t.interpreted_through_message_id ? toSafeDocId(t.interpreted_through_message_id, 'msg') : '',
    Array.isArray(t.interpretation_markers) ? stableJson(t.interpretation_markers) : '[]',
    cs && typeof cs.text === 'string' && cs.text.trim()
      ? [
          cs.text.trim().slice(0, 50_000),
          (cs.updated_at || '').slice(0, 40),
          cs.session_id,
          cs.compacted_message_count,
          cs.original_tokens ?? null,
          Boolean(cs.original_tokens_partial),
          cs.compacted_tokens ?? null,
          Boolean(cs.auto),
        ]
      : null,
  ]);
}

function stableMessageKey(m: ChatMessage): string {
  return JSON.stringify([
    m.role === 'assistant' ? 'assistant' : 'user',
    (m.text || '').slice(0, 100_000),
    m.textbook_id ? toSafeDocId(m.textbook_id, 'tb') : '',
    (m.timestamp || '').slice(0, 40),
    Array.isArray(m.proposed_questions) ? stableJson(m.proposed_questions) : '',
    m.metadata ? stableJson(m.metadata) : '',
  ]);
}

/** Builds deterministic per-entity fingerprints strictly from Firestore-persisted fields. */
export function buildStoreSyncFingerprints(store: LearnerStore): StoreSyncFingerprints {
  const textbooks = new Map<string, string>();
  for (const tb of store.textbooks) {
    textbooks.set(toSafeDocId(tb.id, 'tb'), stableTextbookKey(tb));
  }

  const stateItems = new Map<string, string>();
  for (const item of store.state_items) {
    if (!(item.text || '').trim()) continue;
    stateItems.set(toSafeDocId(`st_${item.id}`, 'st'), stableStateItemKey(item));
  }

  const plans = new Map<string, string>();
  for (const plan of store.plans ?? []) {
    if (!(plan.text || '').trim()) continue;
    plans.set(toSafeDocId(`pl_${plan.id}`, 'pl'), stablePlanKey(plan));
  }

  const questions = new Map<string, string>();
  for (const q of store.questions) {
    if (!(q.prompt || '').trim() || !(q.answer || '').trim()) continue;
    questions.set(toSafeDocId(`q_${q.id}`, 'q'), stableQuestionKey(q));
  }

  const sessions = new Map<string, string>();
  for (const s of store.sessions ?? []) {
    if (!Number.isFinite(s.session_id) || s.session_id < 1) continue;
    sessions.set(toSafeDocId(`sess_${s.session_id}`, 'sess'), stableSessionKey(s));
  }

  const threads = new Map<string, string>();
  const messages = new Map<string, Map<string, string>>();
  const chatThreads = Array.isArray(store.chat_threads) ? store.chat_threads : [];
  for (const t of chatThreads) {
    const safeThreadId = toSafeDocId(t.id, 'chat');
    threads.set(safeThreadId, stableThreadKey(t));
    const msgMap = new Map<string, string>();
    for (const m of t.messages ?? []) {
      // Skip empty assistant placeholders so Firestore messages are never half-written.
      if (m.role === 'assistant' && !(m.text || '').trim()) continue;
      msgMap.set(toSafeDocId(m.id, 'msg'), stableMessageKey(m));
    }
    messages.set(safeThreadId, msgMap);
  }

  return {
    settings: stableSettingsKey(store),
    textbooks,
    stateItems,
    plans,
    questions,
    sessions,
    threads,
    messages,
  };
}

/**
 * Builds the fingerprint baseline representing ONLY what actually exists in Firestore.
 * Any collection with snapshot.hasX === false starts empty so local-only items are
 * detected as unsynced and uploaded automatically instead of being silently skipped.
 */
export function buildCloudBaselineFingerprints(
  cloud: LearnerStore,
  snapshot: CloudCollectionSnapshot,
): StoreSyncFingerprints {
  const full = buildStoreSyncFingerprints(cloud);
  return {
    settings: snapshot.hasSettings ? full.settings : '',
    textbooks: snapshot.hasTextbooks ? full.textbooks : new Map<string, string>(),
    stateItems: snapshot.hasStateItems ? full.stateItems : new Map<string, string>(),
    plans: snapshot.hasPlans ? full.plans : new Map<string, string>(),
    questions: snapshot.hasQuestions ? full.questions : new Map<string, string>(),
    sessions: snapshot.hasSessions ? full.sessions : new Map<string, string>(),
    threads: snapshot.hasChatThreads ? full.threads : new Map<string, string>(),
    messages: snapshot.hasChatThreads ? full.messages : new Map<string, Map<string, string>>(),
  };
}

function diffMap(
  prev: Map<string, string>,
  next: Map<string, string>,
): { upsertIds: Set<string>; deletedIds: string[] } {
  const upsertIds = new Set<string>();
  const deletedIds: string[] = [];
  for (const [id, hash] of next.entries()) {
    if (prev.get(id) !== hash) {
      upsertIds.add(id);
    }
  }
  for (const id of prev.keys()) {
    if (!next.has(id)) {
      deletedIds.push(id);
    }
  }
  return { upsertIds, deletedIds };
}

/** Computes the minimal set of Firestore creates/updates/deletes between two store snapshots. */
export function diffStoreFingerprints(
  prev: StoreSyncFingerprints,
  next: StoreSyncFingerprints,
): StoreSyncDiff {
  const settingsChanged = prev.settings !== next.settings;
  const tb = diffMap(prev.textbooks, next.textbooks);
  const st = diffMap(prev.stateItems, next.stateItems);
  const pl = diffMap(prev.plans, next.plans);
  const qs = diffMap(prev.questions, next.questions);
  const se = diffMap(prev.sessions, next.sessions);
  const th = diffMap(prev.threads, next.threads);

  const newMessagesByThread = new Map<string, Set<string>>();
  const updatedMessagesByThread = new Map<string, Set<string>>();
  const deletedMessagesByThread = new Map<string, string[]>();

  for (const [threadId, nextMsgMap] of next.messages.entries()) {
    const prevMsgMap = prev.messages.get(threadId) ?? new Map<string, string>();
    const added = new Set<string>();
    const updated = new Set<string>();
    const removed: string[] = [];
    for (const [msgId, hash] of nextMsgMap.entries()) {
      const prevHash = prevMsgMap.get(msgId);
      if (prevHash === undefined) {
        added.add(msgId);
      } else if (prevHash !== hash) {
        updated.add(msgId);
      }
    }
    for (const msgId of prevMsgMap.keys()) {
      if (!nextMsgMap.has(msgId)) {
        removed.push(msgId);
      }
    }
    if (added.size > 0) newMessagesByThread.set(threadId, added);
    if (updated.size > 0) updatedMessagesByThread.set(threadId, updated);
    if (removed.length > 0) deletedMessagesByThread.set(threadId, removed);
  }

  for (const threadId of th.deletedIds) {
    const prevMsgMap = prev.messages.get(threadId);
    if (prevMsgMap && prevMsgMap.size > 0) {
      deletedMessagesByThread.set(threadId, Array.from(prevMsgMap.keys()));
    }
  }

  const hasAnyChange =
    settingsChanged ||
    tb.upsertIds.size > 0 ||
    tb.deletedIds.length > 0 ||
    st.upsertIds.size > 0 ||
    st.deletedIds.length > 0 ||
    pl.upsertIds.size > 0 ||
    pl.deletedIds.length > 0 ||
    qs.upsertIds.size > 0 ||
    qs.deletedIds.length > 0 ||
    se.upsertIds.size > 0 ||
    se.deletedIds.length > 0 ||
    th.upsertIds.size > 0 ||
    th.deletedIds.length > 0 ||
    newMessagesByThread.size > 0 ||
    updatedMessagesByThread.size > 0 ||
    deletedMessagesByThread.size > 0;

  return {
    hasAnyChange,
    settingsChanged,
    upsertTextbookIds: tb.upsertIds,
    deletedTextbookIds: tb.deletedIds,
    upsertStateItemIds: st.upsertIds,
    deletedStateItemIds: st.deletedIds,
    upsertPlanIds: pl.upsertIds,
    deletedPlanIds: pl.deletedIds,
    upsertQuestionIds: qs.upsertIds,
    deletedQuestionIds: qs.deletedIds,
    upsertSessionIds: se.upsertIds,
    deletedSessionIds: se.deletedIds,
    upsertThreadIds: th.upsertIds,
    deletedThreadIds: th.deletedIds,
    newMessagesByThread,
    updatedMessagesByThread,
    deletedMessagesByThread,
  };
}

/**
 * Removes all deletion entries from a diff so edits made before initial cloud hydration
 * finishes (or while pull is retrying) can still be upserted safely to Firestore immediately.
 */
export function stripDeletesFromDiff(diff: StoreSyncDiff): StoreSyncDiff {
  const hasAnyChange =
    diff.settingsChanged ||
    diff.upsertTextbookIds.size > 0 ||
    diff.upsertStateItemIds.size > 0 ||
    diff.upsertPlanIds.size > 0 ||
    diff.upsertQuestionIds.size > 0 ||
    diff.upsertSessionIds.size > 0 ||
    diff.upsertThreadIds.size > 0 ||
    diff.newMessagesByThread.size > 0 ||
    diff.updatedMessagesByThread.size > 0;
  return {
    hasAnyChange,
    settingsChanged: diff.settingsChanged,
    upsertTextbookIds: diff.upsertTextbookIds,
    deletedTextbookIds: [],
    upsertStateItemIds: diff.upsertStateItemIds,
    deletedStateItemIds: [],
    upsertPlanIds: diff.upsertPlanIds,
    deletedPlanIds: [],
    upsertQuestionIds: diff.upsertQuestionIds,
    deletedQuestionIds: [],
    upsertSessionIds: diff.upsertSessionIds,
    deletedSessionIds: [],
    upsertThreadIds: diff.upsertThreadIds,
    deletedThreadIds: [],
    newMessagesByThread: diff.newMessagesByThread,
    updatedMessagesByThread: diff.updatedMessagesByThread,
    deletedMessagesByThread: new Map<string, string[]>(),
  };
}

const RETIRED_PROTOTYPE_TEXTBOOK_IDS = new Set(['tb_iphone_18pm', 'tb_iphone_17pm']);

const RETIRED_PROTOTYPE_QUESTION_PROMPTS = new Set([
  'What bench symptom immediately points to a short on PP_VDD_MAIN before pressing the power button?',
  'After HOLD_KEY_L is pulled low, what three prerequisites does the main PMIC verify before ramping buck converters?',
  'If a logic board pulses to 60–90mA and immediately drops back to zero, what are the top three causes?',
  'What is the safe diode-mode reading range on PP_VDD_MAIN (red probe on ground) for iPhone 17 Pro Max?',
  'What safe voltage/current limit should you use when injecting into PP_VDD_MAIN to locate a short thermally?',
  'What preheater temperature range is recommended before separating the stacked sandwich board layers on iPhone 17 Pro Max?',
]);

const RETIRED_PROTOTYPE_STATE_TEXTS = new Set([
  'User did not fully grasp the exact timing order of PMIC buck converter ramping and I2C handshake after HOLD_KEY_L is pulled low on the iPhone 18 Pro Max.',
  'User is comfortable identifying PP_VDD_MAIN direct shorts with low-voltage injection and a thermal camera.',
  'User deferred studying interposer pad micro-cracks and 138°C separation temperature profiles until the next workshop session.',
]);

function isRetiredPrototypeTextbook(tb: Textbook): boolean {
  return RETIRED_PROTOTYPE_TEXTBOOK_IDS.has(tb.id);
}

function isRetiredPrototypeQuestion(q: QuestionItem): boolean {
  if (q.textbook_ref?.textbook_id && RETIRED_PROTOTYPE_TEXTBOOK_IDS.has(q.textbook_ref.textbook_id)) {
    return true;
  }
  return RETIRED_PROTOTYPE_QUESTION_PROMPTS.has((q.prompt || '').trim());
}

function isRetiredPrototypeStateItem(item: StateItem): boolean {
  if (item.textbook_ref?.textbook_id && RETIRED_PROTOTYPE_TEXTBOOK_IDS.has(item.textbook_ref.textbook_id)) {
    return true;
  }
  return RETIRED_PROTOTYPE_STATE_TEXTS.has((item.text || '').trim());
}

function mergeMessage(cloudMsg: ChatMessage, localMsg?: ChatMessage): { msg: ChatMessage; changed: boolean } {
  if (!localMsg) return { msg: cloudMsg, changed: false };
  // Prefer richer/newer proposal acceptance or metadata if cloud is missing it
  const mergedProposals = (() => {
    const cloudProps = cloudMsg.proposed_questions;
    const localProps = localMsg.proposed_questions;
    if (!cloudProps?.length && localProps?.length) return { value: localProps, changed: true };
    if (cloudProps?.length && localProps?.length) {
      const localById = new Map(localProps.map((p) => [p.id, p]));
      let anyChanged = false;
      const combined = cloudProps.map((cp) => {
        const lp = localById.get(cp.id);
        if (lp && lp.added_question_id !== undefined && cp.added_question_id === undefined) {
          anyChanged = true;
          return { ...cp, added_question_id: lp.added_question_id };
        }
        return cp;
      });
      return { value: combined, changed: anyChanged };
    }
    return { value: cloudProps, changed: false };
  })();

  const mergedMetadata = cloudMsg.metadata ?? localMsg.metadata;
  const metaChanged = !cloudMsg.metadata && Boolean(localMsg.metadata);
  const images = localMsg.images ?? cloudMsg.images;

  return {
    msg: {
      ...cloudMsg,
      ...(mergedProposals.value ? { proposed_questions: mergedProposals.value } : {}),
      ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
      ...(images ? { images } : {}),
    },
    changed: mergedProposals.changed || metaChanged,
  };
}

export interface MergeCloudOptions {
  /** Thread IDs explicitly deleted by the user locally (survives refreshes and pre-hydration deletes). */
  deletedThreadIds?: ReadonlySet<string>;
  /** Thread IDs previously confirmed in Firestore for this user (enables 3-way deletion detection). */
  knownCloudThreadIds?: ReadonlySet<string>;
}

/**
 * Safely merges a pulled Firestore snapshot with the current local store on sign-in.
 * - Never wipes a non-empty local workspace when the cloud account is still empty.
 * - Hydrates ALL cloud entities (settings, workspace selections, notebooks, My State,
 *   questions + full review history, session audit logs, chats, compacted summaries,
 *   markers, message proposals & metadata) while keeping newer or local-only data.
 * - Never resurrects retired iPhone prototype demo records or deleted chat threads
 *   (via explicit delete tombstones and 3-way known-cloud thread tracking).
 * - Prefers cloud.active_thread_id over a stale local snapshot unless local holds a
 *   brand-new unsynced local-only active chat.
 */
export function mergeCloudAndLocalStore(
  local: LearnerStore,
  cloud: LearnerStore,
  snapshot: CloudCollectionSnapshot,
  options?: MergeCloudOptions,
): {
  merged: LearnerStore;
  didPullCloudData: boolean;
  needsInitialPush: boolean;
} {
  if (!snapshot.hasAnyCloudData) {
    return {
      merged: local,
      didPullCloudData: false,
      needsInitialPush: true,
    };
  }

  const deletedThreadIds = new Set<string>();
  if (options?.deletedThreadIds) {
    for (const id of options.deletedThreadIds) {
      if (typeof id === 'string' && id.trim()) {
        deletedThreadIds.add(toSafeDocId(id, 'chat'));
      }
    }
  }
  const knownCloudThreadIds = new Set<string>();
  if (options?.knownCloudThreadIds) {
    for (const id of options.knownCloudThreadIds) {
      if (typeof id === 'string' && id.trim()) {
        knownCloudThreadIds.add(toSafeDocId(id, 'chat'));
      }
    }
  }

  const settings = snapshot.hasSettings ? cloud.settings : local.settings;

  const nonRetiredLocalTextbooks = (local.textbooks ?? []).filter((tb) => !isRetiredPrototypeTextbook(tb));
  let textbooks = snapshot.hasTextbooks ? [...cloud.textbooks] : [...nonRetiredLocalTextbooks];
  let hasLocalOnlyOrNewerTextbooks = !snapshot.hasTextbooks && nonRetiredLocalTextbooks.length > 0;
  if (snapshot.hasTextbooks && nonRetiredLocalTextbooks.length > 0) {
    const mergedTextbooksById = new Map<string, Textbook>();
    for (const ctb of cloud.textbooks) {
      mergedTextbooksById.set(toSafeDocId(ctb.id, 'tb'), ctb);
    }
    for (const ltb of nonRetiredLocalTextbooks) {
      const safeId = toSafeDocId(ltb.id, 'tb');
      const existing = mergedTextbooksById.get(safeId);
      if (!existing) {
        mergedTextbooksById.set(safeId, ltb);
        hasLocalOnlyOrNewerTextbooks = true;
      } else {
        const localMs = Date.parse(ltb.updated_at || '');
        const cloudMs = Date.parse(existing.updated_at || '');
        const localIsNewer =
          Number.isFinite(localMs) && Number.isFinite(cloudMs)
            ? localMs > cloudMs
            : (ltb.updated_at || '') > (existing.updated_at || '');
        if (localIsNewer) {
          mergedTextbooksById.set(safeId, ltb);
          hasLocalOnlyOrNewerTextbooks = true;
        }
      }
    }
    textbooks = Array.from(mergedTextbooksById.values());
  }

  const nonRetiredLocalQuestions = (local.questions ?? []).filter((q) => !isRetiredPrototypeQuestion(q));
  let questions = snapshot.hasQuestions ? [...cloud.questions] : [...nonRetiredLocalQuestions];
  let hasLocalOnlyOrNewerQuestions = !snapshot.hasQuestions && nonRetiredLocalQuestions.length > 0;
  if (snapshot.hasQuestions && nonRetiredLocalQuestions.length > 0) {
    const mergedQuestionsById = new Map<number, QuestionItem>();
    for (const cq of cloud.questions) {
      mergedQuestionsById.set(cq.id, cq);
    }
    for (const lq of nonRetiredLocalQuestions) {
      const existing = mergedQuestionsById.get(lq.id);
      if (!existing) {
        mergedQuestionsById.set(lq.id, lq);
        hasLocalOnlyOrNewerQuestions = true;
      } else {
        const localMs = Date.parse(lq.updated_at || '');
        const cloudMs = Date.parse(existing.updated_at || '');
        const localIsNewer =
          Number.isFinite(localMs) && Number.isFinite(cloudMs)
            ? localMs > cloudMs
            : (lq.updated_at || '') > (existing.updated_at || '');
        if (localIsNewer) {
          mergedQuestionsById.set(lq.id, lq);
          hasLocalOnlyOrNewerQuestions = true;
        } else {
          // Backfill optional metadata if cloud record came from an older sync before full-field sync
          const backfill: Partial<QuestionItem> = {};
          let needsBackfill = false;
          if (!existing.textbook_ref && lq.textbook_ref) {
            backfill.textbook_ref = lq.textbook_ref;
            needsBackfill = true;
          }
          if (existing.linked_state_id === undefined && lq.linked_state_id !== undefined) {
            backfill.linked_state_id = lq.linked_state_id;
            needsBackfill = true;
          }
          if ((!existing.review_history || existing.review_history.length === 0) && lq.review_history?.length) {
            backfill.review_history = lq.review_history;
            backfill.last_reviewed_at = existing.last_reviewed_at ?? lq.last_reviewed_at;
            backfill.last_grade = existing.last_grade ?? lq.last_grade;
            needsBackfill = true;
          }
          if (needsBackfill) {
            mergedQuestionsById.set(lq.id, { ...existing, ...backfill });
            hasLocalOnlyOrNewerQuestions = true;
          }
        }
      }
    }
    questions = Array.from(mergedQuestionsById.values()).sort((a, b) => a.id - b.id);
  }

  const nonRetiredLocalState = (local.state_items ?? []).filter((s) => !isRetiredPrototypeStateItem(s));
  let stateItems = snapshot.hasStateItems ? [...cloud.state_items] : [...nonRetiredLocalState];
  let hasLocalOnlyOrNewerState = !snapshot.hasStateItems && nonRetiredLocalState.length > 0;
  if (snapshot.hasStateItems && nonRetiredLocalState.length > 0) {
    const mergedStateById = new Map<number, StateItem>();
    for (const cs of cloud.state_items) {
      mergedStateById.set(cs.id, cs);
    }
    for (const ls of nonRetiredLocalState) {
      const existing = mergedStateById.get(ls.id);
      if (!existing) {
        mergedStateById.set(ls.id, ls);
        hasLocalOnlyOrNewerState = true;
      } else {
        const localMs = Date.parse(ls.updated_at || '');
        const cloudMs = Date.parse(existing.updated_at || '');
        const localIsNewer =
          Number.isFinite(localMs) && Number.isFinite(cloudMs)
            ? localMs > cloudMs
            : (ls.updated_at || '') > (existing.updated_at || '');
        if (localIsNewer) {
          mergedStateById.set(ls.id, ls);
          hasLocalOnlyOrNewerState = true;
        } else {
          const backfill: Partial<StateItem> = {};
          let needsBackfill = false;
          if (!existing.textbook_ref && ls.textbook_ref) {
            backfill.textbook_ref = ls.textbook_ref;
            needsBackfill = true;
          }
          if (existing.confidence === undefined && ls.confidence !== undefined) {
            backfill.confidence = ls.confidence;
            needsBackfill = true;
          }
          if (needsBackfill) {
            mergedStateById.set(ls.id, { ...existing, ...backfill });
            hasLocalOnlyOrNewerState = true;
          }
        }
      }
    }
    stateItems = Array.from(mergedStateById.values()).sort((a, b) => a.id - b.id);
  }

  // Merge Time-Sensitive Plans
  const localPlans = Array.isArray(local.plans) ? local.plans : [];
  let plans: PlanItem[] = snapshot.hasPlans ? [...(cloud.plans ?? [])] : [...localPlans];
  let hasLocalOnlyOrNewerPlans = !snapshot.hasPlans && localPlans.length > 0;
  if (snapshot.hasPlans && localPlans.length > 0) {
    const mergedPlansById = new Map<number, PlanItem>();
    for (const cp of cloud.plans ?? []) {
      mergedPlansById.set(cp.id, cp);
    }
    for (const lp of localPlans) {
      const existing = mergedPlansById.get(lp.id);
      if (!existing) {
        mergedPlansById.set(lp.id, lp);
        hasLocalOnlyOrNewerPlans = true;
      } else {
        const localMs = Date.parse(lp.updated_at || '');
        const cloudMs = Date.parse(existing.updated_at || '');
        const localIsNewer =
          Number.isFinite(localMs) && Number.isFinite(cloudMs)
            ? localMs > cloudMs
            : (lp.updated_at || '') > (existing.updated_at || '');
        if (localIsNewer) {
          mergedPlansById.set(lp.id, lp);
          hasLocalOnlyOrNewerPlans = true;
        }
      }
    }
    plans = Array.from(mergedPlansById.values()).sort((a, b) => a.id - b.id);
  }

  // Merge Reinterpretation Session Audit Logs
  const localSessions = Array.isArray(local.sessions) ? local.sessions : [];
  let sessions: ReinterpretationSession[] = snapshot.hasSessions
    ? [...(cloud.sessions ?? [])]
    : [...localSessions];
  let hasLocalOnlyOrNewerSessions = !snapshot.hasSessions && localSessions.length > 0;
  if (snapshot.hasSessions && localSessions.length > 0) {
    const mergedSessionsById = new Map<number, ReinterpretationSession>();
    for (const cs of cloud.sessions ?? []) {
      mergedSessionsById.set(cs.session_id, cs);
    }
    for (const ls of localSessions) {
      const existing = mergedSessionsById.get(ls.session_id);
      if (!existing) {
        mergedSessionsById.set(ls.session_id, ls);
        hasLocalOnlyOrNewerSessions = true;
      } else {
        const localProps = ls.proposed_questions ?? [];
        const cloudProps = existing.proposed_questions ?? [];
        if (localProps.length > 0 && cloudProps.length > 0) {
          const localById = new Map(localProps.map((p) => [p.id, p]));
          let changed = false;
          const mergedProps = cloudProps.map((cp) => {
            const lp = localById.get(cp.id);
            if (lp && lp.added_question_id !== undefined && cp.added_question_id === undefined) {
              changed = true;
              return { ...cp, added_question_id: lp.added_question_id };
            }
            return cp;
          });
          if (changed) {
            mergedSessionsById.set(ls.session_id, {
              ...existing,
              proposed_questions: mergedProps,
            });
            hasLocalOnlyOrNewerSessions = true;
          }
        }
      }
    }
    sessions = Array.from(mergedSessionsById.values()).sort((a, b) => b.session_id - a.session_id);
  }

  // Merge Chat Threads & Messages
  const localThreads = (local.chat_threads ?? []).filter(
    (t) => !deletedThreadIds.has(toSafeDocId(t.id, 'chat')),
  );
  const cloudThreadsFiltered = snapshot.hasChatThreads
    ? cloud.chat_threads
        .filter((t) => !deletedThreadIds.has(toSafeDocId(t.id, 'chat')))
        .map((t) => ({ ...t, messages: [...t.messages] }))
    : [];
  const hadTombstonedCloudThread =
    snapshot.hasChatThreads && cloudThreadsFiltered.length < cloud.chat_threads.length;
  let chatThreads: ChatThread[] = snapshot.hasChatThreads
    ? cloudThreadsFiltered
    : [...localThreads];
  let hasLocalOnlyChats =
    hadTombstonedCloudThread || (!snapshot.hasChatThreads && localThreads.length > 0);
  const localOnlyThreadIds = new Set<string>();

  if (snapshot.hasChatThreads && localThreads.length > 0) {
    const cloudById = new Map<string, ChatThread>();
    for (const ct of chatThreads) {
      cloudById.set(toSafeDocId(ct.id, 'chat'), ct);
    }

    for (const lt of localThreads) {
      const safeId = toSafeDocId(lt.id, 'chat');
      const existingCloudThread = cloudById.get(safeId);
      if (!existingCloudThread) {
        // 3-way sync: if this thread was previously confirmed in Firestore and is now
        // missing from cloud, it was deleted on another device/session — never resurrect it.
        if (knownCloudThreadIds.has(safeId)) {
          continue;
        }
        chatThreads.push({ ...lt, messages: [...(lt.messages ?? [])] });
        localOnlyThreadIds.add(lt.id);
        hasLocalOnlyChats = true;
      } else {
        const localCompacted = lt.compacted_summary;
        const cloudCompacted = existingCloudThread.compacted_summary;
        const localMarkers = Array.isArray(lt.interpretation_markers) ? lt.interpretation_markers : undefined;
        const localMsgsById = new Map((lt.messages ?? []).map((m) => [toSafeDocId(m.id, 'msg'), m]));

        // Merge multi-notebook textbook_ids if local has more complete selection
        if (
          Array.isArray(lt.textbook_ids) &&
          lt.textbook_ids.length > 1 &&
          (!existingCloudThread.textbook_ids || existingCloudThread.textbook_ids.length <= 1)
        ) {
          existingCloudThread.textbook_ids = lt.textbook_ids;
          existingCloudThread.textbook_id = lt.textbook_ids[0] ?? existingCloudThread.textbook_id;
          hasLocalOnlyChats = true;
        }

        const localCsMs = localCompacted ? Date.parse(localCompacted.updated_at) : NaN;
        const cloudCsMs = cloudCompacted ? Date.parse(cloudCompacted.updated_at) : NaN;
        const useLocalCompacted = localCompacted
          ? !cloudCompacted ||
            (Number.isFinite(localCsMs) && Number.isFinite(cloudCsMs)
              ? localCsMs > cloudCsMs ||
                (localCsMs === cloudCsMs &&
                  (localCompacted.compacted_message_count > cloudCompacted.compacted_message_count ||
                    (localCompacted.compacted_message_count === cloudCompacted.compacted_message_count &&
                      typeof localCompacted.original_tokens === 'number' &&
                      typeof cloudCompacted.original_tokens !== 'number')))
              : (localCompacted.updated_at || '') > (cloudCompacted.updated_at || ''))
          : false;
        const activeCompacted = useLocalCompacted ? localCompacted : cloudCompacted;
        const compactedCutoffMs = activeCompacted ? Date.parse(activeCompacted.updated_at) : NaN;

        let baseCloudMsgs = existingCloudThread.messages.map((cm) => {
          const lm = localMsgsById.get(toSafeDocId(cm.id, 'msg'));
          const { msg, changed } = mergeMessage(cm, lm);
          if (changed) hasLocalOnlyChats = true;
          return msg;
        });

        if (activeCompacted) {
          baseCloudMsgs = baseCloudMsgs.filter((m) => {
            if (localMsgsById.has(toSafeDocId(m.id, 'msg'))) {
              if (!useLocalCompacted) {
                const msgMs = Date.parse(m.timestamp || '');
                if (Number.isFinite(compactedCutoffMs) && Number.isFinite(msgMs)) {
                  return msgMs > compactedCutoffMs;
                }
                return (m.timestamp || '') > activeCompacted.updated_at;
              }
              return true;
            }
            const msgMs = Date.parse(m.timestamp || '');
            if (Number.isFinite(compactedCutoffMs) && Number.isFinite(msgMs)) {
              return msgMs > compactedCutoffMs;
            }
            return (m.timestamp || '') > activeCompacted.updated_at;
          });
          existingCloudThread.compacted_summary = activeCompacted;
          if (useLocalCompacted) {
            hasLocalOnlyChats = true;
          }
          if (localMarkers !== undefined && (!existingCloudThread.interpretation_markers?.length || useLocalCompacted)) {
            existingCloudThread.interpretation_markers = localMarkers;
            if (localMarkers.length > 0 && useLocalCompacted) hasLocalOnlyChats = true;
          }
          if (useLocalCompacted) {
            if (lt.interpreted_through_message_id) {
              existingCloudThread.interpreted_through_message_id = lt.interpreted_through_message_id;
            } else {
              delete existingCloudThread.interpreted_through_message_id;
            }
          }
        } else if (
          localMarkers &&
          localMarkers.length > 0 &&
          (!existingCloudThread.interpretation_markers || existingCloudThread.interpretation_markers.length === 0)
        ) {
          existingCloudThread.interpretation_markers = localMarkers;
          if (lt.interpreted_through_message_id) {
            existingCloudThread.interpreted_through_message_id = lt.interpreted_through_message_id;
          }
          hasLocalOnlyChats = true;
        }

        const cloudMsgIds = new Set(baseCloudMsgs.map((m) => toSafeDocId(m.id, 'msg')));
        const localOnlyMsgs = (lt.messages ?? []).filter((m) => {
          if (cloudMsgIds.has(toSafeDocId(m.id, 'msg'))) return false;
          if (m.role === 'assistant' && !(m.text || '').trim()) return false;
          if (activeCompacted && !useLocalCompacted) {
            const msgMs = Date.parse(m.timestamp || '');
            if (Number.isFinite(compactedCutoffMs) && Number.isFinite(msgMs)) {
              return msgMs > compactedCutoffMs;
            }
            return (m.timestamp || '') > activeCompacted.updated_at;
          }
          return true;
        });
        if (localOnlyMsgs.length > 0) {
          existingCloudThread.messages = [...baseCloudMsgs, ...localOnlyMsgs].sort(
            (a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''),
          );
          const lastTs = existingCloudThread.messages[existingCloudThread.messages.length - 1]?.timestamp;
          if (lastTs) {
            existingCloudThread.last_activity_at = lastTs;
            existingCloudThread.updated_at = lastTs;
          }
          hasLocalOnlyChats = true;
        } else if (activeCompacted) {
          existingCloudThread.messages = baseCloudMsgs;
          if (baseCloudMsgs.length === 0) {
            existingCloudThread.last_activity_at =
              (useLocalCompacted ? lt.last_activity_at : existingCloudThread.last_activity_at) ??
              activeCompacted.updated_at;
            existingCloudThread.updated_at = activeCompacted.updated_at;
          }
        } else {
          existingCloudThread.messages = baseCloudMsgs;
        }
      }
    }
  }

  // Ascending by creation time so new chats stay appended at the bottom of the sidebar
  chatThreads.sort((a, b) => {
    const aTime = a.created_at || a.last_activity_at || a.updated_at || '';
    const bTime = b.created_at || b.last_activity_at || b.updated_at || '';
    return aTime.localeCompare(bTime);
  });

  const validTextbookIds = new Set(textbooks.filter((t) => !t.archived).map((t) => t.id));
  const cloudActiveTbIds = (cloud.active_textbook_ids ?? []).filter((id) => validTextbookIds.has(id));
  const localActiveTbIds = (local.active_textbook_ids ?? []).filter((id) => validTextbookIds.has(id));
  const preferredActiveTbIds =
    localActiveTbIds.length > 0
      ? localActiveTbIds
      : cloudActiveTbIds.length > 0
        ? cloudActiveTbIds
        : textbooks.find((t) => !t.archived)?.id
          ? [textbooks.find((t) => !t.archived)!.id]
          : [];
  const preferredTbId = preferredActiveTbIds[0] ?? null;

  const localActiveId = local.active_thread_id;
  const cloudActiveId = cloud.active_thread_id;
  const localActiveIsNewUnsynced =
    Boolean(localActiveId) && localOnlyThreadIds.has(localActiveId as string);
  const localActiveExists =
    Boolean(localActiveId) && chatThreads.some((t) => t.id === localActiveId);
  const cloudActiveExists =
    Boolean(cloudActiveId) && chatThreads.some((t) => t.id === cloudActiveId);

  const activeThreadId =
    localActiveIsNewUnsynced && localActiveExists
      ? (localActiveId as string)
      : cloudActiveExists
        ? (cloudActiveId as string)
        : localActiveExists
          ? (localActiveId as string)
          : chatThreads[chatThreads.length - 1]?.id ?? null;
  const activeThread = activeThreadId
    ? chatThreads.find((t) => t.id === activeThreadId)
    : undefined;

  const reconciledQuestions = reconcileQuestionTagsWithTextbooks(questions, textbooks);
  const reconciledState = reconcileStateTagsWithTextbooks(stateItems, textbooks);
  const finalQuestions = reconciledQuestions.questions;
  const finalStateItems = reconciledState.items;
  const maxStateId = finalStateItems.reduce((acc, s) => Math.max(acc, s.id), 0);
  const maxPlanId = plans.reduce((acc, p) => Math.max(acc, p.id), 0);
  const maxQId = finalQuestions.reduce((acc, q) => Math.max(acc, q.id), 0);
  const maxSessionId = sessions.reduce((acc, s) => Math.max(acc, s.session_id), 0);

  const merged: LearnerStore = {
    ...local,
    version: 2,
    settings,
    textbooks,
    active_textbook_id: preferredTbId,
    active_textbook_ids: preferredActiveTbIds,
    state_items: finalStateItems,
    next_state_id: Math.max(local.next_state_id ?? 1, cloud.next_state_id ?? 1, maxStateId + 1),
    plans,
    next_plan_id: Math.max(local.next_plan_id ?? 1, cloud.next_plan_id ?? 1, maxPlanId + 1),
    questions: finalQuestions,
    next_question_id: Math.max(local.next_question_id ?? 1, cloud.next_question_id ?? 1, maxQId + 1),
    sessions,
    next_session_id: Math.max(local.next_session_id ?? 1, cloud.next_session_id ?? 1, maxSessionId + 1),
    chat_threads: chatThreads,
    active_thread_id: activeThreadId,
    active_chat: activeThread ? activeThread.messages : [],
  };

  return {
    merged,
    didPullCloudData: true,
    needsInitialPush:
      hasLocalOnlyChats ||
      hasLocalOnlyOrNewerState ||
      hasLocalOnlyOrNewerPlans ||
      reconciledState.changed ||
      hasLocalOnlyOrNewerQuestions ||
      reconciledQuestions.changed ||
      hasLocalOnlyOrNewerTextbooks ||
      hasLocalOnlyOrNewerSessions,
  };
}
