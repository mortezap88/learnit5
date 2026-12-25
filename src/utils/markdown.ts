import {
  type TextDirection,
  getLetterLabel,
  hasLetterPrefix,
  stripLetterPrefix,
  toAsciiDigits,
} from "./direction";

export type FontSize = "sm" | "md" | "lg";

export type BlockType =
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "p"
  | "callout"
  | "ol"
  | "ul"
  | "subul"
  | "table"
  | "hr";

export interface TableData {
  headers: string[];
  rows: string[][];
}

export interface NoteBlock {
  id: string;
  type: BlockType;
  /** Raw inline text (without block prefix or outer <span data-size/data-indent>) */
  text: string;
  /** Optional explicit font-size override saved in markdown as <span data-size="..."> */
  size?: FontSize;
  /** Optional explicit horizontal indent level (0..6, ~1cm per step) saved as <span data-indent="N"> */
  indent: number;
  /** For ordered list items: the item number if parsed */
  order?: number;
  /** For table blocks */
  table?: TableData;
}

export const MIN_INDENT = 0;
export const MAX_INDENT = 6;
export const FONT_SIZE_ORDER: FontSize[] = ["sm", "md", "lg"];

/**
 * Natural default font size for each structural block type.
 */
export function getDefaultFontSize(type: BlockType): FontSize {
  if (type === "h1") return "lg";
  if (type === "h2" || type === "h3") return "md";
  return "sm";
}

/**
 * Effective visual font size of a block (explicit override or natural default).
 */
export function getEffectiveFontSize(block: Pick<NoteBlock, "type" | "size">): FontSize {
  return block.size ?? getDefaultFontSize(block.type);
}

/**
 * Shift a block one horizontal step left or right visually.
 * - Never changes block type or font size.
 * - Never adds bullets or numbers.
 * - In RTL, ArrowLeft shifts visually left (deeper from start margin, +1 indent).
 * - In LTR, ArrowRight shifts visually right (deeper from start margin, +1 indent).
 */
export function shiftBlockIndent(
  block: NoteBlock,
  visualArrow: "left" | "right",
  dir: TextDirection
): NoteBlock {
  const delta =
    dir === "rtl"
      ? visualArrow === "left"
        ? 1
        : -1
      : visualArrow === "right"
        ? 1
        : -1;
  const nextIndent = Math.max(MIN_INDENT, Math.min(MAX_INDENT, block.indent + delta));
  if (nextIndent === block.indent) return block;
  return { ...block, indent: nextIndent };
}

/**
 * Step a block's font size strictly up or down across the three sizes (sm, md, lg).
 * - Never changes block type.
 * - Saves explicitly as block.size so it serializes into <span data-size="...">.
 */
export function stepBlockSize(block: NoteBlock, arrow: "up" | "down"): NoteBlock {
  const current = getEffectiveFontSize(block);
  const idx = FONT_SIZE_ORDER.indexOf(current);
  const nextIdx = arrow === "up" ? Math.min(FONT_SIZE_ORDER.length - 1, idx + 1) : Math.max(0, idx - 1);
  const nextSize = FONT_SIZE_ORDER[nextIdx];
  if (nextSize === current && block.size === nextSize) return block;
  return { ...block, size: nextSize };
}

/**
 * Change a block's structural type from the right-click menu.
 * Preserves text content and indent; resets explicit size only if requested.
 */
export function changeBlockType(
  block: NoteBlock,
  targetType: Exclude<BlockType, "table">,
  dir: TextDirection,
  letterIndex = 0
): NoteBlock {
  let nextText = block.text;
  if (targetType === "h3" && !hasLetterPrefix(nextText)) {
    nextText = `${getLetterLabel(letterIndex, dir)} ${nextText}`.trim();
  } else if (block.type === "h3" && targetType !== "h3") {
    nextText = stripLetterPrefix(nextText);
  }

  return {
    ...block,
    type: targetType,
    text: nextText,
    size: undefined,
    order: targetType === "ol" ? block.order ?? 1 : undefined,
    table: undefined,
  };
}

/**
 * Unwrap our own outer metadata span: <span data-size="lg" data-indent="2">...</span>
 * Also supports legacy class-based or single-attribute spans.
 */
