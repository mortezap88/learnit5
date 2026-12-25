import type {
  AppSettings,
  ChatNotebookEditRecord,
  ChatProposedQuestion,
  LearnerStore,
  PlanItem,
  PlanStatus,
  QuestionItem,
  QuestionStage,
  ReinterpretationSession,
  ReviewGrade,
  StateItem,
  StateScope,
  StateSourceType,
  StateStance,
  Textbook,
} from '../shared/types';

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options?.headers ?? {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`);
    Object.assign(err, { payload: data, status: res.status });
    throw err;
  }
  return data as T;
}

export const api = {
  getStore: () => request<{ store: LearnerStore }>('/api/store'),
  importStore: (
    store: LearnerStore,
    options?: { preserveNewerLocal?: boolean; syncStartedAt?: string },
  ) =>
    request<{ store: LearnerStore }>('/api/import', {
      method: 'POST',
      body: JSON.stringify({
        store,
        ...(options?.preserveNewerLocal ? { preserveNewerLocal: true } : {}),
        ...(options?.syncStartedAt ? { syncStartedAt: options.syncStartedAt } : {}),
      }),
    }),
  updateSettings: (patch: Partial<AppSettings>) =>
    request<{ store: LearnerStore }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  sendChat: (text: string, images?: Array<{ mime_type: string; data: string }>) =>
    request<{ store: LearnerStore }>('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ text, images }),
    }),
  sendChatStream: async (
    text: string,
    images: Array<{ mime_type: string; data: string }> | undefined,
    handlers: {
      onStart?: (store: LearnerStore) => void;
      onDelta: (chunk: string) => void;
      onDone: (
        store: LearnerStore,
        proposedQuestions?: ChatProposedQuestion[],
        planUpdates?: {
          added: PlanItem[];
          updated: PlanItem[];
          completed: PlanItem[];
          removedIds: number[];
        } | null,
        notebookEdits?: ChatNotebookEditRecord[] | null,
      ) => void;
    },
  ): Promise<void> => {
    const res = await fetch('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, images }),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw new Error(typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let gotDone = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx: number;
      while ((sepIdx = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue;
        const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
        if (eventName === 'start' && payload.store) {
          handlers.onStart?.(payload.store as LearnerStore);
        } else if (eventName === 'delta' && typeof payload.text === 'string') {
          handlers.onDelta(payload.text);
        } else if (eventName === 'done' && payload.store) {
          gotDone = true;
          handlers.onDone(
            payload.store as LearnerStore,
            Array.isArray(payload.proposedQuestions)
              ? (payload.proposedQuestions as ChatProposedQuestion[])
              : undefined,
            (payload.planUpdates as {
              added: PlanItem[];
              updated: PlanItem[];
              completed: PlanItem[];
              removedIds: number[];
            } | null) ?? null,
            Array.isArray(payload.notebookEdits)
              ? (payload.notebookEdits as ChatNotebookEditRecord[])
              : null,
          );
        } else if (eventName === 'error') {
          throw new Error(typeof payload.error === 'string' ? payload.error : 'Stream error.');
        }
      }
    }

    if (!gotDone) {
      throw new Error('Response stream ended unexpectedly.');
    }
  },
  clearChat: () =>
    request<{ store: LearnerStore }>('/api/chat/clear', {
      method: 'POST',
    }),
  createChatThread: () =>
    request<{ store: LearnerStore }>('/api/chats', {
      method: 'POST',
    }),
  startPastReviewChat: () =>
    request<{ store: LearnerStore }>('/api/chats/past-review', {
      method: 'POST',
    }),
  selectChatThread: (id: string) =>
    request<{ store: LearnerStore }>(`/api/chats/${encodeURIComponent(id)}/select`, {
      method: 'POST',
    }),
  renameChatThread: (id: string, title: string) =>
    request<{ store: LearnerStore }>(`/api/chats/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  deleteChatThread: (id: string) =>
    request<{ store: LearnerStore }>(`/api/chats/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  interpretSession: (options?: { threadId?: string; auto?: boolean }) =>
    request<{ store: LearnerStore; session: ReinterpretationSession | null; skipped?: boolean }>(
      '/api/interpret',
      {
        method: 'POST',
        body: JSON.stringify({
          ...(options?.threadId ? { thread_id: options.threadId } : {}),
          ...(options?.auto ? { auto: true } : {}),
        }),
      },
    ),
  acceptProposedQuestion: (sessionId: number, proposalId: string) =>
    request<{ store: LearnerStore; question: QuestionItem | null }>(
      `/api/sessions/${sessionId}/questions/${encodeURIComponent(proposalId)}/accept`,
      { method: 'POST' },
    ),
  unacceptProposedQuestion: (sessionId: number, proposalId: string) =>
    request<{ store: LearnerStore; removed_question_id: number | null }>(
      `/api/sessions/${sessionId}/questions/${encodeURIComponent(proposalId)}/accept`,
      { method: 'DELETE' },
    ),
  acceptChatProposedQuestion: (messageId: string, proposalId: string) =>
    request<{ store: LearnerStore; question: QuestionItem | null }>(
      `/api/chats/messages/${encodeURIComponent(messageId)}/questions/${encodeURIComponent(proposalId)}/accept`,
      { method: 'POST' },
    ),
  unacceptChatProposedQuestion: (messageId: string, proposalId: string) =>
    request<{ store: LearnerStore; removed_question_id: number | null }>(
      `/api/chats/messages/${encodeURIComponent(messageId)}/questions/${encodeURIComponent(proposalId)}/accept`,
      { method: 'DELETE' },
    ),
  undoNotebookEdit: (messageId: string, editId: string) =>
    request<{ store: LearnerStore; edit: ChatNotebookEditRecord }>(
      `/api/chats/messages/${encodeURIComponent(messageId)}/notebook-edits/${encodeURIComponent(editId)}/undo`,
      { method: 'POST' },
    ),
  redoNotebookEdit: (messageId: string, editId: string) =>
    request<{ store: LearnerStore; edit: ChatNotebookEditRecord }>(
      `/api/chats/messages/${encodeURIComponent(messageId)}/notebook-edits/${encodeURIComponent(editId)}/redo`,
      { method: 'POST' },
    ),
  createTextbook: (input: {
    title: string;
    content: string;
    subject_path?: string;
    domain_tags?: string[];
    activate?: boolean;
  }) =>
    request<{ store: LearnerStore; textbook: Textbook }>('/api/textbooks', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateTextbook: (id: string, patch: Partial<Textbook>) =>
    request<{ store: LearnerStore; textbook: Textbook }>(`/api/textbooks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteTextbook: (id: string) =>
    request<{ store: LearnerStore }>(`/api/textbooks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  activateTextbook: (textbookId: string | null) =>
    request<{ store: LearnerStore }>('/api/textbooks/activate', {
      method: 'POST',
      body: JSON.stringify({ textbook_id: textbookId }),
    }),
  setActiveTextbooks: (textbookIds: string[]) =>
    request<{ store: LearnerStore }>('/api/textbooks/activate', {
      method: 'POST',
      body: JSON.stringify({ textbook_ids: textbookIds }),
    }),
  createState: (input: {
    text: string;
    scope: StateScope;
    stance: StateStance;
    source_type: StateSourceType;
    subject_paths: string[];
    tags: string[];
    time_precision?: 'timeless' | 'date' | 'datetime' | null;
    time_ref?: string | null;
    force?: boolean;
  }) =>
    request<{ store: LearnerStore; item: StateItem }>('/api/state', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateState: (
    id: number,
    patch: Partial<{
      text: string;
      scope: StateScope;
      stance: StateStance;
      source_type: StateSourceType;
      subject_paths: string[];
      tags: string[];
      time_precision: 'timeless' | 'date' | 'datetime' | null;
      time_ref: string | null;
      force?: boolean;
    }>,
  ) =>
    request<{ store: LearnerStore; item: StateItem }>(`/api/state/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteState: (id: number) =>
    request<{ store: LearnerStore }>(`/api/state/${id}`, {
      method: 'DELETE',
    }),
  searchStateSemantic: (query: string) =>
    request<{
      query: string;
      matches: Array<{ id: number; score: number }>;
      latency_ms: number;
    }>('/api/state/search', {
      method: 'POST',
      body: JSON.stringify({ query }),
    }),
  renameTag: (oldTag: string, newTag: string) =>
    request<{ store: LearnerStore }>('/api/tags/rename', {
      method: 'POST',
      body: JSON.stringify({ old_tag: oldTag, new_tag: newTag }),
    }),
  mergeTags: (sourceTags: string[], targetTag: string) =>
    request<{ store: LearnerStore }>('/api/tags/merge', {
      method: 'POST',
      body: JSON.stringify({ source_tags: sourceTags, target_tag: targetTag }),
    }),
  removeTag: (tag: string) =>
    request<{ store: LearnerStore }>('/api/tags/remove', {
      method: 'POST',
      body: JSON.stringify({ tag }),
    }),
  createQuestion: (input: {
    prompt: string;
    answer: string;
    hint?: string;
    source?: 'manual' | 'chat_extracted' | 'textbook_extracted';
    subject_paths?: string[];
    tags?: string[];
    linked_state_id?: number;
  }) =>
    request<{ store: LearnerStore; question: QuestionItem }>('/api/questions', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  extractQuestions: (input: { source: 'textbook' | 'chat'; textbook_id?: string; text?: string; count?: number }) =>
    request<{ store: LearnerStore; created: QuestionItem[] }>('/api/questions/extract', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  reviewQuestion: (id: number, grade: ReviewGrade) =>
    request<{ store: LearnerStore; question: QuestionItem; synced_note: string | null }>(
      `/api/questions/${id}/review`,
      {
        method: 'POST',
        body: JSON.stringify({ grade }),
      },
    ),
  moveQuestionStage: (id: number, stage: QuestionStage) =>
    request<{ store: LearnerStore; question: QuestionItem; synced_note: string | null }>(
      `/api/questions/${id}/stage`,
      {
        method: 'POST',
        body: JSON.stringify({ stage }),
      },
    ),
  chatQuestionReview: (
    id: number,
    messages: Array<{ role: 'user' | 'assistant'; text: string }>,
  ) =>
    request<{ replyText: string; modelUsed: string }>(`/api/questions/${id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ messages }),
    }),
  updateQuestion: (
    id: number,
    patch: Partial<{ prompt: string; answer: string; hint: string; subject_paths: string[]; tags: string[] }>,
  ) =>
    request<{ store: LearnerStore; question: QuestionItem }>(`/api/questions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  searchQuestionsSemantic: (query: string) =>
    request<{
      query: string;
      matches: Array<{ id: number; score: number }>;
      latency_ms: number;
    }>('/api/questions/search', {
      method: 'POST',
      body: JSON.stringify({ query }),
    }),
  deleteQuestion: (id: number) =>
    request<{ store: LearnerStore }>(`/api/questions/${id}`, {
      method: 'DELETE',
    }),
  deleteQuestionsBulk: (ids: number[]) =>
    request<{ store: LearnerStore; deletedCount: number; deletedIds: number[] }>(
      '/api/questions/bulk-delete',
      {
        method: 'POST',
        body: JSON.stringify({ ids }),
      },
    ),
  deleteAllQuestions: () =>
    request<{ store: LearnerStore; deletedCount: number }>('/api/questions', {
      method: 'DELETE',
    }),
  createPlan: (input: {
    text: string;
    due_at?: string | null;
    due_label?: string;
    recurrence?: 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';
    reminder_minutes_before?: number | null;
    tags?: string[];
    status?: PlanStatus;
  }) =>
    request<{ store: LearnerStore; plan: PlanItem }>('/api/plans', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updatePlan: (
    id: number,
    patch: Partial<{
      text: string;
      status: PlanStatus;
      due_at: string | null;
      due_label: string | null;
      recurrence: 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';
      reminder_minutes_before: number | null;
      reminded_at: string | null;
      snooze_minutes: number;
      tags: string[];
    }>,
  ) =>
    request<{ store: LearnerStore; plan: PlanItem; advanced_recurrence?: boolean }>(`/api/plans/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deletePlan: (id: number) =>
    request<{ store: LearnerStore }>(`/api/plans/${id}`, {
      method: 'DELETE',
    }),
};
