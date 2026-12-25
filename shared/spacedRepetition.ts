import type {
  QuestionItem,
  QuestionSource,
  QuestionStage,
  ReviewGrade,
  StateItem,
  StateStance,
  TextbookRef,
} from './types.ts';
import { normalizeSubjectPaths, normalizeTagList } from './tagging.ts';

export const DEFAULT_EASE_FACTOR = 2.5;
export const MIN_EASE_FACTOR = 1.3;
export const MAX_REVIEW_HISTORY = 20;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export interface QuestionStageMeta {
  id: QuestionStage;
  label: string;
  shortLabel: string;
  durationMs: number | null;
}

export const QUESTION_STAGES: readonly QuestionStageMeta[] = [
  { id: '2m', label: '2 min', shortLabel: '2m', durationMs: 2 * MS_PER_MINUTE },
  { id: '20m', label: '20 min', shortLabel: '20m', durationMs: 20 * MS_PER_MINUTE },
  { id: '2h', label: '2 hours', shortLabel: '2h', durationMs: 2 * MS_PER_HOUR },
  { id: '1d', label: '1 day', shortLabel: '1d', durationMs: 1 * MS_PER_DAY },
  { id: '3d', label: '3 days', shortLabel: '3d', durationMs: 3 * MS_PER_DAY },
  { id: '1w', label: '1 week', shortLabel: '1w', durationMs: 7 * MS_PER_DAY },
  { id: '2w', label: '2 weeks', shortLabel: '2w', durationMs: 14 * MS_PER_DAY },
  { id: '1mo', label: '1 month', shortLabel: '1mo', durationMs: 30 * MS_PER_DAY },
  { id: 'mastered', label: 'Mastered', shortLabel: 'Mastered', durationMs: null },
] as const;

const STAGE_BY_ID = new Map<QuestionStage, QuestionStageMeta>(
  QUESTION_STAGES.map((s) => [s.id, s]),
);

export function isValidQuestionStage(value: unknown): value is QuestionStage {
  return typeof value === 'string' && STAGE_BY_ID.has(value as QuestionStage);
}

export function getQuestionStageMeta(stage: QuestionStage): QuestionStageMeta {
  return STAGE_BY_ID.get(stage) ?? QUESTION_STAGES[0];
}

export function getQuestionStage(
  item: Pick<QuestionItem, 'stage' | 'repetitions' | 'interval_days' | 'lapses' | 'last_grade'>,
): QuestionStage {
  if (isValidQuestionStage(item.stage)) return item.stage;
  if (item.repetitions >= 3 && item.interval_days >= 14) return 'mastered';
  if (item.interval_days >= 30) return '1mo';
  if (item.interval_days >= 14) return '2w';
  if (item.interval_days >= 7) return '1w';
  if (item.interval_days >= 3) return '3d';
  if (item.interval_days >= 1) return '1d';
  return '2m';
}

export function applyQuestionStage(
  item: QuestionItem,
  stage: QuestionStage,
  now: Date = new Date(),
): QuestionItem {
  const meta = getQuestionStageMeta(stage);
  const nowIso = now.toISOString();
  const isMastered = stage === 'mastered';
  const dueAt = isMastered
    ? new Date(now.getTime() + 3650 * MS_PER_DAY).toISOString()
    : new Date(now.getTime() + (meta.durationMs ?? 2 * MS_PER_MINUTE)).toISOString();
  const intervalDays = isMastered
    ? Math.max(30, item.interval_days)
    : Math.max(0, Number(((meta.durationMs ?? 0) / MS_PER_DAY).toFixed(4)));
  const isReset = stage === '2m';
  const nextReps = isMastered ? Math.max(3, item.repetitions + 1) : isReset ? 0 : item.repetitions + 1;
  const nextLapses = isReset && item.last_reviewed_at ? item.lapses + 1 : item.lapses;
  const grade: ReviewGrade = isMastered
    ? 'easy'
    : isReset
      ? 'again'
      : stage === '20m' || stage === '2h'
        ? 'hard'
        : 'good';

  return {
    ...item,
    stage,
    repetitions: nextReps,
    interval_days: intervalDays,
    lapses: nextLapses,
    due_at: dueAt,
    last_reviewed_at: nowIso,
    last_grade: grade,
    review_history: [
      ...item.review_history,
      {
        reviewed_at: nowIso,
        grade,
        interval_days_after: intervalDays,
        ease_after: item.ease_factor,
      },
    ].slice(-MAX_REVIEW_HISTORY),
    updated_at: nowIso,
  };
}

export interface QuestionStageSummary {
  stage: QuestionStage;
  label: string;
  shortLabel: string;
  total: number;
  due: number;
  nextDueAt: string | null;
}

