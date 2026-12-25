import { GoogleGenAI } from '@google/genai';
import {
  callFarsiRouterChat,
  callFarsiRouterChatStream,
  callFarsiRouterText,
  parseJsonFromModelText,
} from './farsirouter.ts';
import {
  formatTavilyContext,
  resolveTavilySearchQuery,
  searchTavily,
} from './tavily.ts';
import { buildAppSelfKnowledge } from '../shared/appSelfKnowledge.ts';
import {
  buildDecisionInput,
  buildPreAnswerQuestions,
  buildReinterpretationPrompt,
  buildSemanticQuestionSearchBatches,
  buildSemanticQuestionSearchInput,
  buildSemanticSearchInput,
  buildSemanticStateSearchBatches,
  buildStateDecisionQuestionBatches,
  buildTriStateSystemInstruction,
  detectReplyLanguage,
  formatCompactedSummaryMarkdown,
  getModelDisplayLabel,
  normalizeChatModelId,
  rankAndFilterStateItems,
  rankSemanticQuestionMatches,
  rankSemanticStateMatches,
  resolvePreAnswerDecisionPlan,
  sanitizePlanOperationsList,
  selectActiveTextbookQuestions,
  toCarriedQuestionMatches,
  validateReinterpretationOperations,
  type RawDecisionChoiceAnswer,
  type RawDecisionNoulAnswer,
  type SemanticStateMatch,
} from '../shared/learnerLogic.ts';
import { isQuestionDue } from '../shared/spacedRepetition.ts';
import { buildExistingTagVocabulary } from '../shared/tagging.ts';
import {
  buildTehranTimePromptBlock,
  formatStateTimeTag,
  formatTehranDateTime,
  isPlanOverdue,
  normalizePlanDueAt,
} from '../shared/time.ts';
import type {
  AssistantModelLabel,
  ChatMessage,
  ChatModelId,
  ChatThreadKind,
  PlanItem,
  PlanOperation,
  PreAnswerDecisionPlan,
  QuestionItem,
  RetrievedQuestionMatch,
  RetrievedStateMatch,
  SessionProposedQuestion,
  StateItem,
  SteeringPreset,
  Textbook,
  ThinkingLevel,
  TraceStage,
  TraceTokenUsage,
  WebSearchSource,
} from '../shared/types.ts';
import { countWords } from '../shared/tagging.ts';

function requireApiKey(): string {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
  }
  return key;
}

let _ai: GoogleGenAI | null = null;
let _decisionsAi: GoogleGenAI | null = null;

