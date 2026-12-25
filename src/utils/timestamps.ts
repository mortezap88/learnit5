/**
 * Formats an ISO timestamp into a compact human-readable label (e.g. "Dec 22, 1:35 PM").
 * Includes the year only when it differs from the current calendar year.
 */
export function formatItemTimestamp(iso?: string | null, now = new Date()): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';

  const sameYear = date.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

/**
 * Returns the numeric sort key (ms since epoch) representing when an item was last modified.
 * Falls back to `created_at` when `updated_at` is missing or invalid.
 */
export function getItemLastModifiedMs(item: { updated_at?: string; created_at?: string }): number {
  const raw = item.updated_at || item.created_at;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Sorts items oldest-first so the newest / most recently modified item sits at the bottom.
 */
export function compareByLastModifiedAsc(
  a: { id: number; updated_at?: string; created_at?: string },
  b: { id: number; updated_at?: string; created_at?: string },
): number {
  const diff = getItemLastModifiedMs(a) - getItemLastModifiedMs(b);
  if (diff !== 0) return diff;
  return a.id - b.id;
}
