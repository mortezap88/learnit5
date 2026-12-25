import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type {
  ChatMessage,
  ChatMessageMetadata,
  ChatProposedQuestion,
  ChatThread,
  ChatThreadKind,
  InterpretationMarker,
  LearnerStore,
  PlanItem,
  PlanStatus,
  QuestionItem,
  QuestionReviewLog,
  QuestionStage,
  ReinterpretationSession,
  ReviewGrade,
  StateItem,
  StateScope,
  StateSourceType,
  StateStance,
  Textbook,
  TextbookRef,
} from '../../shared/types';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { normalizeTagList } from '../../shared/tagging';
import {
  type CloudCollectionSnapshot,
  type StoreSyncDiff,
  toSafeDocId,
} from './cloudSyncHelpers';

export { toSafeDocId };

// Blueprint limits synchronized verbatim with firebase-blueprint.json and firestore.rules
const TITLE_MAX = 160;
const SUBJECT_PATH_MAX = 200;
const TEXTBOOK_CONTENT_MAX = 400_000;
const STATE_TEXT_MAX = 600;
const PROMPT_MAX = 1200;
const ANSWER_MAX = 4000;
const HINT_MAX = 500;
const RULES_MAX = 1200;
const THREAD_TITLE_MAX = 120;
const MSG_TEXT_MAX = 100_000;
const TAGS_MAX = 20;
const PATHS_MAX = 12;
const LIST_ITEM_MAX = 120;
const ISO_MAX = 40;
const ID_MAX = 128;
const TEXTBOOK_REF_JSON_MAX = 1000;
const REVIEW_HISTORY_JSON_MAX = 25_000;
const MARKERS_JSON_MAX = 10_000;
const COMPACTED_SUMMARY_MAX = 50_000;
const PROPOSED_QUESTIONS_JSON_MAX = 50_000;
const METADATA_JSON_MAX = 60_000;
const SESSION_PAYLOAD_JSON_MAX = 150_000;
const QUERY_LIMIT = 1000;
const BATCH_LIMIT = 400;

function timestampToIso(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value;
  if (
    value &&
    typeof value === 'object' &&
    'toDate' in value &&
    typeof (value as { toDate: unknown }).toDate === 'function'
  ) {
    try {
      const date = (value as { toDate: () => Date }).toDate();
      if (date instanceof Date && !Number.isNaN(date.getTime())) {
        return date.toISOString();
      }
    } catch {
      // ignore invalid timestamp object
    }
  }
  return fallback;
}

function safeParseJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function clampStringList(items: string[] | undefined, maxCount: number): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim().slice(0, LIST_ITEM_MAX))
    .slice(0, maxCount);
}

function clampIdList(items: string[] | undefined, maxCount: number, prefix: string): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const id = toSafeDocId(raw, prefix);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
    if (out.length >= maxCount) break;
  }
  return out;
}

function clampNum(val: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function serializeTextbookRef(ref: TextbookRef | undefined): string | undefined {
  if (!ref || typeof ref.textbook_id !== 'string' || !ref.textbook_id.trim()) return undefined;
  const clean: TextbookRef = {
    textbook_id: ref.textbook_id.trim().slice(0, ID_MAX),
    textbook_title: (ref.textbook_title || '').trim().slice(0, TITLE_MAX),
    ...(typeof ref.section_hint === 'string' && ref.section_hint.trim()
      ? { section_hint: ref.section_hint.trim().slice(0, 200) }
      : {}),
  };
  const json = JSON.stringify(clean);
  return json.length <= TEXTBOOK_REF_JSON_MAX ? json : undefined;
}

function serializeReviewHistory(history: QuestionReviewLog[] | undefined): string | undefined {
  if (!Array.isArray(history) || history.length === 0) return undefined;
  let slice = history.slice(-150);
  let json = JSON.stringify(slice);
  while (json.length > REVIEW_HISTORY_JSON_MAX && slice.length > 0) {
    slice = slice.slice(Math.ceil(slice.length / 4));
    json = JSON.stringify(slice);
  }
  return json.length > 2 && json.length <= REVIEW_HISTORY_JSON_MAX ? json : undefined;
}

function serializeMarkers(markers: InterpretationMarker[] | undefined): string | undefined {
  if (!Array.isArray(markers) || markers.length === 0) return undefined;
  let slice = markers.slice(-100);
  let json = JSON.stringify(slice);
  while (json.length > MARKERS_JSON_MAX && slice.length > 0) {
    slice = slice.slice(1);
    json = JSON.stringify(slice);
  }
  return json.length > 2 && json.length <= MARKERS_JSON_MAX ? json : undefined;
}

function serializeProposedQuestions(items: ChatProposedQuestion[] | undefined): string | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  let json = JSON.stringify(items);
  if (json.length <= PROPOSED_QUESTIONS_JSON_MAX) return json;
  const trimmed = items.map((p) => ({
    ...p,
    prompt: (p.prompt || '').slice(0, 600),
    answer: (p.answer || '').slice(0, 1500),
    ...(p.hint ? { hint: p.hint.slice(0, 250) } : {}),
  }));
  json = JSON.stringify(trimmed);
  return json.length <= PROPOSED_QUESTIONS_JSON_MAX ? json : undefined;
}

function serializeMetadata(meta: ChatMessageMetadata | undefined): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  let json = JSON.stringify(meta);
  if (json.length <= METADATA_JSON_MAX) return json;
  // Progressively trim verbose prose fields (thinking_summary / web snippets) before dropping anything
  const compact: ChatMessageMetadata = {
    ...meta,
    ...(meta.thinking_summary ? { thinking_summary: meta.thinking_summary.slice(0, 4000) } : {}),
    ...(Array.isArray(meta.web_search_sources)
      ? {
          web_search_sources: meta.web_search_sources.slice(0, 12).map((src) => ({
            title: (src.title || '').slice(0, 200),
            url: (src.url || '').slice(0, 500),
            ...(src.snippet ? { snippet: src.snippet.slice(0, 240) } : {}),
          })),
        }
      : {}),
  };
  json = JSON.stringify(compact);
  if (json.length <= METADATA_JSON_MAX) return json;
  const minimal: ChatMessageMetadata = {
    ...compact,
    thinking_summary: undefined,
    retrieved_state: (compact.retrieved_state ?? []).slice(0, 40).map((s) => ({
      ...s,
      text: (s.text || '').slice(0, 200),
    })),
    retrieved_questions: (compact.retrieved_questions ?? []).slice(0, 25),
  };
  json = JSON.stringify(minimal);
  return json.length <= METADATA_JSON_MAX ? json : undefined;
}

function serializeSessionPayload(session: ReinterpretationSession): string {
  const full = JSON.stringify(session);
  if (full.length <= SESSION_PAYLOAD_JSON_MAX) return full;
  const trimmed: ReinterpretationSession = {
    ...session,
    added: (session.added ?? []).slice(0, 200),
    changed: (session.changed ?? []).slice(0, 200),
    removed: (session.removed ?? []).slice(0, 200),
    rejected: (session.rejected ?? []).slice(0, 100),
    proposed_questions: (session.proposed_questions ?? []).slice(0, 100),
  };
  const compact = JSON.stringify(trimmed);
  return compact.length <= SESSION_PAYLOAD_JSON_MAX ? compact : JSON.stringify({
    session_id: session.session_id,
    timestamp: session.timestamp,
    thread_id: session.thread_id ?? null,
    thread_title: session.thread_title ?? null,
    textbook_id: session.textbook_id ?? null,
    textbook_title: session.textbook_title ?? null,
    added: [],
    changed: [],
    removed: [],
    rejected: [],
    compacted_message_count: session.compacted_message_count ?? 0,
  });
}

const ALLOWED_STEERING_PRESETS = new Set([
  'auto',
  'workshop_study',
  'strict_critic',
  'concise_executive',
  'supportive',
]);
const ALLOWED_STATE_SCOPES = new Set(['personal', 'cognitive', 'domain', 'preference', 'project', 'meta']);
const ALLOWED_STATE_STANCES = new Set([
  'understood',
  'partial',
  'gap',
  'strength',
  'like',
  'dislike',
  'belief',
  'fact',
  'deferred',
]);
const ALLOWED_STATE_SOURCES = new Set(['manual', 'chat_inferred', 'reinterpreted', 'textbook_reaction']);
const ALLOWED_QUESTION_SOURCES = new Set(['textbook_extracted', 'chat_extracted', 'manual']);
const ALLOWED_QUESTION_STAGES = new Set(['2m', '20m', '2h', '1d', '3d', '1w', '2w', '1mo', 'mastered']);
const ALLOWED_GRADES = new Set(['again', 'hard', 'good', 'easy']);

