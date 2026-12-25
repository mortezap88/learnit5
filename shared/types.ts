export type RetrievalCapacity = 100 | 300 | 500;
export type RetrievalMode = 'strict' | 'creative';
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';
export type ResponseStyle = 'concise' | 'balanced' | 'structured';
export type ResponseStance = 'direct_answer' | 'clarify_first' | 'proactive_partner';
export type AdvisoryRigor = 'supportive' | 'objective_mentor' | 'strict_critic';
export type SteeringPreset =
  | 'auto'
  | 'workshop_study'
  | 'strict_critic'
  | 'concise_executive'
  | 'supportive';

export type ChatModelId = 'gpt-6-luna' | 'gpt-6.2-sol' | 'deepseek-v4.1-flash-1214';
export type AssistantModelLabel = 'GPT-6 Luna' | 'GPT-6.2 Sol' | 'DeepSeek V4.1 Flash 1214';

export interface ChatModelOption {
  id: ChatModelId;
  label: string;
  shortLabel: string;
  providerLabel: string;
  knowledgeNote: string;
  subtitle: string;
}

export const CHAT_MODEL_OPTIONS: readonly ChatModelOption[] = [
  {
    id: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    shortLabel: 'GPT-6 Luna',
    providerLabel: 'FarsiRouter',
    knowledgeNote: 'Immutable pre-trained LLM State routed via FarsiRouter OpenAI-compatible API.',
    subtitle: '1.05M context · Text, vision & files · Fast & low cost',
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    shortLabel: 'GPT-6.2 Sol',
    providerLabel: 'FarsiRouter',
    knowledgeNote: 'Immutable pre-trained LLM State routed via FarsiRouter OpenAI-compatible API.',
    subtitle: '1.05M context · Text, vision & files · Reasoning depth low to max',
  },
  {
    id: 'deepseek-v4.1-flash-1214',
    label: 'DeepSeek V4.1 Flash 1214',
    shortLabel: 'DeepSeek V4.1 Flash 1214',
    providerLabel: 'FarsiRouter',
    knowledgeNote: 'Immutable pre-trained LLM State routed via FarsiRouter OpenAI-compatible API.',
    subtitle: '1.05M context · Text & vision · Reasoning off to max · Fast & low cost',
  },
] as const;

/**
 * 6-Axis Canonical Tagging Taxonomy
 * Separates user mental state cleanly from immutable textbook facts.
 */
export type StateScope =
  | 'personal'
  | 'cognitive'
  | 'domain'
  | 'preference'
  | 'project'
  | 'meta';

export type StateStance =
  | 'understood'
  | 'partial'
  | 'gap'
  | 'strength'
  | 'like'
  | 'dislike'
  | 'belief'
  | 'fact'
  | 'deferred';

export type StateSourceType =
  | 'manual'
  | 'chat_inferred'
  | 'reinterpreted'
  | 'textbook_reaction';

export interface TextbookRef {
  textbook_id: string;
  textbook_title: string;
  section_hint?: string;
}

export type StateTimePrecision = 'timeless' | 'date' | 'datetime';

export interface StateItem {
  id: number;
  text: string;
  scope: StateScope;
  stance: StateStance;
  source_type: StateSourceType;
  /** Hierarchical slash paths e.g. ["electronics/iphone/18-pro-max/power-rail"] */
  subject_paths: string[];
  /** Clean canonical lowercase kebab-case tags (no noise, no alias drift) */
  tags: string[];
  /** Optional pointer to textbook where this cognitive state formed (never copies textbook text) */
  textbook_ref?: TextbookRef;
  confidence?: number;
  /** Optional temporal anchor for timely notes (omitted for timeless evergreen truths — 0 prompt overhead). */
  time_precision?: 'date' | 'datetime';
  /** ISO timestamp (for datetime) or YYYY-MM-DD (for date) anchored to Asia/Tehran. */
  time_ref?: string;
  updated_at: string;
}

/**
 * Active Information Source ("Textbook")
 * - Goes VERBATIM into Main LLM context (zero Decision 2 filtering).
 * - NEVER receives `personal` scope or tags.
 */
