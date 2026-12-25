export interface NoteHistory {
  past: string[];
  future: string[];
}

export const MAX_HISTORY_SNAPSHOTS = 60;

export function createHistory(): NoteHistory {
  return { past: [], future: [] };
}

/**
 * Record a previous markdown snapshot before a discrete operation
 * (commit from Rendered view, arrow indent/size, context-menu type change,
 * table mutation, or AI Tidy rewrite).
 */
export function pushSnapshot(
  history: NoteHistory,
  previousValue: string,
  nextValue: string
): NoteHistory {
  if (previousValue === nextValue) {
    return history;
  }
  const lastPast = history.past[history.past.length - 1];
  if (lastPast === previousValue) {
    return { past: history.past, future: [] };
  }
  const nextPast = [...history.past, previousValue];
  if (nextPast.length > MAX_HISTORY_SNAPSHOTS) {
    nextPast.shift();
  }
  return {
    past: nextPast,
    future: [],
  };
}

/**
 * Step backward one snapshot.
 */
export function undoSnapshot(
  history: NoteHistory,
  currentValue: string
): { history: NoteHistory; value: string; changed: boolean } {
  if (history.past.length === 0) {
    return { history, value: currentValue, changed: false };
  }
  const previous = history.past[history.past.length - 1];
  const nextPast = history.past.slice(0, -1);
  return {
    history: {
      past: nextPast,
      future: [currentValue, ...history.future].slice(0, MAX_HISTORY_SNAPSHOTS),
    },
    value: previous,
    changed: true,
  };
}

/**
 * Step forward one snapshot.
 */
export function redoSnapshot(
  history: NoteHistory,
  currentValue: string
): { history: NoteHistory; value: string; changed: boolean } {
  if (history.future.length === 0) {
    return { history, value: currentValue, changed: false };
  }
  const next = history.future[0];
  const nextFuture = history.future.slice(1);
  return {
    history: {
      past: [...history.past, currentValue].slice(-MAX_HISTORY_SNAPSHOTS),
      future: nextFuture,
    },
    value: next,
    changed: true,
  };
}