function sanitizeSettingsPayload(uid: string, store: LearnerStore) {
  const s = store.settings;
  const preset = ALLOWED_STEERING_PRESETS.has(s.steering_preset) ? s.steering_preset : 'auto';
  const activeTbIds = clampIdList(
    Array.isArray(store.active_textbook_ids)
      ? store.active_textbook_ids
      : store.active_textbook_id
        ? [store.active_textbook_id]
        : [],
    20,
    'tb',
  );
  const activeThreadId =
    typeof store.active_thread_id === 'string' && store.active_thread_id.trim()
      ? toSafeDocId(store.active_thread_id, 'chat')
      : undefined;

  return {
    ownerId: uid,
    retrievalCapacity: s.retrieval_capacity === 100 || s.retrieval_capacity === 500 ? s.retrieval_capacity : 300,
    mode: s.mode === 'creative' ? 'creative' : 'strict',
    selectedModel: (s.selected_model || 'gpt-6.2-sol').trim().slice(0, 64) || 'gpt-6.2-sol',
    steeringPreset: preset,
    operatingRules: (s.operating_rules || '').slice(0, RULES_MAX),
    fontScale: clampNum(s.font_scale, 80, 150, 100),
    hideUserMessages: Boolean(s.hide_user_messages),
    hideThoughts: Boolean(s.hide_thoughts),
    theme: s.theme === 'light' ? 'light' : 'dark',
    ...(activeTbIds.length > 0 ? { activeTextbookIds: activeTbIds } : {}),
    ...(activeThreadId ? { activeThreadId } : {}),
    nextStateId: clampNum(store.next_state_id, 1, 1_000_000_000, 1),
    nextPlanId: clampNum(store.next_plan_id, 1, 1_000_000_000, 1),
    nextQuestionId: clampNum(store.next_question_id, 1, 1_000_000_000, 1),
    nextSessionId: clampNum(store.next_session_id, 1, 1_000_000_000, 1),
  };
}

function buildTextbookPayload(uid: string, tb: Textbook) {
  return {
    ownerId: uid,
    title: (tb.title || 'Untitled').trim().slice(0, TITLE_MAX) || 'Untitled',
    subjectPath: (tb.subject_path || '').slice(0, SUBJECT_PATH_MAX),
    domainTags: clampStringList(tb.domain_tags, TAGS_MAX),
    content: (tb.content || '').slice(0, TEXTBOOK_CONTENT_MAX),
    archived: Boolean(tb.archived),
    ...(tb.created_at?.trim() ? { createdAtIso: tb.created_at.trim().slice(0, ISO_MAX) } : {}),
    ...(tb.updated_at?.trim() ? { updatedAtIso: tb.updated_at.trim().slice(0, ISO_MAX) } : {}),
  };
}

function buildStateItemPayload(uid: string, item: StateItem) {
  const text = (item.text || '').trim().slice(0, STATE_TEXT_MAX);
  if (!text) return null;
  const textbookRefJson = serializeTextbookRef(item.textbook_ref);
  return {
    ownerId: uid,
    numericId: clampNum(item.id, 1, 1_000_000_000, 1),
    text,
    scope: ALLOWED_STATE_SCOPES.has(item.scope) ? item.scope : 'cognitive',
    stance: ALLOWED_STATE_STANCES.has(item.stance) ? item.stance : 'fact',
    sourceType: ALLOWED_STATE_SOURCES.has(item.source_type) ? item.source_type : 'manual',
    subjectPaths: clampStringList(item.subject_paths, PATHS_MAX),
    tags: clampStringList(item.tags, TAGS_MAX),
    ...(textbookRefJson ? { textbookRefJson } : {}),
    ...(typeof item.confidence === 'number' && Number.isFinite(item.confidence)
      ? { confidence: clampNum(item.confidence, 0, 1, 0.5) }
      : {}),
    ...(item.time_precision === 'date' || item.time_precision === 'datetime'
      ? { timePrecision: item.time_precision }
      : {}),
    ...(item.time_ref?.trim() ? { timeRef: item.time_ref.trim().slice(0, ISO_MAX) } : {}),
    ...(item.updated_at?.trim() ? { updatedAtIso: item.updated_at.trim().slice(0, ISO_MAX) } : {}),
  };
}

function buildPlanPayload(uid: string, plan: PlanItem) {
  const text = (plan.text || '').trim().slice(0, STATE_TEXT_MAX);
  if (!text) return null;
  const status: PlanStatus =
    plan.status === 'done' || plan.status === 'cancelled' ? plan.status : 'open';
  const sourceThreadId =
    typeof plan.source_thread_id === 'string' && plan.source_thread_id.trim()
      ? toSafeDocId(plan.source_thread_id, 'chat')
      : undefined;
  const recurrence =
    plan.recurrence === 'daily' ||
    plan.recurrence === 'weekly' ||
    plan.recurrence === 'monthly' ||
    plan.recurrence === 'yearly'
      ? plan.recurrence
      : 'once';
  const reminderDisabled = plan.reminder_minutes_before === null;
  const reminderMinutesBefore = reminderDisabled
    ? undefined
    : typeof plan.reminder_minutes_before === 'number' && Number.isFinite(plan.reminder_minutes_before)
      ? clampNum(Math.round(plan.reminder_minutes_before), 0, 10080, 45)
      : 45;
  return {
    ownerId: uid,
    numericId: clampNum(plan.id, 1, 1_000_000_000, 1),
    text,
    status,
    ...(plan.due_at?.trim() ? { dueAt: plan.due_at.trim().slice(0, ISO_MAX) } : {}),
    ...(plan.due_label?.trim() ? { dueLabel: plan.due_label.trim().slice(0, LIST_ITEM_MAX) } : {}),
    recurrence,
    ...(reminderDisabled ? { reminderDisabled: true } : { reminderMinutesBefore, reminderDisabled: false }),
    ...(plan.reminded_at?.trim() ? { remindedAt: plan.reminded_at.trim().slice(0, ISO_MAX) } : {}),
    ...(plan.last_completed_at?.trim()
      ? { lastCompletedAt: plan.last_completed_at.trim().slice(0, ISO_MAX) }
      : {}),
    tags: clampStringList(plan.tags, TAGS_MAX),
    ...(sourceThreadId ? { sourceThreadId } : {}),
    ...(plan.created_at?.trim() ? { createdAtIso: plan.created_at.trim().slice(0, ISO_MAX) } : {}),
    ...(plan.updated_at?.trim() ? { updatedAtIso: plan.updated_at.trim().slice(0, ISO_MAX) } : {}),
  };
}

function buildQuestionPayload(uid: string, q: QuestionItem) {
  const promptText = (q.prompt || '').trim().slice(0, PROMPT_MAX);
  const answerText = (q.answer || '').trim().slice(0, ANSWER_MAX);
  if (!promptText || !answerText) return null;
  const textbookRefJson = serializeTextbookRef(q.textbook_ref);
  const reviewHistoryJson = serializeReviewHistory(q.review_history);
  return {
    ownerId: uid,
    numericId: clampNum(q.id, 1, 1_000_000_000, 1),
    prompt: promptText,
    answer: answerText,
    ...(q.hint?.trim() ? { hint: q.hint.trim().slice(0, HINT_MAX) } : {}),
    source: ALLOWED_QUESTION_SOURCES.has(q.source) ? q.source : 'manual',
    subjectPaths: clampStringList(q.subject_paths, PATHS_MAX),
    tags: clampStringList(q.tags, TAGS_MAX),
    ...(textbookRefJson ? { textbookRefJson } : {}),
    ...(typeof q.linked_state_id === 'number' && Number.isFinite(q.linked_state_id) && q.linked_state_id >= 1
      ? { linkedStateId: clampNum(q.linked_state_id, 1, 1_000_000_000, 1) }
      : {}),
    ...(q.stage && ALLOWED_QUESTION_STAGES.has(q.stage) ? { stage: q.stage } : {}),
    repetitions: clampNum(q.repetitions, 0, 100_000, 0),
    intervalDays: clampNum(q.interval_days, 0, 100_000, 0),
    easeFactor: clampNum(q.ease_factor, 1.0, 5.0, 2.5),
    lapses: clampNum(q.lapses, 0, 100_000, 0),
    dueAt: (q.due_at || new Date().toISOString()).slice(0, ISO_MAX),
    ...(q.last_reviewed_at?.trim() ? { lastReviewedAt: q.last_reviewed_at.trim().slice(0, ISO_MAX) } : {}),
    ...(q.last_grade && ALLOWED_GRADES.has(q.last_grade) ? { lastGrade: q.last_grade } : {}),
    ...(reviewHistoryJson ? { reviewHistoryJson } : {}),
    ...(q.created_at?.trim() ? { createdAtIso: q.created_at.trim().slice(0, ISO_MAX) } : {}),
    ...(q.updated_at?.trim() ? { updatedAtIso: q.updated_at.trim().slice(0, ISO_MAX) } : {}),
  };
}

function buildSessionPayload(uid: string, session: ReinterpretationSession) {
  return {
    ownerId: uid,
    sessionId: clampNum(session.session_id, 1, 1_000_000_000, 1),
    timestamp: (session.timestamp || new Date().toISOString()).slice(0, ISO_MAX),
    payloadJson: serializeSessionPayload(session),
  };
}