export function unwrapBlockMeta(rawContent: string): {
  text: string;
  size?: FontSize;
  indent: number;
} {
  let content = rawContent;
  let size: FontSize | undefined;
  let indent = 0;

  // Allow wrapping span at outer level of the line.
  const match = content.match(/^<span\s+([^>]+)>([\s\S]*)<\/span>$/i);
  if (match) {
    const attrs = match[1];
    const inner = match[2];

    const sizeAttr = attrs.match(/data-size=["'](sm|md|lg)["']/i);
    const indentAttr = attrs.match(/data-indent=["'](\d+)["']/i);
    const classAttr = attrs.match(/class=["'][^"']*\bfs-(sm|md|lg)\b[^"']*["']/i);

    if (sizeAttr || indentAttr || classAttr) {
      if (sizeAttr) size = sizeAttr[1].toLowerCase() as FontSize;
      else if (classAttr) size = classAttr[1].toLowerCase() as FontSize;

      if (indentAttr) {
        indent = Math.max(MIN_INDENT, Math.min(MAX_INDENT, parseInt(indentAttr[1], 10) || 0));
      }
      content = inner;
    }
  }

  return { text: content, size, indent };
}

/**
 * Wrap inner text in an inline metadata span when size override or indent is active.
 */
export function wrapBlockMeta(block: NoteBlock): string {
  const attrs: string[] = [];
  if (block.size) {
    attrs.push(`data-size="${block.size}"`);
  }
  if (block.indent > 0) {
    attrs.push(`data-indent="${block.indent}"`);
  }
  if (attrs.length === 0) {
    return block.text;
  }
  return `<span ${attrs.join(" ")}>${block.text}</span>`;
}

export type TableAlignment = "start" | "center" | "end";

export interface ParsedTableBlock {
  headers: string[];
  rows: string[][];
  alignments: TableAlignment[];
  nextIndex: number;
}

export function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c.trim()));
}

export function looksLikeTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && trimmed.length >= 3;
}

export function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let current = "";
  for (let idx = 0; idx < trimmed.length; idx++) {
    const ch = trimmed[idx];
    if (ch === "\\" && trimmed[idx + 1] === "|") {
      current += "|";
      idx++;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(separatorLine: string): TableAlignment[] {
  return splitTableRow(separatorLine).map((cell) => {
    const t = cell.trim();
    const startsColon = t.startsWith(":");
    const endsColon = t.endsWith(":");
    if (startsColon && endsColon) return "center";
    if (endsColon) return "end";
    return "start";
  });
}

/**
 * Parse a Markdown table starting at `startIndex` (header row + separator row + optional body rows).
 * Works whether or not a blank line precedes the table header, and supports compact `|---|---|`
 * separators, alignment markers, and escaped pipes `\|` inside cells.
 */
export function parseMarkdownTableBlock(
  lines: string[],
  startIndex: number
): ParsedTableBlock | null {
  if (startIndex < 0 || startIndex + 1 >= lines.length) return null;
  const headerLine = lines[startIndex];
  const sepLine = lines[startIndex + 1];
  if (!looksLikeTableRow(headerLine) || !isTableSeparatorLine(sepLine)) {
    return null;
  }
  const headers = splitTableRow(headerLine);
  const sepCells = splitTableRow(sepLine);
  if (headers.length === 0 || sepCells.length !== headers.length) {
    return null;
  }
  const alignments = parseTableAlignments(sepLine);
  const colCount = headers.length;
  const rows: string[][] = [];
  let i = startIndex + 2;
  while (i < lines.length && lines[i].trim() && looksLikeTableRow(lines[i])) {
    const parsedRow = splitTableRow(lines[i]);
    while (parsedRow.length < colCount) parsedRow.push("");
    rows.push(parsedRow.slice(0, colCount));
    i++;
  }
  return { headers, rows, alignments, nextIndex: i };
}

export interface ParsedListItem {
  text: string;
  order?: number;
  continuations: string[];
}

export interface ParsedListBlock {
  kind: "ol" | "ul";
  start: number;
  loose: boolean;
  items: ParsedListItem[];
  nextIndex: number;
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  for (let idx = 0; idx < line.length; idx++) {
    const ch = line[idx];
    if (ch === " ") count += 1;
    else if (ch === "\t") count += 2;
    else break;
  }
  return count;
}

const ORDERED_ITEM_RE = /^(\d+)\.\s+(.*)$/;
const UNORDERED_ITEM_RE = /^[-*]\s+(.*)$/;
const CONTINUATION_MARKER_RE = /^[→←↳↪↩»]/;
const BLOCK_BREAKER_RE = /^(?:`{3,}|~{3,}|#{1,3}\s+)/;

function matchListMarker(
  trimmed: string,
  expectedKind?: "ol" | "ul"
): { kind: "ol" | "ul"; text: string; order?: number } | null {
  if (!expectedKind || expectedKind === "ol") {
    const ol = trimmed.match(ORDERED_ITEM_RE);
    if (ol) {
      return { kind: "ol", order: Number.parseInt(ol[1], 10), text: ol[2] };
    }
  }
  if (!expectedKind || expectedKind === "ul") {
    const ul = trimmed.match(UNORDERED_ITEM_RE);
    if (ul) {
      return { kind: "ul", text: ul[1] };
    }
  }
  return null;
}

/**
 * Parse a Markdown ordered or unordered list starting at `startIndex`.
 * Keeps the list intact across indented continuation lines, arrow-prefixed
 * answer lines (e.g. `← ...` / `→ ...`), and blank lines between items so
 * ordered list numbering does not reset to `1.` on every Q&A item.
 */
export function parseMarkdownListBlock(
  lines: string[],
  startIndex: number
): ParsedListBlock | null {
  if (startIndex < 0 || startIndex >= lines.length) return null;
  const firstLine = lines[startIndex];
  const firstMatch = matchListMarker(firstLine.trim());
  if (!firstMatch) return null;

  const kind = firstMatch.kind;
  const baseIndent = countLeadingSpaces(firstLine);
  const start = kind === "ol" ? (firstMatch.order ?? 1) : 1;
  const items: ParsedListItem[] = [
    { text: firstMatch.text, order: firstMatch.order, continuations: [] },
  ];
  let loose = false;
  let i = startIndex + 1;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length) break;
      const nextTrimmed = lines[j].trim();
      const nextIndent = countLeadingSpaces(lines[j]);
      const nextMarker = matchListMarker(nextTrimmed, kind);
      if (nextMarker && nextIndent <= baseIndent + 1) {
        loose = true;
        items.push({
          text: nextMarker.text,
          order: nextMarker.order,
          continuations: [],
        });
        i = j + 1;
        continue;
      }
      break;
    }

    if (BLOCK_BREAKER_RE.test(trimmed)) break;
    if (parseMarkdownTableBlock(lines, i)) break;

    const indent = countLeadingSpaces(raw);
    const sameKindMarker = matchListMarker(trimmed, kind);
    if (sameKindMarker && indent <= baseIndent + 1) {
      items.push({
        text: sameKindMarker.text,
        order: sameKindMarker.order,
        continuations: [],
      });
      i += 1;
      continue;
    }

    const otherKindMarker = matchListMarker(trimmed, kind === "ol" ? "ul" : "ol");
    if (otherKindMarker && indent <= baseIndent) break;

    if (indent > baseIndent || CONTINUATION_MARKER_RE.test(trimmed)) {
      items[items.length - 1].continuations.push(trimmed);
      i += 1;
      continue;
    }

    break;
  }

  return { kind, start, loose, items, nextIndex: i };
}

/**
 * Parse a Markdown document into structured blocks preserving tables, lists,
 * callouts, headings, inline font-size spans, and horizontal indent spans.
 */
export function parseMarkdown(markdown: string): NoteBlock[] {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: NoteBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Markdown table: header row + separator row + optional data rows
    const parsedTable = parseMarkdownTableBlock(lines, i);
    if (parsedTable) {
      blocks.push({
        id: `b-${blocks.length}`,
        type: "table",
        text: "",
        indent: 0,
        table: { headers: parsedTable.headers, rows: parsedTable.rows },
      });
      i = parsedTable.nextIndex;
      continue;
    }

    // Horizontal rule / section divider
    if (/^(?:---+|[*]{3,}|___+)$/.test(trimmed)) {
      blocks.push({ id: `b-${blocks.length}`, type: "hr", text: "", indent: 0 });
      i++;
      continue;
    }

    // Headings
    const h1Match = trimmed.match(/^#\s+(.*)$/);
    if (h1Match) {
      const meta = unwrapBlockMeta(h1Match[1]);
      blocks.push({ id: `b-${blocks.length}`, type: "h1", ...meta });
      i++;
      continue;
    }

    const h2Match = trimmed.match(/^##\s+(.*)$/);
    if (h2Match) {
      const meta = unwrapBlockMeta(h2Match[1]);
      blocks.push({ id: `b-${blocks.length}`, type: "h2", ...meta });
      i++;
      continue;
    }

    const h3Match = trimmed.match(/^###\s+(.*)$/);
    if (h3Match) {
      const meta = unwrapBlockMeta(h3Match[1]);
      blocks.push({ id: `b-${blocks.length}`, type: "h3", ...meta });
      i++;
      continue;
    }

    const h4Match = trimmed.match(/^#{4,6}\s+(.*)$/);
    if (h4Match) {
      const meta = unwrapBlockMeta(h4Match[1]);
      blocks.push({ id: `b-${blocks.length}`, type: "h4", ...meta });
      i++;
      continue;
    }

    // Callout / blockquote (group consecutive '>' lines into one callout block)
    if (/^>\s?/.test(trimmed)) {
      const calloutLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        calloutLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      const joined = calloutLines.join("\n").trim();
      const meta = unwrapBlockMeta(joined);
      blocks.push({ id: `b-${blocks.length}`, type: "callout", ...meta });
      continue;
    }

    // Sub-bullet (indented bullet with 2+ spaces or tab)
    const subBulletMatch = rawLine.match(/^(?:[ \t]{2,})[-*•◦]\s+(.*)$/);
    if (subBulletMatch) {
      const meta = unwrapBlockMeta(subBulletMatch[1]);
      blocks.push({ id: `b-${blocks.length}`, type: "subul", ...meta });
      i++;
      continue;
    }

    // Top-level bullet
    const bulletMatch = trimmed.match(/^[-*•]\s+(.*)$/);
    if (bulletMatch) {
      const meta = unwrapBlockMeta(bulletMatch[1]);
      blocks.push({ id: `b-${blocks.length}`, type: "ul", ...meta });
      i++;
      continue;
    }

    // Ordered list item (supports ASCII and Persian/Arabic digits)
    const olMatch = trimmed.match(/^([0-9۰-۹٠-٩]+)[.)]\s+(.*)$/);
    if (olMatch) {
      const orderNum = parseInt(toAsciiDigits(olMatch[1]), 10);
      const meta = unwrapBlockMeta(olMatch[2]);
      blocks.push({
        id: `b-${blocks.length}`,
        type: "ol",
        order: Number.isFinite(orderNum) ? orderNum : 1,
        ...meta,
      });
      i++;
      continue;
    }

    // Regular paragraph line (keeps explicit lines intact so arrows act on the line/block)
    const meta = unwrapBlockMeta(trimmed);
    blocks.push({ id: `b-${blocks.length}`, type: "p", ...meta });
    i++;
  }

  return blocks;
}

/**
 * Serialize structured blocks back into clean Markdown, keeping inline
 * size/indent spans inside the text itself so they survive reloads.
 */
export function serializeBlocks(blocks: NoteBlock[]): string {
  const parts: string[] = [];
  let olCounter = 0;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const prev = i > 0 ? blocks[i - 1] : undefined;

    if (block.type === "ol") {
      olCounter = prev && (prev.type === "ol" || prev.type === "subul" || prev.type === "ul") ? olCounter + (prev.type === "ol" ? 1 : 0) : 1;
      if (!prev || (prev.type !== "ol" && prev.type !== "ul" && prev.type !== "subul")) {
        olCounter = block.order ?? 1;
      } else if (prev.type === "ol") {
        olCounter = (prev.order ?? olCounter) + 1;
      }
      // Keep explicit order if already set and sequential start
      const num = block.order && prev?.type !== "ol" ? block.order : olCounter;
      block.order = num;
    } else if (block.type !== "subul" && block.type !== "ul") {
      olCounter = 0;
    }

    const needsBlankBefore =
      i > 0 &&
      !(
        (block.type === "ul" && prev?.type === "ul") ||
        (block.type === "subul" && (prev?.type === "ul" || prev?.type === "subul" || prev?.type === "ol")) ||
        (block.type === "ol" && (prev?.type === "ol" || prev?.type === "subul")) ||
        (block.type === "ul" && prev?.type === "subul")
      );

    if (needsBlankBefore) {
      parts.push("");
    }

    switch (block.type) {
      case "h1":
        parts.push(`# ${wrapBlockMeta(block)}`);
        break;
      case "h2":
        parts.push(`## ${wrapBlockMeta(block)}`);
        break;
      case "h3":
        parts.push(`### ${wrapBlockMeta(block)}`);
        break;
      case "h4":
        parts.push(`#### ${wrapBlockMeta(block)}`);
        break;
      case "hr":
        parts.push("---");
        break;
      case "callout": {
        const inner = wrapBlockMeta(block);
        const lines = inner.split("\n");
        for (const line of lines) {
          parts.push(`> ${line}`);
        }
        break;
      }
      case "ol":
        parts.push(`${block.order ?? 1}. ${wrapBlockMeta(block)}`);
        break;
      case "ul":
        parts.push(`- ${wrapBlockMeta(block)}`);
        break;
      case "subul":
        parts.push(`  - ${wrapBlockMeta(block)}`);
        break;
      case "table": {
        if (!block.table) break;
        const { headers, rows } = block.table;
        const safeHeaders = headers.map((h) => h.replace(/\|/g, "\\|"));
        const sep = headers.map(() => "---");
        parts.push(`| ${safeHeaders.join(" | ")} |`);
        parts.push(`| ${sep.join(" | ")} |`);
        for (const row of rows) {
          const padded = [...row];
          while (padded.length < headers.length) padded.push("");
          const safeRow = padded.slice(0, headers.length).map((c) => c.replace(/\|/g, "\\|"));
          parts.push(`| ${safeRow.join(" | ")} |`);
        }
        break;
      }
      case "p":
      default:
        parts.push(wrapBlockMeta(block));
        break;
    }
  }

  return parts.join("\n").trimEnd();
}

/**
 * Table structural mutations (pure, immutable).
 */
export function insertTableRow(table: TableData, index: number): TableData {
  const emptyRow = table.headers.map(() => "");
  const rows = [...table.rows];
  const safeIndex = Math.max(0, Math.min(rows.length, index));
  rows.splice(safeIndex, 0, emptyRow);
  return { headers: [...table.headers], rows };
}

export function deleteTableRow(table: TableData, rowIndex: number): TableData {
  if (table.rows.length <= 1) {
    // Keep at least one editable row so the table stays usable.
    return {
      headers: [...table.headers],
      rows: [table.headers.map(() => "")],
    };
  }
  const rows = table.rows.filter((_, idx) => idx !== rowIndex);
  return { headers: [...table.headers], rows };
}

export function insertTableColumn(table: TableData, colIndex: number): TableData {
  const safeIndex = Math.max(0, Math.min(table.headers.length, colIndex));
  const headers = [...table.headers];
  headers.splice(safeIndex, 0, "");
  const rows = table.rows.map((row) => {
    const next = [...row];
    next.splice(safeIndex, 0, "");
    return next;
  });
  return { headers, rows };
}

export function deleteTableColumn(table: TableData, colIndex: number): TableData {
  if (table.headers.length <= 1) {
    return table;
  }
  const headers = table.headers.filter((_, idx) => idx !== colIndex);
  const rows = table.rows.map((row) => row.filter((_, idx) => idx !== colIndex));
  return { headers, rows };
}

/**
 * Derive a short tab title from the first heading or non-empty line of a note.
 */
export function deriveNoteTitle(markdown: string, fallback = "Untitled note"): string {
  const lines = markdown.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const stripped = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .trim();
    if (stripped) {
      return stripped.length > 28 ? `${stripped.slice(0, 27)}…` : stripped;
    }
  }
  return fallback;
}

/**
 * Escape HTML special characters before building inline formatted markup.
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Render safe inline Markdown (`**bold**`, `*italic*`, `` `code` ``) into HTML
 * for display inside the textbook view. Code tokens are isolated LTR so technical
 * acronyms and voltages (AVDD, MIPI, ±5V) never scramble inside Persian prose.
 */
export function renderInlineMarkdownToHtml(text: string): string {
  const escaped = escapeHtml(text);
  // 1. Preserve inline code spans first using placeholders
  const codeTokens: string[] = [];
  let result = escaped.replace(/`([^`]+)`/g, (_m, code: string) => {
    const tokenIndex = codeTokens.length;
    codeTokens.push(`<code class="matn-token" dir="ltr">${code}</code>`);
    return `\u0000CODE${tokenIndex}\u0000`;
  });

  // 2. Bold (**...**)
  result = result.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // 3. Italic (*...*)
  result = result.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  // 4. Preserve line breaks inside multi-line callouts
  result = result.replace(/\n/g, "<br />");

  // 5. Restore inline code tokens
  result = result.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeTokens[Number(idx)] ?? "");
  return result;
}
