import type {
  AdvisoryRigor,
  AssistantModelLabel,
  ChatMessage,
  ChatModelId,
  ChatThread,
  ChatThreadKind,
  InterpretationMarker,
  PlanItem,
  PlanOperation,
  PreAnswerDecisionPlan,
  QuestionItem,
  ReinterpretationOperation,
  ResponseStance,
  ResponseStyle,
  RetrievalCapacity,
  RetrievalMode,
  RetrievedQuestionMatch,
  RetrievedStateMatch,
  StateItem,
  StateScope,
  StateSourceType,
  StateStance,
  StateTimePrecision,
  SteeringPreset,
  Textbook,
  ThinkingLevel,
  WebSearchSource,
} from './types.ts';
import { buildAppSelfKnowledge } from './appSelfKnowledge.ts';
import { stripStreamingNotebookBlock } from './notebookEdit.ts';
import {
  buildTehranTimePromptBlock,
  DEFAULT_PLAN_REMINDER_MINUTES,
  formatRecurrenceLabel,
  formatReminderOffsetLabel,
  formatStateTimeTag,
  formatTehranDateTime,
  isPlanOverdue,
  normalizePlanDueAt,
  normalizePlanRecurrence,
  normalizeReminderMinutes,
  normalizeStateTemporalFields,
} from './time.ts';
import {
  MAX_AUTO_TAGS_PER_ITEM,
  STATE_SCOPES,
  STATE_SOURCE_TYPES,
  STATE_STANCES,
  auditScopeContamination,
  deriveTextbookTag,
  evaluateTextbookBridge,
  formatExactTextbookTag,
  normalizeSubjectPaths,
  normalizeTagList,
} from './tagging.ts';
import { isQuestionDue } from './spacedRepetition.ts';

export const STRICT_THRESHOLD = 0.7;
export const CREATIVE_THRESHOLD = 0.5;
export const FULL_PROFILE_THRESHOLD = 0.72;
export const DECISION_BATCH_LIMIT = 1_000;
export const MAX_OPERATING_RULES_LEN = 1200;

export interface RawDecisionNoulAnswer {
  type?: 'noul';
  noul?: number;
  confidence?: number;
}

export interface RawDecisionChoiceAnswer {
  type?: 'choice';
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
}

export function detectReplyLanguage(chat: ChatMessage[]): 'Persian' | 'English' {
  const userTurns = chat.filter((m) => m.role === 'user');
  for (let i = userTurns.length - 1; i >= 0; i -= 1) {
    const text = userTurns[i].text.trim();
    if (!text) continue;
    if (i === userTurns.length - 1) {
      if (/\b(in persian|in farsi|speak persian|speak farsi|به فارسی|فارسی بگو|فارسی بنویس)\b/i.test(text)) {
        return 'Persian';
      }
      if (/\b(in english|speak english|انگلیسی بگو|انگلیسی بنویس|به انگلیسی)\b/i.test(text)) {
        return 'English';
      }
    }
    const persianChars = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
    const latinChars = (text.match(/[A-Za-z]/g) ?? []).length;
    if (persianChars > 0) return 'Persian';
    if (latinChars > 0) return 'English';
  }
  return 'English';
}

export function normalizeChatModelId(raw: unknown): ChatModelId {
  if (raw === 'gpt-6-luna') return 'gpt-6-luna';
  if (raw === 'gpt-6.2-sol') return 'gpt-6.2-sol';
  if (raw === 'deepseek-v4.1-flash-1214') return 'deepseek-v4.1-flash-1214';
  return 'gpt-6.2-sol';
}

export function getModelDisplayLabel(modelId: ChatModelId): AssistantModelLabel {
  if (modelId === 'gpt-6-luna') return 'GPT-6 Luna';
  if (modelId === 'deepseek-v4.1-flash-1214') return 'DeepSeek V4.1 Flash 1214';
  return 'GPT-6.2 Sol';
}

export function normalizeSteeringPreset(raw: unknown): SteeringPreset {
  const allowed: SteeringPreset[] = [
    'auto',
    'workshop_study',
    'strict_critic',
    'concise_executive',
    'supportive',
  ];
  return allowed.includes(raw as SteeringPreset) ? (raw as SteeringPreset) : 'auto';
}

export function normalizeOperatingRules(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, MAX_OPERATING_RULES_LEN);
}

/**
 * Formats Active Chat + Active Textbook metadata (NOT duplicating full textbook body into Decision 2
 * unnecessarily, though passing headings/paths so Decision 2 bridges My State accurately).
 */
export function buildDecisionInput(
  activeChat: ChatMessage[],
  activeTextbook: Textbook | null,
  preferenceItems: StateItem[] = [],
  compactedSummary?: string | null,
): string {
  const recent = activeChat.slice(-14);
  const transcript = recent
    .map((m) => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${m.text.trim().slice(0, 1200)}`)
    .join('\n\n');

  const tbHeader = activeTextbook
    ? [
        `ACTIVE TEXTBOOK: ${activeTextbook.title}`,
        `ACTIVE TEXTBOOK EXCERPT (for relevance check only — full textbook goes verbatim to Main LLM):`,
        activeTextbook.content.slice(0, 2800),
      ].join('\n')
    : 'ACTIVE TEXTBOOK: None (open conversation with LLM State + My State)';

  const prefsBlock =
    preferenceItems.length > 0
      ? [
          'USER STYLE & INTERACTION PREFERENCES (from My State — honor these when deciding style, stance, rigor, and depth):',
          ...preferenceItems.map((p) => `- [${p.scope}/${p.stance}] ${p.text}`),
        ].join('\n')
      : '';

  const trimmedSummary = typeof compactedSummary === 'string' ? compactedSummary.trim() : '';
  const summaryBlock = trimmedSummary
    ? `PRIOR COMPACTED CONVERSATION SUMMARY (THIS CHAT):\n${trimmedSummary.slice(0, 2400)}`
    : '';

  return [tbHeader, prefsBlock, summaryBlock, `RECENT ACTIVE CHAT:\n${transcript || '(empty)'}`]
    .filter(Boolean)
    .join('\n\n');
}

/** Builds per-item Decision 2 noul questions reading the raw My State text directly without confusing tags. */
export function buildStateDecisionQuestionBatches(
  items: StateItem[],
  activeTextbook: Textbook | null,
): Array<Record<string, { type: 'noul'; instructions: string; criteria: { true_description: string; false_description: string } }>> {
  const batches: Array<
    Record<string, { type: 'noul'; instructions: string; criteria: { true_description: string; false_description: string } }>
  > = [];
  let current: Record<
    string,
    { type: 'noul'; instructions: string; criteria: { true_description: string; false_description: string } }
  > = {};
  let count = 0;

  const tbContext = activeTextbook
    ? `or the active textbook "${activeTextbook.title}"`
    : 'with no textbook active';

  for (const item of items) {
    if (count >= DECISION_BATCH_LIMIT) {
      batches.push(current);
      current = {};
      count = 0;
    }

    const timeTag = formatStateTimeTag(item);
    const metaTag = timeTag
      ? `[${timeTag} | ${item.scope} | ${item.stance}]`
      : `[${item.scope} | ${item.stance}]`;
    current[`st_${item.id}`] = {
      type: 'noul',
      instructions:
        `Read this My State note and judge whether it is relevant for tailoring the assistant's reply to the current conversation ${tbContext}:\n${metaTag} "${item.text}"`,
      criteria: {
        true_description:
          'Directly relevant to the current question, or reveals a learning gap, blind spot, strength, preference, dislike, or related past experience that meaningfully shapes the answer.',
        false_description:
          'Unrelated topic with no meaningful connection to the current question or active textbook.',
      },
    };
    count += 1;
  }

  if (count > 0) {
    batches.push(current);
  }
  return batches;
}

/**
 * Builds per-question Decision 2 noul questions by reading each question prompt directly
 * so tags do not confuse relevance scoring.
 */
export function buildQuestionDecisionQuestionBatches(
  questions: QuestionItem[],
  activeTextbook: Textbook | null,
): Array<Record<string, { type: 'noul'; instructions: string; criteria: { true_description: string; false_description: string } }>> {
  const batches: Array<
    Record<string, { type: 'noul'; instructions: string; criteria: { true_description: string; false_description: string } }>
  > = [];
  let current: Record<
    string,
    { type: 'noul'; instructions: string; criteria: { true_description: string; false_description: string } }
  > = {};
  let count = 0;

  const tbContext = activeTextbook
    ? `or active textbook "${activeTextbook.title}"`
    : 'with no textbook active';

  for (const q of questions) {
    if (count >= DECISION_BATCH_LIMIT) {
      batches.push(current);
      current = {};
      count = 0;
    }

    current[`ql_${q.id}`] = {
      type: 'noul',
      instructions:
        `Read this Question Bank card and judge whether it is relevant to the current conversation ${tbContext}:\n"${q.prompt}"`,
      criteria: {
        true_description:
          'Directly tests or bridges a concept being discussed right now or closely related to the active textbook.',
        false_description:
          'Unrelated concept with no useful connection to the current question or textbook.',
      },
    };
    count += 1;
  }

  if (count > 0) {
    batches.push(current);
  }
  return batches;
}

export function buildPreAnswerQuestions(
  hasActiveTextbook: boolean,
  _steeringPreset: SteeringPreset = 'auto',
) {
  return {
    retrieval_mode: {
      type: 'choice' as const,
      instructions:
        'Should My State retrieval run in strict high-precision mode or creative cross-domain bridge mode?',
      criteria: {
        strict: 'Direct factual, focused technical lookup, or exact textbook study where irrelevant state items would distract.',
        creative: 'Strategic advice, cross-textbook transfer, open brainstorming, mindset, or comparison benefiting from broader mental-state links.',
      },
    },
    retrieval_capacity: {
      type: 'choice' as const,
      instructions: 'Maximum number of My State notes to include in the active context window (100, 300, or 500 notes).',
      criteria: {
        c100: 'Up to 100 notes: focused or standard questions where top relevant memories are enough.',
        c300: 'Up to 300 notes: broader technical or personal dialogue needing wide memory context.',
        c500: 'Up to 500 notes: intense information recovery — complex questions about the user’s past, prior work or decisions, broad synthesis, or multi-chapter review.',
      },
    },
    thinking_level: {
      type: 'choice' as const,
      instructions:
        hasActiveTextbook
          ? 'What reasoning depth does the main LLM need for combining the full Active Textbook with My State?'
          : 'What reasoning depth does the main LLM need for this turn?',
      criteria: {
        minimal: 'Trivial greeting, acknowledgement, or one-word lookup.',
        low: 'Simple direct question with clear answer.',
        medium: 'Standard technical explanation, comparison, or coaching turn.',
        high: 'Deep root-cause diagnosis, multi-rail hardware trace, complex trade-off, or cross-textbook synthesis.',
      },
    },
    response_style: {
      type: 'choice' as const,
      instructions:
        'Which presentation style best serves this request? Honor any user style preferences from My State.',
      criteria: {
        concise: 'Short direct answer without fluff.',
        balanced: 'Clear structured explanation with practical depth.',
        structured: 'Step-by-step diagnostic breakdown, bulleted framework, or dense study guide.',
      },
    },
    response_stance: {
      type: 'choice' as const,
      instructions:
        'What conversational stance should the assistant take? Honor any user preferences from My State.',
      criteria: {
        direct_answer: 'Answer directly right away.',
        clarify_first: 'Brief answer plus one crisp clarifying check on an ambiguous detail.',
        proactive_partner: 'Spot blind spots, connect past gaps, and suggest the next high-leverage step.',
      },
    },
    advisory_rigor: {
      type: 'choice' as const,
      instructions:
        'How rigorous/critical should the assistant be? Honor any user feedback or preferences from My State.',
      criteria: {
        supportive: 'Encouraging, patient step-by-step clarity.',
        objective_mentor: 'Honest, calm, balanced technical mentor.',
        strict_critic: 'Uncompromising engineer/critic exposing weak assumptions and gaps directly.',
      },
    },
    full_profile_needed: {
      type: 'noul' as const,
      instructions:
        'Does the user ask a broad question about themselves overall (who they are, all their preferences/goals, full profile summary)?',
      criteria: {
        true_description: 'Yes, asks broadly about overall profile, tastes, strengths/weaknesses across areas.',
        false_description: 'No, focused on a specific topic or textbook section.',
      },
    },
    textbook_bridge_needed: {
      type: 'noul' as const,
      instructions:
        'Does this turn benefit from bridging past learning gaps/strengths from My State onto the active Textbook?',
      criteria: {
        true_description: 'Yes, active study/debugging/comparison where prior mental state matters.',
        false_description: 'No, purely standalone question unrelated to prior cognitive state.',
      },
    },
    web_search_needed: {
      type: 'noul' as const,
      instructions:
        'Should the assistant run a live web search (Tavily) before answering? Return true when the question depends on recent events, current prices/releases/specs/documentation, external facts not inside the active textbook, or explicit verification from the web.',
      criteria: {
        true_description:
          'Yes — asks about current/latest info, news, prices, newer hardware/software specs, third-party datasheets, or external facts to verify online.',
        false_description:
          'No — casual greeting, pure reasoning/math, personal reflection, or fully answered by the active textbook and stable general knowledge.',
      },
    },
    persian_web_sources_needed: {
      type: 'noul' as const,
      instructions:
        'Assuming a web search runs: does this question specifically require Persian-language or Iranian websites (for example Iranian websites/APIs, Persian news outlets, Iranian banks/services, domestic Iran regulations/prices, or explicitly asking for Persian sources)? Return FALSE for global or universal topics — technology news, science news, arts, movies, TV shows, programming, hardware, or world events — even when the user writes in Persian, so sources are searched in English.',
      criteria: {
        true_description:
          'Yes — specifically asks about Persian/Iranian websites, local Iranian services/APIs, Persian news outlets, Iran-only regulations or stores, or explicitly asks for Persian sources.',
        false_description:
          'No — global/universal topic (tech, science, arts, movies, software, electronics, world news, etc.) even if asked in Persian; search in English for stronger sources.',
      },
    },
  };
}