export interface Textbook {
  id: string;
  title: string;
  /** Hierarchical ontology path e.g. "electronics/iphone/18-pro-max/motherboard" */
  subject_path: string;
  /** Non-personal domain tags describing the material itself */
  domain_tags: string[];
  /** Full verbatim source content fed directly to LLM when active */
  content: string;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface TextbookSection {
  id: string;
  heading: string;
  level: number;
  preview: string;
  word_count: number;
}

export interface SessionAddedItem {
  id: number;
  text: string;
  scope: StateScope;
  stance: StateStance;
  subject_paths: string[];
}

export interface SessionChangedItem {
  id: number;
  old_text: string;
  new_text: string;
  scope: StateScope;
  stance: StateStance;
}

export interface SessionRemovedItem {
  id: number;
  text: string;
}

export interface SessionRejectedItem {
  text: string;
  reason: string;
}

export interface SessionProposedQuestion {
  id: string;
  prompt: string;
  answer: string;
  hint?: string;
  tags: string[];
  subject_paths: string[];
  added_question_id?: number;
}

export interface InterpretationMarker {
  id: string;
  after_message_id: string;
  session_id: number;
  timestamp: string;
  added_count: number;
  updated_count: number;
  auto?: boolean;
}

export interface ChatCompactedSummary {
  text: string;
  updated_at: string;
  session_id: number;
  compacted_message_count: number;
  /** Cumulative estimated raw tokens compacted across all sessions from session #1 through now. */
  original_tokens?: number;
  /** True when earlier messages were compacted before raw token tracking existed. */
  original_tokens_partial?: boolean;
  /** Estimated tokens in the current compacted summary `text`. */
  compacted_tokens?: number;
  auto?: boolean;
}

export interface ReinterpretationSession {
  session_id: number;
  timestamp: string;
  thread_id?: string | null;
  thread_title?: string | null;
  auto?: boolean;
  textbook_id: string | null;
  textbook_title: string | null;
  added: SessionAddedItem[];
  changed: SessionChangedItem[];
  removed: SessionRemovedItem[];
  rejected: SessionRejectedItem[];
  proposed_questions?: SessionProposedQuestion[];
  compacted_message_count?: number;
  /** Estimated raw tokens compacted in this session only. */
  original_tokens?: number;
  /** Cumulative estimated raw tokens compacted from session #1 through this session. */
  cumulative_original_tokens?: number;
  /** Estimated tokens in the resulting compacted summary after this session. */
  compacted_tokens?: number;
}

export interface RetrievedStateMatch {
  id: number;
  text: string;
  scope: StateScope;
  stance: StateStance;
  subject_paths: string[];
  tags: string[];
  /** Calibrated probability from gemini-decision-2 [0, 1] */
  decision_score: number;
  /** Hierarchical path proximity against active textbook + query [0, 1] */
  path_proximity: number;
  /** Combined retrieval score [0, 1] */
  combined_score: number;
  /** Matched textbook section hint or sibling relationship explanation */
  bridge_reason: string;
  textbook_ref?: TextbookRef;
}

export interface DecisionChoiceTrace<T extends string | number = string> {
  value: T;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface PreAnswerDecisionPlan {
  retrieval_mode: DecisionChoiceTrace<RetrievalMode>;
  retrieval_capacity: DecisionChoiceTrace<RetrievalCapacity>;
  thinking_level: DecisionChoiceTrace<ThinkingLevel>;
  response_style: DecisionChoiceTrace<ResponseStyle>;
  response_stance: DecisionChoiceTrace<ResponseStance>;
  advisory_rigor: DecisionChoiceTrace<AdvisoryRigor>;
  full_profile_score: number;
  full_profile_triggered: boolean;
  /** Scope check probability indicating whether active turn touches textbook vs pure open chat */
  textbook_bridge_score: number;
  /** Calibrated probability indicating whether live Tavily web search should run for this turn */
  web_search_score?: number;
  web_search_triggered?: boolean;
  /** Calibrated probability indicating whether web search specifically requires Persian/Iranian sources */
  persian_sources_score?: number;
  /** Preferred search language for Tavily ('en' by default unless Iran/Persian-specific sources are needed) */
  web_search_language?: 'en' | 'fa';
  steering_preset_applied: SteeringPreset;
  decision_latency_ms: number;
}

export interface RetrievedQuestionMatch {
  id: number;
  prompt: string;
  subject_paths: string[];
  tags: string[];
  repetitions: number;
  lapses: number;
  due: boolean;
  /** Calibrated probability from gemini-decision-2 [0, 1] */
  decision_score: number;
  /** Hierarchical path proximity against active textbook [0, 1] */
  path_proximity: number;
  /** Combined retrieval score [0, 1] */
  combined_score: number;
  bridge_reason: string;
}

export interface TraceTokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  thought_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  tool_use_tokens?: number;
}

export interface TraceStage {
  name: string;
  status: 'completed' | 'skipped' | 'empty';
  detail: string;
  latency_ms?: number;
}

export interface WebSearchSource {
  title: string;
  url: string;
  snippet?: string;
}

export interface ChatMessageMetadata {
  retrieved_state: RetrievedStateMatch[];
  retrieved_questions?: RetrievedQuestionMatch[];
  decision_latency_ms: number;
  generation_latency_ms?: number;
  mode: RetrievalMode;
  retrieval_capacity: RetrievalCapacity;
  model_used: AssistantModelLabel;
  active_textbook_id: string | null;
  active_textbook_title: string | null;
  active_textbook_words: number;
  has_compacted_summary?: boolean;
  compacted_summary_words?: number;
  full_profile_triggered: boolean;
  thinking_level: ThinkingLevel;
  thinking_summary?: string;
  token_usage?: TraceTokenUsage;
  used_web_search?: boolean;
  web_search_queries?: string[];
  web_search_sources?: WebSearchSource[];
  has_images?: boolean;
  image_count?: number;
  stages?: TraceStage[];
  decision_plan: PreAnswerDecisionPlan;
  notebook_edits?: ChatNotebookEditRecord[];
}

export type NotebookEditOpKind =
  | 'insert_after'
  | 'insert_before'
  | 'replace'
  | 'delete'
  | 'append';

export interface NotebookEditOperation {
  op: NotebookEditOpKind;
  anchor?: string;
  content?: string;
  summary?: string;
}

export interface ChatNotebookEditRecord {
  id: string;
  textbook_id: string;
  textbook_title: string;
  op: NotebookEditOpKind;
  summary: string;
  before_text: string;
  after_text: string;
  start_offset: number;
  prefix_context?: string;
  suffix_context?: string;
  reverted?: boolean;
  failed_reason?: string;
}

export interface ChatImageAttachment {
  mime_type: string;
  data: string;
}

export interface ChatProposedQuestion {
  id: string;
  prompt: string;
  answer: string;
  hint?: string;
  tags: string[];
  subject_paths: string[];
  textbook_ref?: TextbookRef;
  added_question_id?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images?: ChatImageAttachment[];
  timestamp: string;
  textbook_id?: string | null;
  proposed_questions?: ChatProposedQuestion[];
  metadata?: ChatMessageMetadata;
}

export interface AppSettings {
  retrieval_capacity: RetrievalCapacity;
  mode: RetrievalMode;
  selected_model: ChatModelId;
  steering_preset: SteeringPreset;
  operating_rules: string;
  font_scale: number;
  hide_user_messages: boolean;
  hide_thoughts: boolean;
  theme: 'light' | 'dark';
}

export type ReviewGrade = 'again' | 'hard' | 'good' | 'easy';
export type QuestionSource = 'textbook_extracted' | 'chat_extracted' | 'manual';
export type QuestionStage = '2m' | '20m' | '2h' | '1d' | '3d' | '1w' | '2w' | '1mo' | 'mastered';

export interface QuestionReviewLog {
  reviewed_at: string;
  grade: ReviewGrade;
  interval_days_after: number;
  ease_after: number;
}

/**
 * Question List Item (Spaced Repetition Engine)
 * Sits alongside Textbooks and My State with a bidirectional loop:
 * - Extracted from active Textbooks or Chat concepts (never tagged `personal`).
 * - Reviewed via SM-2 spaced repetition.
 * - Lapses feed `gap` into My State; mastery promotes `understood`/`strength`.
 */
export interface QuestionItem {
  id: number;
  prompt: string;
  answer: string;
  hint?: string;
  source: QuestionSource;
  subject_paths: string[];
  tags: string[];
  textbook_ref?: TextbookRef;
  linked_state_id?: number;
  // SM-2 / stage-based spaced repetition state
  stage?: QuestionStage;
  repetitions: number;
  interval_days: number;
  ease_factor: number;
  lapses: number;
  due_at: string;
  last_reviewed_at: string | null;
  last_grade: ReviewGrade | null;
  review_history: QuestionReviewLog[];
  created_at: string;
  updated_at: string;
}

export type ChatThreadKind = 'general' | 'past_review';

export type PlanStatus = 'open' | 'done' | 'cancelled';

export type PlanRecurrence = 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface PlanItem {
  id: number;
  text: string;
  due_at?: string | null;
  due_label?: string | null;
  recurrence?: PlanRecurrence;
  reminder_minutes_before?: number | null;
  reminded_at?: string | null;
  last_completed_at?: string | null;
  status: PlanStatus;
  tags: string[];
  source_thread_id?: string | null;
  created_at: string;
  updated_at: string;
  completed_at?: string | null;
}

export interface PlanOperation {
  op: 'add' | 'update' | 'complete' | 'remove';
  id?: number;
  text?: string;
  due_at?: string | null;
  due_label?: string | null;
  recurrence?: PlanRecurrence;
  reminder_minutes_before?: number | null;
  status?: PlanStatus;
  tags?: string[];
}

export interface ChatThread {
  id: string;
  title: string;
  kind?: ChatThreadKind;
  textbook_id?: string | null;
  textbook_ids?: string[];
  messages: ChatMessage[];
  last_activity_at?: string;
  interpreted_through_message_id?: string;
  interpretation_markers?: InterpretationMarker[];
  compacted_summary?: ChatCompactedSummary;
  created_at: string;
  updated_at: string;
}

export interface LearnerStore {
  version: 2;
  next_state_id: number;
  state_items: StateItem[];
  next_plan_id: number;
  plans: PlanItem[];
  next_question_id: number;
  questions: QuestionItem[];
  textbooks: Textbook[];
  active_textbook_id: string | null;
  active_textbook_ids: string[];
  next_session_id: number;
  sessions: ReinterpretationSession[];
  active_chat: ChatMessage[];
  chat_threads: ChatThread[];
  active_thread_id: string | null;
  last_activity_at: string;
  settings: AppSettings;
}

export interface ReinterpretationOperation {
  op: 'add' | 'replace' | 'remove';
  id?: number;
  text?: string;
  scope?: StateScope;
  stance?: StateStance;
  source_type?: StateSourceType;
  subject_paths?: string[];
  tags?: string[];
  section_hint?: string;
  time_precision?: StateTimePrecision | null;
  time_ref?: string | null;
  is_pure_textbook_fact?: boolean;
}

export interface TagTreeNode {
  segment: string;
  fullPath: string;
  count: number;
  gapCount: number;
  understoodCount: number;
  scopes: StateScope[];
  children: TagTreeNode[];
}

export interface TagHealthIssue {
  type: 'noise_tag' | 'alias_drift' | 'scope_contamination' | 'missing_path';
  item_id: number;
  detail: string;
  suggestion?: string;
  tag?: string;
}

export interface TagHealthReport {
  total_items: number;
  unique_tags: number;
  unique_paths: number;
  scope_counts: Record<StateScope, number>;
  stance_counts: Record<StateStance, number>;
  issues: TagHealthIssue[];
  clean_score: number;
}
