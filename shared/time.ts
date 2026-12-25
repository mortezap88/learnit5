/**
 * Timezone helpers anchored to Sari, Mazandaran, Iran (Asia/Tehran, UTC+03:30).
 * Iran does not observe DST since 2022; Intl.DateTimeFormat with 'Asia/Tehran'
 * handles formatting and offsets accurately without external dependencies.
 */
export const USER_TIMEZONE = 'Asia/Tehran';
export const USER_LOCATION_LABEL = 'Sari, Mazandaran, Iran (Asia/Tehran)';
export const TEHRAN_OFFSET = '+03:30';
export const DEFAULT_PLAN_REMINDER_MINUTES = 45;
export const MAX_PLAN_REMINDER_MINUTES = 10080; // 7 days

export interface TehranTimeContext {
  timeZone: string;
  location: string;
  isoTehran: string;
  dateKey: string; // YYYY-MM-DD in Asia/Tehran
  displayDateTime: string;
  weekday: string;
}

function getTehranParts(date: Date): Record<string, string> {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: USER_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const out: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      out[part.type] = part.value;
    }
  }
  return out;
}

/** Returns structured current/reference time info in Asia/Tehran. */
export function getTehranTimeContext(now: Date = new Date()): TehranTimeContext {
  const parts = getTehranParts(now);
  const year = parts.year ?? '1970';
  const month = parts.month ?? '01';
  const day = parts.day ?? '01';
  const hour = parts.hour === '24' ? '00' : (parts.hour ?? '00');
  const minute = parts.minute ?? '00';
  const second = parts.second ?? '00';
  const weekday = parts.weekday ?? '';
  const dateKey = `${year}-${month}-${day}`;
  const isoTehran = `${dateKey}T${hour}:${minute}:${second}${TEHRAN_OFFSET}`;
  const displayDateTime = `${weekday}, ${dateKey} ${hour}:${minute} (${USER_TIMEZONE}, ${TEHRAN_OFFSET})`;

  return {
    timeZone: USER_TIMEZONE,
    location: USER_LOCATION_LABEL,
    isoTehran,
    dateKey,
    displayDateTime,
    weekday,
  };
}