export function summarizeQuestionStages(
  questions: QuestionItem[],
  now: Date = new Date(),
): QuestionStageSummary[] {
  const buckets = new Map<QuestionStage, QuestionStageSummary>();
  for (const s of QUESTION_STAGES) {
    buckets.set(s.id, {
      stage: s.id,
      label: s.label,
      shortLabel: s.shortLabel,
      total: 0,
      due: 0,
      nextDueAt: null,
    });
  }

  for (const q of questions) {
    const stage = getQuestionStage(q);
    const bucket = buckets.get(stage)!;
    bucket.total += 1;
    if (stage === 'mastered') continue;
    if (isQuestionDue(q, now)) {
      bucket.due += 1;
    } else if (!bucket.nextDueAt || new Date(q.due_at).getTime() < new Date(bucket.nextDueAt).getTime()) {
      bucket.nextDueAt = q.due_at;
    }
  }

  return QUESTION_STAGES.map((s) => buckets.get(s.id)!);
}

export function formatDurationUntil(targetIso: string | null, now: Date = new Date()): string {
  if (!targetIso) return '';
  const diffMs = new Date(targetIso).getTime() - now.getTime();
  if (diffMs <= 0) return 'now';
  const totalSec = Math.ceil(diffMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 && totalMin < 10 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const totalHr = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHr < 24) return remMin > 0 ? `${totalHr}h ${remMin}m` : `${totalHr}h`;
  const days = Math.floor(totalHr / 24);
  const remHr = totalHr % 24;
  return remHr > 0 ? `${days}d ${remHr}h` : `${days}d`;
}

/** Creates a brand-new SM-2 QuestionItem ready for immediate first review. */
export function createQuestionItem(input: {
  id: number;
  prompt: string;
  answer: string;
  hint?: string;
  source: QuestionSource;
  subject_paths: string[];
  tags: string[];
  textbook_ref?: TextbookRef;
  linked_state_id?: number;
  now?: Date;
}): QuestionItem {
  const nowDate = input.now ?? new Date();
  const iso = nowDate.toISOString();
  return {
    id: input.id,
    prompt: input.prompt.trim().slice(0, 800),
    answer: input.answer.trim().slice(0, 2000),
    ...(input.hint?.trim() ? { hint: input.hint.trim().slice(0, 400) } : {}),
    source: input.source,
    subject_paths: normalizeSubjectPaths(input.subject_paths),
    // Questions NEVER carry the `personal` tag
    tags: normalizeTagList(input.tags, {
      forbidPersonalTag: true,
      preserveExactTags: input.textbook_ref?.textbook_title ? [input.textbook_ref.textbook_title] : undefined,
    }),
    ...(input.textbook_ref ? { textbook_ref: input.textbook_ref } : {}),
    ...(typeof input.linked_state_id === 'number'
      ? { linked_state_id: input.linked_state_id }
      : {}),
    stage: '2m',
    repetitions: 0,
    interval_days: 0,
    ease_factor: DEFAULT_EASE_FACTOR,
    lapses: 0,
    due_at: iso,
    last_reviewed_at: null,
    last_grade: null,
    review_history: [],
    created_at: iso,
    updated_at: iso,
  };
}

/**
 * Pure SM-2 Spaced Repetition scheduler.
 * - `again`: reset reps to 0, increment lapses, schedule short 10-minute retry (0 days display, due soon).
 * - `hard`: modest interval growth, slight ease penalty.
 * - `good`: classic SM-2 schedule (1d -> 6d -> interval * ease).
 * - `easy`: accelerated interval + ease boost.
 */
export function computeNextReview(
  item: Pick<QuestionItem, 'repetitions' | 'interval_days' | 'ease_factor' | 'lapses'>,
  grade: ReviewGrade,
  now: Date = new Date(),
): {
  repetitions: number;
  interval_days: number;
  ease_factor: number;
  lapses: number;
  due_at: string;
} {
  let { repetitions, interval_days, ease_factor, lapses } = item;

  if (grade === 'again') {
    repetitions = 0;
    lapses += 1;
    interval_days = 0;
    ease_factor = Math.max(MIN_EASE_FACTOR, Number((ease_factor - 0.2).toFixed(2)));
    const due = new Date(now.getTime() + 10 * 60_000); // 10 min retry
    return {
      repetitions,
      interval_days,
      ease_factor,
      lapses,
      due_at: due.toISOString(),
    };
  }

  if (grade === 'hard') {
    if (repetitions === 0) {
      interval_days = 1;
      repetitions = 1;
    } else if (repetitions === 1) {
      interval_days = 3;
      repetitions = 2;
    } else {
      interval_days = Math.max(2, Math.round(interval_days * 1.2));
      repetitions += 1;
    }
    ease_factor = Math.max(MIN_EASE_FACTOR, Number((ease_factor - 0.15).toFixed(2)));
  } else if (grade === 'good') {
    if (repetitions === 0) {
      interval_days = 1;
    } else if (repetitions === 1) {
      interval_days = 6;
    } else {
      interval_days = Math.max(1, Math.round(interval_days * ease_factor));
    }
    repetitions += 1;
  } else {
    // easy
    if (repetitions === 0) {
      interval_days = 4;
    } else if (repetitions === 1) {
      interval_days = 10;
    } else {
      interval_days = Math.max(2, Math.round(interval_days * ease_factor * 1.3));
    }
    repetitions += 1;
    ease_factor = Math.min(3.2, Number((ease_factor + 0.15).toFixed(2)));
  }

  const due = new Date(now.getTime() + interval_days * MS_PER_DAY);
  return {
    repetitions,
    interval_days,
    ease_factor,
    lapses,
    due_at: due.toISOString(),
  };
}