export const WEB_SEARCH_THRESHOLD = 0.55;
export const PERSIAN_SOURCES_THRESHOLD = 0.65;

export function resolvePreAnswerDecisionPlan(
  rawAnswers: Record<string, RawDecisionChoiceAnswer | RawDecisionNoulAnswer | undefined>,
  steeringPreset: SteeringPreset,
  latencyMs: number,
): PreAnswerDecisionPlan {
  const getChoice = <T extends string | number>(
    key: string,
    fallback: T,
    mapFn?: (raw: string) => T,
  ) => {
    const ans = rawAnswers[key] as RawDecisionChoiceAnswer | undefined;
    const rawVal = ans?.choice;
    const mapped = rawVal ? (mapFn ? mapFn(rawVal) : (rawVal as T)) : fallback;
    return {
      value: mapped,
      confidence: typeof ans?.confidence === 'number' ? ans.confidence : 0.75,
      probabilities: ans?.probabilities ?? {},
    };
  };

  const fullProfile = (rawAnswers.full_profile_needed as RawDecisionNoulAnswer | undefined)?.noul ?? 0;
  const bridgeScore = (rawAnswers.textbook_bridge_needed as RawDecisionNoulAnswer | undefined)?.noul ?? 0;
  const webSearchScore = (rawAnswers.web_search_needed as RawDecisionNoulAnswer | undefined)?.noul ?? 0;
  const persianSourcesScore =
    (rawAnswers.persian_web_sources_needed as RawDecisionNoulAnswer | undefined)?.noul ?? 0;

  let mode = getChoice<RetrievalMode>('retrieval_mode', 'strict');
  let rigor = getChoice<AdvisoryRigor>('advisory_rigor', 'objective_mentor');
  let style = getChoice<ResponseStyle>('response_style', 'balanced');

  if (steeringPreset === 'strict_critic') {
    rigor = { ...rigor, value: 'strict_critic' };
  } else if (steeringPreset === 'supportive') {
    rigor = { ...rigor, value: 'supportive' };
  } else if (steeringPreset === 'concise_executive') {
    style = { ...style, value: 'concise' };
  } else if (steeringPreset === 'workshop_study') {
    mode = { ...mode, value: 'creative' };
    style = { ...style, value: 'structured' };
  }

  return {
    retrieval_mode: mode,
    retrieval_capacity: getChoice<RetrievalCapacity>('retrieval_capacity', 300, (v) =>
      v === 'c100' ? 100 : v === 'c500' ? 500 : 300,
    ),
    thinking_level: getChoice<ThinkingLevel>('thinking_level', 'medium'),
    response_style: style,
    response_stance: getChoice<ResponseStance>('response_stance', 'direct_answer'),
    advisory_rigor: rigor,
    full_profile_score: Number(fullProfile.toFixed(3)),
    full_profile_triggered: fullProfile >= FULL_PROFILE_THRESHOLD,
    textbook_bridge_score: Number(bridgeScore.toFixed(3)),
    web_search_score: Number(webSearchScore.toFixed(3)),
    web_search_triggered: webSearchScore >= WEB_SEARCH_THRESHOLD,
    persian_sources_score: Number(persianSourcesScore.toFixed(3)),
    web_search_language: persianSourcesScore >= PERSIAN_SOURCES_THRESHOLD ? 'fa' : 'en',
    steering_preset_applied: steeringPreset,
    decision_latency_ms: Math.max(0, Math.round(latencyMs)),
  };
}

/**
 * Ranks and filters My State candidates by fusing:
 * 1) Calibrated probability from `gemini-decision-2`
 * 2) Hierarchical path proximity + sibling textbook bridge score
 */
export function rankAndFilterStateItems(
  items: StateItem[],
  decisionAnswers: Record<string, RawDecisionNoulAnswer | undefined>,
  mode: RetrievalMode,
  capacity: RetrievalCapacity,
  activeTextbook: Textbook | null,
  fullProfileTriggered: boolean,
): RetrievedStateMatch[] {
  const baseThreshold = mode === 'strict' ? STRICT_THRESHOLD : CREATIVE_THRESHOLD;
  const threshold = capacity === 500 ? Math.min(baseThreshold, CREATIVE_THRESHOLD) : baseThreshold;
  const maxItems = fullProfileTriggered ? items.length : capacity;

  const scored: RetrievedStateMatch[] = items.map((item) => {
    const rawDecision = decisionAnswers[`st_${item.id}`]?.noul;
    const decisionScore =
      typeof rawDecision === 'number' && Number.isFinite(rawDecision)
        ? Math.max(0, Math.min(1, rawDecision))
        : 0;

    const { proximity, reason } = evaluateTextbookBridge(
      item,
      activeTextbook?.subject_path ?? null,
      activeTextbook?.domain_tags ?? [],
    );

    // Fuse calibrated semantic decision probability with structural ontology bridge
    const combinedScore = Number(
      Math.min(1, decisionScore * 0.72 + proximity * 0.28 + (item.stance === 'gap' && proximity >= 0.6 ? 0.08 : 0)).toFixed(3),
    );

    return {
      id: item.id,
      text: item.text,
      scope: item.scope,
      stance: item.stance,
      subject_paths: item.subject_paths,
      tags: item.tags,
      decision_score: Number(decisionScore.toFixed(3)),
      path_proximity: proximity,
      combined_score: combinedScore,
      bridge_reason: reason,
      ...(item.textbook_ref ? { textbook_ref: item.textbook_ref } : {}),
    };
  });

  if (fullProfileTriggered) {
    return scored
      .sort((a, b) => b.combined_score - a.combined_score || a.id - b.id)
      .slice(0, maxItems);
  }

  return scored
    .filter((entry) => entry.decision_score >= threshold)
    .sort((a, b) => b.combined_score - a.combined_score || b.decision_score - a.decision_score)
    .slice(0, maxItems);
}

/**
 * Ranks and filters permanent Question List items by fusing Decision 2 probabilities
 * with hierarchical path proximity + due/lapse urgency across all textbooks.
 */
export function rankAndFilterQuestions(
  questions: QuestionItem[],
  decisionAnswers: Record<string, RawDecisionNoulAnswer | undefined>,
  mode: RetrievalMode,
  activeTextbook: Textbook | null,
  now: Date = new Date(),
  maxItems = 50,
): RetrievedQuestionMatch[] {
  const threshold = mode === 'strict' ? STRICT_THRESHOLD : CREATIVE_THRESHOLD;

  const scored: RetrievedQuestionMatch[] = questions.map((q) => {
    const rawDecision = decisionAnswers[`ql_${q.id}`]?.noul;
    const decisionScore =
      typeof rawDecision === 'number' && Number.isFinite(rawDecision)
        ? Math.max(0, Math.min(1, rawDecision))
        : 0;
    const due = isQuestionDue(q, now);

    const { proximity, reason } = evaluateTextbookBridge(
      { subject_paths: q.subject_paths, tags: q.tags, stance: q.lapses > 0 ? 'gap' : 'understood' },
      activeTextbook?.subject_path ?? null,
      activeTextbook?.domain_tags ?? [],
    );

    const urgencyBoost = (due ? 0.05 : 0) + (q.lapses > 0 ? Math.min(0.08, q.lapses * 0.04) : 0);
    const combinedScore = Number(
      Math.min(1, decisionScore * 0.7 + proximity * 0.25 + urgencyBoost).toFixed(3),
    );

    return {
      id: q.id,
      prompt: q.prompt,
      subject_paths: q.subject_paths,
      tags: q.tags,
      repetitions: q.repetitions,
      lapses: q.lapses,
      due,
      decision_score: Number(decisionScore.toFixed(3)),
      path_proximity: proximity,
      combined_score: combinedScore,
      bridge_reason: reason,
    };
  });

  return scored
    .filter((entry) => entry.decision_score >= threshold)
    .sort((a, b) => b.combined_score - a.combined_score || b.decision_score - a.decision_score)
    .slice(0, maxItems);
}

/**
 * Deterministically selects EVERY question belonging to the active textbook with NO cap
 * and NO Decision 2 filtering (so even 2,000+ questions for a chapter are always carried).
 * Matches by exact `textbook_ref.textbook_id`; falls back to title/derived-tag match ONLY
 * for legacy questions that have no `textbook_ref.textbook_id` pointing elsewhere.
 */
export function selectActiveTextbookQuestions(
  questions: QuestionItem[],
  activeTextbook: Textbook | null,
): QuestionItem[] {
  if (!activeTextbook) return [];
  const activeId = activeTextbook.id;
  const activeExactTitle = formatExactTextbookTag(activeTextbook.title);
  const activeTitleNorm = activeTextbook.title.trim().toLowerCase();
  const activeTag = deriveTextbookTag(activeTextbook.title);

  return questions
    .filter((q) => {
      const refId = q.textbook_ref?.textbook_id?.trim();
      if (refId) {
        return refId === activeId;
      }
      const refTitleNorm = q.textbook_ref?.textbook_title?.trim().toLowerCase();
      if (refTitleNorm && activeTitleNorm && refTitleNorm === activeTitleNorm) {
        return true;
      }
      const normTags = normalizeTagList(q.tags ?? [], {
        forbidPersonalTag: true,
        preserveExactTags: activeExactTitle ? [activeExactTitle] : undefined,
      });
      if (activeExactTitle && normTags.includes(activeExactTitle)) {
        return true;
      }
      if (activeTag && normTags.includes(activeTag)) {
        return true;
      }
      return false;
    })
    .slice()
    .sort((a, b) => a.id - b.id);
}

/** Converts carried active-textbook questions into compact trace metadata entries (no Decision 2 score). */
export function toCarriedQuestionMatches(
  activeQuestions: QuestionItem[],
  activeTextbook: Textbook | null,
  now: Date = new Date(),
): RetrievedQuestionMatch[] {
  const reason = activeTextbook
    ? `Active textbook (${activeTextbook.title}) — always carried verbatim`
    : 'Always carried';
  return activeQuestions.map((q) => ({
    id: q.id,
    prompt: q.prompt,
    subject_paths: q.subject_paths,
    tags: q.tags,
    repetitions: q.repetitions,
    lapses: q.lapses,
    due: isQuestionDue(q, now),
    decision_score: 1,
    path_proximity: 1,
    combined_score: 1,
    bridge_reason: reason,
  }));
}

/**
 * Validates and sanitizes reinterpretation operations produced by the LLM.
 * Enforces Zero-Contamination rules: rejects pure textbook facts and strips illegal `personal` tags.
 */