/** Formats an ISO or YYYY-MM-DD / YYYY-MM-DDTHH:mm string in Asia/Tehran. */
export function formatTehranDateTime(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Date-only YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // Local datetime-local without timezone (treat as Asia/Tehran)
  const parsed = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)
    ? new Date(`${trimmed}${TEHRAN_OFFSET}`)
    : new Date(trimmed);

  if (Number.isNaN(parsed.getTime())) {
    return trimmed;
  }

  const parts = getTehranParts(parsed);
  const hour = parts.hour === '24' ? '00' : (parts.hour ?? '00');
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}`;
}

/** Normalizes user or model supplied due_at values into a valid ISO string (treating naive strings as Asia/Tehran). */
export function normalizePlanDueAt(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) {
    const withSec = trimmed.length === 16 ? `${trimmed}:00` : trimmed;
    const d = new Date(`${withSec}${TEHRAN_OFFSET}`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Parses a plan's due_at into epoch ms (date-only anchors to 09:00 Asia/Tehran). */
export function parsePlanDueAtMs(dueAt: string | null | undefined): number | null {
  if (!dueAt || typeof dueAt !== 'string') return null;
  const trimmed = dueAt.trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const d = new Date(`${trimmed}T09:00:00${TEHRAN_OFFSET}`);
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }

  const parsed = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)
    ? new Date(`${trimmed.length === 16 ? `${trimmed}:00` : trimmed}${TEHRAN_OFFSET}`)
    : new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
}

/** Normalizes reminder_minutes_before: null = disabled, 0..10080 = minutes before due_at. */
export function normalizeReminderMinutes(
  raw: unknown,
  fallback: number | null = DEFAULT_PLAN_REMINDER_MINUTES,
): number | null {
  if (raw === null) return null;
  if (raw === undefined || raw === '') return fallback;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  if (rounded < 0) return 0;
  if (rounded > MAX_PLAN_REMINDER_MINUTES) return MAX_PLAN_REMINDER_MINUTES;
  return rounded;
}

/** Returns the effective reminder lead time for a plan (defaults to 45 minutes when unset). */
export function getEffectiveReminderMinutes(plan: {
  reminder_minutes_before?: number | null;
}): number | null {
  if (plan.reminder_minutes_before === null) return null;
  return normalizeReminderMinutes(plan.reminder_minutes_before, DEFAULT_PLAN_REMINDER_MINUTES);
}

/** Computes the epoch ms when a plan's reminder should trigger. */
export function getPlanReminderTriggerMs(plan: {
  due_at?: string | null;
  reminder_minutes_before?: number | null;
}): number | null {
  const dueMs = parsePlanDueAtMs(plan.due_at);
  if (dueMs === null) return null;
  const mins = getEffectiveReminderMinutes(plan);
  if (mins === null) return null;
  return dueMs - mins * 60_000;
}

/** Returns true when an open, un-dismissed plan's reminder time has been reached. */
export function isPlanReminderDue(
  plan: {
    status: 'open' | 'done' | 'cancelled';
    due_at?: string | null;
    reminder_minutes_before?: number | null;
    reminded_at?: string | null;
  },
  now: Date = new Date(),
): boolean {
  if (plan.status !== 'open') return false;
  if (plan.reminded_at) return false;
  const triggerMs = getPlanReminderTriggerMs(plan);
  if (triggerMs === null) return false;
  return now.getTime() >= triggerMs;
}

/** Short label for displaying a plan's reminder lead time. */
export function formatReminderOffsetLabel(minutes: number | null | undefined): string {
  if (minutes === null) return 'No reminder';
  const effective = normalizeReminderMinutes(minutes, DEFAULT_PLAN_REMINDER_MINUTES);
  if (effective === null) return 'No reminder';
  if (effective === 0) return 'At time';
  if (effective % 1440 === 0) return `${effective / 1440}d before`;
  if (effective % 60 === 0) return `${effective / 60}h before`;
  return `${effective}m before`;
}

export type PlanRecurrenceKind = 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';

/** Normalizes any recurrence input to a valid PlanRecurrenceKind (defaults to 'once'). */
export function normalizePlanRecurrence(raw: unknown): PlanRecurrenceKind {
  if (typeof raw !== 'string') return 'once';
  const v = raw.trim().toLowerCase();
  if (v === 'daily' || v === 'weekly' || v === 'monthly' || v === 'yearly') return v;
  return 'once';
}

/** Human-readable label for a plan's recurrence schedule. */
export function formatRecurrenceLabel(recurrence: PlanRecurrenceKind | undefined): string {
  switch (recurrence) {
    case 'daily':
      return 'Daily';
    case 'weekly':
      return 'Weekly';
    case 'monthly':
      return 'Monthly';
    case 'yearly':
      return 'Yearly';
    default:
      return 'One-time';
  }
}

/** Advances a Tehran wall-clock due_at by one recurrence step (ensuring the next date is strictly in the future relative to now). */
export function advancePlanDueAt(
  dueAt: string | null | undefined,
  recurrence: PlanRecurrenceKind | undefined,
  now: Date = new Date(),
): string | null {
  const kind = normalizePlanRecurrence(recurrence);
  if (kind === 'once') return dueAt ?? null;
  if (!dueAt || !dueAt.trim()) return null;

  const trimmed = dueAt.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const baseMs = parsePlanDueAtMs(trimmed);
  if (baseMs === null) return null;

  const stepOnce = (ms: number): number => {
    const p = getTehranParts(new Date(ms));
    const y = Number(p.year);
    const m = Number(p.month);
    const d = Number(p.day);
    const hh = p.hour === '24' ? '00' : (p.hour ?? '09');
    const mm = p.minute ?? '00';
    const ss = p.second ?? '00';

    if (kind === 'daily') {
      const next = new Date(Date.UTC(y, m - 1, d + 1));
      const ny = String(next.getUTCFullYear()).padStart(4, '0');
      const nm = String(next.getUTCMonth() + 1).padStart(2, '0');
      const nd = String(next.getUTCDate()).padStart(2, '0');
      return new Date(`${ny}-${nm}-${nd}T${hh}:${mm}:${ss}${TEHRAN_OFFSET}`).getTime();
    }
    if (kind === 'weekly') {
      const next = new Date(Date.UTC(y, m - 1, d + 7));
      const ny = String(next.getUTCFullYear()).padStart(4, '0');
      const nm = String(next.getUTCMonth() + 1).padStart(2, '0');
      const nd = String(next.getUTCDate()).padStart(2, '0');
      return new Date(`${ny}-${nm}-${nd}T${hh}:${mm}:${ss}${TEHRAN_OFFSET}`).getTime();
    }
    if (kind === 'monthly') {
      const targetMonth = m; // m is 1-based; JS UTC month index m == next month
      const targetYear = y + Math.floor(targetMonth / 12);
      const nextMonthIdx = targetMonth % 12;
      const daysInTargetMonth = new Date(Date.UTC(targetYear, nextMonthIdx + 1, 0)).getUTCDate();
      const ndNum = Math.min(d, daysInTargetMonth);
      const ny = String(targetYear).padStart(4, '0');
      const nm = String(nextMonthIdx + 1).padStart(2, '0');
      const nd = String(ndNum).padStart(2, '0');
      return new Date(`${ny}-${nm}-${nd}T${hh}:${mm}:${ss}${TEHRAN_OFFSET}`).getTime();
    }
    // yearly
    const targetYear = y + 1;
    const daysInMonth = new Date(Date.UTC(targetYear, m, 0)).getUTCDate();
    const ndNum = Math.min(d, daysInMonth);
    const ny = String(targetYear).padStart(4, '0');
    const nm = String(m).padStart(2, '0');
    const nd = String(ndNum).padStart(2, '0');
    return new Date(`${ny}-${nm}-${nd}T${hh}:${mm}:${ss}${TEHRAN_OFFSET}`).getTime();
  };

  let nextMs = stepOnce(baseMs);
  let guard = 0;
  while (nextMs <= now.getTime() && guard < 400) {
    nextMs = stepOnce(nextMs);
    guard += 1;
  }

  if (isDateOnly) {
    return getTehranTimeContext(new Date(nextMs)).dateKey;
  }
  return new Date(nextMs).toISOString();
}

/** Returns true if an open plan's due_at is strictly in the past relative to Asia/Tehran time. */
export function isPlanOverdue(
  dueAt: string | null | undefined,
  status: 'open' | 'done' | 'cancelled',
  now: Date = new Date(),
): boolean {
  if (status !== 'open' || !dueAt) return false;
  const trimmed = dueAt.trim();
  if (!trimmed) return false;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const todayKey = getTehranTimeContext(now).dateKey;
    return trimmed < todayKey;
  }

  const parsed = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)
    ? new Date(`${trimmed}${TEHRAN_OFFSET}`)
    : new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.getTime() < now.getTime();
}

/** Builds a concise system-prompt block anchoring the assistant to Sari / Tehran time. */
export function buildTehranTimePromptBlock(now: Date = new Date()): string {
  const ctx = getTehranTimeContext(now);
  return `USER LOCATION & TIME:\n- Location: ${ctx.location}\n- Current local time: ${ctx.displayDateTime}\n- Current ISO (Tehran): ${ctx.isoTehran}\n- Always interpret "today", "tonight", "tomorrow", "next hour", "this weekend", and "next week" strictly in Asia/Tehran time (${TEHRAN_OFFSET}).`;
}

/** Normalizes sparse temporal fields for a My State note (timeless omits both fields for zero token overhead). */
export function normalizeStateTemporalFields(
  input: {
    time_precision?: unknown;
    time_ref?: unknown;
  },
  fallbackNowIso?: string,
): { time_precision?: 'date' | 'datetime'; time_ref?: string } {
  const rawPrecision =
    typeof input.time_precision === 'string'
      ? input.time_precision.trim().toLowerCase()
      : input.time_precision === null
        ? 'timeless'
        : '';
  const rawRef = typeof input.time_ref === 'string' ? input.time_ref.trim() : '';

  if (rawPrecision === 'timeless' || rawPrecision === 'none') {
    return {};
  }

  let effectivePrecision: 'date' | 'datetime' | null =
    rawPrecision === 'date' || rawPrecision === 'datetime' ? rawPrecision : null;

  if (!effectivePrecision) {
    if (!rawRef) return {};
    effectivePrecision = /^\d{4}-\d{2}-\d{2}$/.test(rawRef) ? 'date' : 'datetime';
  }

  const fallback = fallbackNowIso && fallbackNowIso.trim() ? fallbackNowIso.trim() : '';

  if (effectivePrecision === 'date') {
    const candidate = rawRef || fallback;
    if (!candidate) return {};
    if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) {
      return { time_precision: 'date', time_ref: candidate };
    }
    const formatted = formatTehranDateTime(candidate);
    const match = formatted.match(/^(\d{4}-\d{2}-\d{2})/);
    if (!match) return {};
    return { time_precision: 'date', time_ref: match[1] };
  }

  // datetime
  const candidate = rawRef || fallback;
  if (!candidate) return {};
  if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) {
    const anchored = new Date(`${candidate}T09:00:00${TEHRAN_OFFSET}`);
    if (Number.isNaN(anchored.getTime())) return {};
    return { time_precision: 'datetime', time_ref: anchored.toISOString() };
  }
  const normalized = normalizePlanDueAt(candidate);
  if (!normalized) return {};
  return { time_precision: 'datetime', time_ref: normalized };
}

/** Formats a My State note's compact Tehran time tag (empty string for timeless notes). */
export function formatStateTimeTag(item: {
  time_precision?: 'timeless' | 'date' | 'datetime' | null;
  time_ref?: string | null;
}): string {
  if (!item.time_precision || item.time_precision === 'timeless') return '';
  if (!item.time_ref || !item.time_ref.trim()) return '';
  const formatted = formatTehranDateTime(item.time_ref);
  if (!formatted) return '';
  if (item.time_precision === 'date') {
    const match = formatted.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : '';
  }
  // Strict YYYY-MM-DD HH:mm only (ignore malformed strings)
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(formatted) ? formatted : '';
}
