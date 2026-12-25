import type { Express } from 'express';
import {
  MAX_AUTO_TAGS_PER_ITEM,
  appendTextbookTag,
  auditScopeContamination,
  formatExactTextbookTag,
  mergeTagsAcrossItems,
  normalizeSubjectPath,
  normalizeSubjectPaths,
  normalizeTagList,
  reconcileQuestionTagsWithTextbooks,
  reconcileStateTagsWithTextbooks,
  removeTagAcrossItems,
  renameTagAcrossItems,
  syncTagsOnTextbookRename,
  STATE_SCOPES,
  STATE_SOURCE_TYPES,
  STATE_STANCES,
} from '../shared/tagging.ts';
import {
  applyQuestionReview,
  applyQuestionStage,
  createQuestionItem,
  deriveStateStanceUpdateFromReview,
  isValidQuestionStage,
} from '../shared/spacedRepetition.ts';
import {
  applyThreadCompaction,
  extractInlineSources,
  getUninterpretedMessages,
  mergeWebSources,
  hasRawPlanBlock,
  hasRawQuestionBlock,
  parseConversationalPlans,
  parseConversationalQuestions,
} from '../shared/learnerLogic.ts';
import { countWords } from '../shared/tagging.ts';
import {
  advancePlanDueAt,
  DEFAULT_PLAN_REMINDER_MINUTES,
  normalizePlanDueAt,
  normalizePlanRecurrence,
  normalizeReminderMinutes,
  normalizeStateTemporalFields,
} from '../shared/time.ts';
import {
  applyNotebookOperations,
  compactNotebookEditRecordsForMetadata,
  hasRawNotebookBlock,
  parseConversationalNotebookEdits,
  reapplyNotebookEdit,
  revertNotebookEdit,
} from '../shared/notebookEdit.ts';
import type {
  ChatNotebookEditRecord,
  ChatProposedQuestion,
  ChatThread,
  LearnerStore,
  PlanItem,
  PlanOperation,
  PlanStatus,
  ReinterpretationSession,
  ReviewGrade,
  StateItem,
  StateScope,
  StateSourceType,
  StateStance,
  Textbook,
} from '../shared/types.ts';
import {
  buildPastReviewDecisionPlan,
  extractQuestionsFromSource,
  generateAssistantReply,
  generateAssistantReplyStream,
  generatePastReviewOpener,
  generateQuestionReviewReply,
  runReinterpretation,
  semanticSearchQuestions,
  semanticSearchStateItems,
} from './gemini.ts';
import { loadStore, saveStore } from './store.ts';
import { createSeedStore } from './seed.ts';


function getActiveTextbookIds(store: LearnerStore): string[] {
  const validSet = new Set(store.textbooks.filter((t) => !t.archived).map((t) => t.id));
  const raw = Array.isArray(store.active_textbook_ids)
    ? store.active_textbook_ids
    : store.active_textbook_id
      ? [store.active_textbook_id]
      : [];
  return Array.from(new Set(raw.filter((id) => validSet.has(id))));
}

function getActiveTextbooks(store: LearnerStore): Textbook[] {
  const ids = getActiveTextbookIds(store);
  const byId = new Map(store.textbooks.filter((t) => !t.archived).map((t) => [t.id, t]));
  return ids.map((id) => byId.get(id)).filter((t): t is Textbook => Boolean(t));
}

function combineActiveTextbooks(books: Textbook[]): Textbook | null {
  if (books.length === 0) return null;
  if (books.length === 1) return books[0];
  const combinedContent = books
    .map((b) => `=== TEXTBOOK: ${b.title} ===\n\n${b.content}`)
    .join('\n\n---\n\n');
  const mergedTags = Array.from(new Set(books.flatMap((b) => b.domain_tags)));
  return {
    ...books[0],
    id: books[0].id,
    title: books.map((b) => b.title).join(' + '),
    domain_tags: mergedTags,
    content: combinedContent,
  };
}

function getThreadTextbooks(store: LearnerStore, thread: ChatThread | null): Textbook[] {
  if (!thread) return getActiveTextbooks(store);
  const validById = new Map(store.textbooks.filter((t) => !t.archived).map((t) => [t.id, t]));
  const raw = Array.isArray(thread.textbook_ids)
    ? thread.textbook_ids
    : thread.textbook_id
      ? [thread.textbook_id]
      : [];
  const uniqueIds = Array.from(new Set(raw.filter((id) => validById.has(id))));
  return uniqueIds.map((id) => validById.get(id)).filter((t): t is Textbook => Boolean(t));
}

function getActiveTextbook(store: LearnerStore): Textbook | null {
  return combineActiveTextbooks(getActiveTextbooks(store));
}

function getActiveThread(store: LearnerStore): ChatThread | null {
  if (!Array.isArray(store.chat_threads)) store.chat_threads = [];
  if (!store.active_thread_id) return null;
  return store.chat_threads.find((t) => t.id === store.active_thread_id) ?? null;
}

function ensureActiveThread(store: LearnerStore, titleHint?: string): ChatThread {
  const existing = getActiveThread(store);
  if (existing) return existing;
  const nowIso = new Date().toISOString();
  const ids = getActiveTextbookIds(store);
  const thread: ChatThread = {
    id: `chat_${Date.now()}`,
    title: titleHint?.trim() ? titleHint.trim().slice(0, 44) : 'New chat',
    textbook_id: ids[0] ?? null,
    textbook_ids: ids,
    messages: [],
    last_activity_at: nowIso,
    interpretation_markers: [],
    created_at: nowIso,
    updated_at: nowIso,
  };
  store.chat_threads.push(thread);
  store.active_thread_id = thread.id;
  store.active_chat = thread.messages;
  return thread;
}

function deriveThreadTitle(text: string, hasImages: boolean): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned) return cleaned.length > 42 ? `${cleaned.slice(0, 42)}…` : cleaned;
  return hasImages ? 'Image chat' : 'New chat';
}

function buildChatProposedQuestions(
  extracted: ReturnType<typeof parseConversationalQuestions>['questions'],
  activeTextbook: Textbook | null,
  msgId: string,
): ChatProposedQuestion[] {
  return extracted.map((item, idx) => ({
    id: `${msgId}_q${idx + 1}`,
    prompt: item.prompt,
    answer: item.answer,
    ...(item.hint ? { hint: item.hint } : {}),
    subject_paths: activeTextbook ? [activeTextbook.subject_path] : [],
    tags: appendTextbookTag(
      activeTextbook ? [...activeTextbook.domain_tags, ...item.tags] : item.tags,
      activeTextbook?.title,
      { forbidPersonalTag: true },
    ),
    ...(activeTextbook
      ? {
          textbook_ref: {
            textbook_id: activeTextbook.id,
            textbook_title: activeTextbook.title,
            ...(item.section_hint ? { section_hint: item.section_hint } : {}),
          },
        }
      : {}),
  }));
}

function applyPlanOperationsToStore(
  store: LearnerStore,
  planOperations: PlanOperation[],
  sourceThreadId: string | null,
  nowIso: string = new Date().toISOString(),
): { added: PlanItem[]; updated: PlanItem[]; completed: PlanItem[]; removedIds: number[] } {
  if (!Array.isArray(store.plans)) store.plans = [];
  const maxPlanId = store.plans.reduce((m, p) => Math.max(m, p.id), 0);
  if (typeof store.next_plan_id !== 'number' || store.next_plan_id <= maxPlanId) {
    store.next_plan_id = maxPlanId + 1;
  }
  const now = new Date(nowIso);
  const added: PlanItem[] = [];
  const updated: PlanItem[] = [];
  const completed: PlanItem[] = [];
  const removedIds: number[] = [];

  for (const pop of planOperations) {
    if (pop.op === 'add' && pop.text) {
      const normText = pop.text.trim().toLowerCase().replace(/\s+/g, ' ');
      const dupIdx = store.plans.findIndex(
        (p) =>
          p.status === 'open' &&
          p.text.trim().toLowerCase().replace(/\s+/g, ' ') === normText &&
          (p.due_at ?? null) === (pop.due_at ?? null),
      );
      if (dupIdx >= 0) {
        const curr = store.plans[dupIdx];
        const nextRecurrence = pop.recurrence ?? curr.recurrence ?? 'once';
        const nextReminder =
          pop.reminder_minutes_before !== undefined
            ? pop.reminder_minutes_before
            : curr.reminder_minutes_before !== undefined
              ? curr.reminder_minutes_before
              : DEFAULT_PLAN_REMINDER_MINUTES;
        const patched: PlanItem = {
          ...curr,
          ...(pop.due_label ? { due_label: pop.due_label } : {}),
          recurrence: nextRecurrence,
          reminder_minutes_before: nextReminder,
          ...(pop.tags && pop.tags.length > 0 ? { tags: pop.tags.slice(0, 5) } : {}),
          updated_at: nowIso,
        };
        store.plans[dupIdx] = patched;
        updated.push(patched);
        continue;
      }

      const id = store.next_plan_id;
      store.next_plan_id += 1;
      const plan: PlanItem = {
        id,
        text: pop.text,
        status: pop.status ?? 'open',
        due_at: pop.due_at ?? null,
        ...(pop.due_label ? { due_label: pop.due_label } : {}),
        recurrence: pop.recurrence ?? 'once',
        reminder_minutes_before:
          pop.reminder_minutes_before !== undefined
            ? pop.reminder_minutes_before
            : DEFAULT_PLAN_REMINDER_MINUTES,
        reminded_at: null,
        tags: Array.isArray(pop.tags) ? pop.tags.slice(0, 5) : [],
        source_thread_id: sourceThreadId,
        created_at: nowIso,
        updated_at: nowIso,
      };
      store.plans.push(plan);
      added.push(plan);
    } else if (pop.op === 'update' && typeof pop.id === 'number') {
      const idx = store.plans.findIndex((p) => p.id === pop.id);
      if (idx >= 0) {
        const curr = store.plans[idx];
        const dueChanged = pop.due_at !== undefined && pop.due_at !== curr.due_at;
        const remChanged =
          pop.reminder_minutes_before !== undefined &&
          pop.reminder_minutes_before !== curr.reminder_minutes_before;
        const recChanged = pop.recurrence !== undefined && pop.recurrence !== curr.recurrence;
        const patched: PlanItem = {
          ...curr,
          ...(pop.text ? { text: pop.text } : {}),
          ...(pop.due_at !== undefined ? { due_at: pop.due_at } : {}),
          ...(pop.due_label !== undefined
            ? pop.due_label
              ? { due_label: pop.due_label }
              : { due_label: undefined }
            : {}),
          ...(pop.recurrence !== undefined ? { recurrence: pop.recurrence } : {}),
          ...(pop.reminder_minutes_before !== undefined
            ? { reminder_minutes_before: pop.reminder_minutes_before }
            : {}),
          ...(dueChanged || remChanged || recChanged ? { reminded_at: null } : {}),
          ...(pop.tags ? { tags: pop.tags.slice(0, 5) } : {}),
          ...(pop.status ? { status: pop.status } : {}),
          updated_at: nowIso,
        };
        if (pop.due_label === null) {
          delete patched.due_label;
        }
        store.plans[idx] = patched;
        updated.push(patched);
      }
    } else if (pop.op === 'complete' && typeof pop.id === 'number') {
      const idx = store.plans.findIndex((p) => p.id === pop.id);
      if (idx >= 0) {
        const curr = store.plans[idx];
        const rec = normalizePlanRecurrence(curr.recurrence);
        if (rec !== 'once' && curr.due_at) {
          const nextDue = advancePlanDueAt(curr.due_at, rec, now);
          const patched: PlanItem = {
            ...curr,
            status: 'open',
            due_at: nextDue,
            reminded_at: null,
            last_completed_at: nowIso,
            updated_at: nowIso,
          };
          store.plans[idx] = patched;
          completed.push(patched);
        } else {
          const patched: PlanItem = {
            ...curr,
            status: 'done',
            completed_at: nowIso,
            last_completed_at: nowIso,
            updated_at: nowIso,
          };
          store.plans[idx] = patched;
          completed.push(patched);
        }
      }
    } else if (pop.op === 'remove' && typeof pop.id === 'number') {
      const idx = store.plans.findIndex((p) => p.id === pop.id);
      if (idx >= 0) {
        store.plans.splice(idx, 1);
        removedIds.push(pop.id);
      }
    }
  }
  return { added, updated, completed, removedIds };
}