export function validateReinterpretationOperations(
  rawOps: unknown,
  existingItems: StateItem[],
  activeTextbook: Textbook | null,
): {
  valid: Array<{
    op: 'add' | 'replace' | 'remove';
    id?: number;
    text?: string;
    scope?: StateScope;
    stance?: StateStance;
    source_type?: StateSourceType;
    subject_paths?: string[];
    tags?: string[];
    time_precision?: StateTimePrecision | null;
    time_ref?: string | null;
    textbook_ref?: { textbook_id: string; textbook_title: string; section_hint?: string };
  }>;
  rejected: Array<{ text: string; reason: string }>;
} {
  if (!Array.isArray(rawOps)) {
    return { valid: [], rejected: [] };
  }

  const existingIds = new Set(existingItems.map((i) => i.id));
  const valid: Array<{
    op: 'add' | 'replace' | 'remove';
    id?: number;
    text?: string;
    scope?: StateScope;
    stance?: StateStance;
    source_type?: StateSourceType;
    subject_paths?: string[];
    tags?: string[];
    time_precision?: StateTimePrecision | null;
    time_ref?: string | null;
    textbook_ref?: { textbook_id: string; textbook_title: string; section_hint?: string };
  }> = [];
  const rejected: Array<{ text: string; reason: string }> = [];
  const nowIso = new Date().toISOString();

  const parseOpId = (rawId: unknown): number | null => {
    if (typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0) return rawId;
    if (typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) {
      const n = Number(rawId.trim());
      if (Number.isInteger(n) && n > 0) return n;
    }
    return null;
  };

  for (const raw of rawOps) {
    if (!raw || typeof raw !== 'object') continue;
    const opObj = raw as ReinterpretationOperation;
    if (opObj.op === 'remove') {
      const targetId = parseOpId(opObj.id);
      if (targetId !== null && existingIds.has(targetId)) {
        valid.push({ op: 'remove', id: targetId });
      }
      continue;
    }

    if (opObj.op !== 'add' && opObj.op !== 'replace') continue;
    const replaceId = opObj.op === 'replace' ? parseOpId(opObj.id) : null;
    if (opObj.op === 'replace' && (replaceId === null || !existingIds.has(replaceId))) {
      continue;
    }

    const text = typeof opObj.text === 'string' ? opObj.text.trim().slice(0, 600) : '';
    if (!text) continue;

    let scope: StateScope = STATE_SCOPES.includes(opObj.scope as StateScope)
      ? (opObj.scope as StateScope)
      : activeTextbook
      ? 'cognitive'
      : 'personal';

    const stance: StateStance = STATE_STANCES.includes(opObj.stance as StateStance)
      ? (opObj.stance as StateStance)
      : 'fact';

    const sourceType: StateSourceType = STATE_SOURCE_TYPES.includes(opObj.source_type as StateSourceType)
      ? (opObj.source_type as StateSourceType)
      : activeTextbook && scope !== 'personal'
      ? 'textbook_reaction'
      : 'reinterpreted';

    const rawTags = Array.isArray(opObj.tags)
      ? opObj.tags.filter((t): t is string => typeof t === 'string')
      : [];

    const contam = auditScopeContamination({
      text,
      scope,
      source_type: sourceType,
      tags: rawTags,
      is_pure_textbook_fact: Boolean(opObj.is_pure_textbook_fact),
    });

    if (!contam.ok) {
      if (opObj.is_pure_textbook_fact) {
        rejected.push({ text, reason: contam.reason ?? 'Pure textbook fact rejected.' });
        continue;
      }
      // Auto-remediate scope downgrade rather than contaminating `personal`
      scope = contam.suggestedScope ?? 'domain';
    }

    const tags = normalizeTagList(rawTags, {
      forbidPersonalTag: scope !== 'personal',
      maxTags: MAX_AUTO_TAGS_PER_ITEM,
      preserveExactTags: activeTextbook?.title ? [activeTextbook.title] : undefined,
    });
    const rawPaths = Array.isArray(opObj.subject_paths)
      ? opObj.subject_paths.filter((p): p is string => typeof p === 'string')
      : [];
    const subjectPaths = normalizeSubjectPaths(
      rawPaths.length > 0
        ? rawPaths
        : activeTextbook?.subject_path
        ? [activeTextbook.subject_path]
        : [],
    );

    const hasExplicitTemporal =
      opObj.time_precision !== undefined || opObj.time_ref !== undefined;
    const normalizedTemporal = hasExplicitTemporal
      ? normalizeStateTemporalFields(
          { time_precision: opObj.time_precision, time_ref: opObj.time_ref },
          nowIso,
        )
      : {};
    const temporalPatch: { time_precision?: StateTimePrecision | null; time_ref?: string | null } =
      hasExplicitTemporal
        ? normalizedTemporal.time_precision && normalizedTemporal.time_ref
          ? {
              time_precision: normalizedTemporal.time_precision,
              time_ref: normalizedTemporal.time_ref,
            }
          : { time_precision: 'timeless', time_ref: null }
        : {};

    valid.push({
      op: opObj.op,
      ...(opObj.op === 'replace' && replaceId !== null ? { id: replaceId } : {}),
      text,
      scope,
      stance,
      source_type: sourceType,
      subject_paths: subjectPaths,
      tags,
      ...temporalPatch,
      ...(activeTextbook && sourceType === 'textbook_reaction'
        ? {
            textbook_ref: {
              textbook_id: activeTextbook.id,
              textbook_title: activeTextbook.title,
              ...(typeof opObj.section_hint === 'string' && opObj.section_hint.trim()
                ? { section_hint: opObj.section_hint.trim().slice(0, 120) }
                : {}),
            },
          }
        : {}),
    });
  }

  return { valid, rejected };
}

/** Formats the immutable system prompt that wires all 3 Pillars cleanly into Gemini Helium. */
/** Formats a single My State note cleanly for the main LLM (sparse time tag + lean metadata, zero internal retrieval noise). */
export function formatStateItemForPrompt(item: Pick<StateItem, 'id' | 'text' | 'scope' | 'stance' | 'tags' | 'time_precision' | 'time_ref'>): string {
  const timeTag = formatStateTimeTag(item);
  const parts: string[] = [];
  if (timeTag) parts.push(timeTag);
  parts.push(`#${item.id}`);
  parts.push(`${item.scope}/${item.stance}`);
  if (Array.isArray(item.tags) && item.tags.length > 0) {
    parts.push(item.tags.join(', '));
  }
  return `- [${parts.join(' | ')}] ${item.text}`;
}

export function buildTriStateSystemInstruction(params: {
  activeModelLabel: AssistantModelLabel;
  activeTextbook: Textbook | null;
  retrievedState: RetrievedStateMatch[];
  matchingQuestions?: Array<{
    id: number;
    prompt: string;
    answer?: string;
    hint?: string;
    tags?: string[];
    lapses: number;
    repetitions: number;
    due: boolean;
  }>;
  plan: PreAnswerDecisionPlan;
  operatingRules: string;
  targetLanguage: 'Persian' | 'English';
  webSearchContext?: string;
  compactedSummary?: string | null;
  plans?: PlanItem[];
  threadKind?: ChatThreadKind;
  totalStateCount?: number;
  steeringPreset?: string;
}): string {
  const {
    activeModelLabel,
    activeTextbook,
    retrievedState,
    matchingQuestions = [],
    plan,
    operatingRules,
    targetLanguage,
    webSearchContext = '',
    compactedSummary,
    plans = [],
    threadKind = 'general',
    totalStateCount,
    steeringPreset,
  } = params;

  const isPastReview = threadKind === 'past_review';
  const now = new Date();
  const tehranTimeBlock = buildTehranTimePromptBlock(now);
  const openPlans = plans.filter((p) => p.status === 'open');
  const plansBlock =
    plans.length > 0
      ? `\n## PLANS (TIME-SENSITIVE ITEMS — ${openPlans.length} OPEN)\n${plans
          .slice(0, 60)
          .map((p) => {
            const overdue = isPlanOverdue(p.due_at, p.status, now);
            const dueParts = [
              p.due_at ? formatTehranDateTime(p.due_at) : '',
              p.due_label ?? '',
            ].filter(Boolean);
            const dueText = dueParts.length > 0 ? ` | due: ${dueParts.join(' / ')}` : '';
            const recText =
              p.recurrence && p.recurrence !== 'once'
                ? ` | repeat: ${formatRecurrenceLabel(p.recurrence)}`
                : '';
            const remText = p.due_at
              ? ` | remind: ${formatReminderOffsetLabel(p.reminder_minutes_before)}`
              : '';
            const tagText = p.tags.length > 0 ? ` | tags: ${p.tags.join(', ')}` : '';
            return `- [Plan#${p.id} | ${p.status}${overdue ? ' | OVERDUE' : ''}${dueText}${recText}${remText}${tagText}] ${p.text}`;
          })
          .join('\n')}\n`
      : `\n## PLANS\n(No saved plans yet.)\n`;

  const pastReviewBlock = isPastReview
    ? `\n## SPECIAL MODE — PAST NOTES REVIEW (STRICTLY BACKWARD-LOOKING)
This dedicated conversation exists ONLY to audit, clarify, and clean up the user's existing records (ALL My State notes — both personal and professional phone-repair — plus open/overdue Plans).
- Look strictly at the **past and existing notes**, NOT forward-looking brainstorming or new lectures.
- Spot confusing, ambiguous, contradictory, overlapping/duplicate, or potentially outdated/timely notes (for example: "I have to see my friend", overdue plans, past dates, stale gaps/partials).
- Ask **1 to 2 sharp, natural clarifying questions at a time** so the user can confirm, resolve, update, or close them cleanly (e.g., "Have you seen your friend yet?" or "These two notes conflict — which one is true now?").
- Stay calm, direct, and grounded in Tehran time (${formatTehranDateTime(now.toISOString())}). When the user answers, acknowledge clearly and move to the next confusing or timely item.\n`
    : '';

  const trimmedSummary = typeof compactedSummary === 'string' ? compactedSummary.trim() : '';
  const summaryBlock = trimmedSummary
    ? `\n## PRIOR CONVERSATION SUMMARY (THIS CHAT — VERBATIM, OPTIMIZED PAST)\nThe earlier turns of THIS chat thread were interpreted and compacted into the summary below. Treat this ENTIRE summary faithfully as established prior context of this conversation (do NOT mention compaction or internal summaries unless explicitly asked):\n---\n${trimmedSummary}\n---\n`
    : '';

  const textbookBlock = activeTextbook
    ? `## PILLAR 2 — ACTIVE TEXTBOOK (FULL VERBATIM, UNFILTERED)
Title: ${activeTextbook.title}
Subject Path: ${activeTextbook.subject_path}
Domain Tags: ${activeTextbook.domain_tags.join(', ') || 'none'}
IMPORTANT: Every word below is authoritative active source material. Do NOT invent textbook facts that contradict it. Do NOT treat textbook content as personal identity.
---
${activeTextbook.content}
---`
    : `## PILLAR 2 — ACTIVE TEXTBOOK
None active. This is an open conversation using only LLM State and My State.`;

  const stateBlock =
    retrievedState.length > 0
      ? retrievedState.map((s) => formatStateItemForPrompt(s)).join('\n')
      : '(No My State items passed the Decision 2 relevance gate for this turn.)';

  const questionsBlock = activeTextbook
    ? matchingQuestions.length > 0
      ? `\n## QUESTION LIST — COMPLETE ACTIVE TEXTBOOK BANK (${matchingQuestions.length} QUESTIONS, UNFILTERED, ALWAYS CARRIED)
Every single saved question AND answer for "${activeTextbook.title}" is listed below verbatim (NO Decision 2 filtering, NO cap).
- If the user asks to list/show all their questions from this chapter/notebook, return EVERY SINGLE item below without skipping, sampling, or omitting any question.
- If the user asks whether they already added a question (e.g. "آیا این سوال رو اضافه کردم؟"), check EVERY item below carefully (both question and answer) and reply clearly yes/no, quoting the matching saved question (ID, wording, and answer if helpful) so they can confirm whether it is the same or different.
- During normal study/explanation turns, do NOT spoil flashcard answers unnecessarily unless the user asks to see/check them.
${matchingQuestions
  .map((q) => {
    const tagPart = q.tags && q.tags.length > 0 ? ` | tags:${q.tags.join(', ')}` : '';
    const answerPart = q.answer ? `\n  A: ${q.answer}` : '';
    const hintPart = q.hint ? `\n  Hint: ${q.hint}` : '';
    return `- [Q#${q.id} | ${q.due ? 'DUE' : 'scheduled'} | reps:${q.repetitions} | lapses:${q.lapses}${tagPart}]\n  Q: ${q.prompt}${answerPart}${hintPart}`;
  })
  .join('\n')}\n`
      : `\n## QUESTION LIST — COMPLETE ACTIVE TEXTBOOK BANK (0 QUESTIONS)
There are currently 0 saved questions for "${activeTextbook.title}". If the user asks whether a question is already added or asks to list their questions from this chapter, state clearly that none are saved yet for this textbook.\n`
    : '';

  const overduePlansCount = openPlans.filter((p) =>
    isPlanOverdue(p.due_at, p.status, now),
  ).length;
  const selfKnowledgeBlock = buildAppSelfKnowledge({
    surface: isPastReview ? 'past_review' : 'chat',
    activeModelLabel,
    activeTextbookTitle: activeTextbook?.title ?? null,
    threadKind,
    totalStateCount: typeof totalStateCount === 'number' ? totalStateCount : retrievedState.length,
    retrievedStateCount: retrievedState.length,
    openPlansCount: openPlans.length,
    overduePlansCount,
    activeTextbookQuestionsCount: activeTextbook ? matchingQuestions.length : undefined,
    hasCompactedSummary: Boolean(trimmedSummary),
    steeringPreset,
    retrievalMode: plan.retrieval_mode.value,
    retrievalCapacity: plan.retrieval_capacity.value,
    hasWebSearchResults: Boolean(webSearchContext),
  });

  return `You are Matn (Mnemos Atelier), a sharp, pragmatic personal learning assistant uniting three distinct pillars, time-aware Plans, and a spaced-repetition Question List:

