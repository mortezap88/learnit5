import type {
  StateItem,
  StateScope,
  StateSourceType,
  StateStance,
  TagHealthIssue,
  TagHealthReport,
  TagTreeNode,
  TextbookSection,
} from './types.ts';

export const STATE_SCOPES: readonly StateScope[] = [
  'personal',
  'cognitive',
  'domain',
  'preference',
  'project',
  'meta',
] as const;

export const STATE_STANCES: readonly StateStance[] = [
  'understood',
  'partial',
  'gap',
  'strength',
  'like',
  'dislike',
  'belief',
  'fact',
  'deferred',
] as const;

export const STATE_SOURCE_TYPES: readonly StateSourceType[] = [
  'manual',
  'chat_inferred',
  'reinterpreted',
  'textbook_reaction',
] as const;

export const SCOPE_META: Record<StateScope, { label: string; description: string }> = {
  personal: {
    label: 'Personal',
    description: 'Identity, background, values, tastes, dislikes, and life history.',
  },
  cognitive: {
    label: 'Cognitive',
    description: 'Mastery, weak spots, blind spots, confusions, strengths, and deferred concepts.',
  },
  domain: {
    label: 'Domain',
    description: 'Your personal mental model or practical takeaways tied to a technical subject.',
  },
  preference: {
    label: 'Preference',
    description: 'How you prefer explanations, tools, pacing, depth, and interaction style.',
  },
  project: {
    label: 'Project',
    description: 'Active goals, businesses, builds, timelines, and operational constraints.',
  },
  meta: {
    label: 'Meta',
    description: 'Cross-session pointers, contradictions, and study-later markers.',
  },
};

export const STANCE_META: Record<StateStance, { label: string; tone: string }> = {
  understood: { label: 'Understood', tone: 'text-emerald-700 dark:text-emerald-400' },
  partial: { label: 'Partial', tone: 'text-amber-700 dark:text-amber-400' },
  gap: { label: 'Gap / Blind Spot', tone: 'text-rose-700 dark:text-rose-400' },
  strength: { label: 'Strength', tone: 'text-sky-700 dark:text-sky-400' },
  like: { label: 'Like', tone: 'text-emerald-700 dark:text-emerald-400' },
  dislike: { label: 'Dislike', tone: 'text-rose-700 dark:text-rose-400' },
  belief: { label: 'Belief', tone: 'text-indigo-700 dark:text-indigo-400' },
  fact: { label: 'Fact', tone: 'text-slate-700 dark:text-slate-300' },
  deferred: { label: 'Study Later', tone: 'text-amber-700 dark:text-amber-400' },
};

/**
 * Low-signal or forbidden tags stripped automatically during canonical normalization.
 * Also bans attaching `personal` directly onto textbook/reference tags.
 */
export const BANNED_NOISE_TAGS = new Set<string>([
  'misc',
  'general',
  'other',
  'note',
  'notes',
  'important',
  'info',
  'information',
  'stuff',
  'things',
  'user',
  'assistant',
  'ai',
  'chat',
  'textbook',
  'active-textbook',
  'context',
  'data',
  'item',
  'memory',
  'temp',
]);

/**
 * Canonical bilingual & hardware/domain alias table.
 * Resolves synonyms into a single deterministic token so Decision 2 and tree filters never drift.
 */
export const TAG_ALIASES: Record<string, string> = {
  mobo: 'motherboard',
  'main-board': 'motherboard',
  logicboard: 'motherboard',
  'logic-board': 'motherboard',
  pcb: 'motherboard',
  farsi: 'persian',
  fa: 'persian',
  'فارسی': 'persian',
  pmic: 'power-management-ic',
  'power-ic': 'power-management-ic',
  'pp-vdd-main': 'vdd-main-rail',
  'pp_vdd_main': 'vdd-main-rail',
  'vdd-main': 'vdd-main-rail',
  'vdd_main': 'vdd-main-rail',
  reball: 'bga-rework',
  reballing: 'bga-rework',
  bga: 'bga-rework',
  tristar: 'charging-ic',
  hydra: 'charging-ic',
  tigris: 'charging-ic',
  iphone18pm: 'iphone-18-pro-max',
  '18pm': 'iphone-18-pro-max',
  'iphone18-pro-max': 'iphone-18-pro-max',
  iphone17pm: 'iphone-17-pro-max',
  '17pm': 'iphone-17-pro-max',
  'iphone17-pro-max': 'iphone-17-pro-max',
  iphone16pm: 'iphone-16-pro-max',
  '16pm': 'iphone-16-pro-max',
  'vibecoding': 'vibe-coding',
  'vibe_coding': 'vibe-coding',
  'decision2': 'decision-2',
  'gemini-decision-2': 'decision-2',
  shop: 'repair-shop',
  'mobile-shop': 'repair-shop',
  'phone-repair': 'mobile-repair',
  bbpmic: 'bb-pmic',
  basebandpmic: 'bb-pmic',
};

/** Max canonical tags attached automatically to a reinterpreted My State note. */
export const MAX_AUTO_TAGS_PER_ITEM = 4;

/**
 * First-person / personal cognitive markers indicating a statement describes the USER's state
 * rather than raw textbook copy.
 */
const USER_STATE_SIGNAL_REGEX =
  /\b(user|morteza|i\b|my\b|me\b|prefer|prefers|dislike|dislikes|hate|like|likes|love|struggle|struggles|confused|gap|blind\s*spot|didn'?t\s+understand|understand|understands|mastered|strength|weakness|weak\s+at|deferred|later|goal|plan|previously|abandoned|feels|believes|reaction|mindset|habit)\b|من|نفهمید|متوجه نشدم|بلد نیستم|بلدم|خوشم میاد|بدم میاد|نقطه ضعف|نقطه قوت|بعداً|ترجیح/i;

/** Converts an arbitrary string to clean lowercase kebab-case slug. */
export function slugifyToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}-]+/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

