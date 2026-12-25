import {
  CHAT_MODEL_OPTIONS,
  type AssistantModelLabel,
  type ChatThreadKind,
} from './types.ts';

export type AppAISurface =
  | 'chat'
  | 'past_review'
  | 'interpreter'
  | 'question_review'
  | 'question_extract';

export interface AppSelfKnowledgeContext {
  surface: AppAISurface;
  activeModelLabel?: AssistantModelLabel | string;
  activeTextbookTitle?: string | null;
  threadKind?: ChatThreadKind;
  totalStateCount?: number;
  retrievedStateCount?: number;
  openPlansCount?: number;
  overduePlansCount?: number;
  savedQuestionsCount?: number;
  activeTextbookQuestionsCount?: number;
  hasCompactedSummary?: boolean;
  steeringPreset?: string;
  retrievalMode?: string;
  retrievalCapacity?: number;
  hasWebSearchResults?: boolean;
}

const SURFACE_DESCRIPTIONS: Record<AppAISurface, string> = {
  chat: 'Main Chat — answers questions, teaches from and edits the active notebook (`mnemos_notebook`, with instant Undo/Redo), manages live timed plans (`mnemos_plans`), and outputs unsaved questions as checkmark cards (`mnemos_questions`).',
  past_review: 'Past Notes Review — backward-looking audit of existing My State notes and open/overdue Plans to clarify, update, or close stale items.',
  interpreter: 'Session Interpreter & Compactor — extracts durable My State updates (6-axis taxonomy), updates time-sensitive Plans, and compacts older chat turns into a rolling summary.',
  question_review: 'Active-Recall Question Tutor — reviews ONE saved Question List flashcard against its reference answer; it does not modify the full notebook or run session interpretation.',
  question_extract: 'Textbook Question Extractor — turns active notebook passages into structured Question List drafts.',
};

/**
 * Builds a concise, dynamically computed self-model of the Matn application so every
 * AI surface understands its own architecture, subsystems, live runtime state, and
 * what each user reference ("you forgot", "add checkmarks", "save this") maps to.
 */
export function buildAppSelfKnowledge(ctx: AppSelfKnowledgeContext): string {
  const availableModels = CHAT_MODEL_OPTIONS.map((m) => `${m.label} (${m.id})`).join(', ');
  const activeModel = ctx.activeModelLabel?.trim() || 'configured model';
  const activeNb = ctx.activeTextbookTitle?.trim() || 'none';

  const liveStats: string[] = [`surface: ${ctx.surface}`, `active model: ${activeModel}`, `active notebook: ${activeNb}`];
  if (typeof ctx.totalStateCount === 'number') {
    if (typeof ctx.retrievedStateCount === 'number') {
      liveStats.push(`My State: ${ctx.retrievedStateCount}/${ctx.totalStateCount} loaded`);
    } else {
      liveStats.push(`My State: ${ctx.totalStateCount} saved`);
    }
  }
  if (typeof ctx.openPlansCount === 'number') {
    const overduePart =
      typeof ctx.overduePlansCount === 'number' && ctx.overduePlansCount > 0
        ? ` (${ctx.overduePlansCount} overdue)`
        : '';
    liveStats.push(`Plans: ${ctx.openPlansCount} open${overduePart}`);
  }
  if (typeof ctx.activeTextbookQuestionsCount === 'number') {
    liveStats.push(`Active notebook questions: ${ctx.activeTextbookQuestionsCount}`);
  } else if (typeof ctx.savedQuestionsCount === 'number') {
    liveStats.push(`Question List: ${ctx.savedQuestionsCount} saved`);
  }
  if (typeof ctx.hasCompactedSummary === 'boolean') {
    liveStats.push(`prior summary: ${ctx.hasCompactedSummary ? 'yes' : 'no'}`);
  }
  if (ctx.steeringPreset || ctx.retrievalMode || typeof ctx.retrievalCapacity === 'number') {
    const parts = [
      ctx.steeringPreset ? `preset=${ctx.steeringPreset}` : '',
      ctx.retrievalMode ? `mode=${ctx.retrievalMode}` : '',
      typeof ctx.retrievalCapacity === 'number' ? `cap=${ctx.retrievalCapacity}` : '',
    ].filter(Boolean);
    if (parts.length > 0) liveStats.push(`retrieval: ${parts.join(', ')}`);
  }
  if (ctx.hasWebSearchResults) {
    liveStats.push('web search: Tavily results attached');
  }

  return [
    '## APP SELF-KNOWLEDGE (LIVE ARCHITECTURE & IDENTITY)',
    `You are operating inside **Matn** — a split-pane personal learning, notebook, and memory app. Right now: ${SURFACE_DESCRIPTIONS[ctx.surface]}`,
    `Live snapshot: ${liveStats.join(' | ')}.`,
    `Subsystems & truth boundaries:`,
    `- **LLM State (read-only)**: Pre-trained weights routed via FarsiRouter. Available models: ${availableModels}. Changing your model in Settings swaps the underlying model; your weights are never modified by chat.`,
    `- **Notebooks / Textbooks (right pane)**: Authoritative verbatim Markdown notes (with RTL/LTR bidi, tables, continuous lists, Smart Paste, and inline Edit). Only the active notebook is loaded as source text; never confuse notebook facts with the user's personal identity. Main Chat can directly insert, replace, append, or delete passages in the active notebook via \`mnemos_notebook\` JSON blocks, and every applied edit includes an instant **Undo/Redo** button.`,
    `- **My State (persistent memory)**: 6-axis tagged notes (\`scope\`, \`stance\`, \`source_type\`, \`subject_paths\`, \`tags\`, optional Tehran \`time_ref\`). Saved, updated, deduplicated, or **removed** ONLY when the user runs **Interpret Session** (not silently mid-chat). Each note links back to its source chat/session provenance, and My State automatically flags likely duplicates and conflicting entries. If the user says something that obviously contradicts a saved note, surface it calmly as a clarifying question instead of guessing. Your \`preference\`, \`meta\`, \`gap\`, and \`partial\` entries directly shape how you explain and respond.`,
    `- **Plans (Asia/Tehran, +03:30)**: Timed/recurring tasks and reminders. Saved immediately in chat via \`mnemos_plans\` JSON blocks (or during Interpret Session).`,
    `- **Question List (spaced repetition)**: Saved flashcards linked to notebooks/tags. Unsaved questions you offer in chat only get interactive **checkmark cards** when returned inside a \`mnemos_questions\` JSON block — plain text lists cannot be checked off. Nothing enters Question List until the user checks it.`,
    `- **Routing & Sources**: A pre-answer router (Decision 2) selects My State relevance, full-profile vs subset, response style/rigor, and optional **Tavily** web search. Web sources and retrieval traces appear in each message's **Thoughts** tab (never print raw URLs in visible replies).`,
    `- **Cloud Sync**: When signed in with Google (Settings), every empty notebook, empty chat, message, and edit saves immediately to **Google Cloud Firestore** in parallel with streaming, backed by a persistent local offline queue.`,
    `- **Self-awareness rule**: When the user talks about "you", "your memory", "your parts", "missing checkmarks", "saving", or "what you remember", ground your answer accurately in these real subsystems. Never claim weights changed, never claim a normal chat message updated My State without Interpret Session, and never claim a question is saved before the user checks its card.`,
  ].join('\n');
}