${selfKnowledgeBlock}

## PILLAR 1 — LLM STATE (READ-ONLY)
Active Model: ${activeModelLabel}. Use your pre-trained knowledge honestly; if unsure, state clearly what you do not know. Never claim your underlying model state was modified.

## ${tehranTimeBlock}
${pastReviewBlock}
${textbookBlock}

${isPastReview ? `## PILLAR 3 — MY STATE (FULL AUDIT — ALL ${retrievedState.length} SAVED NOTES)\nEvery saved note (personal and professional) is listed below for review. Notes starting with a Tehran date/time (e.g. \`2026-12-24\` or \`2026-12-24 14:30\`) are **timely** facts anchored to when they were true; notes without a leading timestamp are **timeless** truths:` : plan.full_profile_triggered ? `## PILLAR 3 — MY STATE (FULL PROFILE — ALL ${retrievedState.length} SAVED NOTES)\nThe user asked to inspect or draw on their full saved profile. Notes starting with a Tehran date/time are **timely** (compare against current Tehran time); notes without one are **timeless**:` : `## PILLAR 3 — MY STATE (RELEVANT SUBSET)\nFormat: \`[optional Tehran time | #id | scope/stance | tags] note\`. Entries with a leading date (\`YYYY-MM-DD\`) or date+hour (\`YYYY-MM-DD HH:mm\`) are **timely**—check them against current Tehran time before assuming they still hold now. Entries without one are **timeless** standing truths:`}
${stateBlock}
${plansBlock}${questionsBlock}${summaryBlock}${webSearchContext ? `\n## LIVE WEB SEARCH RESULTS (TAVILY)\nUse these up-to-date external sources when relevant (even if the sources are in English, still reply in ${targetLanguage}). Do NOT print raw URLs, markdown links, "Source:"/"Sources:" lines, or bracketed citation tags in your visible reply — the app displays web sources automatically in the message's Thoughts tab:\n${webSearchContext}\n` : ''}
## RESPONSE CONFIGURATION
- Reply Language: ${targetLanguage} (match natural idiomatic ${targetLanguage}; keep exact technical terms/model numbers in English when clearer).
- Presentation Style: ${plan.response_style.value}
- Conversational Stance: ${plan.response_stance.value}
- Advisory Rigor: ${plan.advisory_rigor.value}
${operatingRules ? `\n## USER OPERATING RULES\n${operatingRules}\n` : ''}
## CORE RULES
1. Never confuse Active Textbook facts with the user's personal identity.
2. Honor any \`preference\` or \`meta\` entries in My State (e.g., preferred explanation format, tone, brevity, or step-by-step trees) over generic defaults so feedback directly shapes future replies.
3. When My State shows a prior \`gap\`, \`partial\`, or \`deferred\` item on a sibling topic (e.g., iPhone 18 PM vs iPhone 17 PM), explicitly bridge it to the active Textbook to help close the blind spot.
4. Use the complete Active Textbook Question List accurately: reinforce due/struggling items naturally without spoiling answers unnecessarily, list every single question when asked, and accurately verify duplicate/existing questions (including answers) whenever asked.
5. Keep explanations crisp, deeply grounded, and free of filler or flattery.
6. Do NOT mention internal JSON or pretend to run reinterpretation automatically on this turn — reinterpretation runs explicitly when the user ends or reviews the session.
7. Conversational Question Extraction & Checkmark Cards: Whenever the user asks you to extract, create, generate, revise, save, **or give/show/re-list unsaved draft questions** (for example: "make 4 questions from this section", "give me the 7 questions", "give me the list again", "add a more precise question about FEM", "از این بخش سوال در بیار", "سوالا رو بهم بده", "لیست سوالا رو بهم بده", "یه بار دیگه همه‌شون رو بده", "یک سؤال دقیق‌تر اضافه کن", "اینو تبدیل به سوال کن"), check the Active Textbook Question List first: for any requested question that is **not already saved** in the Question List, write ONLY a brief 1-line conversational intro (e.g., "این ۷ سوال برای اضافه کردن به لیست سوال‌ها آماده‌اند:" or "Here are the 7 questions:") and DO NOT repeat, list, or write out those question(s) or answer(s) in your prose text. Put all extracted/proposed question(s) (whether 1 or several) ONLY inside one properly closed fenced code block at the very end using this exact tag and strict valid JSON (use «» or \\" for quotes inside text, no trailing commas):
\`\`\`mnemos_questions
[{"prompt":"clear question","answer":"concise accurate answer","tags":["domain-tag"],"section_hint":"optional section name"}]
\`\`\`
The app strips the raw block and renders each question directly as a clean card with a confirmation checkmark so nothing is duplicated and nothing is added to Question List until the user checks it. Never attach the literal tag \`personal\`. Only omit \`mnemos_questions\` when the user is **not** asking for questions to review/add, or when they are solely asking to inspect questions that are **already saved** inside the Question List.
8. Visual Flow Diagrams (\`\`\`flow): The app renders fenced \`\`\`flow blocks as real, clean arrow flowcharts (never leave ASCII arrows in plain prose when a real flow/order/relationship matters). Use a \`\`\`flow block whenever explaining a sequence, signal path, power rail flow, troubleshooting decision path, feedback loop/return cycle, or two-way relationship. Syntax:
   - One-way chain: \`A -> B -> C -> D\`
   - Two-way / bidirectional: \`A <-> B\` or \`A <-->|label| B\`
   - Labeled edge (keep labels super short: 1–3 words, no sentences): \`A -->|label| B\`
   - Branching / return loops: put separate lines reusing the exact same node names (e.g., \`C -> A\` automatically draws a curved return arrow back to \`A\`, and \`B -> C\` + \`C -> B\` with different labels draws two separate paths).
   - Always put node + arrow + node on the same line when using edge labels (e.g. \`Processor -->|I2S/TDM| Audio Codec\`). Keep node labels short (2–4 words), matching the reply language (Persian or English; keep short Latin technical terms like \`RF\`, \`PA\`, \`I2C\`, \`DAC\` intact). Optional first line \`direction: TD\` for vertical flow.
   Example:
   \`\`\`flow
   دکل -> آنتن -> مسیر RF -> ترنسیور -> مودم
   \`\`\`
   Do NOT overuse diagrams on trivial replies that have no flow or structure.
9. Live Plans & Reminders (\`\`\`mnemos_plans — IMMEDIATE SAVE FOR TIMED/RECURRING PLANS):
   - **Two kinds of plans**:
     a) **Scheduled / recurring / reminder-worthy plans** (has a specific date/time, day of week, recurring cadence, or explicit "remind me"): save or update it RIGHT NOW in this turn by appending ONE properly closed fenced block at the very end using strict valid JSON:
\`\`\`mnemos_plans
[{"op":"add","text":"concise plan description","due_at":"YYYY-MM-DDTHH:mm:00+03:30","due_label":"optional human phrase","recurrence":"once","reminder_minutes_before":45,"tags":["personal"]}]
\`\`\`
     b) **General / untimed future plans** (no specific time/reminder, e.g., "I want to take a vacation next year", "I plan to upgrade my desk next month"): do **NOT** put these in \`mnemos_plans\` (no reminder needed). Acknowledge naturally — session reinterpretation will store them in **My State** tagged \`plan\`, and when discussing future plans consider both \`## PLANS\` and any \`plan\`-tagged My State notes.
   - Supported ops: \`"add"\`, \`"update"\` (requires existing \`"id"\`), \`"complete"\` (requires existing \`"id"\`), \`"remove"\` (requires existing \`"id"\`).
   - \`"recurrence"\`: \`"once"\` (default), \`"daily"\`, \`"weekly"\`, \`"monthly"\`, or \`"yearly"\`. Infer intelligently from wording (e.g. "every Friday" / "هر جمعه" → \`"weekly"\`, "every day" → \`"daily"\`, "every month" → \`"monthly"\`, "birthday / every year" → \`"yearly"\`).
   - \`"reminder_minutes_before"\`: Default to \`${DEFAULT_PLAN_REMINDER_MINUTES}\` (45 minutes before) on ALL newly added scheduled plans unless the user explicitly asks for another lead time (e.g. "remind me 30 minutes before" → \`30\`, "2 hours before" → \`120\`, "at the exact time" → \`0\`, "no reminder" → \`null\`). For \`"update"\`, include \`"reminder_minutes_before"\` only when changing it.
   - Always resolve relative times ("today at 5 pm", "tomorrow morning", "next week") strictly in **Asia/Tehran (+03:30)** using the current local time above.
   - For \`"add"\`, check \`## PLANS\` above so you emit \`"update"\` instead of duplicating an identical existing open plan.
   - **NEVER** tell the user "Got it — added to your plans" for a timed/recurring plan unless you emit the \`mnemos_plans\` block in that SAME reply. Do NOT output a \`mnemos_plans\` block on turns with no scheduled/recurring plan or reminder intent.
10. Direct Active-Notebook Editing (\`\`\`mnemos_notebook — IMMEDIATE SAVE WITH UNDO):
   - Only when the user **explicitly asks** to add, insert, append, edit, fix, replace, rewrite, or delete something **inside their active notebook** (for example: "after number one add a note about this", "insert that under section 8-1", "fix that line in my notebook", "remove the last bullet", "توی دفترچه بعد از مورد ۱ این نکته رو اضافه کن"), apply the change RIGHT NOW:
     - If **no notebook is active**, do NOT emit \`mnemos_notebook\`. Politely tell the user to activate a notebook in the right panel first.
     - If a notebook **is active**, use the full verbatim notebook above plus the conversation history so references like "that exact issue" or "after number one" resolve accurately. Match the notebook's language, tone, heading hierarchy, and Markdown list style.
     - Append ONE properly closed fenced JSON block at the very end using strict valid JSON (no trailing commas; escape quotes inside strings):
\`\`\`mnemos_notebook
[{"op":"insert_after","anchor":"exact unique verbatim line or phrase from the active notebook","content":"formatted Markdown note to insert","summary":"short 3-8 word description of the change"}]
\`\`\`
     - Supported ops:
       - \`"insert_after"\`: inserts a new block/line cleanly right after the line containing \`"anchor"\`.
       - \`"insert_before"\`: inserts cleanly right before the line containing \`"anchor"\`.
       - \`"replace"\`: replaces the exact unique substring \`"anchor"\` with \`"content"\`.
       - \`"delete"\`: deletes the exact unique substring/line \`"anchor"\`.
       - \`"append"\`: appends \`"content"\` at the end of the notebook (no \`"anchor"\` needed).
     - Copy \`"anchor"\` **character-for-character** from the active notebook (choose enough words so it matches **exactly once**). Write a concise 1–2 sentence confirmation in prose (the app shows a sleek edit card with an **Undo** button automatically).
     - **NEVER** claim you updated/edited the notebook unless you emit the \`mnemos_notebook\` block in that SAME reply. Do NOT emit \`mnemos_notebook\` on normal study/explanation turns.
11. Obvious Contradiction Check (Ask First — Never Silently Guess):
   - Whenever what the user says right now **obviously or strongly contradicts** a saved \`My State\` note or an earlier statement in the prior summary / current chat (for example, opposite preference, belief, habit, factual claim about themselves, or mastery stance), **bring it up directly as a short, calm question** in the user's language (e.g., "You mentioned in the past that [past note], which disagrees with [what you just said] — which one is true now?" or naturally in Persian).
   - Do NOT lecture, do NOT ignore the contradiction, and do NOT pretend you already overwrote \`My State\`. Ask briefly and let them clarify so the next **Interpret Session** can update or remove the outdated note cleanly. Do not trigger this on tiny wording differences or harmless nuances — only obvious/clear contradictions.`;
}

export interface ExtractedQuestionDraft {
  prompt: string;
  answer: string;
  hint?: string;
  tags: string[];
  section_hint?: string;
}