function buildThreadPayload(uid: string, thread: ChatThread) {
  const tbIds = clampIdList(
    Array.isArray(thread.textbook_ids)
      ? thread.textbook_ids
      : thread.textbook_id
        ? [thread.textbook_id]
        : [],
    20,
    'tb',
  );
  const tbId = tbIds[0];
  const cs = thread.compacted_summary;
  const compactedFields =
    cs && typeof cs.text === 'string' && cs.text.trim()
      ? {
          compactedSummaryText: cs.text.trim().slice(0, COMPACTED_SUMMARY_MAX),
          compactedSummaryUpdatedAt: (cs.updated_at || new Date().toISOString()).slice(0, ISO_MAX),
          compactedSummarySessionId: clampNum(cs.session_id, 1, 1_000_000_000, 1),
          compactedSummaryCount: clampNum(cs.compacted_message_count, 0, 1_000_000, 0),
          ...(typeof cs.original_tokens === 'number' &&
          Number.isFinite(cs.original_tokens) &&
          cs.original_tokens >= 0
            ? {
                compactedSummaryOriginalTokens: clampNum(cs.original_tokens, 0, 100_000_000, 0),
              }
            : {}),
          ...(cs.original_tokens_partial === true
            ? { compactedSummaryOriginalTokensPartial: true }
            : {}),
          ...(typeof cs.compacted_tokens === 'number' &&
          Number.isFinite(cs.compacted_tokens) &&
          cs.compacted_tokens >= 0
            ? {
                compactedSummaryCompactedTokens: clampNum(cs.compacted_tokens, 0, 100_000_000, 0),
              }
            : {}),
          ...(typeof cs.auto === 'boolean' ? { compactedSummaryAuto: cs.auto } : {}),
        }
      : {};
  const interpretationMarkersJson = serializeMarkers(thread.interpretation_markers);
  return {
    ownerId: uid,
    title: (thread.title || 'New chat').trim().slice(0, THREAD_TITLE_MAX) || 'New chat',
    ...(thread.kind === 'past_review' ? { kind: 'past_review' as ChatThreadKind } : {}),
    ...(tbId ? { textbookId: tbId } : {}),
    ...(tbIds.length > 0 ? { textbookIds: tbIds } : {}),
    ...(thread.last_activity_at?.trim()
      ? { lastActivityAt: thread.last_activity_at.trim().slice(0, ISO_MAX) }
      : {}),
    ...(thread.interpreted_through_message_id?.trim()
      ? { interpretedThroughMessageId: toSafeDocId(thread.interpreted_through_message_id, 'msg') }
      : {}),
    ...(interpretationMarkersJson ? { interpretationMarkersJson } : {}),
    ...compactedFields,
    ...(thread.created_at?.trim() ? { createdAtIso: thread.created_at.trim().slice(0, ISO_MAX) } : {}),
    ...(thread.updated_at?.trim() ? { updatedAtIso: thread.updated_at.trim().slice(0, ISO_MAX) } : {}),
  };
}

function buildMessageExtras(msg: ChatMessage) {
  const proposedQuestionsJson = serializeProposedQuestions(msg.proposed_questions);
  const metadataJson = serializeMetadata(msg.metadata);
  return {
    ...(proposedQuestionsJson ? { proposedQuestionsJson } : {}),
    ...(metadataJson ? { metadataJson } : {}),
  };
}

function buildMessagePayload(uid: string, msg: ChatMessage) {
  const tbId = msg.textbook_id ? toSafeDocId(msg.textbook_id, 'tb') : undefined;
  return {
    ownerId: uid,
    role: msg.role === 'assistant' ? 'assistant' : 'user',
    text: (msg.text || '').slice(0, MSG_TEXT_MAX),
    ...(tbId ? { textbookId: tbId } : {}),
    timestamp: (msg.timestamp || new Date().toISOString()).slice(0, ISO_MAX),
    ...buildMessageExtras(msg),
  };
}

async function fetchExistingCreatedAtMap(
  collectionPath: string,
  uid: string,
  ...segments: string[]
): Promise<Map<string, unknown>> {
  const map = new Map<string, unknown>();
  try {
    const q = query(
      collection(db, segments[0], ...segments.slice(1)),
      where('ownerId', '==', uid),
      limit(QUERY_LIMIT),
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      map.set(d.id, d.data().createdAt);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, collectionPath);
  }
  return map;
}

const profileEnsuredUids = new Set<string>();
const profileEnsureInFlight = new Map<string, Promise<void>>();
const knownDocPaths = new Map<string, Set<string>>();

const SETTINGS_OPTIONAL_KEYS = [
  'activeTextbookIds',
  'activeThreadId',
  'nextStateId',
  'nextPlanId',
  'nextQuestionId',
  'nextSessionId',
];
const TEXTBOOK_OPTIONAL_KEYS = ['createdAtIso', 'updatedAtIso'];
const STATE_OPTIONAL_KEYS = ['textbookRefJson', 'confidence', 'timePrecision', 'timeRef', 'updatedAtIso'];
const PLAN_OPTIONAL_KEYS = [
  'dueAt',
  'dueLabel',
  'recurrence',
  'reminderMinutesBefore',
  'reminderDisabled',
  'remindedAt',
  'lastCompletedAt',
  'sourceThreadId',
  'createdAtIso',
  'updatedAtIso',
];
const QUESTION_OPTIONAL_KEYS = [
  'hint',
  'textbookRefJson',
  'linkedStateId',
  'stage',
  'lastReviewedAt',
  'lastGrade',
  'reviewHistoryJson',
  'createdAtIso',
  'updatedAtIso',
];
const THREAD_OPTIONAL_KEYS = [
  'kind',
  'textbookId',
  'textbookIds',
  'lastActivityAt',
  'interpretedThroughMessageId',
  'interpretationMarkersJson',
  'compactedSummaryText',
  'compactedSummaryUpdatedAt',
  'compactedSummarySessionId',
  'compactedSummaryCount',
  'compactedSummaryOriginalTokens',
  'compactedSummaryOriginalTokensPartial',
  'compactedSummaryCompactedTokens',
  'compactedSummaryAuto',
  'createdAtIso',
  'updatedAtIso',
];

function getKnownSet(uid: string): Set<string> {
  let set = knownDocPaths.get(uid);
  if (!set) {
    set = new Set<string>();
    knownDocPaths.set(uid, set);
  }
  return set;
}

function recordKnownDoc(uid: string, path: string): void {
  getKnownSet(uid).add(path);
}

function removeKnownDoc(uid: string, path: string): void {
  knownDocPaths.get(uid)?.delete(path);
}

/** Clears cached user profile & existing-doc metadata (call on sign-out). */
export function resetFirestoreSyncCache(uid?: string): void {
  if (uid) {
    profileEnsuredUids.delete(uid);
    profileEnsureInFlight.delete(uid);
    knownDocPaths.delete(uid);
  } else {
    profileEnsuredUids.clear();
    profileEnsureInFlight.clear();
    knownDocPaths.clear();
  }
}

function getFirestoreErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return '';
}

function isPermissionDenied(err: unknown): boolean {
  const code = getFirestoreErrorCode(err).toLowerCase();
  if (code === 'permission-denied') return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('permission-denied') || msg.includes('insufficient permissions');
}

function isNotFound(err: unknown): boolean {
  const code = getFirestoreErrorCode(err).toLowerCase();
  if (code === 'not-found') return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('no document to update') || msg.includes('not-found');
}

function buildUpdatePatch(
  fullPayload: Record<string, unknown>,
  immutableKeys: string[],
  optionalKeys: string[],
): Record<string, unknown> {
  const immutable = new Set(immutableKeys);
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fullPayload)) {
    if (immutable.has(k) || v === undefined) continue;
    patch[k] = v;
  }
  for (const optKey of optionalKeys) {
    if (!(optKey in fullPayload) || fullPayload[optKey] === undefined) {
      patch[optKey] = deleteField();
    }
  }
  patch.updatedAt = serverTimestamp();
  return patch;
}

/**
 * Zero-read fast upsert for mutable owner-scoped docs.
 * Uses setDoc on unseen docs and updateDoc on known docs, automatically falling back
 * once if the local cache disagrees with the server state (e.g. from another device).
 */