/** Primary Interactions API client (Gemini Helium / Flash-Lite). */
export function getAiClient(): GoogleGenAI {
  if (!_ai) {
    _ai = new GoogleGenAI({
      apiKey: requireApiKey(),
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return _ai;
}

/** Decisions API client — mandatory apiVersion: "v1beta" for gemini-decision-2. */
export function getDecisionsAiClient(): GoogleGenAI {
  if (!_decisionsAi) {
    _decisionsAi = new GoogleGenAI({
      apiKey: requireApiKey(),
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return _decisionsAi;
}

function extractThoughtSummary(steps: unknown): string {
  if (!Array.isArray(steps)) return '';
  const parts: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const typed = step as { type?: string; summary?: unknown };
    if (typed.type === 'thought' && Array.isArray(typed.summary)) {
      const chunk = typed.summary
        .filter(
          (c): c is { type: string; text: string } =>
            Boolean(
              c &&
                typeof c === 'object' &&
                (c as { type?: string }).type === 'text' &&
                typeof (c as { text?: unknown }).text === 'string',
            ),
        )
        .map((c) => c.text)
        .join('');
      if (chunk.trim()) parts.push(chunk.trim());
    }
  }
  return parts.join('\n\n').slice(0, 6000);
}

function extractTokenUsage(usage: unknown): TraceTokenUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const out: TraceTokenUsage = {};
  if (typeof u.total_input_tokens === 'number') out.input_tokens = u.total_input_tokens;
  if (typeof u.total_output_tokens === 'number') out.output_tokens = u.total_output_tokens;
  if (typeof u.total_thought_tokens === 'number') out.thought_tokens = u.total_thought_tokens;
  if (typeof u.total_tokens === 'number') out.total_tokens = u.total_tokens;
  if (typeof u.total_cached_tokens === 'number') out.cached_tokens = u.total_cached_tokens;
  if (typeof u.total_tool_use_tokens === 'number') out.tool_use_tokens = u.total_tool_use_tokens;
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractWebSearchTrace(steps: unknown, usage: unknown): {
  usedWebSearch: boolean;
  queries: string[];
} {
  const queries: string[] = [];
  let usedWebSearch = false;
  if (Array.isArray(steps)) {
    for (const step of steps) {
      if (!step || typeof step !== 'object') continue;
      const typed = step as { type?: string; arguments?: { queries?: unknown } };
      if (typed.type === 'google_search_call' || typed.type === 'google_search_result') {
        usedWebSearch = true;
        if (Array.isArray(typed.arguments?.queries)) {
          for (const q of typed.arguments.queries) {
            if (typeof q === 'string' && q.trim()) queries.push(q.trim());
          }
        }
      }
    }
  }
  if (usage && typeof usage === 'object') {
    const grounding = (usage as { grounding_tool_count?: unknown }).grounding_tool_count;
    if (Array.isArray(grounding)) {
      for (const entry of grounding) {
        if (
          entry &&
          typeof entry === 'object' &&
          (entry as { type?: string }).type === 'google_search' &&
          typeof (entry as { count?: number }).count === 'number' &&
          (entry as { count: number }).count > 0
        ) {
          usedWebSearch = true;
        }
      }
    }
  }
  return { usedWebSearch, queries: Array.from(new Set(queries)) };
}

function buildTraceStages(params: {
  imageCount: number;
  decisionLatencyMs: number;
  generationLatencyMs: number;
  plan: PreAnswerDecisionPlan;
  totalStateCount: number;
  retrievedStateCount: number;
  totalQuestionCount: number;
  retrievedQuestionCount: number;
  activeTextbook: Textbook | null;
  compactedSummary?: string | null;
  usedWebSearch: boolean;
  webSearchQueries: string[];
  webSearchDetail?: string;
  webSearchLatencyMs?: number;
  modelLabel: AssistantModelLabel;
  thinkingLevel: ThinkingLevel;
  tokenUsage?: TraceTokenUsage;
}): TraceStage[] {
  const tbWords = params.activeTextbook ? countWords(params.activeTextbook.content) : 0;
  const summaryWords = params.compactedSummary?.trim() ? countWords(params.compactedSummary) : 0;
  return [
    {
      name: 'Input Check',
      status: 'completed',
      detail:
        params.imageCount > 0
          ? `Text + ${params.imageCount} attached image${params.imageCount === 1 ? '' : 's'}`
          : 'Text message (no images attached)',
    },
    {
      name: 'Decision 2 Routing',
      status: 'completed',
      latency_ms: params.decisionLatencyMs,
      detail: `mode=${params.plan.retrieval_mode.value}, cap=${params.plan.retrieval_capacity.value}, thinking=${params.thinkingLevel}, stance=${params.plan.response_stance.value}, style=${params.plan.response_style.value}, rigor=${params.plan.advisory_rigor.value}`,
    },
    {
      name: 'My State Retrieval',
      status: params.retrievedStateCount > 0 ? 'completed' : 'empty',
      detail: `${params.retrievedStateCount} matched out of ${params.totalStateCount}${params.plan.full_profile_triggered ? ' (full profile triggered)' : ''}`,
    },
    {
      name: 'Active Textbook Questions',
      status: !params.activeTextbook
        ? 'skipped'
        : params.retrievedQuestionCount > 0
          ? 'completed'
          : 'empty',
      detail: !params.activeTextbook
        ? '0 carried (no active textbook · Decision 2 bypassed)'
        : params.retrievedQuestionCount === 0
          ? `0 saved for this textbook (${params.totalQuestionCount} in other textbooks · Decision 2 bypassed)`
          : `All ${params.retrievedQuestionCount} carried verbatim with answers (Decision 2 bypassed · ${params.totalQuestionCount} total in bank)`,
    },
    {
      name: 'Active Textbook Feed',
      status: params.activeTextbook ? 'completed' : 'skipped',
      detail: params.activeTextbook
        ? `Fed verbatim: ${tbWords} words (${params.activeTextbook.title})`
        : 'No textbook selected for this chat',
    },
    ...(summaryWords > 0
      ? [
          {
            name: 'Prior Chat Summary',
            status: 'completed' as const,
            detail: `Fed verbatim: ${summaryWords} words (this chat's compacted past)`,
          },
        ]
      : []),
    {
      name: 'Web Search',
      status: params.usedWebSearch ? 'completed' : 'skipped',
      ...(typeof params.webSearchLatencyMs === 'number'
        ? { latency_ms: params.webSearchLatencyMs }
        : {}),
      detail:
        params.webSearchDetail ??
        (params.usedWebSearch
          ? `Used via Tavily (${params.webSearchQueries.join(', ')})`
          : `Skipped (Decision 2 score ${(params.plan.web_search_score ?? 0).toFixed(2)})`),
    },
    {
      name: 'Model Generation',
      status: 'completed',
      latency_ms: params.generationLatencyMs,
      detail: `${params.modelLabel} · thinking=${params.thinkingLevel}${
        typeof params.tokenUsage?.thought_tokens === 'number'
          ? ` · ${params.tokenUsage.thought_tokens} thought tok`
          : ''
      }${
        typeof params.tokenUsage?.total_tokens === 'number'
          ? ` · ${params.tokenUsage.total_tokens} total tok`
          : ''
      }`,
    },
  ];
}

async function translateQueryToEnglish(
  rawQuery: string,
  selectedModel: ChatModelId,
): Promise<string | null> {
  try {
    const modelId = normalizeChatModelId(selectedModel);
    const fr = await callFarsiRouterText({
      model: modelId,
      systemInstruction:
        'Return ONLY the concise English web search query on a single line. No quotes, no markdown, no extra text.',
      userPrompt: `Convert this Persian question into a concise, natural English web search query (3–14 words, no quotes, no explanation, preserve exact names/model numbers/years):\n\n${rawQuery}`,
    });
    const text = fr.text.replace(/^["'`]+|["'`]+$/g, '').trim();
    return text || null;
  } catch {
    return null;
  }
}

async function runWebSearchIfNeeded(params: {
  plan: PreAnswerDecisionPlan;
  activeChat: ChatMessage[];
  activeTextbook: Textbook | null;
  selectedModel: ChatModelId;
}): Promise<{
  usedWebSearch: boolean;
  webSearchQueries: string[];
  webSearchSources: WebSearchSource[];
  webSearchContext: string;
  webSearchDetail?: string;
  webSearchLatencyMs?: number;
}> {
  if (!params.plan.web_search_triggered) {
    return {
      usedWebSearch: false,
      webSearchQueries: [],
      webSearchSources: [],
      webSearchContext: '',
    };
  }

  const resolved = await resolveTavilySearchQuery({
    activeChat: params.activeChat,
    activeTextbook: params.activeTextbook,
    preferredLanguage: params.plan.web_search_language ?? 'en',
    translateToEnglish: (q) => translateQueryToEnglish(q, params.selectedModel),
  });

  if (!resolved.query) {
    return {
      usedWebSearch: false,
      webSearchQueries: [],
      webSearchSources: [],
      webSearchContext: '',
    };
  }

  const outcome = await searchTavily(resolved.query);
  if (outcome.ok) {
    const langTag = resolved.language === 'fa' ? 'FA' : 'EN';
    const translatedNote = resolved.translatedFromPersian ? ' · translated to EN' : '';
    return {
      usedWebSearch: true,
      webSearchQueries: [outcome.data.query],
      webSearchSources: outcome.data.results.map((r) => ({
        title: r.title?.trim() || r.url,
        url: r.url,
        ...(r.content?.trim() ? { snippet: r.content.replace(/\s+/g, ' ').trim().slice(0, 260) } : {}),
      })),
      webSearchContext: formatTavilyContext(outcome.data),
      webSearchLatencyMs: outcome.data.latencyMs,
      webSearchDetail: `Used via Tavily [${langTag}${translatedNote}] (${outcome.data.results.length} results: ${outcome.data.query})`,
    };
  }

  return {
    usedWebSearch: false,
    webSearchQueries: [],
    webSearchSources: [],
    webSearchContext: '',
    webSearchDetail: `Skipped (${outcome.reason})`,
  };
}

/**
 * Runs Decision 2 (`gemini-decision-2`) ONLY for turn planning (thinking, style, stance, rigor,
 * web search) and My State retrieval. Active-textbook questions are ALWAYS carried verbatim
 * without Decision 2 filtering or caps.
 */
export async function runDecisionPipeline(params: {
  stateItems: StateItem[];
  questions: QuestionItem[];
  activeChat: ChatMessage[];
  activeTextbook: Textbook | null;
  steeringPreset: SteeringPreset;
  compactedSummary?: string | null;
}): Promise<{
  retrievedState: RetrievedStateMatch[];
  activeQuestions: QuestionItem[];
  retrievedQuestions: RetrievedQuestionMatch[];
  plan: PreAnswerDecisionPlan;
  latencyMs: number;
}> {
  const { stateItems, questions, activeChat, activeTextbook, compactedSummary } = params;
  const decisionsAi = getDecisionsAiClient();
  const preferenceItems = stateItems.filter((i) => i.scope === 'preference' || i.scope === 'meta');
  const input = buildDecisionInput(activeChat, activeTextbook, preferenceItems, compactedSummary);
  const start = Date.now();

  const planQuestions = buildPreAnswerQuestions(Boolean(activeTextbook), 'auto');
  const stateBatches = buildStateDecisionQuestionBatches(stateItems, activeTextbook);

  // Run plan evaluation + My State batches ONLY (never send questions through Decision 2)
  const [planResult, ...stateBatchResults] = await Promise.all([
    decisionsAi.decisions.create({
      model: 'gemini-decision-2',
      input,
      questions: planQuestions,
    }),
    ...stateBatches.map((q) =>
      decisionsAi.decisions.create({
        model: 'gemini-decision-2',
        input,
        questions: q,
      }),
    ),
  ]);

  const latencyMs = Date.now() - start;

  const planAnswers = (planResult.answers ?? {}) as Record<
    string,
    RawDecisionChoiceAnswer | RawDecisionNoulAnswer | undefined
  >;
  const plan = resolvePreAnswerDecisionPlan(planAnswers, 'auto', latencyMs);

  const mergedStateAnswers: Record<string, RawDecisionNoulAnswer | undefined> = {};
  for (const res of stateBatchResults) {
    const answers = (res.answers ?? {}) as Record<string, RawDecisionNoulAnswer | undefined>;
    Object.assign(mergedStateAnswers, answers);
  }

  const retrievedState = rankAndFilterStateItems(
    stateItems,
    mergedStateAnswers,
    plan.retrieval_mode.value,
    plan.retrieval_capacity.value,
    activeTextbook,
    plan.full_profile_triggered,
  );

  // Deterministically carry ALL questions (no cap) for the active textbook
  const now = new Date();
  const activeQuestions = selectActiveTextbookQuestions(questions, activeTextbook);
  const retrievedQuestions = toCarriedQuestionMatches(activeQuestions, activeTextbook, now);

  return { retrievedState, activeQuestions, retrievedQuestions, plan, latencyMs };
}

/**
 * Pure Decision 2 (`gemini-decision-2`) semantic search over My State statements.
 * Evaluates every note directly or indirectly against the query with zero generated tokens.
 */
export async function semanticSearchStateItems(params: {
  query: string;
  stateItems: StateItem[];
}): Promise<{ matches: SemanticStateMatch[]; latencyMs: number }> {
  const query = params.query.trim().slice(0, 600);
  if (!query || params.stateItems.length === 0) {
    return { matches: [], latencyMs: 0 };
  }

  const decisionsAi = getDecisionsAiClient();
  const input = buildSemanticSearchInput(query);
  const batches = buildSemanticStateSearchBatches(params.stateItems);
  const start = Date.now();

  const batchResults = await Promise.all(
    batches.map((questions) =>
      decisionsAi.decisions.create({
        model: 'gemini-decision-2',
        input,
        questions,
      }),
    ),
  );

  const latencyMs = Date.now() - start;
  const mergedAnswers: Record<string, RawDecisionNoulAnswer | undefined> = {};
  for (const res of batchResults) {
    if (!res.answers) {
      throw new Error('Decision model returned no answers for semantic search.');
    }
    Object.assign(
      mergedAnswers,
      res.answers as Record<string, RawDecisionNoulAnswer | undefined>,
    );
  }

  const matches = rankSemanticStateMatches(params.stateItems, mergedAnswers);
  return { matches, latencyMs };
}

/**
 * Pure Decision 2 (`gemini-decision-2`) semantic search over saved Question List cards.
 * Evaluates every card's prompt, answer, and hint against the query with zero generated tokens.
 */
export async function semanticSearchQuestions(params: {
  query: string;
  questions: QuestionItem[];
}): Promise<{ matches: SemanticStateMatch[]; latencyMs: number }> {
  const query = params.query.trim().slice(0, 600);
  if (!query || params.questions.length === 0) {
    return { matches: [], latencyMs: 0 };
  }

  const decisionsAi = getDecisionsAiClient();
  const input = buildSemanticQuestionSearchInput(query);
  const batches = buildSemanticQuestionSearchBatches(params.questions);
  const start = Date.now();

  const batchResults = await Promise.all(
    batches.map((questions) =>
      decisionsAi.decisions.create({
        model: 'gemini-decision-2',
        input,
        questions,
      }),
    ),
  );

  const latencyMs = Date.now() - start;
  const mergedAnswers: Record<string, RawDecisionNoulAnswer | undefined> = {};
  for (const res of batchResults) {
    if (!res.answers) {
      throw new Error('Decision model returned no answers for question semantic search.');
    }
    Object.assign(
      mergedAnswers,
      res.answers as Record<string, RawDecisionNoulAnswer | undefined>,
    );
  }

  const matches = rankSemanticQuestionMatches(params.questions, mergedAnswers);
  return { matches, latencyMs };
}

export function buildPastReviewDecisionPlan(): PreAnswerDecisionPlan {
  return {
    retrieval_mode: { value: 'creative', confidence: 1, probabilities: { creative: 1 } },
    retrieval_capacity: { value: 500, confidence: 1, probabilities: { '500': 1 } },
    thinking_level: { value: 'medium', confidence: 1, probabilities: { medium: 1 } },
    response_stance: { value: 'clarify_first', confidence: 1, probabilities: { clarify_first: 1 } },
    response_style: { value: 'concise', confidence: 1, probabilities: { concise: 1 } },
    advisory_rigor: { value: 'objective_mentor', confidence: 1, probabilities: { objective_mentor: 1 } },
    full_profile_score: 1,
    full_profile_triggered: true,
    textbook_bridge_score: 0,
    web_search_triggered: false,
    web_search_score: 0,
    web_search_language: 'en',
    steering_preset_applied: 'auto',
    decision_latency_ms: 0,
  };
}

function buildPastReviewStateMatches(stateItems: StateItem[]): RetrievedStateMatch[] {
  return stateItems.slice(0, 500).map((item) => ({
    id: item.id,
    text: item.text,
    scope: item.scope,
    stance: item.stance,
    subject_paths: item.subject_paths,
    tags: item.tags,
    decision_score: 1,
    path_proximity: 1,
    combined_score: 1,
    bridge_reason: 'past_review',
    ...(item.textbook_ref ? { textbook_ref: item.textbook_ref } : {}),
  }));
}

/** Generates a sharp, backward-looking opening turn for a dedicated Past Notes Review chat. */
export async function generatePastReviewOpener(params: {
  stateItems: StateItem[];
  plans: PlanItem[];
  selectedModel: ChatModelId;
}): Promise<{ replyText: string; modelUsed: AssistantModelLabel }> {
  const modelId = normalizeChatModelId(params.selectedModel);
  const modelLabel = getModelDisplayLabel(modelId);
  const now = new Date();
  const tehranTimeBlock = buildTehranTimePromptBlock(now);

  const notesBlock =
    params.stateItems.length > 0
      ? params.stateItems
          .slice(0, 500)
          .map(
            (i) =>
              `#${i.id} [${i.scope}/${i.stance}${i.tags.length ? ` | tags: ${i.tags.join(', ')}` : ''}]: ${i.text}`,
          )
          .join('\n')
      : '(no notes in My State yet)';

  const openPlans = params.plans.filter((p) => p.status === 'open');
  const plansBlock =
    openPlans.length > 0
      ? openPlans
          .slice(0, 80)
          .map((p) => {
            const overdue = isPlanOverdue(p.due_at, p.status, now);
            const dueParts = [
              p.due_at ? formatTehranDateTime(p.due_at) : '',
              p.due_label ?? '',
            ].filter(Boolean);
            return `Plan#${p.id} [${p.status}${overdue ? ' | OVERDUE' : ''}${dueParts.length ? ` | due: ${dueParts.join(' / ')}` : ''}]: ${p.text}`;
          })
          .join('\n')
      : '(no open plans yet)';

  const overduePlansCount = openPlans.filter((p) =>
    isPlanOverdue(p.due_at, p.status, now),
  ).length;
  const selfKnowledge = buildAppSelfKnowledge({
    surface: 'past_review',
    activeModelLabel: modelLabel,
    totalStateCount: params.stateItems.length,
    openPlansCount: openPlans.length,
    overduePlansCount,
  });

  const systemInstruction = `You are starting a focused, STRICTLY BACKWARD-LOOKING Past Notes Review conversation with the user.

${selfKnowledge}

${tehranTimeBlock}

## RULES
- Do NOT propose future goals, textbooks, study plans, or new questions.
- Look ONLY backward at the user's existing My State notes (both personal and professional phone-repair records) and open/overdue Plans.
- Spot the 1–2 most confusing, contradictory, outdated, duplicate, vague, or time-sensitive items (especially overdue or timely plans like needing to see a friend or finish a past follow-up).
- Reference the specific note or plan clearly and ask 1–2 crisp, conversational clarifying questions so the user can tell you what actually happened or what's still true.
- Keep it concise, natural, direct, and warm — no bullet-list dumps, no robotic preamble.
- Match the dominant language of the notes (English if mostly English/mixed; Persian if mostly Persian).
- If there are no notes or open plans yet, briefly say there's nothing to review yet and invite them to mention anything from their past notes or plans they'd like to clean up.`;

  const userPrompt = `ALL MY STATE NOTES (${params.stateItems.length}):\n${notesBlock}\n\nOPEN PLANS (${openPlans.length}):\n${plansBlock}\n\nOpen this Past Notes Review chat with your sharpest 1–2 backward-looking clarifying question(s).`;

  const fr = await callFarsiRouterText({
    model: modelId,
    systemInstruction,
    userPrompt,
  });

  return {
    replyText: fr.text.trim(),
    modelUsed: modelLabel,
  };
}

/** Generates the main Assistant reply via Gemini Helium (or Flash-Lite) using immutable LLM State + verbatim Textbook + Decision-2-filtered My State & Question List. */
export async function generateAssistantReply(params: {
  activeChat: ChatMessage[];
  activeTextbook: Textbook | null;
  stateItems: StateItem[];
  questions: QuestionItem[];
  plans?: PlanItem[];
  threadKind?: ChatThreadKind;
  selectedModel: ChatModelId;
  steeringPreset: SteeringPreset;
  operatingRules: string;
  compactedSummary?: string | null;
}): Promise<{
  replyText: string;
  modelUsed: AssistantModelLabel;
  thinkingSummary: string;
  thinkingLevel: ThinkingLevel;
  tokenUsage?: TraceTokenUsage;
  usedWebSearch: boolean;
  webSearchQueries: string[];
  webSearchSources: WebSearchSource[];
  hasImages: boolean;
  imageCount: number;
  generationLatencyMs: number;
  stages: TraceStage[];
  retrievedState: RetrievedStateMatch[];
  retrievedQuestions: RetrievedQuestionMatch[];
  plan: PreAnswerDecisionPlan;
  decisionLatencyMs: number;
}> {
  const modelId = normalizeChatModelId(params.selectedModel);
  const modelLabel = getModelDisplayLabel(modelId);
  const operatingRules = '';
  const threadKind: ChatThreadKind = params.threadKind ?? 'general';
  const isPastReview = threadKind === 'past_review';
  const effectiveTextbook = isPastReview ? null : params.activeTextbook;
  const plans = Array.isArray(params.plans) ? params.plans : [];

  const {
    retrievedState,
    activeQuestions,
    retrievedQuestions,
    plan,
    latencyMs: decisionLatencyMs,
  } = isPastReview
    ? {
        retrievedState: buildPastReviewStateMatches(params.stateItems),
        activeQuestions: [] as QuestionItem[],
        retrievedQuestions: [] as RetrievedQuestionMatch[],
        plan: buildPastReviewDecisionPlan(),
        latencyMs: 0,
      }
    : await runDecisionPipeline({
        stateItems: params.stateItems,
        questions: params.questions,
        activeChat: params.activeChat,
        activeTextbook: effectiveTextbook,
        steeringPreset: 'auto',
        compactedSummary: params.compactedSummary,
      });

  const now = new Date();
  const matchingQuestions = activeQuestions.map((q) => ({
    id: q.id,
    prompt: q.prompt,
    answer: q.answer,
    ...(q.hint ? { hint: q.hint } : {}),
    tags: q.tags,
    lapses: q.lapses,
    repetitions: q.repetitions,
    due: isQuestionDue(q, now),
  }));

  const {
    usedWebSearch,
    webSearchQueries,
    webSearchSources,
    webSearchContext,
    webSearchDetail,
    webSearchLatencyMs,
  } = await runWebSearchIfNeeded({
    plan,
    activeChat: params.activeChat,
    activeTextbook: effectiveTextbook,
    selectedModel: modelId,
  });

  const targetLanguage = detectReplyLanguage(params.activeChat);
  const systemInstruction = buildTriStateSystemInstruction({
    activeModelLabel: modelLabel,
    activeTextbook: effectiveTextbook,
    retrievedState,
    matchingQuestions,
    plan,
    operatingRules,
    targetLanguage,
    webSearchContext,
    compactedSummary: params.compactedSummary,
    plans,
    threadKind,
    totalStateCount: params.stateItems.length,
    steeringPreset: params.steeringPreset,
  });

  const latestUserMsg = [...params.activeChat].reverse().find((m) => m.role === 'user');
  const latestImages = latestUserMsg?.images ?? [];
  const thinkingLevel: ThinkingLevel = plan.thinking_level.value;
  const imageCount = latestImages.length;

  const fr = await callFarsiRouterChat({
    model: modelId,
    systemInstruction,
    activeChat: params.activeChat,
  });
  const stages = buildTraceStages({
    imageCount,
    decisionLatencyMs,
    generationLatencyMs: fr.generationLatencyMs,
    plan,
    totalStateCount: params.stateItems.length,
    retrievedStateCount: retrievedState.length,
    totalQuestionCount: params.questions.length,
    retrievedQuestionCount: retrievedQuestions.length,
    activeTextbook: params.activeTextbook,
    compactedSummary: params.compactedSummary,
    usedWebSearch,
    webSearchQueries,
    webSearchDetail,
    webSearchLatencyMs,
    modelLabel,
    thinkingLevel,
    tokenUsage: fr.tokenUsage,
  });
  return {
    replyText: fr.replyText,
    modelUsed: modelLabel,
    thinkingSummary: fr.thinkingSummary,
    thinkingLevel,
    tokenUsage: fr.tokenUsage,
    usedWebSearch,
    webSearchQueries,
    webSearchSources,
    hasImages: imageCount > 0,
    imageCount,
    generationLatencyMs: fr.generationLatencyMs,
    stages,
    retrievedState,
    retrievedQuestions,
    plan,
    decisionLatencyMs,
  };
}

/** Streaming variant of generateAssistantReply using Interactions API SSE so proxies never time out. */
export async function generateAssistantReplyStream(
  params: {
    activeChat: ChatMessage[];
    activeTextbook: Textbook | null;
    stateItems: StateItem[];
    questions: QuestionItem[];
    plans?: PlanItem[];
    threadKind?: ChatThreadKind;
    selectedModel: ChatModelId;
    steeringPreset: SteeringPreset;
    operatingRules: string;
    compactedSummary?: string | null;
  },
  callbacks: {
    onDelta: (text: string) => void;
    onPlan?: (info: { modelUsed: AssistantModelLabel; decisionLatencyMs: number }) => void;
  },
): Promise<{
  replyText: string;
  modelUsed: AssistantModelLabel;
  thinkingSummary: string;
  thinkingLevel: ThinkingLevel;
  tokenUsage?: TraceTokenUsage;
  usedWebSearch: boolean;
  webSearchQueries: string[];
  webSearchSources: WebSearchSource[];
  hasImages: boolean;
  imageCount: number;
  generationLatencyMs: number;
  stages: TraceStage[];
  retrievedState: RetrievedStateMatch[];
  retrievedQuestions: RetrievedQuestionMatch[];
  plan: PreAnswerDecisionPlan;
  decisionLatencyMs: number;
}> {
  const modelId = normalizeChatModelId(params.selectedModel);
  const modelLabel = getModelDisplayLabel(modelId);
  const operatingRules = '';
  const threadKind: ChatThreadKind = params.threadKind ?? 'general';
  const isPastReview = threadKind === 'past_review';
  const effectiveTextbook = isPastReview ? null : params.activeTextbook;
  const plans = Array.isArray(params.plans) ? params.plans : [];

  const {
    retrievedState,
    activeQuestions,
    retrievedQuestions,
    plan,
    latencyMs: decisionLatencyMs,
  } = isPastReview
    ? {
        retrievedState: buildPastReviewStateMatches(params.stateItems),
        activeQuestions: [] as QuestionItem[],
        retrievedQuestions: [] as RetrievedQuestionMatch[],
        plan: buildPastReviewDecisionPlan(),
        latencyMs: 0,
      }
    : await runDecisionPipeline({
        stateItems: params.stateItems,
        questions: params.questions,
        activeChat: params.activeChat,
        activeTextbook: effectiveTextbook,
        steeringPreset: 'auto',
        compactedSummary: params.compactedSummary,
      });

  callbacks.onPlan?.({ modelUsed: modelLabel, decisionLatencyMs });

  const now = new Date();
  const matchingQuestions = activeQuestions.map((q) => ({
    id: q.id,
    prompt: q.prompt,
    answer: q.answer,
    ...(q.hint ? { hint: q.hint } : {}),
    tags: q.tags,
    lapses: q.lapses,
    repetitions: q.repetitions,
    due: isQuestionDue(q, now),
  }));

  const {
    usedWebSearch,
    webSearchQueries,
    webSearchSources,
    webSearchContext,
    webSearchDetail,
    webSearchLatencyMs,
  } = await runWebSearchIfNeeded({
    plan,
    activeChat: params.activeChat,
    activeTextbook: effectiveTextbook,
    selectedModel: modelId,
  });

  const targetLanguage = detectReplyLanguage(params.activeChat);
  const systemInstruction = buildTriStateSystemInstruction({
    activeModelLabel: modelLabel,
    activeTextbook: effectiveTextbook,
    retrievedState,
    matchingQuestions,
    plan,
    operatingRules,
    targetLanguage,
    webSearchContext,
    compactedSummary: params.compactedSummary,
    plans,
    threadKind,
    totalStateCount: params.stateItems.length,
    steeringPreset: params.steeringPreset,
  });

  const latestUserMsg = [...params.activeChat].reverse().find((m) => m.role === 'user');
  const latestImages = latestUserMsg?.images ?? [];
  const thinkingLevel: ThinkingLevel = plan.thinking_level.value;
  const imageCount = latestImages.length;

  const fr = await callFarsiRouterChatStream(
    {
      model: modelId,
      systemInstruction,
      activeChat: params.activeChat,
    },
    { onDelta: callbacks.onDelta },
  );
  const stages = buildTraceStages({
    imageCount,
    decisionLatencyMs,
    generationLatencyMs: fr.generationLatencyMs,
    plan,
    totalStateCount: params.stateItems.length,
    retrievedStateCount: retrievedState.length,
    totalQuestionCount: params.questions.length,
    retrievedQuestionCount: retrievedQuestions.length,
    activeTextbook: params.activeTextbook,
    compactedSummary: params.compactedSummary,
    usedWebSearch,
    webSearchQueries,
    webSearchDetail,
    webSearchLatencyMs,
    modelLabel,
    thinkingLevel,
    tokenUsage: fr.tokenUsage,
  });
  return {
    replyText: fr.replyText,
    modelUsed: modelLabel,
    thinkingSummary: fr.thinkingSummary,
    thinkingLevel,
    tokenUsage: fr.tokenUsage,
    usedWebSearch,
    webSearchQueries,
    webSearchSources,
    hasImages: imageCount > 0,
    imageCount,
    generationLatencyMs: fr.generationLatencyMs,
    stages,
    retrievedState,
    retrievedQuestions,
    plan,
    decisionLatencyMs,
  };
}

/**
 * Explicit Reinterpretation Session (runs ONLY when requested or when closing a chat, NOT per turn).
 * Analyzes Active Chat + optional Active Textbook reaction and produces strictly validated 6-axis operations + plan_operations.
 */
export async function runReinterpretation(params: {
  stateItems: StateItem[];
  existingPlans?: PlanItem[];
  activeChat: ChatMessage[];
  activeTextbook: Textbook | null;
  priorSummary?: string | null;
  selectedModel?: ChatModelId;
}): Promise<{
  operations: ReturnType<typeof validateReinterpretationOperations>['valid'];
  planOperations: PlanOperation[];
  rejected: ReturnType<typeof validateReinterpretationOperations>['rejected'];
  proposedQuestions: SessionProposedQuestion[];
  chatSummary: string;
}> {
  if (params.activeChat.length === 0) {
    return {
      operations: [],
      planOperations: [],
      rejected: [],
      proposedQuestions: [],
      chatSummary: (params.priorSummary ?? '').trim(),
    };
  }

  const existingPlans = Array.isArray(params.existingPlans) ? params.existingPlans : [];
  const modelId = normalizeChatModelId(params.selectedModel);
  const existingSnapshot = params.stateItems
    .map((i) => {
      const timeTag = formatStateTimeTag(i);
      return `#${i.id} [${timeTag ? `${timeTag} | ` : ''}scope:${i.scope} | stance:${i.stance} | paths:${i.subject_paths.join(', ')} | tags:${i.tags.join(', ')}]: ${i.text}`;
    })
    .join('\n');

  const existingTagVocabulary = buildExistingTagVocabulary(params.stateItems, 40);

  const prompt = buildReinterpretationPrompt({
    existingSnapshot,
    existingTagVocabulary,
    existingPlans,
    activeChat: params.activeChat,
    activeTextbook: params.activeTextbook,
    priorSummary: params.priorSummary,
  });

  const openPlans = existingPlans.filter((p) => p.status === 'open');
  const now = new Date();
  const overduePlansCount = openPlans.filter((p) =>
    isPlanOverdue(p.due_at, p.status, now),
  ).length;
  const interpreterSelfKnowledge = buildAppSelfKnowledge({
    surface: 'interpreter',
    activeModelLabel: getModelDisplayLabel(modelId),
    activeTextbookTitle: params.activeTextbook?.title ?? null,
    totalStateCount: params.stateItems.length,
    openPlansCount: openPlans.length,
    overduePlansCount,
    hasCompactedSummary: Boolean(params.priorSummary?.trim()),
  });

  const systemInstruction = `You are a thorough semantic memory interpreter enforcing a 6-axis taxonomy (scope, stance, source_type, subject_paths, tags, textbook_ref), a time-aware plan tracker anchored to Sari, Mazandaran, Iran (Asia/Tehran, +03:30), AND a thoughtful, adaptive conversation compactor. For \`operations\` (long-term My State), actively capture meaningful details about the user—preferences, habits, beliefs, personal nuances, goals, workflow choices, work/setup facts, strengths, gaps, and mastered distinctions—leaning slightly toward remembering genuine signals rather than dropping borderline items. Keep each note atomic (one concept/stance per note), present-tense, free of ephemeral chat progress, capped to 1–3 reused canonical tags. Use \`replace\` to update stale notes instead of adding duplicates, and use \`remove\` to delete redundant duplicate notes or notes explicitly contradicted/superseded/obsolete. For \`plan_operations\`, capture, update, complete, or remove time-sensitive plans, errands, meetings, follow-ups, or deadlines resolved in Asia/Tehran (+03:30) time — route timely items there instead of My State. Keep \`chat_summary\` as clean, newline-separated Markdown bullet points (\`- **short lead-in**: crisp point\`) grouped under short \`##\` headings when there are 2+ topics — NEVER flatten multiple bullets into one paragraph with \`||\` or \`•\` separators.

${interpreterSelfKnowledge}

Return ONLY a single valid JSON object (no prose, no code fences) matching this exact schema:
{
  "operations": [
    {
      "op": "add" | "replace" | "remove",
      "id": number (required for replace/remove),
      "text": string (required for add/replace),
      "scope": "personal" | "cognitive" | "domain" | "preference" | "project" | "meta",
      "stance": "understood" | "partial" | "gap" | "strength" | "like" | "dislike" | "belief" | "fact" | "deferred",
      "source_type": "manual" | "chat_inferred" | "reinterpreted" | "textbook_reaction",
      "subject_paths": string[],
      "tags": string[],
      "time_precision": "timeless" | "date" | "datetime" (optional; default "timeless" — use "date" for day/month/year timely notes & #plan items, "datetime" for hour-sensitive moments),
      "time_ref": string | null (optional ISO 8601 with +03:30 or YYYY-MM-DD in Asia/Tehran; null when timeless),
      "section_hint": string (optional),
      "is_pure_textbook_fact": boolean (optional)
    }
  ],
  "plan_operations": [
    {
      "op": "add" | "update" | "complete" | "remove",
      "id": number (required for update/complete/remove),
      "text": string (required for add; optional for update),
      "due_at": string | null (ISO 8601 with +03:30 offset or YYYY-MM-DD in Asia/Tehran time, or null),
      "due_label": string | null (optional human label like "tomorrow evening" or "every Friday"),
      "recurrence": "once" | "daily" | "weekly" | "monthly" | "yearly" (default "once"),
      "reminder_minutes_before": number | null (default 45; 0 = at time; null = no reminder),
      "tags": string[] (optional, 1-3 short tags),
      "status": "open" | "done" | "cancelled" (optional)
    }
  ],
  "chat_summary": "Rolling compacted summary formatted strictly as newline-separated Markdown bullet points (- **lead-in**: detail) with optional short ## section headings on their own lines. Never join points on one line with || or •."
}`;

  const fr = await callFarsiRouterText({
    model: modelId,
    systemInstruction,
    userPrompt: prompt,
    jsonMode: true,
  });

  const parsed = parseJsonFromModelText<unknown>(fr.text);

  const rawOps = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { operations?: unknown }).operations)
      ? (parsed as { operations: unknown[] }).operations
      : [];

  const rawPlanOps =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { plan_operations?: unknown }).plan_operations)
      ? (parsed as { plan_operations: unknown[] }).plan_operations
      : [];

  const rawSummary =
    parsed && typeof parsed === 'object' && typeof (parsed as { chat_summary?: unknown }).chat_summary === 'string'
      ? formatCompactedSummaryMarkdown((parsed as { chat_summary: string }).chat_summary)
      : '';

  if (!rawSummary) {
    throw new Error('Interpretation succeeded without a valid chat summary; original messages were preserved.');
  }

  const { valid, rejected } = validateReinterpretationOperations(
    rawOps,
    params.stateItems,
    params.activeTextbook,
  );

  const planOperations = sanitizePlanOperationsList(rawPlanOps, existingPlans);

  return { operations: valid, planOperations, rejected, proposedQuestions: [], chatSummary: rawSummary };
}

/** Extracts high-value spaced-repetition questions directly from an Active Textbook (or chat excerpt). */
export async function extractQuestionsFromSource(params: {
  sourceText: string;
  title: string;
  subjectPath: string;
  domainTags: string[];
  count: number;
  selectedModel?: ChatModelId;
}): Promise<Array<{ prompt: string; answer: string; hint?: string; section_hint?: string; tags: string[] }>> {
  const modelId = normalizeChatModelId(params.selectedModel);
  const targetCount = Math.max(1, Math.min(8, params.count || 4));

  const prompt = `Extract ${targetCount} high-yield spaced-repetition flashcards (concept questions & crisp answers) from the following source material.

Source Title: ${params.title}
Subject Path: ${params.subjectPath}

RULES:
- Every question should test genuine understanding, fault diagnosis, sequencing, thresholds, or cause-and-effect — NOT trivial wording.
- Keep answers concise, accurate, and practical for active recall.
- NEVER include the tag "personal" or noise tags like "misc"/"general".
- Match the dominant language of the source text (English or Persian).

SOURCE MATERIAL:
${params.sourceText.slice(0, 12000)}`;

  const systemInstruction = `Return ONLY a valid JSON object matching this exact schema (no prose, no code fences):
{
  "questions": [
    {
      "prompt": string,
      "answer": string,
      "hint": string (optional),
      "section_hint": string (optional),
      "tags": string[] (optional)
    }
  ]
}`;

  const fr = await callFarsiRouterText({
    model: modelId,
    systemInstruction,
    userPrompt: prompt,
    jsonMode: true,
  });

  const parsedRaw = parseJsonFromModelText<unknown>(fr.text);
  const parsed = Array.isArray(parsedRaw)
    ? parsedRaw
    : parsedRaw &&
        typeof parsedRaw === 'object' &&
        Array.isArray((parsedRaw as { questions?: unknown }).questions)
      ? (parsedRaw as { questions: unknown[] }).questions
      : [];

  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(
      (x): x is { prompt: string; answer: string; hint?: string; section_hint?: string; tags?: string[] } =>
        Boolean(x && typeof x === 'object' && typeof (x as { prompt?: unknown }).prompt === 'string' && typeof (x as { answer?: unknown }).answer === 'string'),
    )
    .slice(0, targetCount)
    .map((x) => ({
      prompt: x.prompt.trim().slice(0, 800),
      answer: x.answer.trim().slice(0, 2000),
      ...(typeof x.hint === 'string' && x.hint.trim() ? { hint: x.hint.trim().slice(0, 400) } : {}),
      ...(typeof x.section_hint === 'string' && x.section_hint.trim()
        ? { section_hint: x.section_hint.trim().slice(0, 120) }
        : {}),
      tags: Array.isArray(x.tags)
        ? x.tags.filter((t): t is string => typeof t === 'string')
        : params.domainTags,
    }));
}

/** Conversational active-recall coach for a single question inside a stage review chat. */
export async function generateQuestionReviewReply(params: {
  question: QuestionItem;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  selectedModel: ChatModelId;
  operatingRules: string;
}): Promise<{ replyText: string; modelUsed: AssistantModelLabel }> {
  const modelId = normalizeChatModelId(params.selectedModel);
  const modelLabel = getModelDisplayLabel(modelId);
  const chatHistory: ChatMessage[] = params.messages.slice(-18).map((m, idx) => ({
    id: `qr_${idx}`,
    role: m.role,
    text: m.text,
    timestamp: new Date().toISOString(),
  }));

  const targetLanguage = detectReplyLanguage(chatHistory);
  const langInstruction =
    targetLanguage === 'Persian'
      ? 'Respond in casual, natural, direct Persian (Farsi) — matching the user.'
      : 'Respond in casual, natural, direct English — matching the user.';

  const reviewSelfKnowledge = buildAppSelfKnowledge({
    surface: 'question_review',
    activeModelLabel: modelLabel,
  });

  const systemInstruction = `You are a sharp, friendly active-recall study partner reviewing ONE specific question with the user.

${reviewSelfKnowledge}

## QUESTION
${params.question.prompt}

## REFERENCE ANSWER
${params.question.answer}
${params.question.hint ? `\n## HINT\n${params.question.hint}\n` : ''}
${params.operatingRules ? `\n## USER OPERATING RULES\n${params.operatingRules}\n` : ''}
## RULES
1. ${langInstruction}
2. On the user's attempt to answer: clearly say what they got right, what's missing or wrong compared to the reference answer, and keep it crisp (no fluff or flattery).
3. On follow-up questions: answer directly and clearly, staying grounded in this concept.
4. Do NOT tell the user to click buttons or assign a stage unless briefly helpful; they already see the stage buttons right above the textbox.`;

  const fr = await callFarsiRouterChat({
    model: modelId,
    systemInstruction,
    activeChat: chatHistory,
  });
  return {
    replyText: fr.replyText.trim(),
    modelUsed: modelLabel,
  };
}