const CHAPTER_TAG_SYNONYM_RE = /^(?:chapter|chap|ch|lesson|unit|part|فصل|درس)-?0*(\d{1,3})$/i;

/** Resolves a tag through chapter canonicalization + alias table and strips noise. */
export function normalizeSingleTag(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  // Strip optional namespace prefix if user pasted "tag:foo"
  const unprefixed = trimmed.includes(':') ? trimmed.split(':').slice(1).join(':') : trimmed;
  const ascii = toAsciiDigitsLocal(unprefixed);
  const slug = slugifyToken(ascii);
  if (!slug || slug.length < 2) return null;
  const chMatch = slug.match(CHAPTER_TAG_SYNONYM_RE);
  if (chMatch) {
    return `ch-${chMatch[1]}`;
  }
  const canonical = TAG_ALIASES[ascii] ?? TAG_ALIASES[slug] ?? slug;
  if (BANNED_NOISE_TAGS.has(canonical)) return null;
  return canonical;
}

/** Normalizes and deduplicates an array of tags (optionally capped to `maxTags` and preserving exact textbook titles). */
export function normalizeTagList(
  rawTags: string[],
  options: { forbidPersonalTag?: boolean; maxTags?: number; preserveExactTags?: Iterable<string> } = {},
): string[] {
  const limit =
    typeof options.maxTags === 'number' && options.maxTags > 0
      ? Math.min(16, Math.floor(options.maxTags))
      : 16;
  const preserveSet = new Set<string>();
  if (options.preserveExactTags) {
    for (const exact of options.preserveExactTags) {
      const cleaned = formatExactTextbookTag(exact);
      if (cleaned) preserveSet.add(cleaned);
    }
  }
  const out = new Set<string>();
  for (const raw of rawTags) {
    if (typeof raw !== 'string') continue;
    const exactCandidate = formatExactTextbookTag(raw);
    if (exactCandidate && preserveSet.has(exactCandidate)) {
      out.add(exactCandidate);
      continue;
    }
    const normalized = normalizeSingleTag(raw);
    if (!normalized) continue;
    if (options.forbidPersonalTag && normalized === 'personal') continue;
    out.add(normalized);
  }
  return Array.from(out).slice(0, limit);
}

/** Returns the top reused canonical tags sorted by frequency so reinterpretation reuses existing vocabulary. */
export function buildExistingTagVocabulary(items: Pick<StateItem, 'tags'>[], maxTags = 40): string[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const raw of item.tags ?? []) {
      const normalized = normalizeSingleTag(raw);
      if (!normalized || normalized === 'personal') continue;
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, maxTags))
    .map(([tag]) => tag);
}

const PERSIAN_ARABIC_DIGITS_MAP: Record<string, string> = {
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
};

function toAsciiDigitsLocal(input: string): string {
  return input.replace(/[۰-۹٠-٩]/g, (d) => PERSIAN_ARABIC_DIGITS_MAP[d] ?? d);
}