async function upsertMutableDoc(
  uid: string,
  ref: ReturnType<typeof doc>,
  path: string,
  fullPayload: Record<string, unknown>,
  immutableKeys: string[],
  optionalKeys: string[],
): Promise<void> {
  const isKnown = getKnownSet(uid).has(path);
  const updatePatch = buildUpdatePatch(fullPayload, immutableKeys, optionalKeys);
  try {
    if (isKnown) {
      try {
        await updateDoc(ref, updatePatch);
        recordKnownDoc(uid, path);
        return;
      } catch (err) {
        if (!isNotFound(err)) throw err;
        await setDoc(ref, {
          ...fullPayload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        recordKnownDoc(uid, path);
        return;
      }
    }

    try {
      await setDoc(ref, {
        ...fullPayload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      recordKnownDoc(uid, path);
      return;
    } catch (err) {
      if (!isPermissionDenied(err)) throw err;
      await updateDoc(ref, updatePatch);
      recordKnownDoc(uid, path);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

/** Ensures the owner profile document exists (required Master Gate parent for all subcollections). */
export async function ensureUserProfile(user: User, force = false): Promise<void> {
  if (!user.email) {
    throw new Error('Google account email is required for cloud sync.');
  }
  if (!force && profileEnsuredUids.has(user.uid)) {
    return;
  }
  const existingPromise = !force ? profileEnsureInFlight.get(user.uid) : undefined;
  if (existingPromise) {
    await existingPromise;
    return;
  }

  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  const payload = {
    ownerId: user.uid,
    displayName: (user.displayName || user.email.split('@')[0] || 'User').slice(0, 120),
    email: user.email.slice(0, 254),
    ...(user.photoURL ? { photoURL: user.photoURL.slice(0, 1000) } : {}),
  };

  const task = (async () => {
    try {
      await upsertMutableDoc(
        user.uid,
        ref,
        path,
        payload,
        ['ownerId'],
        ['photoURL'],
      );
      profileEnsuredUids.add(user.uid);
    } catch (err) {
      profileEnsuredUids.delete(user.uid);
      throw err;
    } finally {
      profileEnsureInFlight.delete(user.uid);
    }
  })();

  profileEnsureInFlight.set(user.uid, task);
  await task;
}

async function commitBatchedWrites(
  ops: Array<(batch: ReturnType<typeof writeBatch>) => void>,
  contextPath: string,
): Promise<void> {
  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const chunk = ops.slice(i, i + BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const apply of chunk) {
      apply(batch);
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, contextPath);
    }
  }
}

async function writeSettings(uid: string, store: LearnerStore): Promise<void> {
  const settingsPath = `users/${uid}/settings/app`;
  const settingsRef = doc(db, 'users', uid, 'settings', 'app');
  const settingsPayload = sanitizeSettingsPayload(uid, store);
  await upsertMutableDoc(
    uid,
    settingsRef,
    settingsPath,
    settingsPayload,
    ['ownerId'],
    SETTINGS_OPTIONAL_KEYS,
  );
}

/**
 * Uploads the entire workspace (settings, active selections, ID counters, notebooks,
 * My State, Question List with full review history, Session Audit Logs, and chat threads
 * with compacted summaries, markers, proposals, and metadata) to Firestore.
 */
export async function pushStoreToCloud(
  user: User,
  store: LearnerStore,
): Promise<{
  textbooks: number;
  stateItems: number;
  plans: number;
  questions: number;
  sessions: number;
  threads: number;
  newMessages: number;
}> {
  const uid = user.uid;
  await ensureUserProfile(user);

  // 1. Settings & workspace state
  await writeSettings(uid, store);

  // 2. Textbooks
  const existingTbCreatedAt = await fetchExistingCreatedAtMap(
    `users/${uid}/textbooks`,
    uid,
    'users',
    uid,
    'textbooks',
  );
  const tbOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  for (const tb of store.textbooks) {
    const safeId = toSafeDocId(tb.id, 'tb');
    const ref = doc(db, 'users', uid, 'textbooks', safeId);
    const existingCreatedAt = existingTbCreatedAt.get(safeId);
    const payload = buildTextbookPayload(uid, tb);
    tbOps.push((batch) =>
      batch.set(ref, {
        ...payload,
        createdAt: existingCreatedAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
  }
  if (tbOps.length > 0) {
    await commitBatchedWrites(tbOps, `users/${uid}/textbooks`);
    for (const tb of store.textbooks) recordKnownDoc(uid, `users/${uid}/textbooks/${toSafeDocId(tb.id, 'tb')}`);
  }

  // 3. My State items
  const existingStateCreatedAt = await fetchExistingCreatedAtMap(
    `users/${uid}/state_items`,
    uid,
    'users',
    uid,
    'state_items',
  );
  const stateOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  for (const item of store.state_items) {
    const payload = buildStateItemPayload(uid, item);
    if (!payload) continue;
    const safeId = toSafeDocId(`st_${item.id}`, 'st');
    const ref = doc(db, 'users', uid, 'state_items', safeId);
    const existingCreatedAt = existingStateCreatedAt.get(safeId);
    stateOps.push((batch) =>
      batch.set(ref, {
        ...payload,
        createdAt: existingCreatedAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
  }
  if (stateOps.length > 0) {
    await commitBatchedWrites(stateOps, `users/${uid}/state_items`);
    for (const item of store.state_items) {
      if ((item.text || '').trim()) {
        recordKnownDoc(uid, `users/${uid}/state_items/${toSafeDocId(`st_${item.id}`, 'st')}`);
      }
    }
  }

  // 3b. Plans
  const plans = Array.isArray(store.plans) ? store.plans : [];
  if (plans.length > 0) {
    const existingPlanCreatedAt = await fetchExistingCreatedAtMap(
      `users/${uid}/plans`,
      uid,
      'users',
      uid,
      'plans',
    );
    const planOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    for (const plan of plans) {
      const payload = buildPlanPayload(uid, plan);
      if (!payload) continue;
      const safeId = toSafeDocId(`pl_${plan.id}`, 'pl');
      const ref = doc(db, 'users', uid, 'plans', safeId);
      const existingCreatedAt = existingPlanCreatedAt.get(safeId);
      planOps.push((batch) =>
        batch.set(ref, {
          ...payload,
          createdAt: existingCreatedAt ?? serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
      );
    }
    if (planOps.length > 0) {
      await commitBatchedWrites(planOps, `users/${uid}/plans`);
      for (const plan of plans) {
        if ((plan.text || '').trim()) {
          recordKnownDoc(uid, `users/${uid}/plans/${toSafeDocId(`pl_${plan.id}`, 'pl')}`);
        }
      }
    }
  }

  // 4. Question List cards
  const existingQuestionCreatedAt = await fetchExistingCreatedAtMap(
    `users/${uid}/questions`,
    uid,
    'users',
    uid,
    'questions',
  );
  const qOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  for (const q of store.questions) {
    const payload = buildQuestionPayload(uid, q);
    if (!payload) continue;
    const safeId = toSafeDocId(`q_${q.id}`, 'q');
    const ref = doc(db, 'users', uid, 'questions', safeId);
    const existingCreatedAt = existingQuestionCreatedAt.get(safeId);
    qOps.push((batch) =>
      batch.set(ref, {
        ...payload,
        createdAt: existingCreatedAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
  }
  if (qOps.length > 0) {
    await commitBatchedWrites(qOps, `users/${uid}/questions`);
    for (const q of store.questions) {
      if ((q.prompt || '').trim() && (q.answer || '').trim()) {
        recordKnownDoc(uid, `users/${uid}/questions/${toSafeDocId(`q_${q.id}`, 'q')}`);
      }
    }
  }

  // 5. Reinterpretation Session Audit Logs
  const sessions = Array.isArray(store.sessions) ? store.sessions : [];
  if (sessions.length > 0) {
    const existingSessionCreatedAt = await fetchExistingCreatedAtMap(
      `users/${uid}/sessions`,
      uid,
      'users',
      uid,
      'sessions',
    );
    const sessOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
    for (const s of sessions) {
      if (!Number.isFinite(s.session_id) || s.session_id < 1) continue;
      const safeId = toSafeDocId(`sess_${s.session_id}`, 'sess');
      const ref = doc(db, 'users', uid, 'sessions', safeId);
      const existingCreatedAt = existingSessionCreatedAt.get(safeId);
      const payload = buildSessionPayload(uid, s);
      sessOps.push((batch) =>
        batch.set(ref, {
          ...payload,
          createdAt: existingCreatedAt ?? serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
      );
    }
    if (sessOps.length > 0) {
      await commitBatchedWrites(sessOps, `users/${uid}/sessions`);
      for (const s of sessions) {
        if (Number.isFinite(s.session_id) && s.session_id >= 1) {
          recordKnownDoc(uid, `users/${uid}/sessions/${toSafeDocId(`sess_${s.session_id}`, 'sess')}`);
        }
      }
    }
  }

  // 6. Chat threads (parent docs committed BEFORE message docs to satisfy Master Gate exists())
  const threads = Array.isArray(store.chat_threads) ? store.chat_threads : [];
  const existingThreadCreatedAt = await fetchExistingCreatedAtMap(
    `users/${uid}/chat_threads`,
    uid,
    'users',
    uid,
    'chat_threads',
  );
  const threadOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  for (const thread of threads) {
    const safeThreadId = toSafeDocId(thread.id, 'chat');
    const threadRef = doc(db, 'users', uid, 'chat_threads', safeThreadId);
    const existingCreatedAt = existingThreadCreatedAt.get(safeThreadId);
    const payload = buildThreadPayload(uid, thread);
    threadOps.push((batch) =>
      batch.set(threadRef, {
        ...payload,
        createdAt: existingCreatedAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
  }
  if (threadOps.length > 0) {
    await commitBatchedWrites(threadOps, `users/${uid}/chat_threads`);
    for (const thread of threads) {
      recordKnownDoc(uid, `users/${uid}/chat_threads/${toSafeDocId(thread.id, 'chat')}`);
    }
  }

  // 7. Chat messages (create missing, update proposals/metadata on existing)
  const msgOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  let newMessages = 0;
  for (const thread of threads) {
    const safeThreadId = toSafeDocId(thread.id, 'chat');
    const threadMessages = thread.messages ?? [];
    if (threadMessages.length === 0) continue;
    const existingMsgIds = existingThreadCreatedAt.has(safeThreadId)
      ? await fetchExistingCreatedAtMap(
          `users/${uid}/chat_threads/${safeThreadId}/messages`,
          uid,
          'users',
          uid,
          'chat_threads',
          safeThreadId,
          'messages',
        )
      : new Map<string, unknown>();

    for (const msg of threadMessages) {
      if (msg.role === 'assistant' && !(msg.text || '').trim()) continue;
      const safeMsgId = toSafeDocId(msg.id, 'msg');
      const msgRef = doc(db, 'users', uid, 'chat_threads', safeThreadId, 'messages', safeMsgId);
      if (existingMsgIds.has(safeMsgId)) {
        const extras = buildMessageExtras(msg);
        if (Object.keys(extras).length > 0) {
          msgOps.push((batch) => batch.update(msgRef, extras));
        }
      } else {
        const payload = buildMessagePayload(uid, msg);
        msgOps.push((batch) =>
          batch.set(msgRef, {
            ...payload,
            createdAt: serverTimestamp(),
          }),
        );
        newMessages += 1;
      }
      recordKnownDoc(uid, `users/${uid}/chat_threads/${safeThreadId}/messages/${safeMsgId}`);
    }
  }
  if (msgOps.length > 0) {
    await commitBatchedWrites(msgOps, `users/${uid}/chat_threads/messages`);
  }

  return {
    textbooks: store.textbooks.length,
    stateItems: store.state_items.length,
    plans: plans.length,
    questions: store.questions.length,
    sessions: sessions.length,
    threads: threads.length,
    newMessages,
  };
}

/**
 * Incrementally writes ONLY added, modified, or deleted documents to Firestore in parallel
 * with zero pre-read collection scans, keeping real-time saves immediate and non-blocking.
 */
export async function syncStoreDiffToCloud(
  user: User,
  store: LearnerStore,
  diff: StoreSyncDiff,
): Promise<{
  writes: number;
  deletes: number;
}> {
  if (!diff.hasAnyChange) {
    return { writes: 0, deletes: 0 };
  }
  const uid = user.uid;
  await ensureUserProfile(user);

  let writes = 0;
  let deletes = 0;
  const threads = Array.isArray(store.chat_threads) ? store.chat_threads : [];
  const threadsBySafeId = new Map<string, ChatThread>();
  for (const t of threads) {
    threadsBySafeId.set(toSafeDocId(t.id, 'chat'), t);
  }

  const upsertSingleThread = async (thread: ChatThread): Promise<void> => {
    const safeThreadId = toSafeDocId(thread.id, 'chat');
    const path = `users/${uid}/chat_threads/${safeThreadId}`;
    const ref = doc(db, 'users', uid, 'chat_threads', safeThreadId);
    const payload = buildThreadPayload(uid, thread);
    await upsertMutableDoc(uid, ref, path, payload, ['ownerId'], THREAD_OPTIONAL_KEYS);
  };

  const independentTasks: Array<Promise<void>> = [];

  // 1. Settings & workspace state
  if (diff.settingsChanged) {
    independentTasks.push(
      writeSettings(uid, store).then(() => {
        writes += 1;
      }),
    );
  }

  // 2. Textbooks (including newly created empty notebooks)
  if (diff.upsertTextbookIds.size > 0) {
    for (const tb of store.textbooks) {
      const safeId = toSafeDocId(tb.id, 'tb');
      if (!diff.upsertTextbookIds.has(safeId)) continue;
      const path = `users/${uid}/textbooks/${safeId}`;
      const ref = doc(db, 'users', uid, 'textbooks', safeId);
      const payload = buildTextbookPayload(uid, tb);
      independentTasks.push(
        upsertMutableDoc(uid, ref, path, payload, ['ownerId'], TEXTBOOK_OPTIONAL_KEYS).then(() => {
          writes += 1;
        }),
      );
    }
  }
  for (const safeId of diff.deletedTextbookIds) {
    const path = `users/${uid}/textbooks/${safeId}`;
    independentTasks.push(
      deleteDoc(doc(db, 'users', uid, 'textbooks', safeId))
        .then(() => {
          removeKnownDoc(uid, path);
          deletes += 1;
        })
        .catch((err) => handleFirestoreError(err, OperationType.DELETE, path)),
    );
  }

  // 3. My State items
  if (diff.upsertStateItemIds.size > 0) {
    for (const item of store.state_items) {
      const safeId = toSafeDocId(`st_${item.id}`, 'st');
      if (!diff.upsertStateItemIds.has(safeId)) continue;
      const payload = buildStateItemPayload(uid, item);
      if (!payload) continue;
      const path = `users/${uid}/state_items/${safeId}`;
      const ref = doc(db, 'users', uid, 'state_items', safeId);
      independentTasks.push(
        upsertMutableDoc(
          uid,
          ref,
          path,
          payload,
          ['ownerId', 'numericId'],
          STATE_OPTIONAL_KEYS,
        ).then(() => {
          writes += 1;
        }),
      );
    }
  }
  for (const safeId of diff.deletedStateItemIds) {
    const path = `users/${uid}/state_items/${safeId}`;
    independentTasks.push(
      deleteDoc(doc(db, 'users', uid, 'state_items', safeId))
        .then(() => {
          removeKnownDoc(uid, path);
          deletes += 1;
        })
        .catch((err) => handleFirestoreError(err, OperationType.DELETE, path)),
    );
  }

  // 3b. Plans
  if (diff.upsertPlanIds.size > 0) {
    for (const plan of store.plans ?? []) {
      const safeId = toSafeDocId(`pl_${plan.id}`, 'pl');
      if (!diff.upsertPlanIds.has(safeId)) continue;
      const payload = buildPlanPayload(uid, plan);
      if (!payload) continue;
      const path = `users/${uid}/plans/${safeId}`;
      const ref = doc(db, 'users', uid, 'plans', safeId);
      independentTasks.push(
        upsertMutableDoc(
          uid,
          ref,
          path,
          payload,
          ['ownerId', 'numericId'],
          PLAN_OPTIONAL_KEYS,
        ).then(() => {
          writes += 1;
        }),
      );
    }
  }
  for (const safeId of diff.deletedPlanIds) {
    const path = `users/${uid}/plans/${safeId}`;
    independentTasks.push(
      deleteDoc(doc(db, 'users', uid, 'plans', safeId))
        .then(() => {
          removeKnownDoc(uid, path);
          deletes += 1;
        })
        .catch((err) => handleFirestoreError(err, OperationType.DELETE, path)),
    );
  }

  // 4. Question List cards
  if (diff.upsertQuestionIds.size > 0) {
    for (const q of store.questions) {
      const safeId = toSafeDocId(`q_${q.id}`, 'q');
      if (!diff.upsertQuestionIds.has(safeId)) continue;
      const payload = buildQuestionPayload(uid, q);
      if (!payload) continue;
      const path = `users/${uid}/questions/${safeId}`;
      const ref = doc(db, 'users', uid, 'questions', safeId);
      independentTasks.push(
        upsertMutableDoc(
          uid,
          ref,
          path,
          payload,
          ['ownerId', 'numericId'],
          QUESTION_OPTIONAL_KEYS,
        ).then(() => {
          writes += 1;
        }),
      );
    }
  }
  for (const safeId of diff.deletedQuestionIds) {
    const path = `users/${uid}/questions/${safeId}`;
    independentTasks.push(
      deleteDoc(doc(db, 'users', uid, 'questions', safeId))
        .then(() => {
          removeKnownDoc(uid, path);
          deletes += 1;
        })
        .catch((err) => handleFirestoreError(err, OperationType.DELETE, path)),
    );
  }

  // 5. Reinterpretation Session Audit Logs
  if (diff.upsertSessionIds.size > 0) {
    for (const s of store.sessions ?? []) {
      const safeId = toSafeDocId(`sess_${s.session_id}`, 'sess');
      if (!diff.upsertSessionIds.has(safeId)) continue;
      const path = `users/${uid}/sessions/${safeId}`;
      const ref = doc(db, 'users', uid, 'sessions', safeId);
      const payload = buildSessionPayload(uid, s);
      independentTasks.push(
        upsertMutableDoc(uid, ref, path, payload, ['ownerId', 'sessionId'], []).then(() => {
          writes += 1;
        }),
      );
    }
  }
  for (const safeId of diff.deletedSessionIds) {
    const path = `users/${uid}/sessions/${safeId}`;
    independentTasks.push(
      deleteDoc(doc(db, 'users', uid, 'sessions', safeId))
        .then(() => {
          removeKnownDoc(uid, path);
          deletes += 1;
        })
        .catch((err) => handleFirestoreError(err, OperationType.DELETE, path)),
    );
  }

  // 6. Chat threads (parent docs MUST complete before child messages are created)
  const threadUpsertTasks: Array<Promise<void>> = [];
  if (diff.upsertThreadIds.size > 0) {
    for (const thread of threads) {
      const safeThreadId = toSafeDocId(thread.id, 'chat');
      if (!diff.upsertThreadIds.has(safeThreadId)) continue;
      threadUpsertTasks.push(
        upsertSingleThread(thread).then(() => {
          writes += 1;
        }),
      );
    }
  }

  // Run threads + messages chain in parallel with all other collections
  const chatPipeline = (async () => {
    if (threadUpsertTasks.length > 0) {
      await Promise.all(threadUpsertTasks);
    }

    // 7. New & updated messages
    if (diff.newMessagesByThread.size > 0 || diff.updatedMessagesByThread.size > 0) {
      const targetThreadIds = new Set<string>([
        ...diff.newMessagesByThread.keys(),
        ...diff.updatedMessagesByThread.keys(),
      ]);
      const msgTasks: Array<Promise<void>> = [];
      for (const safeThreadId of targetThreadIds) {
        const thread = threadsBySafeId.get(safeThreadId);
        if (!thread) continue;
        const newIds = diff.newMessagesByThread.get(safeThreadId) ?? new Set<string>();
        const updIds = diff.updatedMessagesByThread.get(safeThreadId) ?? new Set<string>();
        if (newIds.size === 0 && updIds.size === 0) continue;

        for (const msg of thread.messages ?? []) {
          const safeMsgId = toSafeDocId(msg.id, 'msg');
          const isNew = newIds.has(safeMsgId);
          const isUpd = updIds.has(safeMsgId);
          if (!isNew && !isUpd) continue;
          if (msg.role === 'assistant' && !(msg.text || '').trim()) continue;

          const msgPath = `users/${uid}/chat_threads/${safeThreadId}/messages/${safeMsgId}`;
          const msgRef = doc(db, 'users', uid, 'chat_threads', safeThreadId, 'messages', safeMsgId);
          const isKnownMsg = getKnownSet(uid).has(msgPath);

          const writeMessage = async () => {
            if (isUpd || isKnownMsg) {
              const extras = buildMessageExtras(msg);
              const extraPatch: Record<string, unknown> = {
                ...extras,
                ...(!('proposedQuestionsJson' in extras) ? { proposedQuestionsJson: deleteField() } : {}),
                ...(!('metadataJson' in extras) ? { metadataJson: deleteField() } : {}),
              };
              try {
                await updateDoc(msgRef, extraPatch);
                recordKnownDoc(uid, msgPath);
                writes += 1;
                return;
              } catch (err) {
                if (!isNotFound(err)) throw err;
              }
            }

            const payload = buildMessagePayload(uid, msg);
            try {
              await setDoc(msgRef, {
                ...payload,
                createdAt: serverTimestamp(),
              });
              recordKnownDoc(uid, msgPath);
              writes += 1;
            } catch (err) {
              if (!isPermissionDenied(err)) throw err;
              // Retry once after ensuring parent user profile & thread doc exist on server.
              await ensureUserProfile(user, true);
              await upsertSingleThread(thread);
              try {
                await setDoc(msgRef, {
                  ...payload,
                  createdAt: serverTimestamp(),
                });
                recordKnownDoc(uid, msgPath);
                writes += 1;
              } catch (retryErr) {
                // If message already exists (immutable fields), update only mutable extras.
                if (!isPermissionDenied(retryErr)) throw retryErr;
                const extras = buildMessageExtras(msg);
                if (Object.keys(extras).length > 0) {
                  await updateDoc(msgRef, extras);
                  recordKnownDoc(uid, msgPath);
                  writes += 1;
                } else {
                  recordKnownDoc(uid, msgPath);
                }
              }
            }
          };

          msgTasks.push(
            writeMessage().catch((err) => handleFirestoreError(err, OperationType.WRITE, msgPath)),
          );
        }
      }
      if (msgTasks.length > 0) {
        await Promise.all(msgTasks);
      }
    }

    // 8. Deleted messages & deleted threads (delete messages first, then parent thread doc)
    if (diff.deletedMessagesByThread.size > 0) {
      const delMsgTasks: Array<Promise<void>> = [];
      for (const [safeThreadId, msgIds] of diff.deletedMessagesByThread.entries()) {
        for (const safeMsgId of msgIds) {
          const msgPath = `users/${uid}/chat_threads/${safeThreadId}/messages/${safeMsgId}`;
          delMsgTasks.push(
            deleteDoc(doc(db, 'users', uid, 'chat_threads', safeThreadId, 'messages', safeMsgId))
              .then(() => {
                removeKnownDoc(uid, msgPath);
                deletes += 1;
              })
              .catch((err) => handleFirestoreError(err, OperationType.DELETE, msgPath)),
          );
        }
      }
      if (delMsgTasks.length > 0) {
        await Promise.all(delMsgTasks);
      }
    }

    if (diff.deletedThreadIds.length > 0) {
      const delThreadTasks = diff.deletedThreadIds.map((safeThreadId) => {
        const path = `users/${uid}/chat_threads/${safeThreadId}`;
        return deleteDoc(doc(db, 'users', uid, 'chat_threads', safeThreadId))
          .then(() => {
            removeKnownDoc(uid, path);
            deletes += 1;
          })
          .catch((err) => handleFirestoreError(err, OperationType.DELETE, path));
      });
      await Promise.all(delThreadTasks);
    }
  })();

  await Promise.all([...independentTasks, chatPipeline]);

  return { writes, deletes };
}

/** Pulls all owner-scoped records from Firestore with full field fidelity. */
export async function pullCloudSnapshot(
  user: User,
  currentStore: LearnerStore,
): Promise<{
  cloudStore: LearnerStore;
  snapshot: CloudCollectionSnapshot;
}> {
  const uid = user.uid;
  const nowIso = new Date().toISOString();

  let hasSettings = false;
  let settings = currentStore.settings;
  let cloudActiveTbIds: string[] = [];
  let cloudActiveThreadId: string | null = null;
  let cloudNextStateId = currentStore.next_state_id;
  let cloudNextPlanId = currentStore.next_plan_id ?? 1;
  let cloudNextQuestionId = currentStore.next_question_id;
  let cloudNextSessionId = currentStore.next_session_id;

  try {
    const snap = await getDoc(doc(db, 'users', uid, 'settings', 'app'));
    if (snap.exists()) {
      hasSettings = true;
      recordKnownDoc(uid, `users/${uid}/settings/app`);
      const d = snap.data();
      settings = {
        ...currentStore.settings,
        retrieval_capacity:
          d.retrievalCapacity === 100 || d.retrievalCapacity === 500 ? d.retrievalCapacity : 300,
        mode: d.mode === 'creative' ? 'creative' : 'strict',
        selected_model:
          d.selectedModel === 'gpt-6-luna' ||
          d.selectedModel === 'gpt-6.2-sol' ||
          d.selectedModel === 'deepseek-v4.1-flash-1214'
            ? d.selectedModel
            : currentStore.settings.selected_model,
        steering_preset: d.steeringPreset ?? currentStore.settings.steering_preset,
        operating_rules:
          typeof d.operatingRules === 'string'
            ? d.operatingRules
            : currentStore.settings.operating_rules,
        font_scale: typeof d.fontScale === 'number' ? d.fontScale : currentStore.settings.font_scale,
        hide_user_messages:
          typeof d.hideUserMessages === 'boolean'
            ? d.hideUserMessages
            : currentStore.settings.hide_user_messages,
        hide_thoughts:
          typeof d.hideThoughts === 'boolean'
            ? d.hideThoughts
            : currentStore.settings.hide_thoughts,
        theme: d.theme === 'light' ? 'light' : 'dark',
      };
      if (Array.isArray(d.activeTextbookIds)) {
        cloudActiveTbIds = d.activeTextbookIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      }
      if (typeof d.activeThreadId === 'string' && d.activeThreadId.trim()) {
        cloudActiveThreadId = d.activeThreadId.trim();
      }
      if (typeof d.nextStateId === 'number' && d.nextStateId >= 1) {
        cloudNextStateId = d.nextStateId;
      }
      if (typeof d.nextPlanId === 'number' && d.nextPlanId >= 1) {
        cloudNextPlanId = d.nextPlanId;
      }
      if (typeof d.nextQuestionId === 'number' && d.nextQuestionId >= 1) {
        cloudNextQuestionId = d.nextQuestionId;
      }
      if (typeof d.nextSessionId === 'number' && d.nextSessionId >= 1) {
        cloudNextSessionId = d.nextSessionId;
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}/settings/app`);
  }

  let hasTextbooks = false;
  let textbooks: Textbook[] = currentStore.textbooks;
  try {
    const q = query(
      collection(db, 'users', uid, 'textbooks'),
      where('ownerId', '==', uid),
      limit(QUERY_LIMIT),
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      hasTextbooks = true;
      textbooks = snap.docs.map((docSnap) => {
        recordKnownDoc(uid, `users/${uid}/textbooks/${docSnap.id}`);
        const d = docSnap.data();
        const createdAt =
          typeof d.createdAtIso === 'string' && d.createdAtIso
            ? d.createdAtIso
            : timestampToIso(d.createdAt, nowIso);
        const updatedAt =
          typeof d.updatedAtIso === 'string' && d.updatedAtIso
            ? d.updatedAtIso
            : timestampToIso(d.updatedAt, createdAt);
        return {
          id: docSnap.id,
          title: typeof d.title === 'string' ? d.title : 'Untitled',
          subject_path: typeof d.subjectPath === 'string' ? d.subjectPath : 'general-study',
          domain_tags: Array.isArray(d.domainTags) ? d.domainTags : [],
          content: typeof d.content === 'string' ? d.content : '',
          archived: Boolean(d.archived),
          created_at: createdAt,
          updated_at: updatedAt,
        };
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/textbooks`);
  }

  let hasStateItems = false;
  let stateItems: StateItem[] = currentStore.state_items;
  try {
    const q = query(
      collection(db, 'users', uid, 'state_items'),
      where('ownerId', '==', uid),
      limit(QUERY_LIMIT),
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      hasStateItems = true;
      stateItems = snap.docs
        .map((docSnap) => {
          recordKnownDoc(uid, `users/${uid}/state_items/${docSnap.id}`);
          const d = docSnap.data();
          const textbookRef = safeParseJson<TextbookRef>(d.textbookRefJson);
          return {
            id: typeof d.numericId === 'number' ? d.numericId : 1,
            text: typeof d.text === 'string' ? d.text : '',
            scope: (d.scope as StateScope) ?? 'cognitive',
            stance: (d.stance as StateStance) ?? 'fact',
            source_type: (d.sourceType as StateSourceType) ?? 'manual',
            subject_paths: Array.isArray(d.subjectPaths) ? d.subjectPaths : [],
            tags: Array.isArray(d.tags) ? d.tags : [],
            ...(textbookRef && typeof textbookRef.textbook_id === 'string' ? { textbook_ref: textbookRef } : {}),
            ...(typeof d.confidence === 'number' ? { confidence: d.confidence } : {}),
            ...(d.timePrecision === 'date' || d.timePrecision === 'datetime'
              ? { time_precision: d.timePrecision }
              : {}),
            ...(typeof d.timeRef === 'string' && d.timeRef.trim()
              ? { time_ref: d.timeRef.trim() }
              : {}),
            updated_at:
              typeof d.updatedAtIso === 'string' && d.updatedAtIso
                ? d.updatedAtIso
                : timestampToIso(d.updatedAt, timestampToIso(d.createdAt, nowIso)),
          };
        })
        .sort((a, b) => a.id - b.id);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/state_items`);
  }

  let hasPlans = false;
  let plans: PlanItem[] = currentStore.plans ?? [];
  try {
    const q = query(
      collection(db, 'users', uid, 'plans'),
      where('ownerId', '==', uid),
      limit(QUERY_LIMIT),
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      hasPlans = true;
      plans = snap.docs
        .map((docSnap) => {
          recordKnownDoc(uid, `users/${uid}/plans/${docSnap.id}`);
          const d = docSnap.data();
          const createdAt =
            typeof d.createdAtIso === 'string' && d.createdAtIso
              ? d.createdAtIso
              : timestampToIso(d.createdAt, nowIso);
          const updatedAt =
            typeof d.updatedAtIso === 'string' && d.updatedAtIso
              ? d.updatedAtIso
              : timestampToIso(d.updatedAt, createdAt);
          const status: PlanStatus =
            d.status === 'done' || d.status === 'cancelled' ? d.status : 'open';
          const recurrence =
            d.recurrence === 'daily' ||
            d.recurrence === 'weekly' ||
            d.recurrence === 'monthly' ||
            d.recurrence === 'yearly'
              ? d.recurrence
              : 'once';
          const reminder_minutes_before =
            d.reminderDisabled === true
              ? null
              : typeof d.reminderMinutesBefore === 'number' && Number.isFinite(d.reminderMinutesBefore)
                ? d.reminderMinutesBefore
                : 45;
          return {
            id: typeof d.numericId === 'number' ? d.numericId : 1,
            text: typeof d.text === 'string' ? d.text : '',
            status,
            due_at: typeof d.dueAt === 'string' && d.dueAt.trim() ? d.dueAt.trim() : null,
            ...(typeof d.dueLabel === 'string' && d.dueLabel.trim()
              ? { due_label: d.dueLabel.trim() }
              : {}),
            recurrence,
            reminder_minutes_before,
            reminded_at:
              typeof d.remindedAt === 'string' && d.remindedAt.trim() ? d.remindedAt.trim() : null,
            ...(typeof d.lastCompletedAt === 'string' && d.lastCompletedAt.trim()
              ? { last_completed_at: d.lastCompletedAt.trim() }
              : {}),
            tags: Array.isArray(d.tags) ? d.tags : [],
            source_thread_id:
              typeof d.sourceThreadId === 'string' && d.sourceThreadId.trim()
                ? d.sourceThreadId.trim()
                : null,
            created_at: createdAt,
            updated_at: updatedAt,
          };
        })
        .sort((a, b) => a.id - b.id);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/plans`);
  }

  let hasQuestions = false;
  let questions: QuestionItem[] = currentStore.questions;
  try {
    const q = query(
      collection(db, 'users', uid, 'questions'),
      where('ownerId', '==', uid),
      limit(QUERY_LIMIT),
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      hasQuestions = true;
      questions = snap.docs
        .map((docSnap) => {
          recordKnownDoc(uid, `users/${uid}/questions/${docSnap.id}`);
          const d = docSnap.data();
          const createdAt =
            typeof d.createdAtIso === 'string' && d.createdAtIso
              ? d.createdAtIso
              : timestampToIso(d.createdAt, nowIso);
          const updatedAt =
            typeof d.updatedAtIso === 'string' && d.updatedAtIso
              ? d.updatedAtIso
              : timestampToIso(d.updatedAt, createdAt);
          const textbookRef = safeParseJson<TextbookRef>(d.textbookRefJson);
          const reviewHistory = safeParseJson<QuestionReviewLog[]>(d.reviewHistoryJson);
          return {
            id: typeof d.numericId === 'number' ? d.numericId : 1,
            prompt: typeof d.prompt === 'string' ? d.prompt : '',
            answer: typeof d.answer === 'string' ? d.answer : '',
            ...(typeof d.hint === 'string' ? { hint: d.hint } : {}),
            source: d.source ?? 'manual',
            subject_paths: Array.isArray(d.subjectPaths) ? d.subjectPaths : [],
            tags: Array.isArray(d.tags)
              ? normalizeTagList(d.tags, {
                  forbidPersonalTag: true,
                  preserveExactTags: textbookRef?.textbook_title ? [textbookRef.textbook_title] : undefined,
                })
              : [],
            ...(textbookRef && typeof textbookRef.textbook_id === 'string' ? { textbook_ref: textbookRef } : {}),
            ...(typeof d.linkedStateId === 'number' ? { linked_state_id: d.linkedStateId } : {}),
            ...(d.stage ? { stage: d.stage as QuestionStage } : {}),
            repetitions: typeof d.repetitions === 'number' ? d.repetitions : 0,
            interval_days: typeof d.intervalDays === 'number' ? d.intervalDays : 0,
            ease_factor: typeof d.easeFactor === 'number' ? d.easeFactor : 2.5,
            lapses: typeof d.lapses === 'number' ? d.lapses : 0,
            due_at: typeof d.dueAt === 'string' ? d.dueAt : nowIso,
            last_reviewed_at:
              typeof d.lastReviewedAt === 'string' && d.lastReviewedAt ? d.lastReviewedAt : null,
            last_grade:
              typeof d.lastGrade === 'string' && ALLOWED_GRADES.has(d.lastGrade)
                ? (d.lastGrade as ReviewGrade)
                : null,
            review_history: Array.isArray(reviewHistory) ? reviewHistory : [],
            created_at: createdAt,
            updated_at: updatedAt,
          };
        })
        .sort((a, b) => a.id - b.id);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/questions`);
  }

  let hasSessions = false;
  let sessions: ReinterpretationSession[] = currentStore.sessions ?? [];
  try {
    const sq = query(
      collection(db, 'users', uid, 'sessions'),
      where('ownerId', '==', uid),
      limit(QUERY_LIMIT),
    );
    const snap = await getDocs(sq);
    if (!snap.empty) {
      hasSessions = true;
      const loaded: ReinterpretationSession[] = [];
      for (const docSnap of snap.docs) {
        recordKnownDoc(uid, `users/${uid}/sessions/${docSnap.id}`);
        const d = docSnap.data();
        const parsed = safeParseJson<ReinterpretationSession>(d.payloadJson);
        if (parsed && typeof parsed.session_id === 'number') {
          loaded.push(parsed);
        }
      }
      loaded.sort((a, b) => b.session_id - a.session_id);
      sessions = loaded;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/sessions`);
  }

  let hasChatThreads = false;
  let chatThreads: ChatThread[] = currentStore.chat_threads;
  try {
    const tq = query(
      collection(db, 'users', uid, 'chat_threads'),
      where('ownerId', '==', uid),
      limit(QUERY_LIMIT),
    );
    const threadSnap = await getDocs(tq);
    if (!threadSnap.empty) {
      hasChatThreads = true;
      const loadedThreads: ChatThread[] = [];
      const localThreadsById = new Map<string, ChatThread>();
      for (const lt of currentStore.chat_threads ?? []) {
        localThreadsById.set(toSafeDocId(lt.id, 'chat'), lt);
      }
      for (const tDoc of threadSnap.docs) {
        recordKnownDoc(uid, `users/${uid}/chat_threads/${tDoc.id}`);
        const td = tDoc.data();
        let messages: ChatMessage[] = [];
        try {
          const mq = query(
            collection(db, 'users', uid, 'chat_threads', tDoc.id, 'messages'),
            where('ownerId', '==', uid),
            limit(QUERY_LIMIT),
          );
          const msgSnap = await getDocs(mq);
          messages = msgSnap.docs
            .map((mDoc) => {
              recordKnownDoc(uid, `users/${uid}/chat_threads/${tDoc.id}/messages/${mDoc.id}`);
              const md = mDoc.data();
              const proposedQuestions = safeParseJson<ChatProposedQuestion[]>(md.proposedQuestionsJson);
              const metadata = safeParseJson<ChatMessageMetadata>(md.metadataJson);
              return {
                id: mDoc.id,
                role: md.role === 'assistant' ? ('assistant' as const) : ('user' as const),
                text: typeof md.text === 'string' ? md.text : '',
                timestamp:
                  typeof md.timestamp === 'string'
                    ? md.timestamp
                    : timestampToIso(md.createdAt, nowIso),
                textbook_id: typeof md.textbookId === 'string' ? md.textbookId : null,
                ...(Array.isArray(proposedQuestions) ? { proposed_questions: proposedQuestions } : {}),
                ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
              };
            })
            .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        } catch (msgErr) {
          console.error(`Failed to load messages for thread ${tDoc.id}:`, msgErr);
          const fallbackThread = localThreadsById.get(toSafeDocId(tDoc.id, 'chat'));
          messages = fallbackThread?.messages ? [...fallbackThread.messages] : [];
        }

        const tbId = typeof td.textbookId === 'string' ? td.textbookId : null;
        const tbIds = Array.isArray(td.textbookIds)
          ? td.textbookIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : tbId
            ? [tbId]
            : [];
        const createdAt =
          typeof td.createdAtIso === 'string' && td.createdAtIso
            ? td.createdAtIso
            : timestampToIso(td.createdAt, messages[0]?.timestamp ?? nowIso);
        const updatedAt =
          typeof td.updatedAtIso === 'string' && td.updatedAtIso
            ? td.updatedAtIso
            : timestampToIso(td.updatedAt, messages[messages.length - 1]?.timestamp ?? createdAt);
        const lastActivityAt =
          typeof td.lastActivityAt === 'string' && td.lastActivityAt
            ? td.lastActivityAt
            : messages[messages.length - 1]?.timestamp ?? updatedAt;
        const markers = safeParseJson<InterpretationMarker[]>(td.interpretationMarkersJson);
        const compactedSummary =
          typeof td.compactedSummaryText === 'string' && td.compactedSummaryText.trim()
            ? {
                text: td.compactedSummaryText.trim(),
                updated_at:
                  typeof td.compactedSummaryUpdatedAt === 'string' && td.compactedSummaryUpdatedAt
                    ? td.compactedSummaryUpdatedAt
                    : updatedAt,
                session_id:
                  typeof td.compactedSummarySessionId === 'number' && td.compactedSummarySessionId >= 1
                    ? td.compactedSummarySessionId
                    : 1,
                compacted_message_count:
                  typeof td.compactedSummaryCount === 'number' && td.compactedSummaryCount >= 0
                    ? td.compactedSummaryCount
                    : 0,
                ...(typeof td.compactedSummaryOriginalTokens === 'number' &&
                Number.isFinite(td.compactedSummaryOriginalTokens) &&
                td.compactedSummaryOriginalTokens >= 0
                  ? { original_tokens: td.compactedSummaryOriginalTokens }
                  : {}),
                ...(td.compactedSummaryOriginalTokensPartial === true
                  ? { original_tokens_partial: true }
                  : {}),
                ...(typeof td.compactedSummaryCompactedTokens === 'number' &&
                Number.isFinite(td.compactedSummaryCompactedTokens) &&
                td.compactedSummaryCompactedTokens >= 0
                  ? { compacted_tokens: td.compactedSummaryCompactedTokens }
                  : {}),
                ...(typeof td.compactedSummaryAuto === 'boolean'
                  ? { auto: td.compactedSummaryAuto }
                  : {}),
              }
            : undefined;
        loadedThreads.push({
          id: tDoc.id,
          title: typeof td.title === 'string' ? td.title : 'New chat',
          ...(td.kind === 'past_review' ? { kind: 'past_review' as ChatThreadKind } : {}),
          textbook_id: tbIds[0] ?? tbId,
          textbook_ids: tbIds,
          messages,
          last_activity_at: lastActivityAt,
          ...(typeof td.interpretedThroughMessageId === 'string' && td.interpretedThroughMessageId
            ? { interpreted_through_message_id: td.interpretedThroughMessageId }
            : {}),
          interpretation_markers: Array.isArray(markers) ? markers : [],
          ...(compactedSummary ? { compacted_summary: compactedSummary } : {}),
          created_at: createdAt,
          updated_at: updatedAt,
        });
      }
      // Ascending by creation time so new chats stay appended at the bottom of the sidebar
      loadedThreads.sort((a, b) =>
        (a.created_at || a.last_activity_at || a.updated_at || '').localeCompare(
          b.created_at || b.last_activity_at || b.updated_at || '',
        ),
      );
      chatThreads = loadedThreads;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `users/${uid}/chat_threads`);
  }

  const maxStateId = stateItems.reduce((acc, s) => Math.max(acc, s.id), 0);
  const maxPlanId = plans.reduce((acc, p) => Math.max(acc, p.id), 0);
  const maxQId = questions.reduce((acc, q) => Math.max(acc, q.id), 0);
  const maxSessionId = sessions.reduce((acc, s) => Math.max(acc, s.session_id), 0);
  const validTbIds = new Set(textbooks.filter((t) => !t.archived).map((t) => t.id));
  const resolvedActiveTbIds = cloudActiveTbIds.filter((id) => validTbIds.has(id));
  const fallbackTbId = textbooks.find((t) => !t.archived)?.id ?? null;
  const finalActiveTbIds =
    resolvedActiveTbIds.length > 0 ? resolvedActiveTbIds : fallbackTbId ? [fallbackTbId] : [];
  const activeThread =
    (cloudActiveThreadId ? chatThreads.find((t) => t.id === cloudActiveThreadId) : null) ??
    chatThreads[chatThreads.length - 1] ??
    null;

  const cloudStore: LearnerStore = {
    ...currentStore,
    version: 2,
    settings,
    textbooks,
    active_textbook_id: finalActiveTbIds[0] ?? null,
    active_textbook_ids: finalActiveTbIds,
    state_items: stateItems,
    next_state_id: Math.max(cloudNextStateId, maxStateId + 1),
    plans,
    next_plan_id: Math.max(cloudNextPlanId, maxPlanId + 1),
    questions,
    next_question_id: Math.max(cloudNextQuestionId, maxQId + 1),
    sessions,
    next_session_id: Math.max(cloudNextSessionId, maxSessionId + 1),
    chat_threads: chatThreads,
    active_thread_id: activeThread?.id ?? null,
    active_chat: activeThread ? activeThread.messages : [],
    last_activity_at: nowIso,
  };

  return {
    cloudStore,
    snapshot: {
      hasSettings,
      hasTextbooks,
      hasStateItems,
      hasPlans,
      hasQuestions,
      hasSessions,
      hasChatThreads,
      hasAnyCloudData:
        hasSettings ||
        hasTextbooks ||
        hasStateItems ||
        hasPlans ||
        hasQuestions ||
        hasSessions ||
        hasChatThreads,
    },
  };
}

/** Pulls owner-scoped records from Firestore and returns a hydrated LearnerStore. */
export async function pullStoreFromCloud(
  user: User,
  currentStore: LearnerStore,
): Promise<LearnerStore> {
  const { cloudStore } = await pullCloudSnapshot(user, currentStore);
  return cloudStore;
}