export function registerChatChatRoutes(app: Express) {
// Load full persistent store
  app.get('/api/store', (_req, res) => {
    const store = loadStore();
    res.json({ store });
  });

  // Export backup
  app.get('/api/export', (_req, res) => {
    const store = loadStore();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="mnemos-atelier-backup.json"');
    res.send(JSON.stringify(store, null, 2));
  });

  // Import backup
  app.post('/api/import', (req, res) => {
    const incoming = req.body?.store as LearnerStore | undefined;
    if (!incoming || !Array.isArray(incoming.state_items) || !Array.isArray(incoming.textbooks)) {
      res.status(400).json({ error: 'Invalid backup payload.' });
      return;
    }
    const legacyChat = Array.isArray(incoming.active_chat) ? incoming.active_chat : [];
    const incomingThreads = Array.isArray(incoming.chat_threads) ? incoming.chat_threads : [];
    const chatThreads =
      incomingThreads.length > 0
        ? incomingThreads
        : legacyChat.length > 0
          ? [
              {
                id: `chat_${Date.now()}`,
                title: deriveThreadTitle(legacyChat.find((m) => m.role === 'user')?.text ?? '', false),
                messages: legacyChat,
                created_at: legacyChat[0]?.timestamp ?? new Date().toISOString(),
                updated_at: legacyChat[legacyChat.length - 1]?.timestamp ?? new Date().toISOString(),
              },
            ]
          : [];
    const sortedChatThreads = [...chatThreads].sort((a, b) =>
      (a.created_at || '').localeCompare(b.created_at || '')
    );
    const activeThreadId =
      typeof incoming.active_thread_id === 'string' &&
      sortedChatThreads.some((t) => t.id === incoming.active_thread_id)
        ? incoming.active_thread_id
        : sortedChatThreads[sortedChatThreads.length - 1]?.id ?? null;
    const activeThread = activeThreadId ? sortedChatThreads.find((t) => t.id === activeThreadId) : undefined;
    const importedQuestions = reconcileQuestionTagsWithTextbooks(
      Array.isArray(incoming.questions) ? incoming.questions : [],
      incoming.textbooks,
    ).questions;
    const incomingPlans = Array.isArray(incoming.plans)
      ? incoming.plans.filter((p) => p && typeof p.id === 'number' && typeof p.text === 'string')
      : [];
    const preserveNewerLocal = req.body?.preserveNewerLocal === true;
    const syncStartedMs =
      typeof req.body?.syncStartedAt === 'string' ? Date.parse(req.body.syncStartedAt) : NaN;

    let finalTextbooks = incoming.textbooks;
    let finalStateItems = incoming.state_items;
    let finalPlans = incomingPlans;
    let finalQuestions = importedQuestions;
    let finalSessions = Array.isArray(incoming.sessions) ? incoming.sessions : [];
    let finalThreads = sortedChatThreads;
    let finalActiveTbIds = Array.isArray(incoming.active_textbook_ids)
      ? incoming.active_textbook_ids
      : incoming.active_textbook_id
        ? [incoming.active_textbook_id]
        : [];
    let finalActiveThreadId = activeThreadId;

    if (preserveNewerLocal) {
      const current = loadStore();
      const isNewer = (localTs?: string, incomingTs?: string) => {
        const lMs = Date.parse(localTs || '');
        const iMs = Date.parse(incomingTs || '');
        if (Number.isFinite(lMs) && Number.isFinite(iMs)) return lMs > iMs;
        return (localTs || '') > (incomingTs || '');
      };
      const isCreatedSinceSync = (localTs?: string) => {
        if (!Number.isFinite(syncStartedMs)) return false;
        const lMs = Date.parse(localTs || '');
        return Number.isFinite(lMs) && lMs >= syncStartedMs;
      };

      // Textbooks
      const tbById = new Map(incoming.textbooks.map((t) => [t.id, t]));
      for (const lt of current.textbooks ?? []) {
        const ex = tbById.get(lt.id);
        if (!ex) {
          if (isCreatedSinceSync(lt.created_at) || isCreatedSinceSync(lt.updated_at)) {
            tbById.set(lt.id, lt);
          }
        } else if (isNewer(lt.updated_at, ex.updated_at)) {
          tbById.set(lt.id, lt);
        }
      }
      finalTextbooks = Array.from(tbById.values());

      // State items
      const stById = new Map(finalStateItems.map((s) => [s.id, s]));
      for (const ls of current.state_items ?? []) {
        const ex = stById.get(ls.id);
        if (!ex) {
          if (isCreatedSinceSync(ls.updated_at)) stById.set(ls.id, ls);
        } else if (isNewer(ls.updated_at, ex.updated_at)) {
          stById.set(ls.id, ls);
        }
      }
      finalStateItems = Array.from(stById.values()).sort((a, b) => a.id - b.id);

      // Plans
      const plById = new Map(finalPlans.map((p) => [p.id, p]));
      for (const lp of current.plans ?? []) {
        const ex = plById.get(lp.id);
        if (!ex) {
          if (isCreatedSinceSync(lp.created_at) || isCreatedSinceSync(lp.updated_at)) {
            plById.set(lp.id, lp);
          }
        } else if (isNewer(lp.updated_at, ex.updated_at)) {
          plById.set(lp.id, lp);
        }
      }
      finalPlans = Array.from(plById.values()).sort((a, b) => a.id - b.id);

      // Questions
      const qById = new Map(finalQuestions.map((q) => [q.id, q]));
      for (const lq of current.questions ?? []) {
        const ex = qById.get(lq.id);
        if (!ex) {
          if (isCreatedSinceSync(lq.created_at) || isCreatedSinceSync(lq.updated_at)) {
            qById.set(lq.id, lq);
          }
        } else if (isNewer(lq.updated_at, ex.updated_at)) {
          qById.set(lq.id, lq);
        }
      }
      finalQuestions = reconcileQuestionTagsWithTextbooks(
        Array.from(qById.values()).sort((a, b) => a.id - b.id),
        finalTextbooks,
      ).questions;

      // Sessions
      const sessById = new Map(finalSessions.map((s) => [s.session_id, s]));
      for (const ls of current.sessions ?? []) {
        if (!sessById.has(ls.session_id) && isCreatedSinceSync(ls.timestamp)) {
          sessById.set(ls.session_id, ls);
        }
      }
      finalSessions = Array.from(sessById.values()).sort((a, b) => b.session_id - a.session_id);

      // Chat threads & messages
      const thById = new Map(finalThreads.map((t) => [t.id, { ...t, messages: [...(t.messages ?? [])] }]));
      for (const lt of current.chat_threads ?? []) {
        const ex = thById.get(lt.id);
        if (!ex) {
          if (isCreatedSinceSync(lt.created_at) || isCreatedSinceSync(lt.updated_at)) {
            thById.set(lt.id, { ...lt, messages: [...(lt.messages ?? [])] });
          }
        } else {
          const seenMsgIds = new Set(ex.messages.map((m) => m.id));
          const extraMsgs = (lt.messages ?? []).filter(
            (m) => !seenMsgIds.has(m.id) && isCreatedSinceSync(m.timestamp),
          );
          if (extraMsgs.length > 0) {
            ex.messages = [...ex.messages, ...extraMsgs].sort((a, b) =>
              (a.timestamp || '').localeCompare(b.timestamp || ''),
            );
            const lastTs = ex.messages[ex.messages.length - 1]?.timestamp;
            if (lastTs) {
              ex.last_activity_at = lastTs;
              ex.updated_at = lastTs;
            }
          }
          if (isNewer(lt.updated_at, ex.updated_at) && lt.title && lt.title !== ex.title) {
            ex.title = lt.title;
            ex.updated_at = lt.updated_at;
          }
        }
      }
      finalThreads = Array.from(thById.values()).sort((a, b) =>
        (a.created_at || '').localeCompare(b.created_at || ''),
      );

      // If the user switched to a newly created thread/notebook since sync started, preserve it.
      if (
        current.active_thread_id &&
        current.active_thread_id !== finalActiveThreadId &&
        finalThreads.some((t) => t.id === current.active_thread_id) &&
        isCreatedSinceSync(current.last_activity_at)
      ) {
        finalActiveThreadId = current.active_thread_id;
        const validTbIds = new Set(finalTextbooks.filter((t) => !t.archived).map((t) => t.id));
        finalActiveTbIds = (current.active_textbook_ids ?? []).filter((id) => validTbIds.has(id));
      }
    }

    const validTbIdsFinal = new Set(finalTextbooks.filter((t) => !t.archived).map((t) => t.id));
    finalActiveTbIds = finalActiveTbIds.filter((id) => validTbIdsFinal.has(id));
    const resolvedActiveThread = finalActiveThreadId
      ? finalThreads.find((t) => t.id === finalActiveThreadId)
      : undefined;
    const maxStateId = finalStateItems.reduce((max, s) => Math.max(max, s.id), 0);
    const maxPlanId = finalPlans.reduce((max, p) => Math.max(max, p.id), 0);
    const maxQId = finalQuestions.reduce((max, q) => Math.max(max, q.id), 0);
    const maxSessId = finalSessions.reduce((max, s) => Math.max(max, s.session_id), 0);

    const merged: LearnerStore = {
      ...createSeedStore(),
      ...incoming,
      version: 2,
      textbooks: finalTextbooks,
      active_textbook_ids: finalActiveTbIds,
      active_textbook_id: finalActiveTbIds[0] ?? null,
      state_items: finalStateItems,
      next_state_id: Math.max(incoming.next_state_id ?? 1, maxStateId + 1),
      plans: finalPlans,
      next_plan_id: Math.max(incoming.next_plan_id ?? 1, maxPlanId + 1),
      questions: finalQuestions,
      next_question_id: Math.max(incoming.next_question_id ?? 1, maxQId + 1),
      sessions: finalSessions,
      next_session_id: Math.max(incoming.next_session_id ?? 1, maxSessId + 1),
      chat_threads: finalThreads,
      active_thread_id: resolvedActiveThread?.id ?? finalThreads[finalThreads.length - 1]?.id ?? null,
      active_chat: resolvedActiveThread ? resolvedActiveThread.messages : [],
    };
    saveStore(merged);
    res.json({ store: merged });
  });

  // Settings
  app.patch('/api/settings', (req, res) => {
    const store = loadStore();
    const patch = req.body ?? {};
    store.settings = {
      ...store.settings,
      ...(patch.retrieval_capacity === 100 || patch.retrieval_capacity === 300 || patch.retrieval_capacity === 500
        ? { retrieval_capacity: patch.retrieval_capacity }
        : {}),
      ...(patch.mode === 'strict' || patch.mode === 'creative' ? { mode: patch.mode } : {}),
      ...(patch.selected_model === 'gpt-6-luna' ||
      patch.selected_model === 'gpt-6.2-sol' ||
      patch.selected_model === 'deepseek-v4.1-flash-1214'
        ? { selected_model: patch.selected_model }
        : {}),
      ...(typeof patch.steering_preset === 'string' ? { steering_preset: patch.steering_preset } : {}),
      ...(typeof patch.operating_rules === 'string'
        ? { operating_rules: patch.operating_rules.slice(0, 1200) }
        : {}),
      ...(typeof patch.font_scale === 'number'
        ? { font_scale: Math.max(80, Math.min(150, patch.font_scale)) }
        : {}),
      ...(typeof patch.hide_user_messages === 'boolean'
        ? { hide_user_messages: patch.hide_user_messages }
        : {}),
      ...(typeof patch.hide_thoughts === 'boolean' ? { hide_thoughts: patch.hide_thoughts } : {}),
      ...(patch.theme === 'light' || patch.theme === 'dark' ? { theme: patch.theme } : {}),
    };
    saveStore(store);
    res.json({ store });
  });

  // === CHAT (Tri-State: LLM State + Verbatim Active Textbook + Decision-2 Filtered My State) ===
  app.post('/api/chat', async (req, res) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
      const rawImages = Array.isArray(req.body?.images) ? req.body.images : [];
      const images = rawImages
        .filter(
          (img: unknown): img is { mime_type: string; data: string } =>
            Boolean(
              img &&
                typeof img === 'object' &&
                typeof (img as { mime_type?: unknown }).mime_type === 'string' &&
                allowedMimes.has((img as { mime_type: string }).mime_type) &&
                typeof (img as { data?: unknown }).data === 'string' &&
                (img as { data: string }).data.length > 0 &&
                (img as { data: string }).data.length <= 8_000_000,
            ),
        )
        .slice(0, 4);

      if (!text && images.length === 0) {
        res.status(400).json({ error: 'Message text or pasted image is required.' });
        return;
      }

      const store = loadStore();
      const thread = ensureActiveThread(store, deriveThreadTitle(text, images.length > 0));
      const isPastReview = thread.kind === 'past_review';
      const activeTextbook = isPastReview ? null : getActiveTextbook(store);
      const userMsg = {
        id: `msg_${Date.now()}_u`,
        role: 'user' as const,
        text,
        ...(images.length > 0 ? { images } : {}),
        timestamp: new Date().toISOString(),
        textbook_id: activeTextbook?.id ?? null,
      };
      if (thread.messages.length === 0 && (thread.title === 'New chat' || !thread.title.trim())) {
        thread.title = deriveThreadTitle(text, images.length > 0);
      }
      thread.messages.push(userMsg);
      thread.last_activity_at = userMsg.timestamp;
      thread.updated_at = userMsg.timestamp;
      store.active_chat = thread.messages;
      saveStore(store);

      const reply = await generateAssistantReply({
        activeChat: thread.messages,
        activeTextbook,
        stateItems: store.state_items,
        questions: store.questions,
        plans: store.plans,
        threadKind: thread.kind ?? 'general',
        selectedModel: store.settings.selected_model,
        steeringPreset: store.settings.steering_preset,
        operatingRules: store.settings.operating_rules,
        compactedSummary: thread.compacted_summary?.text ?? null,
      });

      const parsedPlans = parseConversationalPlans(reply.replyText, store.plans);
      if (parsedPlans.operations.length === 0 && hasRawPlanBlock(reply.replyText)) {
        console.warn('[chat-plans] Could not parse mnemos_plans block in /api/chat; preserving raw reply text.');
      }
      const planUpdates =
        parsedPlans.operations.length > 0
          ? applyPlanOperationsToStore(store, parsedPlans.operations, thread.id)
          : null;

      const textWithoutPlans = parsedPlans.cleanText;
      const parsedNotebook = parseConversationalNotebookEdits(textWithoutPlans);
      if (parsedNotebook.operations.length === 0 && hasRawNotebookBlock(textWithoutPlans)) {
        console.warn('[chat-notebook] Could not parse mnemos_notebook block in /api/chat; preserving raw reply text.');
      }
      const assistantMsgId = `msg_${Date.now()}_a`;
      let notebookEditRecords: ChatNotebookEditRecord[] = [];
      if (parsedNotebook.operations.length > 0) {
        const targetTb = activeTextbook
          ? store.textbooks.find((tb) => tb.id === activeTextbook.id) ?? null
          : null;
        if (targetTb) {
          const applied = applyNotebookOperations(
            targetTb.content,
            targetTb.id,
            targetTb.title,
            parsedNotebook.operations,
            assistantMsgId,
          );
          if (applied.changed) {
            targetTb.content = applied.nextContent;
            targetTb.updated_at = new Date().toISOString();
          }
          notebookEditRecords = applied.records;
        } else {
          notebookEditRecords = parsedNotebook.operations.map((op, i) => ({
            id: `${assistantMsgId}_ne_${i + 1}`,
            textbook_id: '',
            textbook_title: 'Active notebook',
            op: op.op,
            summary: op.summary ?? 'Could not edit notebook',
            before_text: '',
            after_text: '',
            start_offset: 0,
            failed_reason: 'No active notebook is selected.',
          }));
        }
      }

      const textWithoutNotebook = parsedNotebook.cleanText;
      const parsedQuestions = parseConversationalQuestions(textWithoutNotebook);
      if (parsedQuestions.questions.length === 0 && hasRawQuestionBlock(textWithoutNotebook)) {
        console.warn('[chat-questions] Could not parse mnemos_questions block in /api/chat; preserving raw reply text.');
      }
      const extractedSources = extractInlineSources(parsedQuestions.cleanText || textWithoutNotebook);
      const webSearchSources = mergeWebSources(reply.webSearchSources, extractedSources.sources);
      const proposedQuestions = buildChatProposedQuestions(
        parsedQuestions.questions,
        activeTextbook,
        assistantMsgId,
      );

      const assistantMsg = {
        id: assistantMsgId,
        role: 'assistant' as const,
        text: extractedSources.cleanText || parsedQuestions.cleanText || textWithoutNotebook,
        timestamp: new Date().toISOString(),
        textbook_id: activeTextbook?.id ?? null,
        ...(proposedQuestions.length > 0 ? { proposed_questions: proposedQuestions } : {}),
        metadata: {
          retrieved_state: reply.retrievedState,
          retrieved_questions: reply.retrievedQuestions.slice(0, 60),
          decision_latency_ms: reply.decisionLatencyMs,
          generation_latency_ms: reply.generationLatencyMs,
          mode: reply.plan.retrieval_mode.value,
          retrieval_capacity: reply.plan.retrieval_capacity.value,
          model_used: reply.modelUsed,
          active_textbook_id: activeTextbook?.id ?? null,
          active_textbook_title: activeTextbook?.title ?? null,
          active_textbook_words: activeTextbook ? countWords(activeTextbook.content) : 0,
          has_compacted_summary: Boolean(thread.compacted_summary?.text?.trim()),
          compacted_summary_words: thread.compacted_summary?.text?.trim()
            ? countWords(thread.compacted_summary.text)
            : 0,
          full_profile_triggered: reply.plan.full_profile_triggered,
          thinking_level: reply.thinkingLevel,
          thinking_summary: reply.thinkingSummary,
          token_usage: reply.tokenUsage,
          used_web_search: reply.usedWebSearch,
          web_search_queries: reply.webSearchQueries,
          ...(webSearchSources.length > 0 ? { web_search_sources: webSearchSources } : {}),
          has_images: reply.hasImages,
          image_count: reply.imageCount,
          stages: reply.stages,
          decision_plan: reply.plan,
          ...(notebookEditRecords.length > 0 ? { notebook_edits: notebookEditRecords } : {}),
        },
      };

      thread.messages.push(assistantMsg);
      thread.last_activity_at = assistantMsg.timestamp;
      thread.updated_at = assistantMsg.timestamp;
      store.active_chat = thread.messages;
      saveStore(store);

      res.json({
        store,
        userMsg,
        assistantMsg,
        proposedQuestions,
        planUpdates,
        notebookEdits: notebookEditRecords.length > 0 ? notebookEditRecords : null,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to generate reply.';
      const status =
        msg.includes('GEMINI_API_KEY') || msg.includes('FARSIROUTER_API_KEY') ? 500 : 502;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/chat/stream', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    const rawImages = Array.isArray(req.body?.images) ? req.body.images : [];
    const images = rawImages
      .filter(
        (img: unknown): img is { mime_type: string; data: string } =>
          Boolean(
            img &&
              typeof img === 'object' &&
              typeof (img as { mime_type?: unknown }).mime_type === 'string' &&
              allowedMimes.has((img as { mime_type: string }).mime_type) &&
              typeof (img as { data?: unknown }).data === 'string' &&
              (img as { data: string }).data.length > 0 &&
              (img as { data: string }).data.length <= 8_000_000,
          ),
      )
      .slice(0, 4);

    if (!text && images.length === 0) {
      res.status(400).json({ error: 'Message text or pasted image is required.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const pingTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, 5000);

    try {
      const store = loadStore();
      const thread = ensureActiveThread(store, deriveThreadTitle(text, images.length > 0));
      const isPastReview = thread.kind === 'past_review';
      const activeTextbook = isPastReview ? null : getActiveTextbook(store);
      const userMsg = {
        id: `msg_${Date.now()}_u`,
        role: 'user' as const,
        text,
        ...(images.length > 0 ? { images } : {}),
        timestamp: new Date().toISOString(),
        textbook_id: activeTextbook?.id ?? null,
      };
      if (thread.messages.length === 0 && (thread.title === 'New chat' || !thread.title.trim())) {
        thread.title = deriveThreadTitle(text, images.length > 0);
      }
      thread.messages.push(userMsg);
      thread.last_activity_at = userMsg.timestamp;
      thread.updated_at = userMsg.timestamp;
      store.active_chat = thread.messages;
      saveStore(store);

      sendEvent('start', { store, userMsg });

      const reply = await generateAssistantReplyStream(
        {
          activeChat: thread.messages,
          activeTextbook,
          stateItems: store.state_items,
          questions: store.questions,
          plans: store.plans,
          threadKind: thread.kind ?? 'general',
          selectedModel: store.settings.selected_model,
          steeringPreset: store.settings.steering_preset,
          operatingRules: store.settings.operating_rules,
          compactedSummary: thread.compacted_summary?.text ?? null,
        },
        {
          onDelta: (chunk) => sendEvent('delta', { text: chunk }),
        },
      );

      const parsedPlans = parseConversationalPlans(reply.replyText, store.plans);
      if (parsedPlans.operations.length === 0 && hasRawPlanBlock(reply.replyText)) {
        console.warn('[chat-plans] Could not parse mnemos_plans block in /api/chat/stream; preserving raw reply text.');
      }
      const planUpdates =
        parsedPlans.operations.length > 0
          ? applyPlanOperationsToStore(store, parsedPlans.operations, thread.id)
          : null;

      const textWithoutPlans = parsedPlans.cleanText;
      const parsedNotebook = parseConversationalNotebookEdits(textWithoutPlans);
      if (parsedNotebook.operations.length === 0 && hasRawNotebookBlock(textWithoutPlans)) {
        console.warn('[chat-notebook] Could not parse mnemos_notebook block in /api/chat/stream; preserving raw reply text.');
      }
      const assistantMsgId = `msg_${Date.now()}_a`;
      let notebookEditRecords: ChatNotebookEditRecord[] = [];
      if (parsedNotebook.operations.length > 0) {
        const targetTb = activeTextbook
          ? store.textbooks.find((tb) => tb.id === activeTextbook.id) ?? null
          : null;
        if (targetTb) {
          const applied = applyNotebookOperations(
            targetTb.content,
            targetTb.id,
            targetTb.title,
            parsedNotebook.operations,
            assistantMsgId,
          );
          if (applied.changed) {
            targetTb.content = applied.nextContent;
            targetTb.updated_at = new Date().toISOString();
          }
          notebookEditRecords = applied.records;
        } else {
          notebookEditRecords = parsedNotebook.operations.map((op, i) => ({
            id: `${assistantMsgId}_ne_${i + 1}`,
            textbook_id: '',
            textbook_title: 'Active notebook',
            op: op.op,
            summary: op.summary ?? 'Could not edit notebook',
            before_text: '',
            after_text: '',
            start_offset: 0,
            failed_reason: 'No active notebook is selected.',
          }));
        }
      }

      const textWithoutNotebook = parsedNotebook.cleanText;
      const parsedQuestions = parseConversationalQuestions(textWithoutNotebook);
      if (parsedQuestions.questions.length === 0 && hasRawQuestionBlock(textWithoutNotebook)) {
        console.warn('[chat-questions] Could not parse mnemos_questions block in /api/chat/stream; preserving raw reply text.');
      }
      const extractedSources = extractInlineSources(parsedQuestions.cleanText || textWithoutNotebook);
      const webSearchSources = mergeWebSources(reply.webSearchSources, extractedSources.sources);
      const proposedQuestions = buildChatProposedQuestions(
        parsedQuestions.questions,
        activeTextbook,
        assistantMsgId,
      );

      const assistantMsg = {
        id: assistantMsgId,
        role: 'assistant' as const,
        text: extractedSources.cleanText || parsedQuestions.cleanText || textWithoutNotebook,
        timestamp: new Date().toISOString(),
        textbook_id: activeTextbook?.id ?? null,
        ...(proposedQuestions.length > 0 ? { proposed_questions: proposedQuestions } : {}),
        metadata: {
          retrieved_state: reply.retrievedState,
          retrieved_questions: reply.retrievedQuestions.slice(0, 60),
          decision_latency_ms: reply.decisionLatencyMs,
          generation_latency_ms: reply.generationLatencyMs,
          mode: reply.plan.retrieval_mode.value,
          retrieval_capacity: reply.plan.retrieval_capacity.value,
          model_used: reply.modelUsed,
          active_textbook_id: activeTextbook?.id ?? null,
          active_textbook_title: activeTextbook?.title ?? null,
          active_textbook_words: activeTextbook ? countWords(activeTextbook.content) : 0,
          has_compacted_summary: Boolean(thread.compacted_summary?.text?.trim()),
          compacted_summary_words: thread.compacted_summary?.text?.trim()
            ? countWords(thread.compacted_summary.text)
            : 0,
          full_profile_triggered: reply.plan.full_profile_triggered,
          thinking_level: reply.thinkingLevel,
          thinking_summary: reply.thinkingSummary,
          token_usage: reply.tokenUsage,
          used_web_search: reply.usedWebSearch,
          web_search_queries: reply.webSearchQueries,
          ...(webSearchSources.length > 0 ? { web_search_sources: webSearchSources } : {}),
          has_images: reply.hasImages,
          image_count: reply.imageCount,
          stages: reply.stages,
          decision_plan: reply.plan,
          ...(notebookEditRecords.length > 0 ? { notebook_edits: notebookEditRecords } : {}),
        },
      };

      thread.messages.push(assistantMsg);
      thread.last_activity_at = assistantMsg.timestamp;
      thread.updated_at = assistantMsg.timestamp;
      store.active_chat = thread.messages;
      saveStore(store);

      sendEvent('done', {
        store,
        userMsg,
        assistantMsg,
        proposedQuestions,
        planUpdates,
        notebookEdits: notebookEditRecords.length > 0 ? notebookEditRecords : null,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to generate reply.';
      sendEvent('error', { error: msg });
    } finally {
      clearInterval(pingTimer);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Accept a proposed question extracted inside a chat message (user clicked checkmark)
  app.post('/api/chats/messages/:messageId/questions/:proposalId/accept', (req, res) => {
    const { messageId, proposalId } = req.params;
    const store = loadStore();

    let targetMsg = store.active_chat.find((m) => m.id === messageId);
    let targetThread: ChatThread | null = null;
    if (Array.isArray(store.chat_threads)) {
      for (const t of store.chat_threads) {
        const found = t.messages.find((m) => m.id === messageId);
        if (found) {
          targetMsg = found;
          targetThread = t;
          break;
        }
      }
    }

    if (!targetMsg || !Array.isArray(targetMsg.proposed_questions)) {
      res.status(404).json({ error: 'Proposed chat question not found.' });
      return;
    }

    const proposal = targetMsg.proposed_questions.find((p) => p.id === proposalId);
    if (!proposal) {
      res.status(404).json({ error: 'Proposed question not found.' });
      return;
    }

    if (typeof proposal.added_question_id === 'number') {
      const existing = store.questions.find((q) => q.id === proposal.added_question_id) ?? null;
      res.json({ store, question: existing });
      return;
    }

    const fallbackBook = targetThread
      ? targetThread.textbook_id
        ? store.textbooks.find((t) => t.id === targetThread.textbook_id) ?? null
        : null
      : getActiveTextbook(store);
    const liveProposalBook = proposal.textbook_ref?.textbook_id
      ? store.textbooks.find((t) => t.id === proposal.textbook_ref?.textbook_id) ?? null
      : null;
    const effectiveTextbookRef = proposal.textbook_ref
      ? {
          ...proposal.textbook_ref,
          ...(liveProposalBook ? { textbook_title: liveProposalBook.title } : {}),
        }
      : fallbackBook
        ? { textbook_id: fallbackBook.id, textbook_title: fallbackBook.title }
        : undefined;

    const id = store.next_question_id;
    store.next_question_id += 1;
    const question = createQuestionItem({
      id,
      prompt: proposal.prompt,
      answer: proposal.answer,
      hint: proposal.hint,
      source: 'chat_extracted',
      subject_paths: proposal.subject_paths,
      tags: appendTextbookTag(proposal.tags, effectiveTextbookRef?.textbook_title, {
        forbidPersonalTag: true,
      }),
      ...(effectiveTextbookRef ? { textbook_ref: effectiveTextbookRef } : {}),
    });

    store.questions.unshift(question);
    proposal.added_question_id = question.id;

    // Keep active_chat mirror in sync if the message lives in the active thread
    if (targetThread && store.active_thread_id === targetThread.id) {
      store.active_chat = targetThread.messages;
    }

    saveStore(store);
    res.json({ store, question });
  });

  // Unaccept (unselect) a previously accepted proposed question in a chat message
  app.delete('/api/chats/messages/:messageId/questions/:proposalId/accept', (req, res) => {
    const { messageId, proposalId } = req.params;
    const store = loadStore();

    let targetMsg = store.active_chat.find((m) => m.id === messageId);
    let targetThread: ChatThread | null = null;
    if (Array.isArray(store.chat_threads)) {
      for (const t of store.chat_threads) {
        const found = t.messages.find((m) => m.id === messageId);
        if (found) {
          targetMsg = found;
          targetThread = t;
          break;
        }
      }
    }

    if (!targetMsg || !Array.isArray(targetMsg.proposed_questions)) {
      res.status(404).json({ error: 'Proposed chat question not found.' });
      return;
    }

    const proposal = targetMsg.proposed_questions.find((p) => p.id === proposalId);
    if (!proposal) {
      res.status(404).json({ error: 'Proposed question not found.' });
      return;
    }

    const removedQuestionId =
      typeof proposal.added_question_id === 'number' ? proposal.added_question_id : null;
    if (removedQuestionId !== null) {
      store.questions = store.questions.filter((q) => q.id !== removedQuestionId);
      delete proposal.added_question_id;
    }

    if (targetThread && store.active_thread_id === targetThread.id) {
      store.active_chat = targetThread.messages;
    }

    saveStore(store);
    res.json({ store, removed_question_id: removedQuestionId });
  });

  // Undo / Redo a chat-applied notebook edit
  const handleToggleNotebookEdit = (
    req: { params: { messageId: string; editId: string } },
    res: { status: (code: number) => { json: (body: unknown) => void }; json: (body: unknown) => void },
    direction: 'undo' | 'redo',
  ) => {
    const { messageId, editId } = req.params;
    const store = loadStore();

    let targetMsg = store.active_chat.find((m) => m.id === messageId);
    let targetThread: ChatThread | null = null;
    if (Array.isArray(store.chat_threads)) {
      for (const t of store.chat_threads) {
        const found = t.messages.find((m) => m.id === messageId);
        if (found) {
          targetMsg = found;
          targetThread = t;
          break;
        }
      }
    }

    const edits = targetMsg?.metadata?.notebook_edits;
    if (!targetMsg || !targetMsg.metadata || !Array.isArray(edits)) {
      res.status(404).json({ error: 'Notebook edit record not found.' });
      return;
    }

    const editIdx = edits.findIndex((e) => e.id === editId);
    if (editIdx < 0) {
      res.status(404).json({ error: 'Notebook edit record not found.' });
      return;
    }

    const edit = edits[editIdx];
    const textbook = store.textbooks.find((tb) => tb.id === edit.textbook_id);
    if (!textbook) {
      res.status(404).json({ error: 'The edited notebook no longer exists.' });
      return;
    }

    const result =
      direction === 'undo'
        ? revertNotebookEdit(textbook.content, edit)
        : reapplyNotebookEdit(textbook.content, edit);
    if (!result.ok) {
      res.status(409).json({ error: result.error });
      return;
    }

    const nowIso = new Date().toISOString();
    textbook.content = result.nextContent;
    textbook.updated_at = nowIso;
    edits[editIdx] = { ...edit, reverted: direction === 'undo' };
    targetMsg.metadata.notebook_edits = compactNotebookEditRecordsForMetadata(edits);

    if (targetThread) {
      targetThread.updated_at = nowIso;
      if (store.active_thread_id === targetThread.id) {
        store.active_chat = targetThread.messages;
      }
    }

    saveStore(store);
    res.json({ store, edit: edits[editIdx] });
  };

  app.post('/api/chats/messages/:messageId/notebook-edits/:editId/undo', (req, res) => {
    handleToggleNotebookEdit(req, res, 'undo');
  });

  app.post('/api/chats/messages/:messageId/notebook-edits/:editId/redo', (req, res) => {
    handleToggleNotebookEdit(req, res, 'redo');
  });

  // === CHAT THREADS (strict per-chat textbook memory; new chats start neutral) ===
  app.post('/api/chats', (_req, res) => {
    const store = loadStore();
    const nowIso = new Date().toISOString();
    const thread: ChatThread = {
      id: `chat_${Date.now()}`,
      title: 'New chat',
      textbook_id: null,
      textbook_ids: [],
      messages: [],
      last_activity_at: nowIso,
      interpretation_markers: [],
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.chat_threads.push(thread);
    store.active_thread_id = thread.id;
    store.active_textbook_id = null;
    store.active_textbook_ids = [];
    store.active_chat = [];
    saveStore(store);
    res.json({ store, thread });
  });

  // Launch a dedicated, strictly backward-looking Past Notes Review chat
  app.post('/api/chats/past-review', async (_req, res) => {
    try {
      const store = loadStore();
      const opener = await generatePastReviewOpener({
        stateItems: store.state_items,
        plans: store.plans,
        selectedModel: store.settings.selected_model,
      });

      const freshStore = loadStore();
      const nowIso = new Date().toISOString();
      const openerMsg = {
        id: `msg_${Date.now()}_a`,
        role: 'assistant' as const,
        text: opener.replyText,
        timestamp: nowIso,
        textbook_id: null,
        metadata: {
          retrieved_state: [],
          retrieved_questions: [],
          decision_latency_ms: 0,
          generation_latency_ms: 0,
          mode: 'creative' as const,
          retrieval_capacity: 500 as const,
          model_used: opener.modelUsed,
          active_textbook_id: null,
          active_textbook_title: null,
          active_textbook_words: 0,
          full_profile_triggered: true,
          thinking_level: 'medium' as const,
          decision_plan: buildPastReviewDecisionPlan(),
        },
      };
      const thread: ChatThread = {
        id: `chat_review_${Date.now()}`,
        title: 'Past Notes Review',
        kind: 'past_review',
        textbook_id: null,
        textbook_ids: [],
        messages: [openerMsg],
        last_activity_at: nowIso,
        interpretation_markers: [],
        created_at: nowIso,
        updated_at: nowIso,
      };
      freshStore.chat_threads.push(thread);
      freshStore.active_thread_id = thread.id;
      freshStore.active_textbook_id = null;
      freshStore.active_textbook_ids = [];
      freshStore.active_chat = thread.messages;
      saveStore(freshStore);
      res.json({ store: freshStore, thread });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to start Past Notes Review.';
      const status =
        msg.includes('GEMINI_API_KEY') || msg.includes('FARSIROUTER_API_KEY') ? 500 : 502;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/chats/:id/select', (req, res) => {
    const store = loadStore();
    const thread = store.chat_threads.find((t) => t.id === req.params.id);
    if (!thread) {
      res.status(404).json({ error: 'Chat thread not found.' });
      return;
    }
    const validSet = new Set(store.textbooks.filter((t) => !t.archived).map((t) => t.id));
    const rawIds = Array.isArray(thread.textbook_ids)
      ? thread.textbook_ids
      : thread.textbook_id
        ? [thread.textbook_id]
        : [];
    const firstValidThreadId = rawIds.find((id) => validSet.has(id)) ?? null;
    const singleIds = firstValidThreadId ? [firstValidThreadId] : [];
    thread.textbook_ids = singleIds;
    thread.textbook_id = firstValidThreadId;
    store.active_thread_id = thread.id;
    store.active_textbook_ids = singleIds;
    store.active_textbook_id = firstValidThreadId;
    store.active_chat = thread.messages;
    saveStore(store);
    res.json({ store, thread });
  });

  app.patch('/api/chats/:id', (req, res) => {
    const store = loadStore();
    const thread = store.chat_threads.find((t) => t.id === req.params.id);
    if (!thread) {
      res.status(404).json({ error: 'Chat thread not found.' });
      return;
    }
    const rawTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!rawTitle) {
      res.status(400).json({ error: 'Chat title cannot be empty.' });
      return;
    }
    thread.title = rawTitle.slice(0, 120);
    thread.updated_at = new Date().toISOString();
    saveStore(store);
    res.json({ store, thread });
  });

  app.delete('/api/chats/:id', (req, res) => {
    const store = loadStore();
    const idx = store.chat_threads.findIndex((t) => t.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Chat thread not found.' });
      return;
    }
    const [removed] = store.chat_threads.splice(idx, 1);
    if (store.active_thread_id === removed.id) {
      const next = store.chat_threads[store.chat_threads.length - 1] ?? null;
      const validSet = new Set(store.textbooks.filter((t) => !t.archived).map((t) => t.id));
      const rawNextIds = next
        ? Array.isArray(next.textbook_ids)
          ? next.textbook_ids
          : next.textbook_id
            ? [next.textbook_id]
            : []
        : [];
      const firstValid = rawNextIds.find((id) => validSet.has(id)) ?? null;
      const singleIds = firstValid ? [firstValid] : [];
      store.active_thread_id = next?.id ?? null;
      store.active_textbook_ids = singleIds;
      store.active_textbook_id = firstValid;
      store.active_chat = next ? next.messages : [];
    }
    saveStore(store);
    res.json({ store });
  });

  app.post('/api/chat/clear', (_req, res) => {
    const store = loadStore();
    const thread = getActiveThread(store);
    if (thread) {
      thread.messages = [];
      thread.updated_at = new Date().toISOString();
    }
    store.active_chat = [];
    saveStore(store);
    res.json({ store });
  });

  // === NON-DESTRUCTIVE PER-CHAT REINTERPRETATION (Manual or 30-min Per-Chat Idle Auto) ===
  app.post('/api/interpret', async (req, res) => {
    try {
      const store = loadStore();
      const requestedThreadId = typeof req.body?.thread_id === 'string' ? req.body.thread_id : null;
      const isAuto = req.body?.auto === true;
      const targetThread = requestedThreadId
        ? store.chat_threads.find((t) => t.id === requestedThreadId) ?? null
        : getActiveThread(store);

      if (requestedThreadId && !targetThread) {
        res.status(404).json({ error: 'Chat thread not found.' });
        return;
      }

      const pendingMessages = targetThread
        ? getUninterpretedMessages(targetThread)
        : store.active_chat;

      if (pendingMessages.length === 0) {
        res.status(400).json({ error: 'No uninterpreted messages in this chat.' });
        return;
      }

      const lastInterpretedMsgId = pendingMessages[pendingMessages.length - 1].id;
      const targetThreadId = targetThread?.id ?? null;
      const targetThreadTitle = targetThread?.title ?? null;
      const targetTextbook = targetThread
        ? combineActiveTextbooks(getThreadTextbooks(store, targetThread))
        : getActiveTextbook(store);

      const { operations, planOperations, rejected, chatSummary } = await runReinterpretation({
        stateItems: store.state_items,
        existingPlans: store.plans,
        activeChat: pendingMessages,
        activeTextbook: targetTextbook,
        priorSummary: targetThread?.compacted_summary?.text ?? null,
        selectedModel: store.settings.selected_model,
      });

      // Reload latest store after async LLM call so concurrent activity in other chats is never overwritten
      const freshStore = loadStore();
      const freshThreadIdx = targetThreadId
        ? freshStore.chat_threads.findIndex((t) => t.id === targetThreadId)
        : freshStore.active_thread_id
          ? freshStore.chat_threads.findIndex((t) => t.id === freshStore.active_thread_id)
          : -1;
      const freshThread = freshThreadIdx >= 0 ? freshStore.chat_threads[freshThreadIdx] : null;

      // Guard against duplicate interpretation/compaction if another request already handled this cursor
      if (
        freshThread &&
        (freshThread.interpreted_through_message_id === lastInterpretedMsgId ||
          !freshThread.messages.some((m) => m.id === lastInterpretedMsgId))
      ) {
        res.json({ store: freshStore, session: freshStore.sessions[0] ?? null, skipped: true });
        return;
      }

      const nowIso = new Date().toISOString();
      const nextSessionId = freshStore.next_session_id;

      // Atomically compact the target chat BEFORE mutating global My State so raw messages
      // are never removed without a valid summary and state updates never drift out of sync.
      let compactedCount = 0;
      let addedOriginalTokens: number | undefined;
      let cumulativeOriginalTokens: number | undefined;
      let compactedTokens: number | undefined;
      if (freshThread) {
        const compaction = applyThreadCompaction(freshThread, {
          lastInterpretedMsgId,
          summaryText: chatSummary,
          sessionId: nextSessionId,
          nowIso,
          auto: isAuto,
        });
        if (!compaction.applied) {
          if (compaction.reason === 'cursor_not_found') {
            res.json({ store: freshStore, session: freshStore.sessions[0] ?? null, skipped: true });
            return;
          }
          res.status(502).json({
            error: 'Could not generate chat summary; original messages were preserved.',
          });
          return;
        }
        compactedCount = compaction.compactedCount;
        addedOriginalTokens = compaction.addedOriginalTokens;
        cumulativeOriginalTokens = compaction.cumulativeOriginalTokens;
        compactedTokens = compaction.compactedTokens;
        freshStore.chat_threads[freshThreadIdx] = compaction.thread;
        if (freshStore.active_thread_id === compaction.thread.id) {
          freshStore.active_chat = compaction.thread.messages;
        }
      }

      const session: ReinterpretationSession = {
        session_id: nextSessionId,
        timestamp: nowIso,
        thread_id: targetThreadId,
        thread_title: freshThread?.title ?? targetThreadTitle,
        ...(isAuto ? { auto: true } : {}),
        textbook_id: targetTextbook?.id ?? null,
        textbook_title: targetTextbook?.title ?? null,
        added: [],
        changed: [],
        removed: [],
        rejected,
        proposed_questions: [],
        compacted_message_count: compactedCount,
        ...(typeof addedOriginalTokens === 'number' ? { original_tokens: addedOriginalTokens } : {}),
        ...(typeof cumulativeOriginalTokens === 'number'
          ? { cumulative_original_tokens: cumulativeOriginalTokens }
          : {}),
        ...(typeof compactedTokens === 'number' ? { compacted_tokens: compactedTokens } : {}),
      };
      freshStore.next_session_id += 1;

      for (const op of operations) {
        if (op.op === 'add' && op.text && op.scope && op.stance && op.source_type) {
          const id = freshStore.next_state_id;
          freshStore.next_state_id += 1;
          const liveRefBook = op.textbook_ref?.textbook_id
            ? freshStore.textbooks.find((t) => t.id === op.textbook_ref?.textbook_id) ?? null
            : null;
          const liveSessionBook = session.textbook_id
            ? freshStore.textbooks.find((t) => t.id === session.textbook_id) ?? null
            : null;
          const effectiveTbRef = op.textbook_ref
            ? {
                ...op.textbook_ref,
                ...(liveRefBook ? { textbook_title: liveRefBook.title } : {}),
              }
            : undefined;
          const effectiveTbTitle = effectiveTbRef
            ? effectiveTbRef.textbook_title
            : op.scope !== 'personal'
              ? liveSessionBook?.title ?? session.textbook_title
              : undefined;
          const temporalAdd =
            op.time_precision !== undefined || op.time_ref !== undefined
              ? normalizeStateTemporalFields(
                  { time_precision: op.time_precision, time_ref: op.time_ref },
                  nowIso,
                )
              : {};
          const item: StateItem = {
            id,
            text: op.text,
            scope: op.scope,
            stance: op.stance,
            source_type: op.source_type,
            subject_paths: op.subject_paths ?? [],
            tags: appendTextbookTag(op.tags ?? [], effectiveTbTitle, {
              forbidPersonalTag: op.scope !== 'personal',
              maxTags: MAX_AUTO_TAGS_PER_ITEM,
            }),
            ...(effectiveTbRef ? { textbook_ref: effectiveTbRef } : {}),
            ...temporalAdd,
            updated_at: nowIso,
          };
          freshStore.state_items.push(item);
          session.added.push({
            id,
            text: item.text,
            scope: item.scope,
            stance: item.stance,
            subject_paths: item.subject_paths,
          });
        } else if (op.op === 'replace' && typeof op.id === 'number' && op.text) {
          const idx = freshStore.state_items.findIndex((s) => s.id === op.id);
          if (idx >= 0) {
            const existingState = freshStore.state_items[idx];
            const oldText = existingState.text;
            const nextScope = op.scope ?? existingState.scope;
            const liveRefBook = existingState.textbook_ref?.textbook_id
              ? freshStore.textbooks.find((t) => t.id === existingState.textbook_ref?.textbook_id) ?? null
              : null;
            const effectiveRefTitle = liveRefBook?.title ?? existingState.textbook_ref?.textbook_title;
            const nextTags = op.tags?.length
              ? appendTextbookTag(op.tags, effectiveRefTitle, {
                  forbidPersonalTag: nextScope !== 'personal',
                  maxTags: MAX_AUTO_TAGS_PER_ITEM,
                })
              : existingState.tags;
            const nextItem: StateItem = {
              ...existingState,
              text: op.text,
              scope: nextScope,
              stance: op.stance ?? existingState.stance,
              subject_paths: op.subject_paths?.length
                ? op.subject_paths
                : existingState.subject_paths,
              tags: nextTags,
              updated_at: nowIso,
            };
            if (op.time_precision !== undefined || op.time_ref !== undefined) {
              const normalizedTemporal = normalizeStateTemporalFields(
                { time_precision: op.time_precision, time_ref: op.time_ref },
                nowIso,
              );
              if (normalizedTemporal.time_precision && normalizedTemporal.time_ref) {
                nextItem.time_precision = normalizedTemporal.time_precision;
                nextItem.time_ref = normalizedTemporal.time_ref;
              } else {
                delete nextItem.time_precision;
                delete nextItem.time_ref;
              }
            }
            freshStore.state_items[idx] = nextItem;
            session.changed.push({
              id: op.id,
              old_text: oldText,
              new_text: op.text,
              scope: freshStore.state_items[idx].scope,
              stance: freshStore.state_items[idx].stance,
            });
          }
        } else if (op.op === 'remove' && typeof op.id === 'number') {
          const idx = freshStore.state_items.findIndex((s) => s.id === op.id);
          if (idx >= 0) {
            const [removed] = freshStore.state_items.splice(idx, 1);
            session.removed.push({ id: removed.id, text: removed.text });
          }
        }
      }

      applyPlanOperationsToStore(freshStore, planOperations, targetThreadId, nowIso);

      freshStore.sessions.unshift(session);
      saveStore(freshStore);

      res.json({ store: freshStore, session, plan_operations_count: planOperations.length });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to interpret conversation.';
      const status =
        msg.includes('GEMINI_API_KEY') || msg.includes('FARSIROUTER_API_KEY') ? 500 : 502;
      res.status(status).json({ error: msg });
    }
  });

  // Accept a proposed question from a reinterpretation session into the permanent Question Bank (immediately due for review)
  app.post('/api/sessions/:sessionId/questions/:proposalId/accept', (req, res) => {
    const sessionId = Number.parseInt(req.params.sessionId, 10);
    const proposalId = req.params.proposalId;
    const store = loadStore();
    const session = store.sessions.find((s) => s.session_id === sessionId);
    if (!session || !Array.isArray(session.proposed_questions)) {
      res.status(404).json({ error: 'Session proposal not found.' });
      return;
    }
    const proposal = session.proposed_questions.find((p) => p.id === proposalId);
    if (!proposal) {
      res.status(404).json({ error: 'Proposed question not found.' });
      return;
    }
    if (typeof proposal.added_question_id === 'number') {
      const existing = store.questions.find((q) => q.id === proposal.added_question_id);
      res.json({ store, question: existing ?? null });
      return;
    }

    const liveSessionBook = session.textbook_id
      ? store.textbooks.find((t) => t.id === session.textbook_id) ?? null
      : null;
    const effectiveSessionTitle = liveSessionBook?.title ?? session.textbook_title;
    const id = store.next_question_id;
    store.next_question_id += 1;
    const question = createQuestionItem({
      id,
      prompt: proposal.prompt,
      answer: proposal.answer,
      hint: proposal.hint,
      source: 'chat_extracted',
      subject_paths: proposal.subject_paths,
      tags: appendTextbookTag(proposal.tags, effectiveSessionTitle, {
        forbidPersonalTag: true,
      }),
      ...(session.textbook_id && effectiveSessionTitle
        ? {
            textbook_ref: {
              textbook_id: session.textbook_id,
              textbook_title: effectiveSessionTitle,
            },
          }
        : {}),
    });
    // Immediately due so the user can answer it right away in Question List -> Review Items
    question.due_at = new Date(Date.now() - 1000).toISOString();
    store.questions.unshift(question);
    proposal.added_question_id = question.id;
    saveStore(store);
    res.json({ store, question });
  });

  // Unaccept (unselect) a previously accepted proposed question from a reinterpretation session
  app.delete('/api/sessions/:sessionId/questions/:proposalId/accept', (req, res) => {
    const sessionId = Number.parseInt(req.params.sessionId, 10);
    const proposalId = req.params.proposalId;
    const store = loadStore();
    const session = store.sessions.find((s) => s.session_id === sessionId);
    if (!session || !Array.isArray(session.proposed_questions)) {
      res.status(404).json({ error: 'Session proposal not found.' });
      return;
    }
    const proposal = session.proposed_questions.find((p) => p.id === proposalId);
    if (!proposal) {
      res.status(404).json({ error: 'Proposed question not found.' });
      return;
    }

    const removedQuestionId =
      typeof proposal.added_question_id === 'number' ? proposal.added_question_id : null;
    if (removedQuestionId !== null) {
      store.questions = store.questions.filter((q) => q.id !== removedQuestionId);
      delete proposal.added_question_id;
    }

    saveStore(store);
    res.json({ store, removed_question_id: removedQuestionId });
  });

  // === TEXTBOOKS CRUD (never tagged `personal`) ===
  app.post('/api/textbooks', (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    const subjectPath = normalizeSubjectPath(
      typeof req.body?.subject_path === 'string' ? req.body.subject_path : title,
    );
    const domainTags = normalizeTagList(
      Array.isArray(req.body?.domain_tags) ? req.body.domain_tags : [],
      { forbidPersonalTag: true },
    );

    if (!title) {
      res.status(400).json({ error: 'Textbook title is required.' });
      return;
    }

    const store = loadStore();
    const nowIso = new Date().toISOString();
    const textbook: Textbook = {
      id: `tb_${Date.now()}`,
      title: title.slice(0, 160),
      subject_path: subjectPath ?? 'general-study',
      domain_tags: domainTags,
      content,
      archived: false,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.textbooks.unshift(textbook);
    store.questions = reconcileQuestionTagsWithTextbooks(store.questions, store.textbooks).questions;
    store.state_items = reconcileStateTagsWithTextbooks(store.state_items, store.textbooks).items;
    if (req.body?.activate === true) {
      const nextIds = [textbook.id];
      store.active_textbook_ids = nextIds;
      store.active_textbook_id = textbook.id;
      const activeThread = getActiveThread(store);
      if (activeThread) {
        activeThread.textbook_ids = nextIds;
        activeThread.textbook_id = textbook.id;
        activeThread.updated_at = nowIso;
      }
    }
    saveStore(store);
    res.json({ store, textbook });
  });

  app.patch('/api/textbooks/:id', (req, res) => {
    const store = loadStore();
    const idx = store.textbooks.findIndex((t) => t.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Textbook not found.' });
      return;
    }
    const tb = store.textbooks[idx];
    const nowIso = new Date().toISOString();
    const oldTitle = tb.title;
    const nextTitle =
      typeof req.body?.title === 'string' && req.body.title.trim()
        ? req.body.title.trim().slice(0, 160)
        : tb.title;
    const nextPath =
      typeof req.body?.subject_path === 'string'
        ? normalizeSubjectPath(req.body.subject_path) ?? tb.subject_path
        : tb.subject_path;
    store.textbooks[idx] = {
      ...tb,
      title: nextTitle,
      content: typeof req.body?.content === 'string' ? req.body.content : tb.content,
      subject_path: nextPath,
      domain_tags: Array.isArray(req.body?.domain_tags)
        ? normalizeTagList(req.body.domain_tags, { forbidPersonalTag: true })
        : tb.domain_tags,
      archived: typeof req.body?.archived === 'boolean' ? req.body.archived : tb.archived,
      updated_at: nowIso,
    };
    if (nextTitle !== oldTitle) {
      store.questions = syncTagsOnTextbookRename(
        store.questions,
        tb.id,
        oldTitle,
        nextTitle,
        nowIso,
        { ensureNewTag: true },
      ).items;
      store.state_items = syncTagsOnTextbookRename(
        store.state_items,
        tb.id,
        oldTitle,
        nextTitle,
        nowIso,
        { ensureNewTag: true },
      ).items;
      store.questions = reconcileQuestionTagsWithTextbooks(store.questions, store.textbooks).questions;
      store.state_items = reconcileStateTagsWithTextbooks(store.state_items, store.textbooks).items;
    }
    if (store.textbooks[idx].archived) {
      const filtered = getActiveTextbookIds(store).filter((id) => id !== tb.id);
      const nextId = filtered[0] ?? null;
      store.active_textbook_ids = nextId ? [nextId] : [];
      store.active_textbook_id = nextId;
      if (Array.isArray(store.chat_threads)) {
        for (const thread of store.chat_threads) {
          const nextIds = (Array.isArray(thread.textbook_ids) ? thread.textbook_ids : thread.textbook_id ? [thread.textbook_id] : []).filter((id) => id !== tb.id).slice(0, 1);
          const resolved = nextIds[0] ?? null;
          thread.textbook_ids = resolved ? [resolved] : [];
          thread.textbook_id = resolved;
        }
      }
    }
    saveStore(store);
    res.json({ store, textbook: store.textbooks[idx] });
  });

  app.delete('/api/textbooks/:id', (req, res) => {
    const store = loadStore();
    const idx = store.textbooks.findIndex((t) => t.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: 'Textbook not found.' });
      return;
    }
    const [removed] = store.textbooks.splice(idx, 1);
    // Keep all linked My State items and lock in the deleted textbook's last exact title as their final tag.
    store.state_items = syncTagsOnTextbookRename(
      store.state_items,
      removed.id,
      removed.title,
      removed.title,
      new Date().toISOString(),
      { ensureNewTag: true },
    ).items;
    const filtered = getActiveTextbookIds(store).filter((id) => id !== removed.id);
    const nextId = filtered[0] ?? null;
    store.active_textbook_ids = nextId ? [nextId] : [];
    store.active_textbook_id = nextId;
    if (Array.isArray(store.chat_threads)) {
      for (const thread of store.chat_threads) {
        const nextIds = (Array.isArray(thread.textbook_ids) ? thread.textbook_ids : thread.textbook_id ? [thread.textbook_id] : []).filter(
          (id) => id !== removed.id,
        ).slice(0, 1);
        const resolved = nextIds[0] ?? null;
        thread.textbook_ids = resolved ? [resolved] : [];
        thread.textbook_id = resolved;
      }
    }
    saveStore(store);
    res.json({ store });
  });

  app.post('/api/textbooks/activate', (req, res) => {
    const store = loadStore();
    const validSet = new Set(store.textbooks.filter((t) => !t.archived).map((t) => t.id));
    let nextIds: string[] = [];
    if (Array.isArray(req.body?.textbook_ids)) {
      const validIds: string[] = Array.from(
        new Set<string>(
          req.body.textbook_ids.filter(
            (id: unknown): id is string => typeof id === 'string' && validSet.has(id),
          ),
        ),
      );
      nextIds = validIds.length > 0 ? [validIds[0]] : [];
    } else if (typeof req.body?.textbook_id === 'string') {
      if (!validSet.has(req.body.textbook_id)) {
        res.status(404).json({ error: 'Textbook not found or archived.' });
        return;
      }
      nextIds = [req.body.textbook_id];
    }
    store.active_textbook_ids = nextIds;
    store.active_textbook_id = nextIds[0] ?? null;
    const activeThread = getActiveThread(store);
    if (activeThread) {
      activeThread.textbook_ids = nextIds;
      activeThread.textbook_id = nextIds[0] ?? null;
      activeThread.updated_at = new Date().toISOString();
    }
    saveStore(store);
    res.json({ store });
  });

  // === MY STATE SEMANTIC SEARCH (Decision 2 — zero output tokens) ===
  app.post('/api/state/search', async (req, res) => {
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query) {
      res.status(400).json({ error: 'Search query is required.' });
      return;
    }
    if (query.length > 600) {
      res.status(400).json({ error: 'Search query must be 600 characters or fewer.' });
      return;
    }
    try {
      const store = loadStore();
      const { matches, latencyMs } = await semanticSearchStateItems({
        query,
        stateItems: store.state_items,
      });
      res.json({ query, matches, latency_ms: latencyMs });
    } catch (err: unknown) {
      const status =
        typeof (err as { status?: unknown })?.status === 'number'
          ? ((err as { status: number }).status >= 400 && (err as { status: number }).status < 600
              ? (err as { status: number }).status
              : 500)
          : 500;
      const message = err instanceof Error ? err.message : 'Semantic search failed.';
      res.status(status).json({ error: message });
    }
  });

  // === MY STATE CRUD + ZERO-CONTAMINATION GUARD ===
  app.post('/api/state', (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const scope = STATE_SCOPES.includes(req.body?.scope) ? (req.body.scope as StateScope) : 'cognitive';
    const stance = STATE_STANCES.includes(req.body?.stance) ? (req.body.stance as StateStance) : 'fact';
    const sourceType = STATE_SOURCE_TYPES.includes(req.body?.source_type)
      ? (req.body.source_type as StateSourceType)
      : 'manual';
    const rawTags = Array.isArray(req.body?.tags) ? req.body.tags.filter((t: unknown): t is string => typeof t === 'string') : [];
    const rawPaths = Array.isArray(req.body?.subject_paths)
      ? req.body.subject_paths.filter((p: unknown): p is string => typeof p === 'string')
      : [];

    if (!text) {
      res.status(400).json({ error: 'State text is required.' });
      return;
    }

    const contam = auditScopeContamination({ text, scope, source_type: sourceType, tags: rawTags });
    if (!contam.ok && !req.body?.force) {
      res.status(400).json({
        error: contam.reason,
        suggested_scope: contam.suggestedScope,
        contamination_blocked: true,
      });
      return;
    }

    const store = loadStore();
    const id = store.next_state_id;
    store.next_state_id += 1;
    const incomingRef = req.body?.textbook_ref;
    const liveRefBook =
      incomingRef && typeof incomingRef.textbook_id === 'string'
        ? store.textbooks.find((t) => t.id === incomingRef.textbook_id) ?? null
        : null;
    const effectiveTbRef = incomingRef
      ? {
          ...incomingRef,
          ...(liveRefBook ? { textbook_title: liveRefBook.title } : {}),
        }
      : undefined;
    const exactTitles = store.textbooks.map((t) => t.title);
    if (effectiveTbRef?.textbook_title) exactTitles.push(effectiveTbRef.textbook_title);
    const nowIso = new Date().toISOString();
    const temporalFields = normalizeStateTemporalFields(
      { time_precision: req.body?.time_precision, time_ref: req.body?.time_ref },
      nowIso,
    );
    const item: StateItem = {
      id,
      text: text.slice(0, 600),
      scope,
      stance,
      source_type: sourceType,
      subject_paths: normalizeSubjectPaths(rawPaths),
      tags: effectiveTbRef?.textbook_title
        ? appendTextbookTag(rawTags, effectiveTbRef.textbook_title, {
            forbidPersonalTag: scope !== 'personal',
          })
        : normalizeTagList(rawTags, {
            forbidPersonalTag: scope !== 'personal',
            preserveExactTags: exactTitles,
          }),
      ...(effectiveTbRef ? { textbook_ref: effectiveTbRef } : {}),
      ...temporalFields,
      updated_at: nowIso,
    };
    store.state_items.unshift(item);
    saveStore(store);
    res.json({ store, item });
  });

  app.patch('/api/state/:id', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const store = loadStore();
    const idx = store.state_items.findIndex((i) => i.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'State item not found.' });
      return;
    }
    const existing = store.state_items[idx];
    const nextScope = STATE_SCOPES.includes(req.body?.scope) ? (req.body.scope as StateScope) : existing.scope;
    const nextText = typeof req.body?.text === 'string' && req.body.text.trim() ? req.body.text.trim().slice(0, 600) : existing.text;
    const nextTags = Array.isArray(req.body?.tags)
      ? req.body.tags.filter((t: unknown): t is string => typeof t === 'string')
      : existing.tags;
    const nextSource = STATE_SOURCE_TYPES.includes(req.body?.source_type)
      ? (req.body.source_type as StateSourceType)
      : existing.source_type;

    const contam = auditScopeContamination({
      text: nextText,
      scope: nextScope,
      source_type: nextSource,
      tags: nextTags,
    });
    if (!contam.ok && !req.body?.force) {
      res.status(400).json({
        error: contam.reason,
        suggested_scope: contam.suggestedScope,
        contamination_blocked: true,
      });
      return;
    }

    const linkedTb = existing.textbook_ref?.textbook_id
      ? store.textbooks.find((t) => t.id === existing.textbook_ref?.textbook_id)
      : undefined;
    const preserveExact = [
      ...store.textbooks.map((t) => t.title),
      ...(existing.textbook_ref?.textbook_title ? [existing.textbook_ref.textbook_title] : []),
    ];
    const normalizedTags = normalizeTagList(nextTags, {
      forbidPersonalTag: nextScope !== 'personal',
      preserveExactTags: preserveExact,
    });
    const tagsWereExplicitlyProvided = Array.isArray(req.body?.tags);
    const refTitles = new Set(
      [
        formatExactTextbookTag(existing.textbook_ref?.textbook_title),
        formatExactTextbookTag(linkedTb?.title),
      ].filter(Boolean)
    );
    const removedTextbookTag =
      tagsWereExplicitlyProvided &&
      existing.textbook_ref !== undefined &&
      refTitles.size > 0 &&
      !normalizedTags.some((t) => refTitles.has(formatExactTextbookTag(t)));

    const nowIso = new Date().toISOString();
    const updatedItem: StateItem = {
      ...existing,
      text: nextText,
      scope: nextScope,
      stance: STATE_STANCES.includes(req.body?.stance) ? (req.body.stance as StateStance) : existing.stance,
      source_type: nextSource,
      subject_paths: Array.isArray(req.body?.subject_paths)
        ? normalizeSubjectPaths(req.body.subject_paths)
        : existing.subject_paths,
      tags: normalizedTags,
      updated_at: nowIso,
    };
    if (req.body?.time_precision !== undefined || req.body?.time_ref !== undefined) {
      const normalizedTemporal = normalizeStateTemporalFields(
        { time_precision: req.body?.time_precision, time_ref: req.body?.time_ref },
        nowIso,
      );
      if (normalizedTemporal.time_precision && normalizedTemporal.time_ref) {
        updatedItem.time_precision = normalizedTemporal.time_precision;
        updatedItem.time_ref = normalizedTemporal.time_ref;
      } else {
        delete updatedItem.time_precision;
        delete updatedItem.time_ref;
      }
    }
    if (removedTextbookTag) {
      delete updatedItem.textbook_ref;
    }
    store.state_items[idx] = updatedItem;
    saveStore(store);
    res.json({ store, item: store.state_items[idx] });
  });

  app.delete('/api/state/:id', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const store = loadStore();
    const idx = store.state_items.findIndex((i) => i.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'State item not found.' });
      return;
    }
    store.state_items.splice(idx, 1);
    saveStore(store);
    res.json({ store });
  });

  // === UNIFIED TAG GOVERNANCE OPERATIONS (syncs BOTH My State & permanent Question List) ===
  app.post('/api/tags/rename', (req, res) => {
    const oldTag = typeof req.body?.old_tag === 'string' ? req.body.old_tag : '';
    const newTag = typeof req.body?.new_tag === 'string' ? req.body.new_tag : '';
    const store = loadStore();
    const tbTitles = store.textbooks.map((t) => t.title);
    store.state_items = renameTagAcrossItems(store.state_items, oldTag, newTag, tbTitles);
    const targetOld = oldTag.trim().toLowerCase();
    const normNew = normalizeTagList([newTag], { forbidPersonalTag: true })[0];
    if (targetOld && normNew) {
      store.questions = store.questions.map((q) => {
        if (!q.tags.some((t) => t.toLowerCase() === targetOld)) return q;
        return {
          ...q,
          tags: normalizeTagList(
            q.tags.map((t) => (t.toLowerCase() === targetOld ? normNew : t)),
            {
              forbidPersonalTag: true,
              preserveExactTags: [
                ...tbTitles,
                ...(q.textbook_ref?.textbook_title ? [q.textbook_ref.textbook_title] : []),
              ],
            },
          ),
          updated_at: new Date().toISOString(),
        };
      });
    }
    saveStore(store);
    res.json({ store });
  });

  app.post('/api/tags/merge', (req, res) => {
    const sourceTags = Array.isArray(req.body?.source_tags) ? req.body.source_tags : [];
    const targetTag = typeof req.body?.target_tag === 'string' ? req.body.target_tag : '';
    const store = loadStore();
    const tbTitles = store.textbooks.map((t) => t.title);
    store.state_items = mergeTagsAcrossItems(store.state_items, sourceTags, targetTag, tbTitles);
    const sources = new Set(sourceTags.map((t: unknown) => String(t).trim().toLowerCase()).filter(Boolean));
    const normTarget = normalizeTagList([targetTag], { forbidPersonalTag: true })[0];
    if (sources.size > 0 && normTarget) {
      store.questions = store.questions.map((q) => {
        if (!q.tags.some((t) => sources.has(t.toLowerCase()))) return q;
        return {
          ...q,
          tags: normalizeTagList(
            q.tags.map((t) => (sources.has(t.toLowerCase()) ? normTarget : t)),
            {
              forbidPersonalTag: true,
              preserveExactTags: [
                ...tbTitles,
                ...(q.textbook_ref?.textbook_title ? [q.textbook_ref.textbook_title] : []),
              ],
            },
          ),
          updated_at: new Date().toISOString(),
        };
      });
    }
    saveStore(store);
    res.json({ store });
  });

  app.post('/api/tags/remove', (req, res) => {
    const tag = typeof req.body?.tag === 'string' ? req.body.tag : '';
    const store = loadStore();
    store.state_items = removeTagAcrossItems(store.state_items, tag);
    const target = tag.trim().toLowerCase();
    if (target) {
      store.questions = store.questions.map((q) => {
        if (!q.tags.some((t) => t.toLowerCase() === target)) return q;
        return {
          ...q,
          tags: q.tags.filter((t) => t.toLowerCase() !== target),
          updated_at: new Date().toISOString(),
        };
      });
    }
    saveStore(store);
    res.json({ store });
  });

  // === QUESTION LIST (SM-2 SPACED REPETITION + BIDIRECTIONAL MY STATE SYNC) ===
  // === QUESTIONS SEMANTIC SEARCH (Decision 2 — zero output tokens) ===
  app.post('/api/questions/search', async (req, res) => {
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query) {
      res.status(400).json({ error: 'Search query is required.' });
      return;
    }
    if (query.length > 600) {
      res.status(400).json({ error: 'Search query must be 600 characters or fewer.' });
      return;
    }
    try {
      const store = loadStore();
      const { matches, latencyMs } = await semanticSearchQuestions({
        query,
        questions: store.questions,
      });
      res.json({ query, matches, latency_ms: latencyMs });
    } catch (err: unknown) {
      const status =
        typeof (err as { status?: unknown })?.status === 'number'
          ? ((err as { status: number }).status >= 400 && (err as { status: number }).status < 600
              ? (err as { status: number }).status
              : 500)
          : 500;
      const message = err instanceof Error ? err.message : 'Semantic search failed.';
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/questions', (req, res) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    const answer = typeof req.body?.answer === 'string' ? req.body.answer.trim() : '';
    if (!prompt || !answer) {
      res.status(400).json({ error: 'Both question prompt and answer are required.' });
      return;
    }

    const store = loadStore();
    const id = store.next_question_id;
    store.next_question_id += 1;
    const activeTb = getActiveTextbook(store);

    const effectiveTbRef = req.body?.textbook_ref
      ? req.body.textbook_ref
      : activeTb
      ? { textbook_id: activeTb.id, textbook_title: activeTb.title }
      : undefined;

    const question = createQuestionItem({
      id,
      prompt,
      answer,
      hint: typeof req.body?.hint === 'string' ? req.body.hint : undefined,
      source:
        req.body?.source === 'textbook_extracted' || req.body?.source === 'chat_extracted'
          ? req.body.source
          : 'manual',
      subject_paths: Array.isArray(req.body?.subject_paths) && req.body.subject_paths.length > 0
        ? req.body.subject_paths
        : activeTb
        ? [activeTb.subject_path]
        : [],
      tags: appendTextbookTag(
        Array.isArray(req.body?.tags) ? req.body.tags : [],
        effectiveTbRef?.textbook_title,
        { forbidPersonalTag: true },
      ),
      textbook_ref: effectiveTbRef,
      linked_state_id:
        typeof req.body?.linked_state_id === 'number' ? req.body.linked_state_id : undefined,
    });

    store.questions.unshift(question);
    saveStore(store);
    res.json({ store, question });
  });

  app.post('/api/questions/extract', async (req, res) => {
    try {
      const store = loadStore();
      const sourceType = req.body?.source === 'chat' ? 'chat' : 'textbook';
      const count = typeof req.body?.count === 'number' ? req.body.count : 4;

      let sourceText = '';
      let title = 'Active Chat Concept';
      let subjectPath = 'general-study';
      let domainTags: string[] = [];
      let textbookRef: { textbook_id: string; textbook_title: string } | undefined;

      if (sourceType === 'textbook') {
        const tb =
          typeof req.body?.textbook_id === 'string'
            ? store.textbooks.find((t) => t.id === req.body.textbook_id)
            : getActiveTextbook(store);
        if (!tb) {
          res.status(400).json({ error: 'No active textbook selected for extraction.' });
          return;
        }
        sourceText = tb.content;
        title = tb.title;
        subjectPath = tb.subject_path;
        domainTags = tb.domain_tags;
        textbookRef = { textbook_id: tb.id, textbook_title: tb.title };
      } else {
        sourceText =
          typeof req.body?.text === 'string' && req.body.text.trim()
            ? req.body.text.trim()
            : store.active_chat.map((m) => `${m.role}: ${m.text}`).join('\n\n');
        const activeTb = getActiveTextbook(store);
        if (activeTb) {
          title = activeTb.title;
          subjectPath = activeTb.subject_path;
          domainTags = activeTb.domain_tags;
          textbookRef = { textbook_id: activeTb.id, textbook_title: activeTb.title };
        }
        if (!sourceText.trim()) {
          res.status(400).json({ error: 'No text available to extract questions from.' });
          return;
        }
      }

      const extracted = await extractQuestionsFromSource({
        sourceText,
        title,
        subjectPath,
        domainTags,
        count,
        selectedModel: store.settings.selected_model,
      });

      const created = extracted.map((item) => {
        const id = store.next_question_id;
        store.next_question_id += 1;
        const q = createQuestionItem({
          id,
          prompt: item.prompt,
          answer: item.answer,
          hint: item.hint,
          source: sourceType === 'textbook' ? 'textbook_extracted' : 'chat_extracted',
          subject_paths: [subjectPath],
          tags: appendTextbookTag(
            [...domainTags, ...item.tags],
            textbookRef?.textbook_title,
            { forbidPersonalTag: true },
          ),
          textbook_ref: textbookRef
            ? {
                ...textbookRef,
                ...(item.section_hint ? { section_hint: item.section_hint } : {}),
              }
            : undefined,
        });
        store.questions.unshift(q);
        return q;
      });

      saveStore(store);
      res.json({ store, created });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to extract questions.';
      const status =
        msg.includes('GEMINI_API_KEY') || msg.includes('FARSIROUTER_API_KEY') ? 500 : 502;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/questions/:id/review', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const grade = req.body?.grade as ReviewGrade;
    if (!['again', 'hard', 'good', 'easy'].includes(grade)) {
      res.status(400).json({ error: 'Valid SM-2 grade required (again, hard, good, easy).' });
      return;
    }

    const store = loadStore();
    const idx = store.questions.findIndex((q) => q.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    const updated = applyQuestionReview(store.questions[idx], grade);
    store.questions[idx] = updated;

    // Bidirectional loop: sync linked My State item stance automatically!
    let syncedNote: string | null = null;
    if (typeof updated.linked_state_id === 'number') {
      const sIdx = store.state_items.findIndex((s) => s.id === updated.linked_state_id);
      if (sIdx >= 0) {
        const decision = deriveStateStanceUpdateFromReview(updated, store.state_items[sIdx]);
        if (decision.shouldUpdate && decision.nextStance) {
          store.state_items[sIdx] = {
            ...store.state_items[sIdx],
            stance: decision.nextStance,
            updated_at: new Date().toISOString(),
          };
          syncedNote = decision.reason ?? null;
        }
      }
    }

    saveStore(store);
    res.json({ store, question: updated, synced_note: syncedNote });
  });

  app.post('/api/questions/:id/stage', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const stage = req.body?.stage;
    if (!isValidQuestionStage(stage)) {
      res.status(400).json({ error: 'Valid question stage required.' });
      return;
    }

    const store = loadStore();
    const idx = store.questions.findIndex((q) => q.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    const updated = applyQuestionStage(store.questions[idx], stage);
    store.questions[idx] = updated;

    // Sync linked My State stance cleanly when mastered or reset back to 2m
    let syncedNote: string | null = null;
    if (typeof updated.linked_state_id === 'number') {
      const sIdx = store.state_items.findIndex((s) => s.id === updated.linked_state_id);
      if (sIdx >= 0) {
        const current = store.state_items[sIdx];
        if (stage === 'mastered' && current.stance !== 'understood') {
          store.state_items[sIdx] = {
            ...current,
            stance: 'understood',
            updated_at: new Date().toISOString(),
          };
          syncedNote = `Question #${updated.id} mastered — promoted to understood.`;
        } else if (stage === '2m' && current.stance !== 'gap') {
          store.state_items[sIdx] = {
            ...current,
            stance: 'gap',
            updated_at: new Date().toISOString(),
          };
          syncedNote = `Question #${updated.id} reset to 2m — flagged as gap.`;
        }
      }
    }

    saveStore(store);
    res.json({ store, question: updated, synced_note: syncedNote });
  });

  app.post('/api/questions/:id/chat', async (req, res) => {
    try {
      const id = Number.parseInt(req.params.id, 10);
      const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
      const messages = rawMessages
        .filter(
          (m: unknown): m is { role: 'user' | 'assistant'; text: string } =>
            Boolean(
              m &&
                typeof m === 'object' &&
                ((m as { role?: unknown }).role === 'user' ||
                  (m as { role?: unknown }).role === 'assistant') &&
                typeof (m as { text?: unknown }).text === 'string' &&
                (m as { text: string }).text.trim().length > 0,
            ),
        )
        .map((m: { role: 'user' | 'assistant'; text: string }) => ({
          role: m.role,
          text: m.text.trim().slice(0, 4000),
        }))
        .slice(-20);

      if (messages.length === 0) {
        res.status(400).json({ error: 'At least one message is required.' });
        return;
      }

      const store = loadStore();
      const question = store.questions.find((q) => q.id === id);
      if (!question) {
        res.status(404).json({ error: 'Question not found.' });
        return;
      }

      const result = await generateQuestionReviewReply({
        question,
        messages,
        selectedModel: store.settings.selected_model,
        operatingRules: store.settings.operating_rules,
      });

      res.json({ replyText: result.replyText, modelUsed: result.modelUsed });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to generate review reply.';
      const status =
        msg.includes('GEMINI_API_KEY') || msg.includes('FARSIROUTER_API_KEY') ? 500 : 502;
      res.status(status).json({ error: msg });
    }
  });

  app.patch('/api/questions/:id', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const store = loadStore();
    const idx = store.questions.findIndex((q) => q.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }
    const existing = store.questions[idx];
    store.questions[idx] = {
      ...existing,
      prompt: typeof req.body?.prompt === 'string' && req.body.prompt.trim() ? req.body.prompt.trim().slice(0, 800) : existing.prompt,
      answer: typeof req.body?.answer === 'string' && req.body.answer.trim() ? req.body.answer.trim().slice(0, 2000) : existing.answer,
      hint: typeof req.body?.hint === 'string' ? req.body.hint.trim().slice(0, 400) || undefined : existing.hint,
      subject_paths: Array.isArray(req.body?.subject_paths)
        ? normalizeSubjectPaths(req.body.subject_paths)
        : existing.subject_paths,
      tags: Array.isArray(req.body?.tags)
        ? normalizeTagList(req.body.tags, {
            forbidPersonalTag: true,
            preserveExactTags: [
              ...store.textbooks.map((t) => t.title),
              ...(existing.textbook_ref?.textbook_title ? [existing.textbook_ref.textbook_title] : []),
            ],
          })
        : existing.tags,
      updated_at: new Date().toISOString(),
    };
    saveStore(store);
    res.json({ store, question: store.questions[idx] });
  });

  const clearProposalLinks = (store: ReturnType<typeof loadStore>, deletedIds: Set<number>) => {
    if (deletedIds.size === 0) return;
    for (const msg of store.active_chat ?? []) {
      for (const p of msg.proposed_questions ?? []) {
        if (typeof p.added_question_id === 'number' && deletedIds.has(p.added_question_id)) {
          delete p.added_question_id;
        }
      }
    }
    for (const t of store.chat_threads ?? []) {
      for (const msg of t.messages ?? []) {
        for (const p of msg.proposed_questions ?? []) {
          if (typeof p.added_question_id === 'number' && deletedIds.has(p.added_question_id)) {
            delete p.added_question_id;
          }
        }
      }
    }
    for (const s of store.sessions ?? []) {
      for (const p of s.proposed_questions ?? []) {
        if (typeof p.added_question_id === 'number' && deletedIds.has(p.added_question_id)) {
          delete p.added_question_id;
        }
      }
    }
  };

  app.post('/api/questions/bulk-delete', (req, res) => {
    const rawIds: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const targetIds = new Set<number>();
    for (const value of rawIds) {
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
        targetIds.add(value);
      }
      if (targetIds.size >= 5000) break;
    }
    if (targetIds.size === 0) {
      res.status(400).json({ error: 'Provide at least one valid question ID to delete.' });
      return;
    }
    const store = loadStore();
    const deletedIds: number[] = [];
    store.questions = store.questions.filter((q) => {
      if (targetIds.has(q.id)) {
        deletedIds.push(q.id);
        return false;
      }
      return true;
    });
    if (deletedIds.length > 0) {
      clearProposalLinks(store, new Set(deletedIds));
      saveStore(store);
    }
    res.json({ store, deletedCount: deletedIds.length, deletedIds });
  });

  app.delete('/api/questions', (_req, res) => {
    const store = loadStore();
    const deletedIds = new Set(store.questions.map((q) => q.id));
    const deletedCount = store.questions.length;
    store.questions = [];
    // Clear all proposal added_question_id links so chat/session checkmarks reflect the bulk delete
    clearProposalLinks(store, deletedIds);
    saveStore(store);
    res.json({ store, deletedCount });
  });

  app.delete('/api/questions/:id', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const store = loadStore();
    const idx = store.questions.findIndex((q) => q.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }
    store.questions.splice(idx, 1);
    // Clear stale proposal references so chat/session checkmarks reflect the deletion
    clearProposalLinks(store, new Set([id]));
    saveStore(store);
    res.json({ store });
  });


  // === PLANS CRUD (Time-sensitive items anchored to Asia/Tehran) ===
  app.post('/api/plans', (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 600) : '';
    if (!text) {
      res.status(400).json({ error: 'Plan text is required.' });
      return;
    }
    const store = loadStore();
    if (!Array.isArray(store.plans)) store.plans = [];
    const maxId = store.plans.reduce((m, p) => Math.max(m, p.id), 0);
    if (typeof store.next_plan_id !== 'number' || store.next_plan_id <= maxId) {
      store.next_plan_id = maxId + 1;
    }
    const id = store.next_plan_id;
    store.next_plan_id += 1;
    const nowIso = new Date().toISOString();
    const rawStatus = req.body?.status;
    const status: PlanStatus =
      rawStatus === 'done' || rawStatus === 'cancelled' ? rawStatus : 'open';
    const dueAt = normalizePlanDueAt(req.body?.due_at);
    const dueLabel =
      typeof req.body?.due_label === 'string' && req.body.due_label.trim()
        ? req.body.due_label.trim().slice(0, 120)
        : undefined;
    const tags = Array.isArray(req.body?.tags)
      ? req.body.tags
          .filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t: string) => t.trim().toLowerCase().slice(0, 40))
          .slice(0, 10)
      : [];
    const recurrence = normalizePlanRecurrence(req.body?.recurrence);
    const reminderMinutes = normalizeReminderMinutes(
      req.body?.reminder_minutes_before,
      DEFAULT_PLAN_REMINDER_MINUTES,
    );
    const plan: PlanItem = {
      id,
      text,
      status,
      due_at: dueAt,
      ...(dueLabel ? { due_label: dueLabel } : {}),
      recurrence,
      reminder_minutes_before: reminderMinutes,
      reminded_at: null,
      tags,
      source_thread_id:
        typeof req.body?.source_thread_id === 'string' ? req.body.source_thread_id : null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.plans.push(plan);
    saveStore(store);
    res.json({ store, plan });
  });

  app.patch('/api/plans/:id', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const store = loadStore();
    if (!Array.isArray(store.plans)) store.plans = [];
    const idx = store.plans.findIndex((p) => p.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'Plan not found.' });
      return;
    }
    const existing = store.plans[idx];
    const now = new Date();
    const nowIso = now.toISOString();
    const nextText =
      typeof req.body?.text === 'string' && req.body.text.trim()
        ? req.body.text.trim().slice(0, 600)
        : existing.text;
    const requestedStatus: PlanStatus | undefined =
      req.body?.status === 'open' || req.body?.status === 'done' || req.body?.status === 'cancelled'
        ? req.body.status
        : undefined;
    const nextRecurrence =
      req.body?.recurrence !== undefined
        ? normalizePlanRecurrence(req.body.recurrence)
        : normalizePlanRecurrence(existing.recurrence);
    const nextReminderMinutes =
      req.body?.reminder_minutes_before !== undefined
        ? normalizeReminderMinutes(req.body.reminder_minutes_before, DEFAULT_PLAN_REMINDER_MINUTES)
        : existing.reminder_minutes_before === null
          ? null
          : normalizeReminderMinutes(existing.reminder_minutes_before, DEFAULT_PLAN_REMINDER_MINUTES);

    let nextStatus: PlanStatus = requestedStatus ?? existing.status;
    let nextDueAt =
      req.body?.due_at === null
        ? null
        : req.body?.due_at !== undefined
          ? normalizePlanDueAt(req.body.due_at)
          : existing.due_at;
    let nextRemindedAt = existing.reminded_at ?? null;
    let nextLastCompletedAt = existing.last_completed_at ?? null;
    let nextCompletedAt = existing.completed_at ?? null;
    let advancedRecurrence = false;

    // Snooze support: shift reminder trigger forward by pushing reminded_at null and adjusting due/snooze cleanly
    if (typeof req.body?.snooze_minutes === 'number' && Number.isFinite(req.body.snooze_minutes) && req.body.snooze_minutes > 0) {
      const snoozeMs = Math.round(req.body.snooze_minutes) * 60_000;
      const snoozedDue = new Date(now.getTime() + snoozeMs + (nextReminderMinutes ?? 0) * 60_000);
      nextDueAt = snoozedDue.toISOString();
      nextRemindedAt = null;
    } else if (req.body?.reminded_at === null) {
      nextRemindedAt = null;
    } else if (typeof req.body?.reminded_at === 'string' && req.body.reminded_at.trim()) {
      nextRemindedAt = req.body.reminded_at.trim();
    }

    // If marking a recurring plan done, advance to its next Tehran occurrence and keep open
    if (requestedStatus === 'done' && existing.status !== 'done' && nextRecurrence !== 'once' && nextDueAt) {
      nextDueAt = advancePlanDueAt(nextDueAt, nextRecurrence, now);
      nextStatus = 'open';
      nextRemindedAt = null;
      nextLastCompletedAt = nowIso;
      advancedRecurrence = true;
    } else if (requestedStatus === 'done' && existing.status !== 'done') {
      nextCompletedAt = nowIso;
      nextLastCompletedAt = nowIso;
    } else if (requestedStatus === 'open' && existing.status !== 'open') {
      nextCompletedAt = null;
      nextRemindedAt = null;
    } else if (
      nextDueAt !== existing.due_at ||
      nextReminderMinutes !== existing.reminder_minutes_before ||
      nextRecurrence !== normalizePlanRecurrence(existing.recurrence)
    ) {
      if (req.body?.reminded_at === undefined) {
        nextRemindedAt = null;
      }
    }

    const nextDueLabel =
      req.body?.due_label === null
        ? undefined
        : typeof req.body?.due_label === 'string'
          ? req.body.due_label.trim().slice(0, 120) || undefined
          : existing.due_label;
    const nextTags = Array.isArray(req.body?.tags)
      ? req.body.tags
          .filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t: string) => t.trim().toLowerCase().slice(0, 40))
          .slice(0, 10)
      : existing.tags;
    store.plans[idx] = {
      ...existing,
      text: nextText,
      status: nextStatus,
      due_at: nextDueAt,
      ...(nextDueLabel ? { due_label: nextDueLabel } : {}),
      recurrence: nextRecurrence,
      reminder_minutes_before: nextReminderMinutes,
      reminded_at: nextRemindedAt,
      ...(nextLastCompletedAt ? { last_completed_at: nextLastCompletedAt } : {}),
      ...(nextCompletedAt !== null ? { completed_at: nextCompletedAt } : {}),
      tags: nextTags,
      updated_at: nowIso,
    };
    if (!nextDueLabel) {
      delete store.plans[idx].due_label;
    }
    if (nextCompletedAt === null) {
      delete store.plans[idx].completed_at;
    }
    saveStore(store);
    res.json({ store, plan: store.plans[idx], advanced_recurrence: advancedRecurrence });
  });

  app.delete('/api/plans/:id', (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const store = loadStore();
    if (!Array.isArray(store.plans)) store.plans = [];
    const idx = store.plans.findIndex((p) => p.id === id);
    if (idx < 0) {
      res.status(404).json({ error: 'Plan not found.' });
      return;
    }
    store.plans.splice(idx, 1);
    saveStore(store);
    res.json({ store });
  });
}