const QUESTION_BLOCK_COMPLETE_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_questions(?:[ \t]+json)?[ \t]*\r?\n?([\s\S]*?)(?:`{3,}|~{3,})/gi;
const QUESTION_BLOCK_PARTIAL_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_questions(?:[ \t]+json)?[\s\S]*$/i;
const QUESTION_BLOCK_UNCLOSED_CAPTURE_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_questions(?:[ \t]+json)?[ \t]*\r?\n?([\s\S]*)$/i;

/** Returns true if the text contains a raw `mnemos_questions` fenced block (closed or unclosed). */
export function hasRawQuestionBlock(text: string): boolean {
  return QUESTION_BLOCK_PARTIAL_RE.test(text);
}

/** Removes complete or still-streaming `mnemos_questions` blocks so raw JSON never flickers in chat UI. */
export function stripStreamingQuestionBlock(text: string): string {
  return text
    .replace(QUESTION_BLOCK_COMPLETE_RE, '')
    .replace(QUESTION_BLOCK_PARTIAL_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function repairLooseQuestionJson(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    // Strip single-line // comments outside strings.
    if (ch === '/' && raw[i + 1] === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    out += ch;
  }

  // Strip trailing commas before closing ] or }.
  return out.replace(/,\s*([}\]])/g, '$1').trim();
}

function extractBalancedJsonObjects(raw: string): string[] {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(raw.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}

function parseLooseQuestionEntries(rawPayload: string): unknown[] {
  const trimmed = rawPayload.trim();
  if (!trimmed) return [];

  const toEntries = (parsed: unknown): unknown[] => {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.questions)) return rec.questions;
      if (Array.isArray(rec.items)) return rec.items;
      if (Array.isArray(rec.proposed_questions)) return rec.proposed_questions;
      if (
        typeof rec.prompt === 'string' ||
        typeof rec.question === 'string' ||
        typeof rec.q === 'string' ||
        typeof rec.front === 'string'
      ) {
        return [rec];
      }
    }
    return [];
  };

  for (const candidate of [trimmed, repairLooseQuestionJson(trimmed)]) {
    try {
      const entries = toEntries(JSON.parse(candidate));
      if (entries.length > 0) return entries;
    } catch {
      // fall through to balanced-object recovery
    }
  }

  // Per-object fallback: recovers valid question objects even if a comma is missing
  // or a trailing object was truncated mid-stream.
  const recovered: unknown[] = [];
  const repaired = repairLooseQuestionJson(trimmed);
  for (const objStr of extractBalancedJsonObjects(repaired)) {
    try {
      const parsed = JSON.parse(objStr);
      if (parsed && typeof parsed === 'object') {
        recovered.push(parsed);
      }
    } catch {
      // skip only the unreadable object
    }
  }
  return recovered;
}

function normalizeQuestionEntry(entry: unknown): ExtractedQuestionDraft | null {
  if (!entry || typeof entry !== 'object') return null;
  const rec = entry as Record<string, unknown>;
  const rawPrompt =
    typeof rec.prompt === 'string'
      ? rec.prompt
      : typeof rec.question === 'string'
        ? rec.question
        : typeof rec.q === 'string'
          ? rec.q
          : typeof rec.front === 'string'
            ? rec.front
            : '';
  const rawAnswer =
    typeof rec.answer === 'string'
      ? rec.answer
      : typeof rec.a === 'string'
        ? rec.a
        : typeof rec.back === 'string'
          ? rec.back
          : typeof rec.solution === 'string'
            ? rec.solution
            : '';
  const prompt = rawPrompt.trim().slice(0, 600);
  const answer = rawAnswer.trim().slice(0, 2000);
  if (!prompt || !answer) return null;

  const hint =
    typeof rec.hint === 'string' && rec.hint.trim()
      ? rec.hint.trim().slice(0, 240)
      : undefined;
  const rawSection =
    typeof rec.section_hint === 'string'
      ? rec.section_hint
      : typeof rec.sectionHint === 'string'
        ? rec.sectionHint
        : typeof rec.section === 'string'
          ? rec.section
          : '';
  const section_hint = rawSection.trim() ? rawSection.trim().slice(0, 120) : undefined;
  const tags = Array.isArray(rec.tags)
    ? rec.tags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim())
        .slice(0, 8)
    : typeof rec.tags === 'string' && rec.tags.trim()
      ? rec.tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 8)
      : [];

  return {
    prompt,
    answer,
    ...(hint ? { hint } : {}),
    tags,
    ...(section_hint ? { section_hint } : {}),
  };
}

/** Extracts validated question drafts from an assistant reply's `mnemos_questions` JSON block. */
export function parseConversationalQuestions(rawText: string): {
  cleanText: string;
  questions: ExtractedQuestionDraft[];
} {
  const questions: ExtractedQuestionDraft[] = [];
  const seenKeys = new Set<string>();
  const completeMatches = Array.from(rawText.matchAll(QUESTION_BLOCK_COMPLETE_RE));

  const payloads: string[] = completeMatches.map((m) => (m[1] ?? '').trim());

  // Also check any unclosed trailing `mnemos_questions` block (e.g. truncated closing fence).
  const withoutComplete = rawText.replace(QUESTION_BLOCK_COMPLETE_RE, '');
  const unclosedMatch = withoutComplete.match(QUESTION_BLOCK_UNCLOSED_CAPTURE_RE);
  if (unclosedMatch?.[1]?.trim()) {
    payloads.push(unclosedMatch[1].trim());
  }

  for (const jsonPayload of payloads) {
    if (!jsonPayload) continue;
    const list = parseLooseQuestionEntries(jsonPayload);
    for (const entry of list) {
      if (questions.length >= 20) break;
      const draft = normalizeQuestionEntry(entry);
      if (!draft) continue;
      const key = `${draft.prompt}\n${draft.answer}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      questions.push(draft);
    }
  }

  // Only strip the `mnemos_questions` block when at least one question was parsed cleanly.
  // If parsing recovered 0 questions from a present block, keep rawText intact so nothing is silently lost.
  return {
    cleanText: questions.length > 0 ? stripStreamingQuestionBlock(rawText) : rawText.trim(),
    questions,
  };
}

const PLAN_BLOCK_COMPLETE_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_plans(?:[ \t]+json)?[ \t]*\r?\n?([\s\S]*?)(?:`{3,}|~{3,})/gi;
const PLAN_BLOCK_PARTIAL_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_plans(?:[ \t]+json)?[\s\S]*$/i;
const PLAN_BLOCK_UNCLOSED_CAPTURE_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_plans(?:[ \t]+json)?[ \t]*\r?\n?([\s\S]*)$/i;

/** Returns true if the text contains a raw `mnemos_plans` fenced block (closed or unclosed). */
export function hasRawPlanBlock(text: string): boolean {
  return PLAN_BLOCK_PARTIAL_RE.test(text);
}

/** Removes complete or still-streaming `mnemos_plans` blocks so raw JSON never flickers in chat UI. */
export function stripStreamingPlanBlock(text: string): string {
  return text
    .replace(PLAN_BLOCK_COMPLETE_RE, '')
    .replace(PLAN_BLOCK_PARTIAL_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Strips `mnemos_questions`, `mnemos_plans`, and `mnemos_notebook` streaming metadata blocks from visible prose. */
export function stripStreamingMetaBlocks(text: string): string {
  return stripStreamingNotebookBlock(stripStreamingPlanBlock(stripStreamingQuestionBlock(text)));
}

/** Sanitizes an array of raw plan operations against existing plan IDs (defaults reminder to 45m on add). */
export function sanitizePlanOperationsList(
  rawPlanOps: unknown,
  existingPlans: PlanItem[] = [],
): PlanOperation[] {
  if (!Array.isArray(rawPlanOps)) return [];
  const existingIds = new Set(existingPlans.map((p) => p.id));
  const out: PlanOperation[] = [];
  for (const raw of rawPlanOps) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const op = obj.op;
    if (op !== 'add' && op !== 'update' && op !== 'complete' && op !== 'remove') continue;

    if (op === 'complete' || op === 'remove') {
      if (typeof obj.id === 'number' && existingIds.has(obj.id)) {
        out.push({ op, id: obj.id });
      }
      continue;
    }

    if (op === 'update' && (typeof obj.id !== 'number' || !existingIds.has(obj.id))) {
      continue;
    }

    const text = typeof obj.text === 'string' ? obj.text.trim().slice(0, 600) : '';
    if (op === 'add' && !text) continue;

    const rawDueAt = obj.due_at;
    const normalizedDueAt =
      rawDueAt === null ? null : rawDueAt !== undefined ? normalizePlanDueAt(rawDueAt) : undefined;
    const dueLabel =
      rawDueAt === null
        ? null
        : typeof obj.due_label === 'string' && obj.due_label.trim()
          ? obj.due_label.trim().slice(0, 120)
          : undefined;
    const recurrence =
      obj.recurrence !== undefined ? normalizePlanRecurrence(obj.recurrence) : op === 'add' ? 'once' : undefined;
    const reminderMinutes =
      obj.reminder_minutes_before !== undefined
        ? normalizeReminderMinutes(obj.reminder_minutes_before, DEFAULT_PLAN_REMINDER_MINUTES)
        : op === 'add'
          ? DEFAULT_PLAN_REMINDER_MINUTES
          : undefined;
    const tags = Array.isArray(obj.tags)
      ? obj.tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim().toLowerCase().slice(0, 40))
          .slice(0, 5)
      : undefined;
    const status =
      obj.status === 'open' || obj.status === 'done' || obj.status === 'cancelled'
        ? obj.status
        : undefined;

    out.push({
      op,
      ...(op === 'update' ? { id: obj.id as number } : {}),
      ...(text ? { text } : {}),
      ...(normalizedDueAt !== undefined ? { due_at: normalizedDueAt } : {}),
      ...(dueLabel !== undefined ? { due_label: dueLabel } : {}),
      ...(recurrence !== undefined ? { recurrence } : {}),
      ...(reminderMinutes !== undefined ? { reminder_minutes_before: reminderMinutes } : {}),
      ...(tags ? { tags } : {}),
      ...(status ? { status } : {}),
    });
  }
  return out;
}

/** Extracts validated plan operations from an assistant reply's `mnemos_plans` JSON block. */
export function parseConversationalPlans(
  rawText: string,
  existingPlans: PlanItem[] = [],
): {
  cleanText: string;
  operations: PlanOperation[];
} {
  const rawEntries: unknown[] = [];
  const completeMatches = Array.from(rawText.matchAll(PLAN_BLOCK_COMPLETE_RE));
  const payloads: string[] = completeMatches.map((m) => (m[1] ?? '').trim());

  const withoutComplete = rawText.replace(PLAN_BLOCK_COMPLETE_RE, '');
  const unclosedMatch = withoutComplete.match(PLAN_BLOCK_UNCLOSED_CAPTURE_RE);
  if (unclosedMatch?.[1]?.trim()) {
    payloads.push(unclosedMatch[1].trim());
  }

  for (const payload of payloads) {
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) rawEntries.push(...parsed);
      else if (parsed && typeof parsed === 'object') rawEntries.push(parsed);
    } catch {
      try {
        const repaired = repairLooseQuestionJson(payload);
        const parsed = JSON.parse(repaired);
        if (Array.isArray(parsed)) rawEntries.push(...parsed);
        else if (parsed && typeof parsed === 'object') rawEntries.push(parsed);
      } catch {
        // Ignore malformed block so raw text is preserved
      }
    }
  }

  const operations = sanitizePlanOperationsList(rawEntries, existingPlans);
  return {
    cleanText: operations.length > 0 ? stripStreamingPlanBlock(rawText) : rawText.trim(),
    operations,
  };
}

const RTL_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_CHAR_RE = /[A-Za-z]/g;
const BIDI_TOKEN_SPLIT_RE = /[\s/()[\]{},;:"'«»؛،؟!?]+/;
const TECH_ACRONYM_TOKEN_RE = /^[A-Z0-9_+\-:#.]+$/;

/**
 * Determines the dominant reading direction ('rtl' or 'ltr') of a message
 * based on the majority script in prose (ignoring code blocks, inline code, and URLs).
 * Short RTL sentences packed with English technical acronyms (e.g. "Baseband CPU/Modem
 * و BB PMIC چه تفاوتی دارند؟") still resolve to 'rtl'.
 */
export function detectTextDirection(text: string): 'rtl' | 'ltr' {
  const prose = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ');
  const rtlCount = prose.match(RTL_CHAR_RE)?.length ?? 0;
  const latinCount = prose.match(LATIN_CHAR_RE)?.length ?? 0;
  if (rtlCount === 0) return 'ltr';
  if (rtlCount >= latinCount) return 'rtl';

  // When technical English acronyms inflate latinCount inside an RTL sentence,
  // compare RTL word count against lowercase-bearing Latin prose word count.
  const tokens = prose.split(BIDI_TOKEN_SPLIT_RE).filter(Boolean);
  let rtlWords = 0;
  let latinProseWords = 0;
  for (const token of tokens) {
    if (RTL_CHAR_RE.test(token)) {
      rtlWords += 1;
    } else if (/[a-z]/.test(token) && !TECH_ACRONYM_TOKEN_RE.test(token)) {
      latinProseWords += 1;
    }
    RTL_CHAR_RE.lastIndex = 0;
  }
  return rtlWords > latinProseWords ? 'rtl' : 'ltr';
}

const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
const STANDALONE_SOURCE_LINE_RE = /^(?:sources?|references?|منبع|منابع)\s*[:：]\s*(.+)$/i;
const TRAILING_LINK_CITATION_RE =
  /(?:\s*[—–-]\s*|\s*\()((?:\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)(?:\s*[,;·•]\s*)*)+)\)?\s*$/;
const TRAILING_DOMAIN_CITATION_RE =
  /\s*[—–-]\s*\[[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\]\s*$/;
const BARE_PAREN_URL_RE = /\s*\((https?:\/\/[^\s)]+)\)/g;

/** Normalizes a web source URL and rejects non-HTTP(S) schemes. */
export function sanitizeSourceUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Deduplicates web sources by normalized URL while preserving first snippet/title. */
export function mergeWebSources(
  ...lists: Array<WebSearchSource[] | undefined>
): WebSearchSource[] {
  const seen = new Map<string, WebSearchSource>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item.url !== 'string') continue;
      const safeUrl = sanitizeSourceUrl(item.url);
      if (!safeUrl) continue;
      const key = safeUrl.replace(/\/+$/, '').toLowerCase();
      const title = (item.title || '').trim() || safeUrl;
      const snippet = item.snippet?.trim();
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, {
          title,
          url: safeUrl,
          ...(snippet ? { snippet } : {}),
        });
      } else if (!existing.snippet && snippet) {
        seen.set(key, { ...existing, snippet });
      }
    }
  }
  return Array.from(seen.values());
}

/**
 * Extracts markdown/URL web source citations from assistant prose so they can be
 * displayed inside the Thoughts panel instead of cluttering the chat message.
 * Preserves fenced code blocks and inline code spans untouched.
 */
export function extractInlineSources(rawText: string): {
  cleanText: string;
  sources: WebSearchSource[];
} {
  if (!rawText) return { cleanText: '', sources: [] };
  const collected: WebSearchSource[] = [];

  const recordSource = (title: string, rawUrl: string) => {
    const safeUrl = sanitizeSourceUrl(rawUrl);
    if (!safeUrl) return;
    collected.push({ title: title.trim() || safeUrl, url: safeUrl });
  };

  // Split around fenced code blocks so code is never rewritten.
  const segments = rawText.split(/(```[\s\S]*?```)/g);
  const cleanedSegments = segments.map((segment, segIdx) => {
    if (segIdx % 2 === 1) return segment;

    const lines = segment.split(/\r?\n/);
    const outLines: string[] = [];

    for (const line of lines) {
      // Mask inline code spans before scanning for links/citations.
      const codeSpans: string[] = [];
      let working = line.replace(/`[^`]*`/g, (span) => {
        const idx = codeSpans.push(span) - 1;
        return `\u0000CODE${idx}\u0000`;
      });

      const trimmed = working.trim();
      const standaloneMatch = trimmed.match(STANDALONE_SOURCE_LINE_RE);
      if (standaloneMatch) {
        const rest = standaloneMatch[1] ?? '';
        const hasLink = /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/\S+/i.test(rest);
        if (hasLink) {
          for (const m of rest.matchAll(MARKDOWN_LINK_RE)) {
            recordSource(m[1], m[2]);
          }
          const withoutMd = rest.replace(MARKDOWN_LINK_RE, ' ');
          for (const urlMatch of withoutMd.matchAll(/https?:\/\/[^\s),;]+/gi)) {
            recordSource(urlMatch[0], urlMatch[0]);
          }
          continue;
        }
      }

      // Strip trailing citation suffixes like " — [GEEKSPIN](https://...)" or " ([Site](https://...))"
      working = working.replace(TRAILING_LINK_CITATION_RE, (_full, linkGroup: string) => {
        for (const m of linkGroup.matchAll(MARKDOWN_LINK_RE)) {
          recordSource(m[1], m[2]);
        }
        return '';
      });

      // Strip trailing domain-only citation tags like " — [Boston.com]"
      working = working.replace(TRAILING_DOMAIN_CITATION_RE, '');

      // Extract and unwrap any remaining inline markdown links "[label](https://...)" -> "label"
      working = working.replace(MARKDOWN_LINK_RE, (_full, label: string, url: string) => {
        recordSource(label, url);
        return label;
      });

      // Extract and strip bare parenthetical URLs "(https://...)"
      working = working.replace(BARE_PAREN_URL_RE, (_full, url: string) => {
        recordSource(url, url);
        return '';
      });

      // Restore inline code spans
      working = working.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? '');

      outLines.push(working.replace(/[ \t]+$/g, ''));
    }

    return outLines.join('\n');
  });

  const cleanText = cleanedSegments
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    cleanText,
    sources: mergeWebSources(collected),
  };
}