const CHAPTER_PREFIX_BOUNDARY_RE = /(?:^|[\s:：(\[（–—\-])(?:فصل|chapter|ch\.?)\s*#?\s*(\d{1,3})(?=$|[\s:：)\]）–—\-.,])/i;
const LESSON_PREFIX_BOUNDARY_RE = /(?:^|[\s:：(\[（–—\-])(?:درس|lesson|unit|part)\s*#?\s*(\d{1,3})(?=$|[\s:：)\]）–—\-.,])/i;

/**
 * Derives a short canonical tag from a textbook/notebook title.
 * - "فصل ۸: زیرسیستم‌های ارتباطی..." -> "ch-8"
 * - "Chapter 3: Power Rails" -> "ch-3"
 * - "iPhone Power Rails Overview" -> "iphone-power-rails"
 */
export function deriveTextbookTag(title: string | null | undefined): string | null {
  if (!title) return null;
  const normalized = toAsciiDigitsLocal(title.trim());
  if (!normalized) return null;

  const chMatch = normalized.match(CHAPTER_PREFIX_BOUNDARY_RE);
  if (chMatch) {
    return normalizeSingleTag(`ch-${chMatch[1]}`);
  }

  const lessonMatch = normalized.match(LESSON_PREFIX_BOUNDARY_RE);
  if (lessonMatch) {
    return normalizeSingleTag(`ch-${lessonMatch[1]}`);
  }

  // Fallback: take the short head of the title before punctuation, capped to 3 words
  const head = normalized.split(/[:：(\[（–—-]/)[0]?.trim() ?? normalized;
  const slug = slugifyToken(head);
  if (!slug) return null;
  const compact = slug.split('-').filter(Boolean).slice(0, 3).join('-');
  return normalizeSingleTag(compact);
}

/** Returns the exact notebook title cleaned of leading/trailing/repeated whitespace, preserving Persian, colons, digits, and ZWNJ. */
export function formatExactTextbookTag(title: string | null | undefined): string | null {
  if (!title) return null;
  const cleaned = title.replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Appends the EXACT textbook/notebook title as the single textbook tag (if provided),
 * strips redundant chapter-alias tags (like `ch-8` / `chapter-8`), and normalizes/caps topic tags.
 */
export function appendTextbookTag(
  rawTags: string[],
  textbookTitle: string | null | undefined,
  options: { forbidPersonalTag?: boolean; maxTags?: number } = {},
): string[] {
  const exactTitleTag = formatExactTextbookTag(textbookTitle);
  const chapterAlias = deriveTextbookTag(textbookTitle);
  const limit =
    typeof options.maxTags === 'number' && options.maxTags > 0
      ? Math.min(16, Math.floor(options.maxTags))
      : 16;
  const baseTags = normalizeTagList(rawTags, {
    forbidPersonalTag: options.forbidPersonalTag,
    maxTags: 16,
    preserveExactTags: exactTitleTag ? [exactTitleTag] : undefined,
  });
  if (!exactTitleTag) {
    return baseTags.slice(0, limit);
  }
  const withoutBookAndAliases = baseTags.filter(
    (t) => t !== exactTitleTag && (!chapterAlias || t !== chapterAlias),
  );
  return [...withoutBookAndAliases.slice(0, Math.max(0, limit - 1)), exactTitleTag];
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Updates linked items' `textbook_ref.textbook_title` and swaps the old exact
 * textbook title tag (plus any redundant `ch-X`/`chapter-X` aliases) for the exact
 * new textbook title when a textbook/notebook is renamed.
 */
export function syncTagsOnTextbookRename<
  T extends {
    tags: string[];
    textbook_ref?: { textbook_id: string; textbook_title: string; section_hint?: string };
    scope?: StateScope;
    updated_at: string;
  },
>(
  items: T[],
  textbookId: string,
  oldTitle: string,
  newTitle: string,
  nowIso: string = new Date().toISOString(),
  options: { ensureNewTag?: boolean } = {},
): { items: T[]; changed: boolean } {
  const cleanNewTitle = formatExactTextbookTag(newTitle);
  if (!textbookId || !cleanNewTitle) return { items, changed: false };
  const cleanOldTitle = formatExactTextbookTag(oldTitle);
  const oldAlias = deriveTextbookTag(oldTitle);
  const newAlias = deriveTextbookTag(cleanNewTitle);
  const ensureNewTag = options.ensureNewTag !== false;
  let changed = false;

  const nextItems = items.map((item) => {
    const ref = item.textbook_ref;
    if (!ref || ref.textbook_id !== textbookId) return item;

    const forbidPersonalTag = item.scope ? item.scope !== 'personal' : true;
    const itemOldExact = formatExactTextbookTag(ref.textbook_title);
    const itemOldAlias = deriveTextbookTag(ref.textbook_title);
    const preserveExact = [cleanOldTitle, itemOldExact, cleanNewTitle].filter(
      (v): v is string => Boolean(v),
    );
    const normalizedExisting = normalizeTagList(item.tags ?? [], {
      forbidPersonalTag,
      preserveExactTags: preserveExact,
    });

    const removeSet = new Set<string>();
    if (cleanOldTitle) removeSet.add(cleanOldTitle);
    if (itemOldExact) removeSet.add(itemOldExact);
    if (oldAlias) removeSet.add(oldAlias);
    if (itemOldAlias) removeSet.add(itemOldAlias);
    if (newAlias) removeSet.add(newAlias);

    const hadOldTextbookTag = normalizedExisting.some((t) => removeSet.has(t));
    let nextTags = normalizedExisting.filter((t) => !removeSet.has(t));

    if (ensureNewTag || hadOldTextbookTag) {
      nextTags = [...nextTags.filter((t) => t !== cleanNewTitle).slice(0, 15), cleanNewTitle];
    }

    const titleChanged = ref.textbook_title !== cleanNewTitle;
    const tagsChanged = !stringArraysEqual(item.tags ?? [], nextTags);
    if (!titleChanged && !tagsChanged) return item;

    changed = true;
    return {
      ...item,
      tags: nextTags,
      textbook_ref: {
        ...ref,
        textbook_title: cleanNewTitle,
      },
      updated_at: nowIso,
    };
  });

  return { items: changed ? nextItems : items, changed };
}

/**
 * Normalizes and deduplicates topic tags across all saved questions, replaces redundant
 * chapter-alias tags (`#chapter-8` / `#ch-8`) with the linked textbook's EXACT title,
 * reconciles `textbook_ref.textbook_title` with the current textbook title, and auto-binds
 * unlinked questions (no `textbook_ref.textbook_id`) to a unique non-archived textbook
 * whose exact title or canonical chapter key matches one of the question's tags.
 */
export function reconcileQuestionTagsWithTextbooks<
  T extends {
    tags: string[];
    textbook_ref?: { textbook_id: string; textbook_title: string; section_hint?: string };
  },
>(
  questions: T[],
  textbooks: Array<{ id: string; title: string; archived?: boolean }>,
): { questions: T[]; changed: boolean } {
  const tbById = new Map<string, { id: string; title: string; archived?: boolean }>();
  const allExactTitles = new Set<string>();
  const tagCandidates = new Map<string, Array<{ id: string; title: string }>>();
  const exactTitleCandidates = new Map<string, Array<{ id: string; title: string }>>();

  for (const tb of textbooks) {
    const cleanTitle = formatExactTextbookTag(tb.title);
    if (!cleanTitle) continue;
    allExactTitles.add(cleanTitle);
    tbById.set(tb.id, { ...tb, title: cleanTitle });
    if (!tb.archived) {
      const derived = deriveTextbookTag(cleanTitle);
      if (derived) {
        const list = tagCandidates.get(derived) ?? [];
        list.push({ id: tb.id, title: cleanTitle });
        tagCandidates.set(derived, list);
      }
      const exactList = exactTitleCandidates.get(cleanTitle) ?? [];
      exactList.push({ id: tb.id, title: cleanTitle });
      exactTitleCandidates.set(cleanTitle, exactList);
    }
  }
  const uniqueTbByTag = new Map<string, { id: string; title: string }>();
  for (const [tag, list] of tagCandidates.entries()) {
    if (list.length === 1) {
      uniqueTbByTag.set(tag, list[0]);
    }
  }
  const uniqueTbByExactTitle = new Map<string, { id: string; title: string }>();
  for (const [title, list] of exactTitleCandidates.entries()) {
    if (list.length === 1) {
      uniqueTbByExactTitle.set(title, list[0]);
    }
  }

  let changed = false;

  const nextQuestions = questions.map((q) => {
    const rawTags = Array.isArray(q.tags) ? q.tags : [];
    const oldRefExact = formatExactTextbookTag(q.textbook_ref?.textbook_title);
    const preserveExact = new Set<string>(allExactTitles);
    if (oldRefExact) preserveExact.add(oldRefExact);

    let nextTags = normalizeTagList(rawTags, {
      forbidPersonalTag: true,
      preserveExactTags: preserveExact,
    });
    let nextRef = q.textbook_ref;

    const explicitRefId = nextRef?.textbook_id?.trim();
    let linkedTb: { id: string; title: string } | undefined = explicitRefId
      ? tbById.get(explicitRefId)
      : undefined;

    if (!explicitRefId) {
      const refTitleMatch = oldRefExact ? uniqueTbByExactTitle.get(oldRefExact) : undefined;
      if (refTitleMatch) {
        linkedTb = refTitleMatch;
      }
      if (!linkedTb) {
        for (const tag of nextTags) {
          const exactMatch = uniqueTbByExactTitle.get(tag);
          if (exactMatch) {
            linkedTb = exactMatch;
            break;
          }
        }
      }
      if (!linkedTb) {
        for (const tag of nextTags) {
          const aliasMatch = uniqueTbByTag.get(tag);
          if (aliasMatch) {
            linkedTb = aliasMatch;
            break;
          }
        }
      }
      if (linkedTb) {
        nextRef = {
          ...(nextRef?.section_hint ? { section_hint: nextRef.section_hint } : {}),
          textbook_id: linkedTb.id,
          textbook_title: linkedTb.title,
        };
      }
    }

    if (linkedTb && nextRef) {
      const removeSet = new Set<string>();
      const oldAlias = oldRefExact ? deriveTextbookTag(oldRefExact) : null;
      const currentAlias = deriveTextbookTag(linkedTb.title);
      if (oldRefExact && oldRefExact !== linkedTb.title) removeSet.add(oldRefExact);
      if (oldAlias) removeSet.add(oldAlias);
      if (currentAlias) removeSet.add(currentAlias);

      nextTags = nextTags.filter((t) => !removeSet.has(t) && t !== linkedTb.title);
      nextTags = [...nextTags.slice(0, 15), linkedTb.title];

      if (nextRef.textbook_title !== linkedTb.title) {
        nextRef = { ...nextRef, textbook_title: linkedTb.title };
      }
    } else if (oldRefExact) {
      // Linked to a textbook not in the current list: keep exact title tag and drop duplicate chapter alias
      const oldAlias = deriveTextbookTag(oldRefExact);
      if (oldAlias && nextTags.includes(oldRefExact)) {
        nextTags = nextTags.filter((t) => t !== oldAlias);
      }
    }

    const tagsChanged = !stringArraysEqual(rawTags, nextTags);
    const refChanged =
      nextRef !== q.textbook_ref &&
      (nextRef?.textbook_id !== q.textbook_ref?.textbook_id ||
        nextRef?.textbook_title !== q.textbook_ref?.textbook_title ||
        nextRef?.section_hint !== q.textbook_ref?.section_hint);
    if (!tagsChanged && !refChanged) return q;

    changed = true;
    return {
      ...q,
      tags: nextTags,
      ...(nextRef ? { textbook_ref: nextRef } : {}),
    };
  });

  return { questions: changed ? nextQuestions : questions, changed };
}

/**
 * Mirrors `reconcileQuestionTagsWithTextbooks` for My State items while keeping:
 * - conceptual tags (including `personal` when `item.scope === 'personal'`),
 * - exact textbook title tags (dropping redundant `ch-X`/`chapter-X` aliases),
 * - items and their LAST known exact textbook title even after a textbook is deleted.
 * Unlinked `personal` notes are only auto-bound if they explicitly match an exact textbook title.
 */
export function reconcileStateTagsWithTextbooks<
  T extends {
    scope: StateScope;
    tags: string[];
    textbook_ref?: { textbook_id: string; textbook_title: string; section_hint?: string };
  },
>(
  items: T[],
  textbooks: Array<{ id: string; title: string; archived?: boolean }>,
): { items: T[]; changed: boolean } {
  const tbById = new Map<string, { id: string; title: string; archived?: boolean }>();
  const allExactTitles = new Set<string>();
  const tagCandidates = new Map<string, Array<{ id: string; title: string }>>();
  const exactTitleCandidates = new Map<string, Array<{ id: string; title: string }>>();

  for (const tb of textbooks) {
    const cleanTitle = formatExactTextbookTag(tb.title);
    if (!cleanTitle) continue;
    allExactTitles.add(cleanTitle);
    tbById.set(tb.id, { ...tb, title: cleanTitle });
    if (!tb.archived) {
      const derived = deriveTextbookTag(cleanTitle);
      if (derived) {
        const list = tagCandidates.get(derived) ?? [];
        list.push({ id: tb.id, title: cleanTitle });
        tagCandidates.set(derived, list);
      }
      const exactList = exactTitleCandidates.get(cleanTitle) ?? [];
      exactList.push({ id: tb.id, title: cleanTitle });
      exactTitleCandidates.set(cleanTitle, exactList);
    }
  }
  const uniqueTbByTag = new Map<string, { id: string; title: string }>();
  for (const [tag, list] of tagCandidates.entries()) {
    if (list.length === 1) {
      uniqueTbByTag.set(tag, list[0]);
    }
  }
  const uniqueTbByExactTitle = new Map<string, { id: string; title: string }>();
  for (const [title, list] of exactTitleCandidates.entries()) {
    if (list.length === 1) {
      uniqueTbByExactTitle.set(title, list[0]);
    }
  }

  let changed = false;

  const nextItems = items.map((item) => {
    const rawTags = Array.isArray(item.tags) ? item.tags : [];
    const oldRefExact = formatExactTextbookTag(item.textbook_ref?.textbook_title);
    const preserveExact = new Set<string>(allExactTitles);
    if (oldRefExact) preserveExact.add(oldRefExact);

    let nextTags = normalizeTagList(rawTags, {
      forbidPersonalTag: item.scope !== 'personal',
      preserveExactTags: preserveExact,
    });
    let nextRef = item.textbook_ref;

    const explicitRefId = nextRef?.textbook_id?.trim();
    let linkedTb: { id: string; title: string } | undefined = explicitRefId
      ? tbById.get(explicitRefId)
      : undefined;

    if (!explicitRefId) {
      const refTitleMatch = oldRefExact ? uniqueTbByExactTitle.get(oldRefExact) : undefined;
      if (refTitleMatch) {
        linkedTb = refTitleMatch;
      }
      if (!linkedTb) {
        for (const tag of nextTags) {
          const exactMatch = uniqueTbByExactTitle.get(tag);
          if (exactMatch) {
            linkedTb = exactMatch;
            break;
          }
        }
      }
      if (!linkedTb && item.scope !== 'personal') {
        for (const tag of nextTags) {
          const aliasMatch = uniqueTbByTag.get(tag);
          if (aliasMatch) {
            linkedTb = aliasMatch;
            break;
          }
        }
      }
      if (linkedTb) {
        nextRef = {
          ...(nextRef?.section_hint ? { section_hint: nextRef.section_hint } : {}),
          textbook_id: linkedTb.id,
          textbook_title: linkedTb.title,
        };
      }
    }

    if (linkedTb && nextRef) {
      const removeSet = new Set<string>();
      const oldAlias = oldRefExact ? deriveTextbookTag(oldRefExact) : null;
      const currentAlias = deriveTextbookTag(linkedTb.title);
      if (oldRefExact && oldRefExact !== linkedTb.title) removeSet.add(oldRefExact);
      if (oldAlias) removeSet.add(oldAlias);
      if (currentAlias) removeSet.add(currentAlias);

      nextTags = nextTags.filter((t) => !removeSet.has(t) && t !== linkedTb.title);
      nextTags = [...nextTags.slice(0, 15), linkedTb.title];

      if (nextRef.textbook_title !== linkedTb.title) {
        nextRef = { ...nextRef, textbook_title: linkedTb.title };
      }
    } else if (oldRefExact) {
      // Textbook was deleted (or is not in the current list):
      // Keep the note and its final exact textbook title tag, dropping any duplicate chapter alias.
      const oldAlias = deriveTextbookTag(oldRefExact);
      if (oldAlias && nextTags.includes(oldRefExact)) {
        nextTags = nextTags.filter((t) => t !== oldAlias);
      }
    }

    const tagsChanged = !stringArraysEqual(rawTags, nextTags);
    const refChanged =
      nextRef !== item.textbook_ref &&
      (nextRef?.textbook_id !== item.textbook_ref?.textbook_id ||
        nextRef?.textbook_title !== item.textbook_ref?.textbook_title ||
        nextRef?.section_hint !== item.textbook_ref?.section_hint);
    if (!tagsChanged && !refChanged) return item;

    changed = true;
    return {
      ...item,
      tags: nextTags,
      ...(nextRef ? { textbook_ref: nextRef } : {}),
    };
  });

  return { items: changed ? nextItems : items, changed };
}


/** Normalizes a hierarchical slash path like "Electronics / iPhone 18PM / Power Rail". */
export function normalizeSubjectPath(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z-]+:\s*/i, '') // strip leading scope prefix like "domain:"
    .split('/')
    .map((seg) => {
      const slug = slugifyToken(seg);
      if (!slug) return '';
      return TAG_ALIASES[slug] ?? slug;
    })
    .filter((seg) => seg && !BANNED_NOISE_TAGS.has(seg));

  if (cleaned.length === 0) return null;
  return cleaned.slice(0, 6).join('/');
}

export function normalizeSubjectPaths(rawPaths: string[]): string[] {
  const out = new Set<string>();
  for (const raw of rawPaths) {
    const normalized = normalizeSubjectPath(raw);
    if (normalized) out.add(normalized);
  }
  return Array.from(out).slice(0, 6);
}

/**
 * Checks whether a candidate StateItem violates the Zero-Contamination rule:
 * Textbook content / reactions MUST NEVER carry `scope: 'personal'` or the `personal` tag.
 */
export function auditScopeContamination(candidate: {
  text: string;
  scope: StateScope;
  source_type: StateSourceType;
  tags: string[];
  is_pure_textbook_fact?: boolean;
}): { ok: boolean; reason?: string; suggestedScope?: StateScope } {
  const normalizedTags = candidate.tags.map((t) => t.trim().toLowerCase());
  const hasPersonalTag = normalizedTags.includes('personal');

  if (candidate.is_pure_textbook_fact) {
    return {
      ok: false,
      reason: 'Pure textbook facts stay in the Active Textbook and are never stored in My State.',
    };
  }

  if (candidate.source_type === 'textbook_reaction' && (candidate.scope === 'personal' || hasPersonalTag)) {
    return {
      ok: false,
      reason: 'Textbook reactions describe your cognitive position, not personal identity — use Cognitive or Domain scope without the "personal" tag.',
      suggestedScope: 'cognitive',
    };
  }

  if (candidate.scope === 'personal' && !USER_STATE_SIGNAL_REGEX.test(candidate.text)) {
    return {
      ok: false,
      reason: 'No personal/user-state signal detected. Pure factual or technical notes should use Domain scope (or stay in a Textbook).',
      suggestedScope: 'domain',
    };
  }

  if (hasPersonalTag && candidate.scope !== 'personal') {
    return {
      ok: false,
      reason: `Remove the literal "personal" tag from ${candidate.scope} items — scope is already tracked on the Scope axis.`,
      suggestedScope: candidate.scope,
    };
  }

  return { ok: true };
}

/**
 * Computes hierarchical ontology proximity between two slash paths.
 * Enables cross-textbook sibling matching (e.g., iPhone 18 PM motherboard <-> iPhone 17 PM motherboard).
 */
export function computePathProximity(pathA: string, pathB: string): number {
  const normA = normalizeSubjectPath(pathA);
  const normB = normalizeSubjectPath(pathB);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1.0;

  const segA = normA.split('/');
  const segB = normB.split('/');

  // Ancestor / descendant relationship
  const minLen = Math.min(segA.length, segB.length);
  let commonPrefix = 0;
  while (commonPrefix < minLen && segA[commonPrefix] === segB[commonPrefix]) {
    commonPrefix += 1;
  }

  if (commonPrefix === minLen) {
    return 0.85;
  }

  // Sibling match (e.g. electronics/iphone/18-pro-max/power-rail vs electronics/iphone/17-pro-max/power-rail)
  const tailA = segA[segA.length - 1];
  const tailB = segB[segB.length - 1];
  const sameTail = segA.length >= 3 && segB.length >= 3 && tailA === tailB;

  if (commonPrefix >= 2 && sameTail) {
    return 0.82;
  }
  if (commonPrefix >= 2) {
    return 0.64;
  }
  if (commonPrefix === 1 && sameTail) {
    return 0.52;
  }
  if (commonPrefix === 1) {
    return 0.30;
  }

  return 0;
}

/**
 * Evaluates the best hierarchical path proximity & human-readable bridge explanation
 * between a My State item and an active Textbook path + tags.
 */
export function evaluateTextbookBridge(
  item: Pick<StateItem, 'subject_paths' | 'tags' | 'stance'>,
  activeTextbookPath: string | null,
  activeTextbookTags: string[],
): { proximity: number; reason: string } {
  if (!activeTextbookPath) {
    return { proximity: 0, reason: 'Open chat (no active textbook)' };
  }

  const normActive = normalizeSubjectPath(activeTextbookPath);
  if (!normActive) {
    return { proximity: 0, reason: 'Active textbook has no subject path' };
  }

  let bestProx = 0;
  let bestItemPath = '';

  for (const p of item.subject_paths) {
    const prox = computePathProximity(p, normActive);
    if (prox > bestProx) {
      bestProx = prox;
      bestItemPath = p;
    }
  }

  // Small boost if canonical domain tags overlap even without matching deep path
  const activeTagSet = new Set(normalizeTagList(activeTextbookTags, { forbidPersonalTag: true }));
  const sharedTags = item.tags.filter((t) => activeTagSet.has(t));
  const tagBoost = Math.min(0.25, sharedTags.length * 0.1);

  const finalProx = Math.min(1, Number((Math.max(bestProx, tagBoost * 1.4) + (bestProx > 0 ? tagBoost * 0.25 : 0)).toFixed(2)));

  if (bestProx >= 1.0) {
    return { proximity: finalProx, reason: `Direct path match: ${bestItemPath}` };
  }
  if (bestProx >= 0.85) {
    return { proximity: finalProx, reason: `Parent/child match: ${bestItemPath}` };
  }
  if (bestProx >= 0.78) {
    const prefix = bestItemPath.split('/').slice(0, 2).join('/');
    return { proximity: finalProx, reason: `Sibling textbook bridge under ${prefix} (${item.stance})` };
  }
  if (bestProx >= 0.60) {
    return { proximity: finalProx, reason: `Related branch: ${bestItemPath}` };
  }
  if (sharedTags.length > 0) {
    return { proximity: finalProx, reason: `Shared domain tags: ${sharedTags.slice(0, 3).join(', ')}` };
  }
  if (bestProx >= 0.25) {
    return { proximity: finalProx, reason: `Same root discipline: ${bestItemPath.split('/')[0]}` };
  }

  return { proximity: 0, reason: 'Independent personal context' };
}

/** Builds a nested Tag Hierarchy Tree from all My State items. */
export function buildTagHierarchyTree(items: StateItem[]): TagTreeNode[] {
  interface MutableNode {
    segment: string;
    fullPath: string;
    itemIds: Set<number>;
    gapIds: Set<number>;
    understoodIds: Set<number>;
    scopes: Set<StateScope>;
    children: Map<string, MutableNode>;
  }

  const roots = new Map<string, MutableNode>();

  for (const item of items) {
    for (const rawPath of item.subject_paths) {
      const normalized = normalizeSubjectPath(rawPath);
      if (!normalized) continue;
      const segments = normalized.split('/');
      let levelMap = roots;
      let builtPath = '';

      for (const seg of segments) {
        builtPath = builtPath ? `${builtPath}/${seg}` : seg;
        let node = levelMap.get(seg);
        if (!node) {
          node = {
            segment: seg,
            fullPath: builtPath,
            itemIds: new Set(),
            gapIds: new Set(),
            understoodIds: new Set(),
            scopes: new Set(),
            children: new Map(),
          };
          levelMap.set(seg, node);
        }
        node.itemIds.add(item.id);
        if (item.stance === 'gap' || item.stance === 'partial' || item.stance === 'deferred') {
          node.gapIds.add(item.id);
        }
        if (item.stance === 'understood' || item.stance === 'strength') {
          node.understoodIds.add(item.id);
        }
        node.scopes.add(item.scope);
        levelMap = node.children;
      }
    }
  }

  const finalize = (map: Map<string, MutableNode>): TagTreeNode[] =>
    Array.from(map.values())
      .map((n) => ({
        segment: n.segment,
        fullPath: n.fullPath,
        count: n.itemIds.size,
        gapCount: n.gapIds.size,
        understoodCount: n.understoodIds.size,
        scopes: Array.from(n.scopes).sort(),
        children: finalize(n.children),
      }))
      .sort((a, b) => b.count - a.count || a.segment.localeCompare(b.segment));

  return finalize(roots);
}

/** Builds a nested Subject Tree for the permanent Question List (count = due, gapCount = struggling/lapsed). */
export function buildQuestionHierarchyTree(
  questions: Array<{ id: number; subject_paths: string[]; lapses: number; due_at: string }>,
  now: Date = new Date(),
): TagTreeNode[] {
  interface MutableQNode {
    segment: string;
    fullPath: string;
    itemIds: Set<number>;
    dueIds: Set<number>;
    lapsedIds: Set<number>;
    children: Map<string, MutableQNode>;
  }

  const roots = new Map<string, MutableQNode>();
  const nowMs = now.getTime();

  for (const q of questions) {
    for (const rawPath of q.subject_paths) {
      const normalized = normalizeSubjectPath(rawPath);
      if (!normalized) continue;
      const segments = normalized.split('/');
      let levelMap = roots;
      let builtPath = '';

      for (const seg of segments) {
        builtPath = builtPath ? `${builtPath}/${seg}` : seg;
        let node = levelMap.get(seg);
        if (!node) {
          node = {
            segment: seg,
            fullPath: builtPath,
            itemIds: new Set(),
            dueIds: new Set(),
            lapsedIds: new Set(),
            children: new Map(),
          };
          levelMap.set(seg, node);
        }
        node.itemIds.add(q.id);
        if (new Date(q.due_at).getTime() <= nowMs) node.dueIds.add(q.id);
        if (q.lapses > 0) node.lapsedIds.add(q.id);
        levelMap = node.children;
      }
    }
  }

  const finalize = (map: Map<string, MutableQNode>): TagTreeNode[] =>
    Array.from(map.values())
      .map((n) => ({
        segment: n.segment,
        fullPath: n.fullPath,
        count: n.itemIds.size,
        gapCount: n.dueIds.size,
        understoodCount: n.itemIds.size - n.lapsedIds.size,
        scopes: [],
        children: finalize(n.children),
      }))
      .sort((a, b) => b.count - a.count || a.segment.localeCompare(b.segment));

  return finalize(roots);
}

/** Audits overall health of the My State tagging ontology. */
export function auditTagHealth(items: StateItem[]): TagHealthReport {
  const scopeCounts: Record<StateScope, number> = {
    personal: 0,
    cognitive: 0,
    domain: 0,
    preference: 0,
    project: 0,
    meta: 0,
  };
  const stanceCounts: Record<StateStance, number> = {
    understood: 0,
    partial: 0,
    gap: 0,
    strength: 0,
    like: 0,
    dislike: 0,
    belief: 0,
    fact: 0,
    deferred: 0,
  };
  const uniqueTags = new Set<string>();
  const uniquePaths = new Set<string>();
  const issues: TagHealthIssue[] = [];

  for (const item of items) {
    scopeCounts[item.scope] = (scopeCounts[item.scope] ?? 0) + 1;
    stanceCounts[item.stance] = (stanceCounts[item.stance] ?? 0) + 1;

    if (item.subject_paths.length === 0) {
      issues.push({
        type: 'missing_path',
        item_id: item.id,
        detail: `State #${item.id} has no hierarchical subject path for Decision 2 routing.`,
      });
    }

    for (const p of item.subject_paths) {
      uniquePaths.add(p);
    }

    const contam = auditScopeContamination({
      text: item.text,
      scope: item.scope,
      source_type: item.source_type,
      tags: item.tags,
    });
    if (!contam.ok) {
      issues.push({
        type: 'scope_contamination',
        item_id: item.id,
        detail: contam.reason ?? 'Potential scope mismatch.',
        suggestion: contam.suggestedScope,
      });
    }

    for (const tag of item.tags) {
      uniqueTags.add(tag);
      const lower = tag.trim().toLowerCase();
      if (BANNED_NOISE_TAGS.has(lower)) {
        issues.push({
          type: 'noise_tag',
          item_id: item.id,
          tag,
          detail: `Noise tag "${tag}" degrades Decision 2 precision.`,
          suggestion: 'Remove tag',
        });
      }
      const aliasTarget = TAG_ALIASES[lower];
      if (aliasTarget && aliasTarget !== lower) {
        issues.push({
          type: 'alias_drift',
          item_id: item.id,
          tag,
          detail: `Tag "${tag}" is an alias for canonical "${aliasTarget}".`,
          suggestion: aliasTarget,
        });
      }
    }
  }

  const penalty = issues.length * 8;
  const cleanScore = items.length === 0 ? 100 : Math.max(0, Math.min(100, 100 - penalty));

  return {
    total_items: items.length,
    unique_tags: uniqueTags.size,
    unique_paths: uniquePaths.size,
    scope_counts: scopeCounts,
    stance_counts: stanceCounts,
    issues,
    clean_score: cleanScore,
  };
}

/** Renames a tag across all items cleanly and deduplicates while preserving exact textbook-title tags. */
export function renameTagAcrossItems(
  items: StateItem[],
  oldTag: string,
  newTag: string,
  preserveExactTags?: Iterable<string>,
): StateItem[] {
  const targetOld = oldTag.trim().toLowerCase();
  const normalizedNew = normalizeSingleTag(newTag);
  if (!targetOld || !normalizedNew) return items;

  const sharedExact = new Set<string>();
  if (preserveExactTags) {
    for (const exact of preserveExactTags) {
      const cleaned = formatExactTextbookTag(exact);
      if (cleaned) sharedExact.add(cleaned);
    }
  }

  return items.map((item) => {
    if (!item.tags.some((t) => t.toLowerCase() === targetOld)) return item;
    const itemExact = new Set<string>(sharedExact);
    if (item.textbook_ref?.textbook_title) {
      const cleaned = formatExactTextbookTag(item.textbook_ref.textbook_title);
      if (cleaned) itemExact.add(cleaned);
    }
    const replaced = item.tags.map((t) => (t.toLowerCase() === targetOld ? normalizedNew : t));
    return {
      ...item,
      tags: normalizeTagList(replaced, {
        forbidPersonalTag: item.scope !== 'personal',
        preserveExactTags: itemExact,
      }),
      updated_at: new Date().toISOString(),
    };
  });
}

/** Merges multiple source tags into one canonical target tag across all items while preserving exact textbook-title tags. */
export function mergeTagsAcrossItems(
  items: StateItem[],
  sourceTags: string[],
  targetTag: string,
  preserveExactTags?: Iterable<string>,
): StateItem[] {
  const sources = new Set(sourceTags.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const canonical = normalizeSingleTag(targetTag);
  if (sources.size === 0 || !canonical) return items;

  const sharedExact = new Set<string>();
  if (preserveExactTags) {
    for (const exact of preserveExactTags) {
      const cleaned = formatExactTextbookTag(exact);
      if (cleaned) sharedExact.add(cleaned);
    }
  }

  return items.map((item) => {
    if (!item.tags.some((t) => sources.has(t.toLowerCase()))) return item;
    const itemExact = new Set<string>(sharedExact);
    if (item.textbook_ref?.textbook_title) {
      const cleaned = formatExactTextbookTag(item.textbook_ref.textbook_title);
      if (cleaned) itemExact.add(cleaned);
    }
    const replaced = item.tags.map((t) => (sources.has(t.toLowerCase()) ? canonical : t));
    return {
      ...item,
      tags: normalizeTagList(replaced, {
        forbidPersonalTag: item.scope !== 'personal',
        preserveExactTags: itemExact,
      }),
      updated_at: new Date().toISOString(),
    };
  });
}

/** Removes a specific tag (e.g., banned noise tag or unwanted textbook tag) across all items. */
export function removeTagAcrossItems(items: StateItem[], tagToRemove: string): StateItem[] {
  const target = tagToRemove.trim().toLowerCase();
  if (!target) return items;
  return items.map((item) => {
    const hasTag = item.tags.some((t) => t.toLowerCase() === target);
    const refTitle = formatExactTextbookTag(item.textbook_ref?.textbook_title);
    const matchesRef = refTitle !== null && refTitle.toLowerCase() === target;
    if (!hasTag && !matchesRef) return item;
    const nextItem: StateItem = {
      ...item,
      tags: item.tags.filter((t) => t.toLowerCase() !== target),
      updated_at: new Date().toISOString(),
    };
    if (matchesRef) {
      delete nextItem.textbook_ref;
    }
    return nextItem;
  });
}

/** Extracts markdown sections from an Active Textbook for outline reading & bridge hints. */
export function extractTextbookSections(content: string): TextbookSection[] {
  const lines = content.split(/\r?\n/);
  const sections: TextbookSection[] = [];
  let current: { heading: string; level: number; body: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.body.join(' ').replace(/\s+/g, ' ').trim();
    const words = text ? text.split(/\s+/).length : 0;
    sections.push({
      id: `sec_${sections.length + 1}`,
      heading: current.heading,
      level: current.level,
      preview: text.slice(0, 140),
      word_count: words,
    });
  };

  for (const line of lines) {
    const match = line.match(/^(#{1,3})\s+(.+)$/);
    if (match) {
      flush();
      current = {
        level: match[1].length,
        heading: match[2].trim(),
        body: [],
      };
    } else if (current && line.trim()) {
      current.body.push(line.trim());
    }
  }
  flush();

  if (sections.length === 0 && content.trim()) {
    const text = content.replace(/\s+/g, ' ').trim();
    sections.push({
      id: 'sec_1',
      heading: 'Full Source Content',
      level: 1,
      preview: text.slice(0, 140),
      word_count: text.split(/\s+/).length,
    });
  }

  return sections;
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}
