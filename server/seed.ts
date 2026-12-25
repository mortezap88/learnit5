import type { LearnerStore } from '../shared/types.ts';

/**
 * Clean empty initial store: no textbooks, state items, questions, sessions, or chats.
 * Users can start from scratch or import a JSON backup from Settings.
 */
export function createSeedStore(): LearnerStore {
  const nowIso = new Date().toISOString();

  return {
    version: 2,
    next_state_id: 1,
    next_plan_id: 1,
    next_question_id: 1,
    next_session_id: 1,
    active_textbook_id: null,
    active_textbook_ids: [],
    last_activity_at: nowIso,
    settings: {
      retrieval_capacity: 300,
      mode: 'strict',
      selected_model: 'gpt-6.2-sol',
      steering_preset: 'auto',
      operating_rules:
        'Keep the tone casual, direct, and friendly—skip heavy lectures, formal professor talk, and robotic rule recitations. Highlight blind spots cleanly. Bridge concepts from previous textbooks whenever a sibling path matches.',
      font_scale: 100,
      hide_user_messages: false,
      hide_thoughts: false,
      theme: 'light',
    },
    textbooks: [],
    state_items: [],
    plans: [],
    questions: [],
    sessions: [],
    active_chat: [],
    chat_threads: [],
    active_thread_id: null,
  };
}