/** Applies a review grade to a QuestionItem immutably. */
export function applyQuestionReview(
  item: QuestionItem,
  grade: ReviewGrade,
  now: Date = new Date(),
): QuestionItem {
  const next = computeNextReview(item, grade, now);
  const reviewedAt = now.toISOString();
  const nextHistory = [
    ...item.review_history,
    {
      reviewed_at: reviewedAt,
      grade,
      interval_days_after: next.interval_days,
      ease_after: next.ease_factor,
    },
  ].slice(-MAX_REVIEW_HISTORY);

  return {
    ...item,
    ...next,
    last_reviewed_at: reviewedAt,
    last_grade: grade,
    review_history: nextHistory,
    updated_at: reviewedAt,
  };
}

/** Preview human-readable next interval label for each SM-2 button. */
export function previewIntervalLabel(
  item: Pick<QuestionItem, 'repetitions' | 'interval_days' | 'ease_factor' | 'lapses'>,
  grade: ReviewGrade,
): string {
  if (grade === 'again') return '10m';
  const next = computeNextReview(item, grade, new Date('2026-01-01T00:00:00.000Z'));
  if (next.interval_days >= 30) {
    const months = (next.interval_days / 30).toFixed(1).replace(/\.0$/, '');
    return `${months}mo`;
  }
  return `${next.interval_days}d`;
}

export function isQuestionDue(item: QuestionItem, now: Date = new Date()): boolean {
  if (getQuestionStage(item) === 'mastered') return false;
  return new Date(item.due_at).getTime() <= now.getTime();
}

export function getMasteryStage(
  item: Pick<QuestionItem, 'stage' | 'repetitions' | 'interval_days' | 'lapses' | 'last_grade'>,
): 'new' | 'learning' | 'review' | 'mastered' {
  if (item.stage === 'mastered') return 'mastered';
  if (item.repetitions === 0 && item.lapses === 0 && !item.last_grade) return 'new';
  if (item.repetitions === 0 || item.interval_days < 3) return 'learning';
  if (item.repetitions >= 3 && item.interval_days >= 14) return 'mastered';
  return 'review';
}

export function summarizeQuestionQueue(questions: QuestionItem[], now: Date = new Date()) {
  let due = 0;
  let newCount = 0;
  let learning = 0;
  let mastered = 0;
  let struggling = 0;

  for (const q of questions) {
    if (isQuestionDue(q, now)) due += 1;
    const stage = getMasteryStage(q);
    if (stage === 'new') newCount += 1;
    else if (stage === 'learning') learning += 1;
    else if (stage === 'mastered') mastered += 1;
    if (q.lapses >= 2 || q.last_grade === 'again') struggling += 1;
  }

  return {
    total: questions.length,
    due,
    newCount,
    learning,
    mastered,
    struggling,
  };
}

/**
 * Bidirectional Loop: Question List -> My State
 * Determines whether a review result should update a linked `StateItem`'s stance.
 * - Repeated lapse (`again`) -> downgrade stance to `gap`
 * - Strong mastery (`repetitions >= 3 && interval_days >= 14`) -> promote to `understood`
 */
export function deriveStateStanceUpdateFromReview(
  updatedQuestion: QuestionItem,
  currentState: Pick<StateItem, 'stance'>,
): { shouldUpdate: boolean; nextStance?: StateStance; reason?: string } {
  if (updatedQuestion.last_grade === 'again' && currentState.stance !== 'gap') {
    return {
      shouldUpdate: true,
      nextStance: 'gap',
      reason: `Question #${updatedQuestion.id} missed during spaced repetition — flagged as gap.`,
    };
  }
  if (
    updatedQuestion.repetitions >= 3 &&
    updatedQuestion.interval_days >= 14 &&
    (currentState.stance === 'gap' || currentState.stance === 'partial' || currentState.stance === 'deferred')
  ) {
    return {
      shouldUpdate: true,
      nextStance: 'understood',
      reason: `Question #${updatedQuestion.id} mastered (${updatedQuestion.interval_days}d interval) — promoted to understood.`,
    };
  }
  if (
    updatedQuestion.repetitions >= 1 &&
    updatedQuestion.last_grade === 'good' &&
    currentState.stance === 'gap'
  ) {
    return {
      shouldUpdate: true,
      nextStance: 'partial',
      reason: `Question #${updatedQuestion.id} recalled correctly once — moved from gap to partial.`,
    };
  }
  return { shouldUpdate: false };
}
