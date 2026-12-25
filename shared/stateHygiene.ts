import type {
  ChatThread,
  ReinterpretationSession,
  StateItem,
  StateStance,
} from './types.ts';

export interface StateProvenance {
  createdSessionId: number;
  lastSessionId: number;
  threadId: string | null;
  threadTitle: string | null;
  threadExists: boolean;
  timestamp: string;
}

export type StateHygieneKind = 'duplicate' | 'conflict';

export interface StateHygienePair {
  id: string;
  kind: StateHygieneKind;
  reason: string;
  similarity: number;
  leftId: number;
  rightId: number;
}

export interface StateHygieneReport {
  duplicates: StateHygienePair[];
  conflicts: StateHygienePair[];
  flaggedIds: Set<number>;
}

const MAX_HYGIENE_PAIRS_PER_KIND = 20;

const STOP_WORDS = new Set([
  // English
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'about', 'by', 'from',
  'as', 'into', 'that', 'this', 'these', 'those', 'it', 'its', 'they',
  'them', 'their', 'he', 'she', 'his', 'her', 'and', 'or', 'but', 'if',
  'so', 'very', 'just', 'also', 'more', 'most', 'still', 'always', 'often',
  'has', 'have', 'had', 'do', 'does', 'did', 'will', 'would', 'should',
  'can', 'could', 'may', 'might', 'user', 'users', 'note', 'prefers',
  'wants', 'feels', 'thinks', 'knows', 'like', 'likes', 'used', 'using',
  'understands', 'understand', 'recognizes', 'recognize', 'distinguishes',
  'distinguish', 'identifies', 'confuses', 'conflates', 'initial', 'initially',
  'assumed', 'assumes', 'high', 'speed', 'lines', 'line', 'multi', 'pair',
  // Persian
  'از', 'به', 'در', 'با', 'برای', 'که', 'این', 'آن', 'یک', 'و', 'یا',
  'را', 'است', 'هست', 'بود', 'شد', 'می', 'تا', 'بر', 'روی', 'توی',
  'کاربر', 'خود', 'خودش', 'خیلی', 'همیشه', 'هنوز', 'فقط', 'هم', 'اگر',
  'اما', 'ولی', 'چون', 'پس', 'دارد', 'دارند', 'داره', 'میکند', 'می‌کند',
  'میشه', 'می‌شود', 'شود', 'کند', 'باید', 'تر', 'ترین', 'ها', 'های',
]);