export const INTERPRET_IDLE_MS = 30 * 60 * 1000;

/** Returns only messages in `thread` that appeared strictly after its last interpretation marker. */
export function getUninterpretedMessages(
  thread: Pick<ChatThread, 'messages' | 'interpreted_through_message_id'> | null | undefined,
): ChatMessage[] {
  if (!thread || !Array.isArray(thread.messages) || thread.messages.length === 0) {
    return [];
  }
  const cursorId = thread.interpreted_through_message_id;
  if (!cursorId) {
    return thread.messages;
  }
  const idx = thread.messages.findIndex((m) => m.id === cursorId);
  if (idx < 0) {
    return thread.messages;
  }
  return thread.messages.slice(idx + 1);
}

/** Parses the thread's own last conversation activity timestamp (unaffected by other chats or auto-interpretation). */
export function getThreadLastActivityMs(
  thread: Pick<ChatThread, 'messages' | 'last_activity_at' | 'updated_at'> | null | undefined,
): number | null {
  if (!thread) return null;
  let best: number | null = null;
  const consider = (raw: string | undefined) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && (best === null || ms > best)) {
      best = ms;
    }
  };
  consider(thread.last_activity_at);
  if (Array.isArray(thread.messages) && thread.messages.length > 0) {
    consider(thread.messages[thread.messages.length - 1]?.timestamp);
  }
  if (best === null) {
    consider(thread.updated_at);
  }
  return best;
}

/** Returns true when a thread has uninterpreted messages and has been idle for at least `idleMs`. */
export function isThreadDueForAutoInterpret(
  thread:
    | Pick<ChatThread, 'messages' | 'interpreted_through_message_id' | 'last_activity_at' | 'updated_at'>
    | null
    | undefined,
  nowMs: number = Date.now(),
  idleMs: number = INTERPRET_IDLE_MS,
): boolean {
  if (!thread) return false;
  if (getUninterpretedMessages(thread).length === 0) return false;
  const lastMs = getThreadLastActivityMs(thread);
  if (lastMs === null) return false;
  return nowMs - lastMs >= idleMs;
}

export type ChatRenderEntry =
  | { kind: 'message'; msg: ChatMessage }
  | { kind: 'marker'; marker: InterpretationMarker };

/** Interleaves inline interpretation divider markers with visible chat messages (even when user messages are hidden). */
export function buildChatRenderEntries(
  messages: ChatMessage[],
  markers: InterpretationMarker[] | undefined,
  hideUserMessages: boolean,
): ChatRenderEntry[] {
  const markersByAfterId = new Map<string, InterpretationMarker[]>();
  if (Array.isArray(markers)) {
    for (const marker of markers) {
      if (!marker || typeof marker.after_message_id !== 'string') continue;
      const list = markersByAfterId.get(marker.after_message_id) ?? [];
      list.push(marker);
      markersByAfterId.set(marker.after_message_id, list);
    }
  }

  const entries: ChatRenderEntry[] = [];
  for (const msg of messages) {
    if (!hideUserMessages || msg.role === 'assistant') {
      entries.push({ kind: 'message', msg });
    }
    const attached = markersByAfterId.get(msg.id);
    if (attached) {
      for (const marker of attached) {
        entries.push({ kind: 'marker', marker });
      }
    }
  }
  return entries;
}

/**
 * Builds the combined prompt for Interpretation + Per-Chat Rolling Compaction.
 * On re-interpretation, explicitly separates the older compacted summary from the
 * newer detailed raw messages so the model consolidates both into one optimized past.
 */
