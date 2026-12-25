import type {
  ChatNotebookEditRecord,
  NotebookEditOperation,
  NotebookEditOpKind,
} from './types.ts';

const MAX_TEXTBOOK_CHARS = 400_000;
const MAX_NOTEBOOK_EDIT_OPS = 8;
const MAX_EDIT_METADATA_BYTES = 18_000;
const CONTEXT_WINDOW_CHARS = 28;

const NOTEBOOK_BLOCK_COMPLETE_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_notebook(?:[ \t]+json)?[ \t]*\r?\n?([\s\S]*?)(?:`{3,}|~{3,})/gi;
const NOTEBOOK_BLOCK_PARTIAL_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_notebook(?:[ \t]+json)?[\s\S]*$/i;
const NOTEBOOK_BLOCK_UNCLOSED_CAPTURE_RE =
  /(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?mnemos_notebook(?:[ \t]+json)?[ \t]*\r?\n?([\s\S]*)$/i;

const ALLOWED_OPS = new Set<NotebookEditOpKind>([
  'insert_after',
  'insert_before',
  'replace',
  'delete',
  'append',
]);

/** Returns true if the text contains a raw `mnemos_notebook` fenced block (closed or unclosed). */
export function hasRawNotebookBlock(text: string): boolean {
  return NOTEBOOK_BLOCK_PARTIAL_RE.test(text);
}

/** Removes complete or still-streaming `mnemos_notebook` blocks so raw JSON never flickers in chat UI. */
export function stripStreamingNotebookBlock(text: string): string {
  return text
    .replace(NOTEBOOK_BLOCK_COMPLETE_RE, '')
    .replace(NOTEBOOK_BLOCK_PARTIAL_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function repairLooseJson(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else if (ch === '"') {
        let nextIdx = i + 1;
        while (nextIdx < raw.length && /\s/.test(raw[nextIdx])) nextIdx += 1;
        const nextChar = raw[nextIdx];
        if (
          nextIdx >= raw.length ||
          nextChar === ',' ||
          nextChar === '}' ||
          nextChar === ']' ||
          nextChar === ':'
        ) {
          out += ch;
          inString = false;
        } else {
          out += '\\"';
        }
      } else {
        out += ch;
      }
    } else {
      out += ch;
      if (ch === '"') {
        inString = true;
      }
    }
  }

  return out.replace(/,\s*([}\]])/g, '$1');
}

function sanitizeNotebookOperations(rawEntries: unknown[]): NotebookEditOperation[] {
  const ops: NotebookEditOperation[] = [];
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const rawOp = typeof obj.op === 'string' ? obj.op.trim().toLowerCase() : '';
    if (!ALLOWED_OPS.has(rawOp as NotebookEditOpKind)) continue;
    const op = rawOp as NotebookEditOpKind;

    const anchor = typeof obj.anchor === 'string' ? obj.anchor : undefined;
    const content = typeof obj.content === 'string' ? obj.content : undefined;
    const summary =
      typeof obj.summary === 'string' && obj.summary.trim()
        ? obj.summary.trim().slice(0, 180)
        : undefined;

    if (op !== 'append' && (!anchor || !anchor.trim())) continue;
    if (op !== 'delete' && (content === undefined || !content.trim())) continue;

    ops.push({
      op,
      ...(anchor !== undefined ? { anchor } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(summary ? { summary } : {}),
    });
    if (ops.length >= MAX_NOTEBOOK_EDIT_OPS) break;
  }
  return ops;
}

/** Extracts validated notebook edit operations from an assistant reply's `mnemos_notebook` JSON block. */
export function parseConversationalNotebookEdits(rawText: string): {
  cleanText: string;
  operations: NotebookEditOperation[];
} {
  const rawEntries: unknown[] = [];
  const completeMatches = Array.from(rawText.matchAll(NOTEBOOK_BLOCK_COMPLETE_RE));
  const payloads: string[] = completeMatches.map((m) => (m[1] ?? '').trim());

  const withoutComplete = rawText.replace(NOTEBOOK_BLOCK_COMPLETE_RE, '');
  const unclosedMatch = withoutComplete.match(NOTEBOOK_BLOCK_UNCLOSED_CAPTURE_RE);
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
        const repaired = repairLooseJson(payload);
        const parsed = JSON.parse(repaired);
        if (Array.isArray(parsed)) rawEntries.push(...parsed);
        else if (parsed && typeof parsed === 'object') rawEntries.push(parsed);
      } catch {
        // Ignore malformed block so raw text can be preserved for visibility
      }
    }
  }

  const operations = sanitizeNotebookOperations(rawEntries);
  return {
    cleanText: operations.length > 0 ? stripStreamingNotebookBlock(rawText) : rawText.trim(),
    operations,
  };
}

/**
 * Normalizes Persian/Arabic letter variants, invisible bidi marks, and line endings
 * while returning an index map back to exact character positions in `source`.
 */
function buildNormalizedIndexMap(source: string): { norm: string; map: number[] } {
  let norm = '';
  const map: number[] = [];
  let pendingSpaceStart = -1;

  for (let i = 0; i < source.length; i += 1) {
    let ch = source[i];
    // Strip invisible directional/BOM marks that models often drop or add.
    if (ch === '\u200E' || ch === '\u200F' || ch === '\uFEFF' || ch === '\u202A' || ch === '\u202B' || ch === '\u202C') {
      continue;
    }
    if (ch === '\r') {
      if (source[i + 1] === '\n') continue;
      ch = '\n';
    }
    // Normalize Arabic Yeh/Kaf to Persian Yeh/Kaf.
    if (ch === '\u064A' || ch === '\u0649') ch = '\u06CC';
    else if (ch === '\u0643') ch = '\u06A9';
    // Collapse horizontal whitespace runs into a single space for tolerant matching.
    if (ch === ' ' || ch === '\t' || ch === '\u00A0') {
      if (norm.length === 0 || norm[norm.length - 1] === '\n') continue;
      if (pendingSpaceStart < 0) pendingSpaceStart = i;
      continue;
    }
    if (ch === '\n') {
      pendingSpaceStart = -1;
      norm += '\n';
      map.push(i);
      continue;
    }
    if (pendingSpaceStart >= 0 && norm.length > 0) {
      norm += ' ';
      map.push(pendingSpaceStart);
      pendingSpaceStart = -1;
    }
    norm += ch;
    map.push(i);
  }
  // Sentinel end offset so slice end maps cleanly.
  map.push(source.length);
  return { norm, map };
}

function normalizeForMatch(raw: string): string {
  return buildNormalizedIndexMap(raw).norm.trim();
}

function findUniqueRange(
  source: string,
  needle: string,
): { start: number; end: number } | { error: string } {
  const trimmedNeedle = needle.trim();
  if (!trimmedNeedle) {
    return { error: 'Empty target text.' };
  }

  // Pass 1: exact substring match (preferring raw needle first, then trimmed)
  for (const candidate of needle === trimmedNeedle ? [needle] : [needle, trimmedNeedle]) {
    const first = source.indexOf(candidate);
    if (first >= 0) {
      const second = source.indexOf(candidate, first + Math.max(1, candidate.length));
      if (second < 0) {
        return { start: first, end: first + candidate.length };
      }
      return { error: 'Multiple matching passages found in the notebook; be more specific.' };
    }
  }

  // Pass 2: Persian/Arabic/bidi/whitespace-tolerant match mapped back to exact offsets
  const normNeedle = normalizeForMatch(trimmedNeedle);
  if (!normNeedle) {
    return { error: 'Empty target text.' };
  }
  const { norm, map } = buildNormalizedIndexMap(source);
  const firstNorm = norm.indexOf(normNeedle);
  if (firstNorm < 0) {
    return { error: 'Could not find the referenced passage in the active notebook.' };
  }
  const secondNorm = norm.indexOf(normNeedle, firstNorm + Math.max(1, normNeedle.length));
  if (secondNorm >= 0) {
    return { error: 'Multiple matching passages found in the notebook; be more specific.' };
  }

  const start = map[firstNorm];
  const endNormIdx = firstNorm + normNeedle.length - 1;
  const lastCharOrig = map[endNormIdx];
  const end = Math.min(source.length, lastCharOrig + 1);
  return { start, end };
}

function looksLikeListItem(line: string): boolean {
  const trimmed = line.trimStart();
  return (
    /^[-*+]\s+/.test(trimmed) ||
    /^\d+[.)]\s+/.test(trimmed) ||
    /^[\u06F0-\u06F9]+[.)]\s+/.test(trimmed)
  );
}

function defaultSummaryForOp(op: NotebookEditOpKind, textbookTitle: string): string {
  if (op === 'append') return `Added note to ${textbookTitle}`;
  if (op === 'insert_after') return `Inserted note in ${textbookTitle}`;
  if (op === 'insert_before') return `Inserted note in ${textbookTitle}`;
  if (op === 'replace') return `Updated note in ${textbookTitle}`;
  return `Removed passage from ${textbookTitle}`;
}

function formatInsertionBlock(
  source: string,
  pos: number,
  rawInsert: string,
  direction: 'after' | 'before' | 'append',
): string {
  const body = rawInsert.replace(/\r\n/g, '\n').trim();
  if (!body) return '';

  const before = source.slice(0, pos);
  const after = source.slice(pos);

  const prevLine = before.split('\n').pop() ?? '';
  const nextLine = after.split('\n')[0] ?? '';
  const isAdjacentList =
    (direction === 'after' && looksLikeListItem(prevLine) && looksLikeListItem(body.split('\n')[0] ?? '')) ||
    (direction === 'before' && looksLikeListItem(nextLine) && looksLikeListItem(body.split('\n').pop() ?? ''));

  const sep = isAdjacentList ? '\n' : '\n\n';

  if (direction === 'append') {
    if (!before.trim()) return body;
    const trailingNewlines = (before.match(/\n*$/)?.[0].length ?? 0);
    const needed = Math.max(0, 2 - trailingNewlines);
    return `${'\n'.repeat(needed)}${body}`;
  }

  if (direction === 'after') {
    const leading = before.length === 0 ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? (isAdjacentList ? '' : '\n') : sep;
    const trailing = after.length === 0 ? '' : after.startsWith('\n\n') ? '' : after.startsWith('\n') ? (isAdjacentList ? '' : '\n') : sep;
    return `${leading}${body}${trailing}`;
  }

  // direction === 'before'
  const leading = before.length === 0 ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? (isAdjacentList ? '' : '\n') : sep;
  const trailing = after.length === 0 ? '' : after.startsWith('\n\n') ? '' : after.startsWith('\n') ? (isAdjacentList ? '' : '\n') : sep;
  return `${leading}${body}${trailing}`;
}

/** Keeps serialized `metadata.notebook_edits` comfortably within Firestore's 60KB metadataJson limit. */
export function compactNotebookEditRecordsForMetadata(
  records: ChatNotebookEditRecord[],
): ChatNotebookEditRecord[] {
  const cloned = records.map((r) => ({ ...r }));
  let total = JSON.stringify(cloned).length;
  if (total <= MAX_EDIT_METADATA_BYTES) return cloned;

  // Drop bulky context snippets first if an edit touched a very large block
  for (const r of cloned) {
    if (total <= MAX_EDIT_METADATA_BYTES) break;
    if (r.prefix_context || r.suffix_context) {
      delete r.prefix_context;
      delete r.suffix_context;
      total = JSON.stringify(cloned).length;
    }
  }
  return cloned;
}

/**
 * Applies validated notebook edit operations sequentially to the active notebook's Markdown content.
 * Returns the updated content and compact, cloud-syncable edit records supporting deterministic Undo/Redo.
 */
export function applyNotebookOperations(
  originalContent: string,
  textbookId: string,
  textbookTitle: string,
  operations: NotebookEditOperation[],
  messageId: string,
): {
  nextContent: string;
  changed: boolean;
  records: ChatNotebookEditRecord[];
} {
  let content = originalContent;
  const records: ChatNotebookEditRecord[] = [];
  let changed = false;

  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i];
    const editId = `${messageId}_ne_${i + 1}`;
    const summary = op.summary ?? defaultSummaryForOp(op.op, textbookTitle);

    if (op.op === 'append') {
      const insertText = formatInsertionBlock(content, content.length, op.content ?? '', 'append');
      if (!insertText) {
        records.push({
          id: editId,
          textbook_id: textbookId,
          textbook_title: textbookTitle,
          op: op.op,
          summary,
          before_text: '',
          after_text: '',
          start_offset: content.length,
          failed_reason: 'Empty content.',
        });
        continue;
      }
      if (content.length + insertText.length > MAX_TEXTBOOK_CHARS) {
        records.push({
          id: editId,
          textbook_id: textbookId,
          textbook_title: textbookTitle,
          op: op.op,
          summary,
          before_text: '',
          after_text: '',
          start_offset: content.length,
          failed_reason: 'Notebook size limit reached.',
        });
        continue;
      }
      const startOffset = content.length;
      const prefix = content.slice(Math.max(0, startOffset - CONTEXT_WINDOW_CHARS), startOffset);
      content = `${content}${insertText}`;
      changed = true;
      records.push({
        id: editId,
        textbook_id: textbookId,
        textbook_title: textbookTitle,
        op: op.op,
        summary,
        before_text: '',
        after_text: insertText,
        start_offset: startOffset,
        ...(prefix ? { prefix_context: prefix } : {}),
        reverted: false,
      });
      continue;
    }

    const found = findUniqueRange(content, op.anchor ?? '');
    if ('error' in found) {
      records.push({
        id: editId,
        textbook_id: textbookId,
        textbook_title: textbookTitle,
        op: op.op,
        summary,
        before_text: '',
        after_text: '',
        start_offset: 0,
        failed_reason: found.error,
      });
      continue;
    }

    let start = found.start;
    let end = found.end;
    let replacement = '';

    if (op.op === 'insert_after') {
      // Snap to end of matched line so we insert a clean new note/item instead of splitting a sentence.
      const nextNewline = content.indexOf('\n', end);
      const lineEnd = nextNewline >= 0 ? nextNewline : content.length;
      start = lineEnd;
      end = lineEnd;
      replacement = formatInsertionBlock(content, start, op.content ?? '', 'after');
    } else if (op.op === 'insert_before') {
      // Snap to start of matched line so the new note sits cleanly above it.
      const prevNewline = content.lastIndexOf('\n', Math.max(0, start - 1));
      const lineStart = prevNewline >= 0 ? prevNewline + 1 : 0;
      start = lineStart;
      end = lineStart;
      replacement = formatInsertionBlock(content, start, op.content ?? '', 'before');
    } else if (op.op === 'replace') {
      replacement = (op.content ?? '').replace(/\r\n/g, '\n');
    } else if (op.op === 'delete') {
      // If the matched text covers an entire line, remove the trailing newline too so no orphan blank gap remains.
      const atLineStart = start === 0 || content[start - 1] === '\n';
      const atLineEnd = end === content.length || content[end] === '\n';
      if (atLineStart && atLineEnd) {
        if (content[end] === '\n') {
          end += 1;
        } else if (start > 0 && content[start - 1] === '\n') {
          start -= 1;
        }
      }
      replacement = '';
    }

    const beforeText = content.slice(start, end);
    const nextLength = content.length - beforeText.length + replacement.length;
    if (nextLength > MAX_TEXTBOOK_CHARS) {
      records.push({
        id: editId,
        textbook_id: textbookId,
        textbook_title: textbookTitle,
        op: op.op,
        summary,
        before_text: '',
        after_text: '',
        start_offset: start,
        failed_reason: 'Notebook size limit reached.',
      });
      continue;
    }

    if (beforeText === replacement) {
      records.push({
        id: editId,
        textbook_id: textbookId,
        textbook_title: textbookTitle,
        op: op.op,
        summary,
        before_text: beforeText,
        after_text: replacement,
        start_offset: start,
        failed_reason: 'No change needed (already matches).',
      });
      continue;
    }

    const prefix = content.slice(Math.max(0, start - CONTEXT_WINDOW_CHARS), start);
    const suffix = content.slice(end, Math.min(content.length, end + CONTEXT_WINDOW_CHARS));
    content = `${content.slice(0, start)}${replacement}${content.slice(end)}`;
    changed = true;
    records.push({
      id: editId,
      textbook_id: textbookId,
      textbook_title: textbookTitle,
      op: op.op,
      summary,
      before_text: beforeText,
      after_text: replacement,
      start_offset: start,
      ...(prefix ? { prefix_context: prefix } : {}),
      ...(suffix ? { suffix_context: suffix } : {}),
      reverted: false,
    });
  }

  return {
    nextContent: content,
    changed,
    records: compactNotebookEditRecordsForMetadata(records),
  };
}

function locateSpanForPatch(
  content: string,
  expectedText: string,
  startOffset: number,
  prefixContext?: string,
  suffixContext?: string,
): number | null {
  // 1. Exact offset check (O(1) fast path)
  if (
    startOffset >= 0 &&
    startOffset + expectedText.length <= content.length &&
    content.slice(startOffset, startOffset + expectedText.length) === expectedText
  ) {
    return startOffset;
  }

  // 2. Context-anchored exact match (survives edits elsewhere in the document)
  const prefix = prefixContext ?? '';
  const suffix = suffixContext ?? '';
  if (prefix || suffix) {
    const wrapped = `${prefix}${expectedText}${suffix}`;
    const idx = content.indexOf(wrapped);
    if (idx >= 0 && content.indexOf(wrapped, idx + 1) < 0) {
      return idx + prefix.length;
    }
  }

  // 3. Unique non-empty substring match fallback
  if (expectedText.length > 0) {
    const first = content.indexOf(expectedText);
    if (first >= 0 && content.indexOf(expectedText, first + 1) < 0) {
      return first;
    }
  }

  return null;
}

/** Reverts a previously applied chat notebook edit deterministically (never silently corrupts later manual edits). */
export function revertNotebookEdit(
  content: string,
  record: ChatNotebookEditRecord,
): { ok: true; nextContent: string } | { ok: false; error: string } {
  if (record.failed_reason) {
    return { ok: false, error: 'This edit was never applied.' };
  }
  if (record.reverted) {
    return { ok: true, nextContent: content };
  }

  const pos = locateSpanForPatch(
    content,
    record.after_text,
    record.start_offset,
    record.prefix_context,
    record.suffix_context,
  );
  if (pos === null) {
    return {
      ok: false,
      error: 'That passage was modified or removed later, so it cannot be undone automatically.',
    };
  }

  const nextContent = `${content.slice(0, pos)}${record.before_text}${content.slice(pos + record.after_text.length)}`;
  if (nextContent.length > MAX_TEXTBOOK_CHARS) {
    return { ok: false, error: 'Restoring this passage exceeds the notebook size limit.' };
  }
  return { ok: true, nextContent };
}

/** Re-applies a previously undone chat notebook edit deterministically. */
export function reapplyNotebookEdit(
  content: string,
  record: ChatNotebookEditRecord,
): { ok: true; nextContent: string } | { ok: false; error: string } {
  if (record.failed_reason) {
    return { ok: false, error: 'This edit was never applied.' };
  }
  if (!record.reverted) {
    return { ok: true, nextContent: content };
  }

  const pos = locateSpanForPatch(
    content,
    record.before_text,
    record.start_offset,
    record.prefix_context,
    record.suffix_context,
  );
  if (pos === null) {
    return {
      ok: false,
      error: 'That passage was modified later, so this edit cannot be re-applied automatically.',
    };
  }

  const nextContent = `${content.slice(0, pos)}${record.after_text}${content.slice(pos + record.before_text.length)}`;
  if (nextContent.length > MAX_TEXTBOOK_CHARS) {
    return { ok: false, error: 'Re-applying this passage exceeds the notebook size limit.' };
  }
  return { ok: true, nextContent };
}