const ENGLISH_NEGATION_RE =
  /\b(?:not|never|no|none|don't|dont|doesn't|doesnt|didn't|didnt|can't|cant|cannot|won't|wont|stop|stopped|avoid|avoids|quit|dislike|dislikes|hate|hates|unable|no longer|against)\b/i;

const PERSIAN_NEGATION_RE =
  /(?:^|\s)(?:نه|نیست|نیستم|ندارد|ندارم|نداره|نباید|نمیتواند|نمی‌تواند|نمیخواهد|نمی‌خواهد|نمیداند|نمی‌داند|نمیشناسد|نمی‌شناسد|نمی‌کنه|نمیکنه|نمی‌کند|نمیکند|نمی‌فهمد|نمیفهمد|متنفر|بدش|غلط|اشتباه|مخالف|ترک|دیگر\s+نه|دیگه\s+نه|اصلا\s+نه)(?:\s|$)/i;

function normalizeTextForCompare(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\u200E\u200F\uFEFF\u202A-\u202E]/g, '')
    .replace(/[\u064A\u0649]/g, '\u06CC')
    .replace(/\u0643/g, '\u06A9')
    .replace(/\u200C/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeTopic(raw: string): Set<string> {
  const norm = normalizeTextForCompare(raw);
  if (!norm) return new Set();
  const out = new Set<string>();
  for (const token of norm.split(' ')) {
    if (token.length < 2) continue;
    if (STOP_WORDS.has(token)) continue;
    out.add(token);
  }
  return out;
}

function hasNegationSignal(raw: string): boolean {
  const normalized = raw
    .replace(/[\u064A\u0649]/g, '\u06CC')
    .replace(/\u0643/g, '\u06A9');
  return ENGLISH_NEGATION_RE.test(normalized) || PERSIAN_NEGATION_RE.test(normalized);
}

function isOpposingStance(a: StateStance, b: StateStance): boolean {
  const masteryPositive = new Set<StateStance>(['understood', 'strength']);
  const masteryNegative = new Set<StateStance>(['gap']);
  if (
    (masteryPositive.has(a) && masteryNegative.has(b)) ||
    (masteryNegative.has(a) && masteryPositive.has(b))
  ) {
    return true;
  }
  if ((a === 'like' && b === 'dislike') || (a === 'dislike' && b === 'like')) {
    return true;
  }
  return false;
}

function sharesSubjectPathLeaf(a: StateItem, b: StateItem): boolean {
  if (!a.subject_paths.length || !b.subject_paths.length) return false;
  const setA = new Set(
    a.subject_paths.map((p) => p.trim().toLowerCase()).filter(Boolean),
  );
  for (const p of b.subject_paths) {
    const clean = p.trim().toLowerCase();
    if (clean && setA.has(clean)) return true;
  }
  return false;
}

function computeJaccard(a: Set<string>, b: Set<string>): { score: number; overlap: number } {
  if (a.size === 0 || b.size === 0) return { score: 0, overlap: 0 };
  let overlap = 0;
  for (const tok of a) {
    if (b.has(tok)) overlap += 1;
  }
  const union = a.size + b.size - overlap;
  return { score: union > 0 ? overlap / union : 0, overlap };
}

/**
 * Derives source chat/session provenance for every StateItem retroactively from
 * existing ReinterpretationSession audit logs (zero schema or Firestore rule changes).
 */
export function buildStateProvenanceMap(
  sessions: ReinterpretationSession[],
  threads: Array<Pick<ChatThread, 'id' | 'title'>>,
): Map<number, StateProvenance> {
  const threadTitleById = new Map<string, string>();
  for (const t of threads) {
    threadTitleById.set(t.id, t.title);
  }

  const provenance = new Map<number, StateProvenance>();
  const chronological = [...sessions].sort((a, b) => a.session_id - b.session_id);

  for (const s of chronological) {
    const threadId = s.thread_id ?? null;
    const liveTitle = threadId ? threadTitleById.get(threadId) : undefined;
    const threadExists = Boolean(threadId && liveTitle !== undefined);
    const threadTitle = liveTitle ?? s.thread_title ?? null;

    for (const added of s.added ?? []) {
      provenance.set(added.id, {
        createdSessionId: s.session_id,
        lastSessionId: s.session_id,
        threadId,
        threadTitle,
        threadExists,
        timestamp: s.timestamp,
      });
    }

    for (const changed of s.changed ?? []) {
      const existing = provenance.get(changed.id);
      if (existing) {
        provenance.set(changed.id, {
          ...existing,
          lastSessionId: s.session_id,
          // Keep original source thread when available, otherwise adopt the session that updated it
          threadId: existing.threadId ?? threadId,
          threadTitle: existing.threadTitle ?? threadTitle,
          threadExists: existing.threadId ? existing.threadExists : threadExists,
        });
      } else {
        provenance.set(changed.id, {
          createdSessionId: s.session_id,
          lastSessionId: s.session_id,
          threadId,
          threadTitle,
          threadExists,
          timestamp: s.timestamp,
        });
      }
    }
  }

  return provenance;
}

/**
 * Automatically detects likely duplicate and conflicting My State entries using
 * bilingual (English + Persian) normalization, stance opposition, and negation cues.
 */
export function detectStateHygieneIssues(items: StateItem[]): StateHygieneReport {
  const duplicates: StateHygienePair[] = [];
  const conflicts: StateHygienePair[] = [];
  const flaggedIds = new Set<number>();

  if (items.length < 2) {
    return { duplicates, conflicts, flaggedIds };
  }

  const prepped = items.map((item) => ({
    item,
    norm: normalizeTextForCompare(item.text),
    tokens: tokenizeTopic(item.text),
    negated: hasNegationSignal(item.text),
  }));

  for (let i = 0; i < prepped.length; i += 1) {
    const a = prepped[i];
    for (let j = i + 1; j < prepped.length; j += 1) {
      const b = prepped[j];
      const leftId = Math.min(a.item.id, b.item.id);
      const rightId = Math.max(a.item.id, b.item.id);
      const pairId = `${leftId}:${rightId}`;

      const exactNormMatch = a.norm.length > 0 && a.norm === b.norm;
      const { score, overlap } = computeJaccard(a.tokens, b.tokens);
      const samePath = sharesSubjectPathLeaf(a.item, b.item);

      const opposingStance = isOpposingStance(a.item.stance, b.item.stance);
      const opposingNegation = a.negated !== b.negated;

      // 1. Check conflict first when opposing stances/negations exist on the same topic
      if (
        (opposingStance && ((score >= 0.48 && overlap >= 3) || (samePath && score >= 0.42 && overlap >= 2))) ||
        (opposingNegation && score >= 0.58 && overlap >= 3)
      ) {
        if (conflicts.length < MAX_HYGIENE_PAIRS_PER_KIND) {
          const reason = opposingStance
            ? `Conflicting stance (${a.item.stance} vs ${b.item.stance})`
            : 'Possible contradiction on the same topic';
          conflicts.push({
            id: pairId,
            kind: 'conflict',
            reason,
            similarity: score,
            leftId,
            rightId,
          });
          flaggedIds.add(leftId);
          flaggedIds.add(rightId);
        }
        continue;
      }

      // 2. Otherwise check near-duplicates / exact duplicates
      if (
        exactNormMatch ||
        (score >= 0.72 && overlap >= 3) ||
        (score >= 0.65 && overlap >= 4 && a.item.scope === b.item.scope)
      ) {
        if (duplicates.length < MAX_HYGIENE_PAIRS_PER_KIND) {
          duplicates.push({
            id: pairId,
            kind: 'duplicate',
            reason: exactNormMatch ? 'Exact duplicate' : 'Very similar note',
            similarity: exactNormMatch ? 1 : score,
            leftId,
            rightId,
          });
          flaggedIds.add(leftId);
          flaggedIds.add(rightId);
        }
      }
    }
  }

  duplicates.sort((a, b) => b.similarity - a.similarity);
  conflicts.sort((a, b) => b.similarity - a.similarity);
  return { duplicates, conflicts, flaggedIds };
}