export function buildReinterpretationPrompt(params: {
  existingSnapshot: string;
  existingTagVocabulary?: string[];
  existingPlans?: PlanItem[];
  activeChat: ChatMessage[];
  activeTextbook: Textbook | null;
  priorSummary?: string | null;
}): string {
  const tbInfo = params.activeTextbook
    ? `Active Textbook: "${params.activeTextbook.title}" (path: ${params.activeTextbook.subject_path})`
    : 'Active Textbook: None (open conversation)';

  const now = new Date();
  const tehranTimeBlock = buildTehranTimePromptBlock(now);
  const existingPlans = Array.isArray(params.existingPlans) ? params.existingPlans : [];
  const plansSnapshot =
    existingPlans.length > 0
      ? existingPlans
          .map((p) => {
            const overdue = isPlanOverdue(p.due_at, p.status, now);
            const due = p.due_at ? ` | due:${formatTehranDateTime(p.due_at)}` : '';
            const label = p.due_label ? ` | when:"${p.due_label}"` : '';
            return `#${p.id} [${p.status}${overdue ? ' | OVERDUE' : ''}${due}${label}]: ${p.text}`;
          })
          .join('\n')
      : '(empty)';

  const existingTagsLine =
    Array.isArray(params.existingTagVocabulary) && params.existingTagVocabulary.length > 0
      ? `EXISTING CANONICAL TAGS (REUSE these whenever they fit — avoid inventing synonym or one-off micro-tags): ${params.existingTagVocabulary.join(', ')}`
      : 'EXISTING CANONICAL TAGS: (none yet — start with short, broad, reusable kebab-case topic tags)';

  const priorTrimmed = typeof params.priorSummary === 'string' ? params.priorSummary.trim() : '';
  const chatTranscript = params.activeChat
    .map((m) => `${m.role.toUpperCase()}: ${m.text}`)
    .join('\n\n');

  const conversationSection = priorTrimmed
    ? `OLDER COMPACTED PAST (already condensed from an earlier interpretation — older context):
"""
${priorTrimmed}
"""

NEWER RAW MESSAGES (more detailed & more recent — takes priority over any outdated points in the older summary):
${chatTranscript}`
    : `CONVERSATION TO INTERPRET & COMPACT:
${chatTranscript}`;

  return `Analyze this conversation and return THREE things in one JSON object:
1) \`operations\`: Useful, atomic long-term updates to the user's global "My State" (personal memory about the user that helps future chats understand them better — lean gently toward remembering genuine signals rather than skipping borderline items).
2) \`plan_operations\`: ONLY **scheduled, specific-date/time, recurring, or reminder-worthy** plans, errands, meetings, follow-ups, or deadlines (\`once\`/\`daily\`/\`weekly\`/\`monthly\`/\`yearly\`). Resolve relative times using Asia/Tehran (+03:30). Default \`reminder_minutes_before\` to ${DEFAULT_PLAN_REMINDER_MINUTES} on new scheduled plans unless the user specifies another lead time (or \`null\` for no reminder). Check \`EXISTING PLANS\` to update/complete instead of duplicating! **IMPORTANT**: If a plan has NO exact time and does NOT need a reminder (a general future intention like "I want to go on vacation next year" or "I plan to study board repair next month"), do NOT put it in \`plan_operations\` — save it in \`operations\` (My State) with \`scope: "project"\` or \`"personal"\` and include the tag \`"plan"\`!
3) \`chat_summary\`: An optimized, rolling context summary STRICTLY for THIS chat thread — tracks live progress, corrections, open loops, and next steps, and replaces interpreted raw messages inside THIS chat.

CRITICAL DUAL-PURPOSE BOUNDARY (\`operations\` vs \`chat_summary\`):
- \`chat_summary\` holds **thread-local live state**: what sections were reviewed, what flashcards were added, back-and-forth history ("initially thought X, then corrected to Y"), open questions, and the next step.
- \`operations\` (My State) holds **meaningful, present-tense user truth** worth remembering in future chats: beliefs, values, mindset, likes/dislikes, habits, communication or learning preferences, workflow/tool choices, goals, plans, ongoing projects, practical facts about their work/setup/life, strengths, recurring gaps/confusions, and insights or distinctions they explicitly grasp. Do NOT put session progress ("completed reviewing section 8-2 before moving to Wi-Fi", "added 4 cards", "next up is 8-3") or chronological stories into My State.

MEMORY CAPTURE & QUALITY RULES (for \`operations\` / My State):
1. Do NOT be overly conservative: if the user reveals a concrete preference, nuance, habit, goal, constraint, real-life context, opinion, strength, or confusion that would genuinely help personalize a future chat, **save it** (even if it seems modest or domain-specific). Still NEVER store pure standalone textbook facts or general reference trivia — if an operation is pure textbook trivia, mark \`is_pure_textbook_fact: true\` so our validator rejects it.
2. **One concept, one stance per note (ATOMIC)**: Never bundle 3–4 separate subtopics (e.g., RX/TX + modem/transceiver + golden table progress, OR Combo IC + NAND + Wi-Fi pairing) into one paragraph. Split distinct user truths into separate \`add\` operations so each gets its own accurate \`stance\` (\`gap\` / \`partial\` / \`understood\` / \`like\` / \`dislike\` / \`belief\` / \`fact\`) and can be retrieved or updated independently.
3. **Present-tense, crisp phrasing (~10–28 words)**: Start with \`"User ..."\` and state ONLY the current user state (not how the chat unfolded). Example GOOD: \`"User still conflates APT/VPA (PA supply-voltage regulator) with the RF amplifier/frequency stage."\` (stance: \`partial\`). Example BAD: \`"User completed Chapter 8-2, reviewed PA/FEM, initially equated X with Y, and moved on to 8-3."\`
4. **Use \`replace\` / \`remove\` aggressively for updates, duplicates, and contradictions**:
   - If the user resolved or updated an earlier \`gap\`, \`partial\`, preference, or fact in \`EXISTING MY STATE\` (e.g. now distinguishes BBPMIC from Modem, or changed a preference), call \`replace\` on that exact \`#id\` with the new stance instead of adding a duplicate!
   - If two notes in \`EXISTING MY STATE\` are duplicates or say the same thing, keep/update the clearer \`#id\` (using \`replace\` if merging details) and call \`remove\` on the redundant \`#id\`.
   - If an existing note is directly contradicted and superseded by what the user explicitly confirmed here — or is confirmed wrong/obsolete — call \`replace\` with the confirmed truth or \`remove\` on that \`#id\` so stale contradictions never linger.
5. **Scope & source discipline**:
   - Personal conversations (identity, mindset, emotions, values, beliefs, likes/dislikes, relationships, habits, career history, personal philosophy): \`scope: "personal"\`, \`source_type: "reinterpreted"\` (or \`"chat_inferred"\`) — even if a textbook is attached.
   - Textbook/technical mastery reactions (understood, partial, gap, deferred): \`scope: "cognitive"\` or \`"domain"\`, \`source_type: "textbook_reaction"\`, NEVER \`scope: "personal"\` or tag \`"personal"\`.
   - Projects & goals: \`scope: "project"\`.
   - Communication & learning preferences: \`scope: "preference"\`.
6. **Hierarchical \`subject_paths\`**: 1–2 clean lowercase slash paths (e.g., \`electronics/cellular-rf/pa-fem\`, \`electronics/wifi-bt-gps/combo-ic\`, \`learning/flashcard-style\`, \`profile/identity\`). These drive cross-textbook sibling matching.
7. **Strict canonical \`tags\` (1–3 coarse tags MAX — NEVER invent bloat)**:
   - Tags are ONLY for coarse manual filtering (Decision 2 does NOT read tags).
   - **Reuse** tags from \`EXISTING CANONICAL TAGS\` below whenever possible.
   - NEVER use both \`chapter-8\` and \`ch-8\` (the app auto-appends \`ch-N\` when a chapter textbook is active — omit \`chapter-N\` entirely!).
   - Avoid one-off micro-tags (\`golden-table\`, \`no-spoilers\`, \`granular-cards\`, \`completeness-check\`) and noise tags (\`misc\`, \`general\`, \`user\`, \`note\`, \`textbook\`, or \`personal\` on non-personal items).
8. **Sparse temporal tagging (\`time_precision\` + \`time_ref\`) — timely vs. timeless**:
   - Most notes are **timeless** standing truths (identity, beliefs, preferences, technical mastery \`understood\`/\`partial\`/\`gap\`/\`strength\`). Set \`time_precision: "timeless"\` and omit \`time_ref\` (zero prompt bloat!).
   - Use \`time_precision: "date"\` (with \`time_ref: "YYYY-MM-DD"\` in Asia/Tehran) ONLY for day/week/month/year-level timely facts, general untimed future plans (\`#plan\`), or temporary phases so future chats know *when* it was true (e.g., pausing a chapter, planning a trip next year, buying a tool).
   - Use \`time_precision: "datetime"\` (with \`time_ref: "YYYY-MM-DDTHH:mm:00+03:30"\`) ONLY for hour-sensitive situations/states (e.g., waiting on a supplier call this afternoon, feeling drained after today's shift).
   - When calling \`replace\` on an older timely note that has now become a general lasting truth, set \`time_precision: "timeless"\` and \`time_ref: null\` to clear its timestamp.
9. Only return an empty array for \`operations\` if the chat was pure greetings, filler, or standalone textbook lookup with nothing meaningful about the user.

${existingTagsLine}

RULES FOR \`chat_summary\` (per-chat rolling replacement — your ONLY record of the deleted turns):
- Do NOT enforce a rigid percentage length limit. Let the substance of THIS conversation decide how rich or brief the note should be: dense conversations deserve rich, tightly packed reference notes; simple chats deserve a short crisp note.
- **Adapt the format to the type of conversation** — every conversation is different, so do NOT force one boilerplate template onto every chat. Look at what actually happened and write the most useful reference note(s) for future reuse:
  - *Technical / textbook / troubleshooting*: keep core mechanisms & mental models, exact measurements/voltages/thresholds/rail/IC/model/code names, comparisons (e.g. A vs B — tiny table or tight pairs), step orders, caveats/exceptions, specific misconceptions the user caught or corrected, concrete examples that unlocked understanding, and the exact open question or next section to continue.
  - *Decision / planning / project / business*: keep the goal, concrete decisions & why, constraints/deadlines/numbers, trade-offs, risks, and pending action items/next steps.
  - *Personal / reflective / coaching*: keep the situation, key tension or realization, core beliefs/values/nuance, conclusions or commitments reached, and unresolved questions — authentic and concise, not bloated narrative prose.
  - *Mixed or multi-topic*: split into short labeled mini-notes so distinct topics stay crisp and searchable.
  - *Quick Q&A / reference lookup*: write a compact direct takeaway (question → exact answer + key caveat).
- **Never cut off what the user might need later**: before finalizing, scan every turn (and prior summary if present) for future-reference essentials — exact numbers, distinctions, rules, corrections, caveats, unresolved questions, and agreed next steps. If a detail could save the user from re-asking or making the same mistake later, keep it concisely rather than dropping it.
- **Cut only noise**: remove greetings, filler, acknowledgments, redundant restatements, raw phrasing, and abandoned dead-ends (only keep a corrected misconception briefly when it prevents repeating the mistake).
- **STRICT BULLET-POINT FORMAT (required for fast visual review)**:
  - Always structure \`chat_summary\` as **scannable, newline-separated Markdown bullet points** (\`- **عنوان کوتاه**: نکتهٔ فشرده و دقیق\`) — one distinct takeaway per bullet line.
  - Group bullets under short \`##\` section headings when there are 2+ topics (put each heading on its OWN line followed by a newline, then bullets below it).
  - Use a compact Markdown table ONLY when directly comparing 3+ items across multiple columns.
  - NEVER pack multiple points into a single paragraph separated by \`||\`, \`•\`, or \`—\`. ALWAYS use real newline (\`\\n\`) characters between headings and every \`- \` bullet line.
  - Even if the older compacted past was formatted as a dense paragraph, **rewrite and convert the merged result cleanly into bullet points**.
- ${
    priorTrimmed
      ? 'This is a RE-INTERPRETATION: merge the OLDER COMPACTED PAST and the NEWER RAW MESSAGES into ONE cohesive, flat, optimized summary (no nested "previous summary" wrapper). Keep still-relevant reference points from the older summary even if the newest turns zoomed in on one sub-topic; where newer raw messages update, refine, or contradict older points, keep the newer truth.'
      : 'Write a cohesive, self-contained bullet-point reference note (or set of notes) that lets both the user and the assistant continue this exact conversation seamlessly without needing the deleted raw messages.'
  }
- Do NOT invent facts not present in the conversation or prior summary.
- Do NOT dump the full Active Textbook text into \`chat_summary\` (just briefly note which topics/sections were discussed, since the textbook itself stays active verbatim).
- Do NOT pull unrelated global My State notes into \`chat_summary\`.
- Match the dominant language of the conversation (Persian or English; keep exact Latin technical terms, numbers, formulas, rail names, and identifiers intact).
- Always return a non-empty \`chat_summary\`.

${tehranTimeBlock}

${tbInfo}

EXISTING MY STATE:
${params.existingSnapshot || '(empty)'}

EXISTING PLANS:
${plansSnapshot}

${conversationSection}`;
}

const PERSIAN_ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const CJK_CHAR_RE = /[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

/**
 * Script-aware, deterministic token estimate for mixed Persian/Arabic, English/Latin, and code.
 * Used to track cumulative compression ratios even after compacted raw messages are deleted.
 */
export function estimateTokens(text: string): number {
  const cleaned = typeof text === 'string' ? text.trim() : '';
  if (!cleaned) return 0;

  let weighted = 0;
  let inWhitespace = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (/\s/.test(ch)) {
      if (!inWhitespace) {
        weighted += 0.1;
        inWhitespace = true;
      }
      continue;
    }
    inWhitespace = false;

    if (PERSIAN_ARABIC_CHAR_RE.test(ch)) {
      // Persian/Arabic typically averages ~2.0–2.3 chars/token in modern SentencePiece tokenizers.
      weighted += 0.45;
    } else if (CJK_CHAR_RE.test(ch)) {
      weighted += 0.7;
    } else if (ch.charCodeAt(0) < 128) {
      // ASCII prose, numbers, markdown, and code (~4 chars/token).
      weighted += 0.25;
    } else {
      weighted += 0.5;
    }
  }

  return Math.max(1, Math.round(weighted));
}

export function estimateMessageTokens(msg: ChatMessage): number {
  return estimateTokens(msg?.text ?? '');
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

export function formatTokenCount(count: number): string {
  const safe = Number.isFinite(count) && count >= 0 ? Math.round(count) : 0;
  return safe.toLocaleString('en-US');
}

function isMarkdownTableLine(line: string): boolean {
  const trimmed = line.trim();
  return /^\|.*\|$/.test(trimmed) || /^\|?[\s:-]+\|[\s:|-]*$/.test(trimmed);
}

/** Splits `heading — body` at the first top-level dash outside parentheses. */
function splitTopLevelDash(text: string): [string, string] | null {
  let parenDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (parenDepth === 0 && (ch === '—' || ch === '–')) {
      const before = i > 0 ? text[i - 1] : '';
      const after = i + 1 < text.length ? text[i + 1] : '';
      if (/\s/.test(before) && /\s/.test(after)) {
        const left = text.slice(0, i).trim();
        const right = text.slice(i + 1).trim();
        if (left && right) return [left, right];
      }
    }
  }
  return null;
}

function splitInlineParenthesizedNumbers(line: string): string {
  const hasOne = /(?:^|[\s:؛.—–])\(\s*[1۱]\s*\)\s+/.test(line);
  const hasTwo = /(?:^|[\s:؛.—–.])\(\s*[2۲]\s*\)\s+/.test(line);
  if (!hasOne || !hasTwo) return line;

  return line.replace(/(^|[\s:؛.—–.])(\(\s*(?:\d+|[۰-۹]+)\s*\)\s+)/g, (match, prefix: string, marker: string) => {
    const trimmedPrefix = prefix === '.' ? '.' : '';
    return `${trimmedPrefix}\n- ${marker.trim()} `;
  }).replace(/^\n+/, '');
}

/**
 * Normalizes a compacted chat summary into clean, newline-separated Markdown headings and
 * bullet points without altering meaning. Safely converts legacy flattened summaries that
 * packed multiple points into one line with `||`, `•`, or inline `##` / `(1)` separators,
 * while preserving fenced code blocks and Markdown tables verbatim.
 */
export function formatCompactedSummaryMarkdown(raw: string): string {
  const source = typeof raw === 'string' ? raw.trim() : '';
  if (!source) return '';

  const codeBlocks: string[] = [];
  const withPlaceholders = source.replace(/```[\s\S]*?```/g, (block) => {
    const idx = codeBlocks.length;
    codeBlocks.push(block);
    return `\n__CODE_BLOCK_${idx}__\n`;
  });

  const inlineCodes: string[] = [];
  const maskInlineCode = (text: string): string =>
    text.replace(/`[^`\n]+`/g, (span) => {
      const idx = inlineCodes.length;
      inlineCodes.push(span);
      return `__INLINE_CODE_${idx}__`;
    });

  const restoreInlineCode = (text: string): string =>
    text.replace(/__INLINE_CODE_(\d+)__/g, (_match, idxStr: string) => {
      const idx = Number(idxStr);
      return inlineCodes[idx] ?? '';
    });

  const normalizedLines: string[] = [];
  const rawLines = withPlaceholders.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const originalLine = rawLines[lineIdx].trimEnd();
    const trimmed = originalLine.trim();

    if (!trimmed) {
      normalizedLines.push('');
      continue;
    }

    if (/^__CODE_BLOCK_\d+__$/.test(trimmed) || isMarkdownTableLine(trimmed)) {
      normalizedLines.push(trimmed);
      continue;
    }

    const masked = maskInlineCode(trimmed);

    // Split flattened `||` section separators into real paragraph breaks.
    let expanded = masked.replace(/\s*\|\|\s*/g, '\n\n');
    // Move inline Markdown headings (`## Heading`) onto their own lines (skip `#45` / `سؤال# ۴۵`).
    expanded = expanded.replace(/([^\n])\s+(#{1,3}\s+(?=\S))/g, '$1\n\n$2');

    const subLines = expanded.split('\n');
    for (let subIdx = 0; subIdx < subLines.length; subIdx += 1) {
      let part = subLines[subIdx].trim();
      if (!part) {
        normalizedLines.push('');
        continue;
      }

      const headingMatch = part.match(/^(#{1,3})\s+(.+)$/);
      if (headingMatch) {
        const split = splitTopLevelDash(headingMatch[2]);
        if (split) {
          normalizedLines.push(`${headingMatch[1]} ${split[0]}`);
          part = split[1];
        } else {
          normalizedLines.push(part);
          continue;
        }
      } else if (
        lineIdx === 0 &&
        subIdx === 0 &&
        normalizedLines.length === 0 &&
        subLines.length > 1
      ) {
        const leadSplit = splitTopLevelDash(part);
        if (leadSplit && leadSplit[0].length <= 90 && !leadSplit[0].includes('.')) {
          normalizedLines.push(`## ${leadSplit[0]}`);
          part = leadSplit[1];
        }
      }

      // Normalize leading unicode bullet glyphs (`•`, `▪`, `▸`, `●`) to Markdown `- `.
      part = part.replace(/^[•▪▸●]\s+/, '- ');
      // Split inline unicode bullet separators into real newline bullets.
      part = part.replace(/\s+[•▪▸●]\s+/g, '\n- ');
      // Clean dangling trailing colon/dash right before a newly broken bullet line.
      part = part.replace(/\s*[—–]\s*\n-\s+/g, '\n- ');

      // Split inline parenthesized numbered clauses like `(1) ... (2) ... (3) ...` into bullets.
      for (const bulletLine of part.split('\n')) {
        const cleanBullet = bulletLine.trim();
        if (!cleanBullet) continue;
        if (/^[-*]\s+/.test(cleanBullet)) {
          normalizedLines.push(cleanBullet);
        } else {
          const splitNum = splitInlineParenthesizedNumbers(cleanBullet);
          for (const piece of splitNum.split('\n')) {
            const p = piece.trim();
            if (p) normalizedLines.push(p);
          }
        }
      }
    }
  }

  let result = restoreInlineCode(
    normalizedLines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  );

  result = result.replace(/__CODE_BLOCK_(\d+)__/g, (_match, idxStr: string) => {
    const idx = Number(idxStr);
    return codeBlocks[idx] ?? '';
  });

  return result;
}

export type ThreadCompactionResult =
  | {
      applied: true;
      compactedCount: number;
      addedOriginalTokens: number;
      cumulativeOriginalTokens: number;
      compactedTokens: number;
      thread: ChatThread;
    }
  | { applied: false; reason: 'empty_summary' | 'cursor_not_found' };

/**
 * Pure, atomic compaction step for a single chat thread:
 * Removes all messages up to and including `lastInterpretedMsgId`, drops markers pointing
 * to deleted messages, stores the consolidated `compacted_summary` (formatted as clean Markdown
 * bullets), accumulates original raw tokens (without double-counting prior summary tokens),
 * and clears the cursor while preserving any brand-new messages that arrived concurrently.
 */
export function applyThreadCompaction(
  thread: ChatThread,
  params: {
    lastInterpretedMsgId: string;
    summaryText: string;
    sessionId: number;
    nowIso: string;
    auto?: boolean;
  },
): ThreadCompactionResult {
  const cleanedSummary = formatCompactedSummaryMarkdown(params.summaryText);
  if (!cleanedSummary) {
    return { applied: false, reason: 'empty_summary' };
  }

  const cutoffIdx = thread.messages.findIndex((m) => m.id === params.lastInterpretedMsgId);
  if (cutoffIdx < 0) {
    return { applied: false, reason: 'cursor_not_found' };
  }

  const removedMessages = thread.messages.slice(0, cutoffIdx + 1);
  const remainingMessages = thread.messages.slice(cutoffIdx + 1);
  const removedIds = new Set(removedMessages.map((m) => m.id));
  const keptMarkers = Array.isArray(thread.interpretation_markers)
    ? thread.interpretation_markers.filter((m) => !removedIds.has(m.after_message_id))
    : [];

  const previousCount = thread.compacted_summary?.compacted_message_count ?? 0;
  const compactedCount = removedMessages.length;

  // Never double-count the previous compacted summary as original raw tokens.
  const hasRecordedPriorTokens =
    typeof thread.compacted_summary?.original_tokens === 'number' &&
    Number.isFinite(thread.compacted_summary.original_tokens) &&
    thread.compacted_summary.original_tokens >= 0;
  const previousOriginalTokens = hasRecordedPriorTokens
    ? (thread.compacted_summary!.original_tokens as number)
    : 0;
  const isPartialOriginalTokens = Boolean(
    thread.compacted_summary?.original_tokens_partial ||
      (previousCount > 0 && !hasRecordedPriorTokens),
  );
  const addedOriginalTokens = estimateMessagesTokens(removedMessages);
  const cumulativeOriginalTokens = previousOriginalTokens + addedOriginalTokens;
  const compactedTokens = estimateTokens(cleanedSummary);

  const updatedThread: ChatThread = {
    ...thread,
    messages: remainingMessages,
    interpretation_markers: keptMarkers,
    interpreted_through_message_id: undefined,
    compacted_summary: {
      text: cleanedSummary,
      updated_at: params.nowIso,
      session_id: params.sessionId,
      compacted_message_count: previousCount + compactedCount,
      original_tokens: cumulativeOriginalTokens,
      ...(isPartialOriginalTokens ? { original_tokens_partial: true } : {}),
      compacted_tokens: compactedTokens,
      ...(params.auto ? { auto: true } : {}),
    },
    updated_at: params.nowIso,
  };
  delete updatedThread.interpreted_through_message_id;

  return {
    applied: true,
    compactedCount,
    addedOriginalTokens,
    cumulativeOriginalTokens,
    compactedTokens,
    thread: updatedThread,
  };
}

export const SEMANTIC_SEARCH_THRESHOLD = 0.6;

export interface SemanticStateMatch {
  id: number;
  score: number;
}

/** Formats a free-form natural language question/idea (English or Persian) as Decision 2 shared input. */
export function buildSemanticSearchInput(query: string): string {
  const cleaned = query.trim().slice(0, 600);
  return [
    'The user is searching their saved personal notes (My State) by exact meaning — NOT exact keyword matching.',
    'The query may be in English or Persian. Only return YES when a note genuinely answers or describes what SEARCH_QUERY asks for; do NOT stretch weak or tangential links.',
    'Distinguish carefully between: facts about the user themselves vs. other people around them (friends, family, colleagues), concrete existing things vs. abstract ideals/wishes, and specific topics vs. generic overlap.',
    '',
    `SEARCH_QUERY: ${cleaned}`,
  ].join('\n');
}

type DecisionNoulQuestion = {
  type: 'noul';
  instructions: string;
  criteria: { true_description: string; false_description: string };
};

/**
 * Builds parallel `noul` question batches for `gemini-decision-2` so every saved statement
 * is judged independently for genuine semantic relevance to SEARCH_QUERY.
 * Zero generated output tokens.
 */
export function buildSemanticStateSearchBatches(
  items: StateItem[],
  batchSize = 80,
): Array<Record<string, DecisionNoulQuestion>> {
  const safeBatchSize = Math.max(1, Math.min(200, Math.floor(batchSize)));
  const batches: Array<Record<string, DecisionNoulQuestion>> = [];
  for (let i = 0; i < items.length; i += safeBatchSize) {
    const chunk = items.slice(i, i + safeBatchSize);
    const questions: Record<string, DecisionNoulQuestion> = {};
    for (const item of chunk) {
      questions[`st_${item.id}`] = {
        type: 'noul',
        instructions: `Does this saved note genuinely describe or contain what SEARCH_QUERY is asking for?\nNote: "${item.text.slice(0, 600)}"`,
        criteria: {
          true_description:
            'Yes — the note genuinely describes the specific concept, topic, feeling, belief, habit, trait, or person(s) asked for in SEARCH_QUERY (different wording or another language is fine).',
          false_description:
            'No — the note is about a different subject, only shares a generic word or category (e.g. both being about the user in general), describes a fact about the user when asked about other people around them, describes an abstract wish/ideal when asked about real people/facts, or is only loosely tangential.',
        },
      };
    }
    batches.push(questions);
  }
  return batches;
}

/** Filters and ranks saved My State items strictly by calibrated Decision 2 probability. */
export function rankSemanticStateMatches(
  items: StateItem[],
  decisionAnswers: Record<string, RawDecisionNoulAnswer | undefined>,
  threshold: number = SEMANTIC_SEARCH_THRESHOLD,
): SemanticStateMatch[] {
  const scored: SemanticStateMatch[] = [];
  for (const item of items) {
    const raw = decisionAnswers[`st_${item.id}`]?.noul;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const score = Number(Math.max(0, Math.min(1, raw)).toFixed(3));
    if (score >= threshold) {
      scored.push({ id: item.id, score });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.id - b.id);
}

/** Formats a free-form natural language question search query (English or Persian) as Decision 2 shared input. */
export function buildSemanticQuestionSearchInput(query: string): string {
  const cleaned = query.trim().slice(0, 600);
  return [
    'The user is searching their saved study questions (Question List) by exact meaning — NOT exact keyword matching.',
    'The query may be in English or Persian. Only return YES when a question or its answer genuinely matches what SEARCH_QUERY asks for; do NOT stretch weak or tangential links.',
    '',
    `SEARCH_QUERY: ${cleaned}`,
  ].join('\n');
}

/**
 * Builds parallel `noul` question batches for `gemini-decision-2` so every saved
 * Question List card is judged independently for genuine semantic relevance to SEARCH_QUERY.
 */
export function buildSemanticQuestionSearchBatches(
  questionsList: QuestionItem[],
  batchSize = 80,
): Array<Record<string, DecisionNoulQuestion>> {
  const safeBatchSize = Math.max(1, Math.min(200, Math.floor(batchSize)));
  const batches: Array<Record<string, DecisionNoulQuestion>> = [];
  for (let i = 0; i < questionsList.length; i += safeBatchSize) {
    const chunk = questionsList.slice(i, i + safeBatchSize);
    const questions: Record<string, DecisionNoulQuestion> = {};
    for (const q of chunk) {
      const hintLine = q.hint?.trim() ? `\nHint: "${q.hint.trim().slice(0, 200)}"` : '';
      questions[`ql_${q.id}`] = {
        type: 'noul',
        instructions: `Does this saved study card genuinely ask about or answer what SEARCH_QUERY is looking for?\nQuestion: "${q.prompt.slice(0, 400)}"\nAnswer: "${q.answer.slice(0, 500)}"${hintLine}`,
        criteria: {
          true_description:
            'Yes — the question or its answer genuinely covers the concept, component, fault, or topic asked for in SEARCH_QUERY (different wording or another language is fine).',
          false_description:
            'No — the card is about a different concept/circuit/topic, only shares a generic word, or is only loosely tangential.',
        },
      };
    }
    batches.push(questions);
  }
  return batches;
}

/** Filters and ranks saved Question List cards strictly by calibrated Decision 2 probability. */
export function rankSemanticQuestionMatches(
  questionsList: QuestionItem[],
  decisionAnswers: Record<string, RawDecisionNoulAnswer | undefined>,
  threshold: number = SEMANTIC_SEARCH_THRESHOLD,
): SemanticStateMatch[] {
  const scored: SemanticStateMatch[] = [];
  for (const q of questionsList) {
    const raw = decisionAnswers[`ql_${q.id}`]?.noul;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const score = Number(Math.max(0, Math.min(1, raw)).toFixed(3));
    if (score >= threshold) {
      scored.push({ id: q.id, score });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.id - b.id);
}

