import { type BlockType, type NoteBlock, parseMarkdown, serializeBlocks } from "./markdown";

export const DELETE_TOKEN = "<<DELETE>>";
export const POINTER_MARKER = "<<<POINTER>>>";

export interface PointerLocation {
  /** Exact word or short token directly under the right-click cursor */
  word: string;
  /** Short surrounding phrase snippet with exact click spot */
  phrase: string;
  /** Character offset within the clicked block text (or cell value) */
  charOffset?: number;
  /** Screen coordinates where the user right-clicked */
  x: number;
  y: number;
}

export type EditMode = "selection" | "block" | "table" | "insert";

export interface TableEditMeta {
  section: "head" | "body";
  rowIndex: number;
  colIndex: number;
  header: string;
  cellValue: string;
  rowCount: number;
  colCount: number;
}

export interface EditInstructionResult {
  text: string;
  deleted: boolean;
}

export interface AreaBounds {
  startIndex: number;
  endIndex: number;
  label: string;
  blockCount: number;
}

export interface SpatialEditContext {
  mode: EditMode;
  targetType: BlockType | "insert";
  label: string;
  preview: string;
  targetMarkdown: string;
  beforeContext: string;
  afterContext: string;
  tableMeta?: TableEditMeta;
  blockIndex?: number;
  insertAtIndex?: number;
  area?: AreaBounds;
}

export interface ApplyBlockEditOptions {
  mode?: EditMode;
  tableMeta?: TableEditMeta;
  insertAtIndex?: number;
}

export type EditPatchOp =
  | {
      op: "updateCell";
      blockIndex: number;
      section: "head" | "body";
      rowIndex: number;
      colIndex: number;
      value: string;
    }
  | {
      op: "replaceBlock";
      blockIndex: number;
      markdown: string;
    }
  | {
      op: "deleteBlock";
      blockIndex: number;
    }
  | {
      op: "insertAt";
      index: number;
      markdown: string;
    }
  | {
      op: "replaceSelection";
      blockIndex: number;
      oldText: string;
      newText: string;
    };

export interface EditDocumentMap {
  documentMap: string;
  blockCount: number;
  targetDescription: string;
  truncated: boolean;
  area?: AreaBounds;
}

export interface EditPatchResponse {
  ops: EditPatchOp[];
  summary: string;
  clearDocument?: boolean;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
}

export interface BuildEditDocumentMapOptions {
  /** Override character limit for the rendered block map. */
  maxChars?: number;
  /** When true, include the entire document up to MAX_FULL_DOCUMENT_MAP_CHARS. */
  fullDocument?: boolean;
  /** Exact character offset inside the clicked block text. */
  charOffset?: number;
  /** Exact word directly under the right-click pointer. */
  clickedWord?: string;
  /** Exact list marker label clicked directly (e.g. "3." or "•"). */
  markerLabel?: string;
  /** Exact highlighted selection inside the block. */
  selectedText?: string;
}

const MAX_DOCUMENT_MAP_CHARS = 22_000;
export const MAX_FULL_DOCUMENT_MAP_CHARS = 180_000;

const BLOCK_TYPE_LABELS: Record<BlockType, string> = {
  h1: "Title",
  h2: "Section",
  h3: "Subsection",
  h4: "Subheading",
  p: "Paragraph",
  callout: "Callout",
  ol: "Numbered item",
  ul: "Bullet item",
  subul: "Sub-bullet",
  table: "Table",
  hr: "Divider",
};

function cloneBlock(block: NoteBlock): NoteBlock {
  return {
    ...block,
    table: block.table
      ? {
          headers: [...block.table.headers],
          rows: block.table.rows.map((r) => [...r]),
        }
      : undefined,
  };
}

/**
 * Compute the natural section "area" enclosing `blockIndex`:
 * - For h3 or any body block (paragraph, bullet, callout, table) under an h3:
 *   spans from that h3 down to right before the next h1/h2/h3.
 * - For h2 or body block directly under an h2 (before any h3):
 *   spans from that h2 down to right before the next h1/h2/h3 (if on body)
 *   or next h1/h2 (if on the h2 heading itself).
 * - For h1 or body block before any h2/h3:
 *   spans from h1 down to right before the next h1/h2.
 * - If no headings exist nearby, returns the single block (or contiguous note blocks).
 */
export function computeAreaBounds(blocks: NoteBlock[], blockIndex: number): AreaBounds {
  const count = blocks.length;
  if (count === 0) {
    return { startIndex: 0, endIndex: 0, label: "Empty note", blockCount: 0 };
  }

  const safeIdx = Math.max(0, Math.min(count - 1, blockIndex));
  const clicked = blocks[safeIdx];

  const headingRank = (type: BlockType): number => {
    if (type === "h1") return 1;
    if (type === "h2") return 2;
    if (type === "h3") return 3;
    if (type === "h4") return 4;
    return 99;
  };

  let startIndex = safeIdx;
  let boundaryRank = 3;

  if (clicked.type === "h1") {
    startIndex = safeIdx;
    boundaryRank = 2; // Title + intro callout/paragraphs up to first section (h2)
  } else if (clicked.type === "h2") {
    startIndex = safeIdx;
    boundaryRank = 2; // Entire numbered section up to next h1/h2
  } else if (clicked.type === "h3") {
    startIndex = safeIdx;
    boundaryRank = 3; // Subsection heading + everything under it up to next h1/h2/h3
  } else if (clicked.type === "h4") {
    startIndex = safeIdx;
    boundaryRank = 4; // Step/item subheading + everything under it up to next heading
  } else {
    // Walk up to find the nearest enclosing heading.
    let foundHeading = -1;
    for (let i = safeIdx - 1; i >= 0; i--) {
      if (headingRank(blocks[i].type) <= 4) {
        foundHeading = i;
        break;
      }
    }
    if (foundHeading >= 0) {
      startIndex = foundHeading;
      const r = headingRank(blocks[foundHeading].type);
      boundaryRank = r === 1 ? 2 : r;
    } else {
      // No heading above: include contiguous blocks until first heading.
      startIndex = 0;
      boundaryRank = 3;
    }
  }

  let endIndex = safeIdx;
  for (let i = Math.max(startIndex + 1, safeIdx + 1); i < count; i++) {
    if (headingRank(blocks[i].type) <= boundaryRank) {
      break;
    }
    endIndex = i;
  }

  const startBlock = blocks[startIndex];
  const rawLabel =
    headingRank(startBlock.type) <= 3
      ? startBlock.text.replace(/\*\*/g, "").replace(/`/g, "").trim()
      : "This area";
  const label = rawLabel.length > 48 ? `${rawLabel.slice(0, 47)}…` : rawLabel || "This area";

  return {
    startIndex,
    endIndex,
    label,
    blockCount: endIndex - startIndex + 1,
  };
}

/**
 * Build rich spatial context describing the natural area the user right-clicked,
 * including neighboring blocks before/after and table cell coordinates if applicable.
 */
export function buildEditContext(
  markdown: string,
  params: {
    kind: "block" | "table" | "insert";
    blockIndex?: number;
    selectedText?: string;
    insertAtIndex?: number;
    tableCell?: {
      section: "head" | "body";
      rowIndex: number;
      colIndex: number;
    };
  }
): SpatialEditContext {
  const blocks = parseMarkdown(markdown);

  if (params.kind === "insert") {
    const insertIdx = Math.max(
      0,
      Math.min(blocks.length, params.insertAtIndex ?? blocks.length)
    );
    const areaAnchor = insertIdx > 0 ? Math.min(blocks.length - 1, insertIdx - 1) : 0;
    const area = blocks.length > 0 ? computeAreaBounds(blocks, areaAnchor) : undefined;
    const beforeSlice = blocks.slice(Math.max(0, insertIdx - 2), insertIdx).map(cloneBlock);
    const afterSlice = blocks.slice(insertIdx, insertIdx + 2).map(cloneBlock);
    return {
      mode: "insert",
      targetType: "insert",
      label: area ? area.label : blocks.length === 0 ? "New note" : "Add here",
      preview:
        area && area.blockCount > 0
          ? `${area.blockCount} ${area.blockCount === 1 ? "block" : "blocks"}`
          : "Empty note",
      targetMarkdown: "",
      beforeContext: serializeBlocks(beforeSlice),
      afterContext: serializeBlocks(afterSlice),
      insertAtIndex: insertIdx,
      area,
    };
  }

  const blockIndex = params.blockIndex ?? 0;
  const block = blocks[blockIndex];
  if (!block) {
    return {
      mode: "insert",
      targetType: "insert",
      label: "This area",
      preview: "",
      targetMarkdown: "",
      beforeContext: "",
      afterContext: "",
      insertAtIndex: blocks.length,
    };
  }

  const area = computeAreaBounds(blocks, blockIndex);
  const beforeSlice = blocks.slice(Math.max(0, area.startIndex - 2), area.startIndex).map(cloneBlock);
  const afterSlice = blocks.slice(area.endIndex + 1, area.endIndex + 3).map(cloneBlock);
  const beforeContext = serializeBlocks(beforeSlice);
  const afterContext = serializeBlocks(afterSlice);
  const areaCountLabel = `${area.blockCount} ${area.blockCount === 1 ? "block" : "blocks"}`;

  if (params.kind === "table" && block.type === "table" && block.table) {
    const table = block.table;
    const section = params.tableCell?.section ?? "body";
    const rowIndex = params.tableCell?.rowIndex ?? 0;
    const colIndex = Math.max(0, Math.min(table.headers.length - 1, params.tableCell?.colIndex ?? 0));
    const header = table.headers[colIndex] ?? "";
    const cellValue =
      section === "head" ? header : (table.rows[rowIndex]?.[colIndex] ?? "");
    const tableMarkdown = serializeBlocks([cloneBlock(block)]);

    return {
      mode: "table",
      targetType: "table",
      label: area.label,
      preview: areaCountLabel,
      targetMarkdown: tableMarkdown,
      beforeContext,
      afterContext,
      blockIndex,
      area,
      tableMeta: {
        section,
        rowIndex,
        colIndex,
        header,
        cellValue,
        rowCount: table.rows.length,
        colCount: table.headers.length,
      },
    };
  }

  const selected = params.selectedText?.trim() ?? "";
  const isInlineSelection =
    selected.length > 0 && block.text.includes(selected) && selected.length < block.text.length;

  return {
    mode: isInlineSelection ? "selection" : "block",
    targetType: block.type,
    label: area.label,
    preview: areaCountLabel,
    targetMarkdown: isInlineSelection ? selected : block.text,
    beforeContext,
    afterContext,
    blockIndex,
    area,
  };
}

/**
 * Normalize an AI response returned by /api/edit.
 * Detects the explicit <<DELETE>> marker cleanly.
 */
export function normalizeEditResponse(raw: string): EditInstructionResult {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === DELETE_TOKEN) {
    return { text: "", deleted: true };
  }
  const fenceMatch = trimmed.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  const cleaned = fenceMatch ? fenceMatch[1].trim() : trimmed;
  if (!cleaned || cleaned === DELETE_TOKEN) {
    return { text: "", deleted: true };
  }
  return { text: cleaned, deleted: false };
}

/**
 * Apply an AI edit/addition/deletion inside Raw markdown at [start, end].
 */
export function applyRawRangeEdit(
  markdown: string,
  start: number,
  end: number,
  result: EditInstructionResult
): string {
  const safeStart = Math.max(0, Math.min(markdown.length, start));
  const safeEnd = Math.max(safeStart, Math.min(markdown.length, end));
  const before = markdown.slice(0, safeStart);
  const after = markdown.slice(safeEnd);

  if (result.deleted) {
    const joined = `${before}${after}`;
    return joined.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").trimEnd();
  }

  return `${before}${result.text}${after}`;
}

/**
 * Apply an AI edit/addition/deletion to a specific block, table, or insertion point in Page view.
 * - If mode === "insert", splices parsed blocks at insertAtIndex (default end of note).
 * - If target is a table and AI returns a plain single-line non-table string, updates the
 *   targeted cell instead of corrupting the table block.
 * - If selectedText matches a substring inside the block and the replacement is
 *   single-line (no new block markers), splices inline while preserving block type,
 *   indent, and font size.
 * - If the replacement introduces multi-line markdown (e.g., adding a table,
 *   callout, list, or new heading), parses the replacement blocks and splices them
 *   right in place of the target block.
 */
export function applyBlockEdit(
  markdown: string,
  blockIndex: number,
  selectedText: string,
  result: EditInstructionResult,
  options?: ApplyBlockEditOptions
): string {
  const blocks = parseMarkdown(markdown);

  // Case 0: Insert mode (add new content at a specific index or end of note)
  if (options?.mode === "insert") {
    if (result.deleted || !result.text.trim()) return markdown;
    const insertedBlocks = parseMarkdown(result.text);
    if (insertedBlocks.length === 0) return markdown;
    const insertIdx = Math.max(0, Math.min(blocks.length, options.insertAtIndex ?? blocks.length));
    const nextBlocks = [
      ...blocks.slice(0, insertIdx),
      ...insertedBlocks,
      ...blocks.slice(insertIdx),
    ];
    return serializeBlocks(nextBlocks);
  }

  const target = blocks[blockIndex];
  if (!target) return markdown;

  const trimmedSelection = selectedText.trim();
  const isInlineSelection =
    trimmedSelection.length > 0 &&
    target.type !== "table" &&
    target.text.includes(trimmedSelection) &&
    trimmedSelection.length < target.text.length;

  // Case 1: Delete selection, entire block, or table
  if (result.deleted) {
    if (isInlineSelection) {
      const nextText = target.text
        .replace(trimmedSelection, "")
        .replace(/\s{2,}/g, " ")
        .trim();
      const nextBlocks = nextText
        ? blocks.map((b, idx) => (idx === blockIndex ? { ...b, text: nextText } : { ...b }))
        : blocks.filter((_, idx) => idx !== blockIndex);
      return serializeBlocks(nextBlocks);
    }
    const nextBlocks = blocks.filter((_, idx) => idx !== blockIndex);
    return serializeBlocks(nextBlocks);
  }

  const replacement = result.text;
  const looksMultiBlock =
    replacement.includes("\n") ||
    /^(#{1,3}\s|>\s|\|\s|[-*]\s|\d+[.)]\s)/.test(replacement.trim());

  // Case 1b: Table cell fallback — if AI replied with just a single cell value (not a markdown table)
  if (target.type === "table" && target.table && options?.tableMeta && !looksMultiBlock) {
    const meta = options.tableMeta;
    const nextTable = {
      headers: [...target.table.headers],
      rows: target.table.rows.map((r) => [...r]),
    };
    if (meta.section === "head" && meta.colIndex >= 0 && meta.colIndex < nextTable.headers.length) {
      nextTable.headers[meta.colIndex] = replacement.trim();
    } else if (
      meta.section === "body" &&
      meta.rowIndex >= 0 &&
      meta.rowIndex < nextTable.rows.length &&
      meta.colIndex >= 0 &&
      meta.colIndex < nextTable.headers.length
    ) {
      nextTable.rows[meta.rowIndex][meta.colIndex] = replacement.trim();
    }
    const nextBlocks = blocks.map((b, idx) =>
      idx === blockIndex ? { ...b, table: nextTable } : { ...b }
    );
    return serializeBlocks(nextBlocks);
  }

  // Case 2: Inline single-line replacement inside a highlighted substring
  if (isInlineSelection && !looksMultiBlock) {
    const nextText = target.text.replace(trimmedSelection, replacement);
    const nextBlocks = blocks.map((b, idx) =>
      idx === blockIndex ? { ...b, text: nextText } : { ...b }
    );
    return serializeBlocks(nextBlocks);
  }

  // Case 3: Multi-block replacement or addition (tables, callouts, lists, sections)
  if (looksMultiBlock) {
    const replacementBlocks = parseMarkdown(replacement);
    if (replacementBlocks.length === 0) return markdown;
    // Preserve target block's indent on single replacement block if none specified
    if (replacementBlocks.length === 1 && replacementBlocks[0].indent === 0 && target.indent > 0) {
      replacementBlocks[0] = { ...replacementBlocks[0], indent: target.indent };
    }
    const nextBlocks = [
      ...blocks.slice(0, blockIndex),
      ...replacementBlocks,
      ...blocks.slice(blockIndex + 1),
    ];
    return serializeBlocks(nextBlocks);
  }

  // Case 4: Single-line rewrite of the whole block, keeping type, size, and indent intact
  const nextBlocks = blocks.map((b, idx) =>
    idx === blockIndex ? { ...b, text: replacement } : { ...b }
  );
  return serializeBlocks(nextBlocks);
}

export interface SplitBlockResult {
  blocks: NoteBlock[];
  nextFocusIndex: number;
  nextCaretOffset: number;
}

/**
 * Split a block at caret `offset` when pressing Enter.
 * - Empty list item turns into a plain paragraph (exiting the list).
 * - List items (ul/subul/ol) spawn another item of the same type.
 * - Headings/callouts/paragraphs spawn a plain paragraph below.
 */
export function splitBlockAtOffset(
  blocks: NoteBlock[],
  blockIndex: number,
  currentText: string,
  offset: number
): SplitBlockResult {
  const current = blocks[blockIndex];
  if (!current || current.type === "table" || current.type === "hr") {
    return { blocks, nextFocusIndex: blockIndex, nextCaretOffset: 0 };
  }

  const safeOffset = Math.max(0, Math.min(currentText.length, offset));
  const isList = current.type === "ul" || current.type === "subul" || current.type === "ol";

  // Pressing Enter on an empty list item exits the list back to a paragraph.
  if (isList && currentText.trim() === "") {
    const nextBlocks = blocks.map((b, idx) =>
      idx === blockIndex
        ? { ...b, type: "p" as const, text: "", order: undefined }
        : { ...b }
    );
    return { blocks: nextBlocks, nextFocusIndex: blockIndex, nextCaretOffset: 0 };
  }

  const before = currentText.slice(0, safeOffset);
  const after = currentText.slice(safeOffset);
  const nextType: BlockType = isList ? current.type : "p";

  const updatedCurrent: NoteBlock = { ...current, text: before };
  const newBlock: NoteBlock = {
    id: `b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type: nextType,
    text: after,
    indent: nextType === "p" ? 0 : current.indent,
    order: nextType === "ol" ? (current.order ?? 1) + 1 : undefined,
  };

  const nextBlocks = [
    ...blocks.slice(0, blockIndex),
    updatedCurrent,
    newBlock,
    ...blocks.slice(blockIndex + 1),
  ];

  return {
    blocks: nextBlocks,
    nextFocusIndex: blockIndex + 1,
    nextCaretOffset: 0,
  };
}

/**
 * Handle Backspace at caret offset 0 of a block.
 * - Non-paragraph block (heading/list/callout) with text first unwraps into a plain paragraph.
 * - Empty block deletes itself and moves focus to the end of the previous editable block.
 * - Plain paragraph merges its text onto the end of the previous editable block.
 */
export function mergeBlockWithPrevious(
  blocks: NoteBlock[],
  blockIndex: number,
  currentText: string
): SplitBlockResult | null {
  const current = blocks[blockIndex];
  if (!current || current.type === "table" || current.type === "hr") return null;

  // First unwrap non-paragraph blocks back to a normal paragraph when text is present.
  if (current.type !== "p" && currentText.trim().length > 0) {
    const nextBlocks = blocks.map((b, idx) =>
      idx === blockIndex
        ? { ...b, type: "p" as const, text: currentText, order: undefined, size: undefined }
        : { ...b }
    );
    return { blocks: nextBlocks, nextFocusIndex: blockIndex, nextCaretOffset: 0 };
  }

  if (blockIndex === 0) {
    if (current.type !== "p") {
      const nextBlocks = blocks.map((b, idx) =>
        idx === blockIndex
          ? { ...b, type: "p" as const, text: currentText, order: undefined, size: undefined }
          : { ...b }
      );
      return { blocks: nextBlocks, nextFocusIndex: 0, nextCaretOffset: 0 };
    }
    return null;
  }

  const prev = blocks[blockIndex - 1];
  if (!prev || prev.type === "table") {
    if (currentText.trim() === "") {
      const nextBlocks = blocks.filter((_, idx) => idx !== blockIndex);
      return { blocks: nextBlocks, nextFocusIndex: Math.max(0, blockIndex - 1), nextCaretOffset: 0 };
    }
    return null;
  }

  const joinOffset = prev.text.length;
  const mergedText = currentText.length > 0 ? `${prev.text}${currentText}` : prev.text;
  const nextBlocks = blocks
    .map((b, idx) => (idx === blockIndex - 1 ? { ...b, text: mergedText } : { ...b }))
    .filter((_, idx) => idx !== blockIndex);

  return {
    blocks: nextBlocks,
    nextFocusIndex: blockIndex - 1,
    nextCaretOffset: joinOffset,
  };
}

function formatSingleBlockForMap(
  block: NoteBlock,
  index: number,
  targetBlockIndex?: number,
  tableMeta?: TableEditMeta
): string {
  const isTarget = targetBlockIndex === index;
  const marker = isTarget ? "  <<< USER RIGHT-CLICKED HERE" : "";

  if (block.type === "table" && block.table) {
    const { headers, rows } = block.table;
    const headerLine = headers.map((h, c) => `[col ${c}] ${JSON.stringify(h)}`).join(" | ");
    const lines = [
      `[block ${index}] (table: ${rows.length} rows x ${headers.length} cols)${marker}`,
      `  head: ${headerLine}`,
    ];
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const cells = headers.map((_, c) => {
        const isCellTarget =
          isTarget &&
          tableMeta &&
          tableMeta.section === "body" &&
          tableMeta.rowIndex === r &&
          tableMeta.colIndex === c;
        const val = row[c] ?? "";
        return `[col ${c}] ${JSON.stringify(val)}${isCellTarget ? " <CLICKED>" : ""}`;
      });
      lines.push(`  row ${r}: ${cells.join(" | ")}`);
    }
    if (isTarget && tableMeta && tableMeta.section === "head") {
      lines.push(
        `  (clicked header cell: col ${tableMeta.colIndex} = ${JSON.stringify(tableMeta.header)})`
      );
    }
    return lines.join("\n");
  }

  const metaParts: string[] = [];
  if (block.indent > 0) metaParts.push(`indent=${block.indent}`);
  if (block.size) metaParts.push(`size=${block.size}`);
  if (block.type === "ol" && block.order !== undefined) metaParts.push(`order=${block.order}`);
  const metaSuffix = metaParts.length > 0 ? `, ${metaParts.join(", ")}` : "";

  return `[block ${index}] (${block.type}${metaSuffix})${marker}: ${block.text}`;
}

/**
 * Build a numbered block map of the note so the AI sees exact 0-based block
 * indices and table row/column coordinates, plus where the user right-clicked.
 * Uses the entire note whenever it fits within MAX_DOCUMENT_MAP_CHARS, or a
 * generous sliding window centered on the target block for very large notes.
 */
export function buildEditDocumentMap(
  markdown: string,
  target: Pick<
    SpatialEditContext,
    "mode" | "targetType" | "blockIndex" | "insertAtIndex" | "targetMarkdown" | "tableMeta" | "area"
  >,
  options?: BuildEditDocumentMapOptions
): EditDocumentMap {
  const blocks = parseMarkdown(markdown);
  const blockCount = blocks.length;
  const maxChars = options?.fullDocument
    ? MAX_FULL_DOCUMENT_MAP_CHARS
    : (options?.maxChars ?? MAX_DOCUMENT_MAP_CHARS);

  const anchor =
    target.mode === "insert"
      ? Math.max(0, Math.min(Math.max(0, blockCount - 1), (target.insertAtIndex ?? blockCount) > 0 ? (target.insertAtIndex ?? blockCount) - 1 : 0))
      : Math.max(0, Math.min(Math.max(0, blockCount - 1), target.blockIndex ?? 0));
  const area = blockCount > 0 ? (target.area ?? computeAreaBounds(blocks, anchor)) : undefined;

  let pointerHint = "";
  if (target.mode === "selection" && options?.selectedText?.trim()) {
    pointerHint = ` Highlighted phrase: ${JSON.stringify(options.selectedText.trim())}.`;
  } else if (options?.markerLabel) {
    pointerHint = ` Clicked directly on list marker ${JSON.stringify(options.markerLabel)}.`;
  } else if (target.mode === "block" && blockCount > 0) {
    const clickedBlock = blocks[anchor];
    if (clickedBlock && clickedBlock.type !== "table") {
      if (options?.charOffset !== undefined && Number.isFinite(options.charOffset)) {
        const { word } = extractWordAndPhraseAtOffset(clickedBlock.text, options.charOffset);
        if (word) {
          pointerHint = ` Clicked directly on word ${JSON.stringify(word)}.`;
        }
      } else if (options?.clickedWord?.trim()) {
        pointerHint = ` Clicked directly on word ${JSON.stringify(options.clickedWord.trim())}.`;
      }
    }
  }

  let targetDescription: string;
  if (target.mode === "insert") {
    const idx = Math.max(0, Math.min(blockCount, target.insertAtIndex ?? blockCount));
    targetDescription =
      blockCount === 0
        ? "Insertion point at start of an empty note (index 0)."
        : `Active area: blocks ${area?.startIndex}..${area?.endIndex} (${JSON.stringify(area?.label)}). User right-clicked empty space at insertAt index ${idx}.`;
  } else if (area) {
    const cellNote =
      target.mode === "table" && target.tableMeta
        ? ` Specific clicked cell: ${
            target.tableMeta.section === "head"
              ? `header col ${target.tableMeta.colIndex} (${JSON.stringify(target.tableMeta.header)})`
              : `row ${target.tableMeta.rowIndex}, col ${target.tableMeta.colIndex} (header: ${JSON.stringify(target.tableMeta.header)}, value: ${JSON.stringify(target.tableMeta.cellValue)})`
          }.`
        : "";
    targetDescription = `Active area: blocks ${area.startIndex}..${area.endIndex} (${JSON.stringify(area.label)}). User right-clicked inside block ${target.blockIndex} (${target.targetType}).${cellNote}${pointerHint} Scale the change strictly to what the user asks (a word/cell, specific lines, or the entire active area).`;
  } else {
    targetDescription = `Block ${target.blockIndex} (${target.targetType}).${pointerHint}`;
  }

  if (blockCount === 0) {
    return {
      documentMap: "(empty note — no blocks yet)",
      blockCount: 0,
      targetDescription,
      truncated: false,
    };
  }

  const rendered = blocks.map((b, idx) =>
    formatSingleBlockForMap(
      b,
      idx,
      target.mode === "insert" ? undefined : target.blockIndex,
      target.tableMeta
    )
  );

  // If inserting at a specific slot between blocks, include a visual marker there.
  const insertAt =
    target.mode === "insert"
      ? Math.max(0, Math.min(blockCount, target.insertAtIndex ?? blockCount))
      : null;

  const pushRangeWithArea = (from: number, to: number): string[] => {
    const parts: string[] = [];
    for (let i = from; i <= to; i++) {
      if (area && i === area.startIndex) {
        parts.push(
          `=== <<< ACTIVE AREA START (blocks ${area.startIndex}..${area.endIndex}: ${JSON.stringify(area.label)}) >>> ===`
        );
      }
      if (insertAt === i) {
        parts.push(`--- <<< USER RIGHT-CLICKED INSERTION POINT (index ${i}) >>> ---`);
      }
      parts.push(rendered[i]);
      if (area && i === area.endIndex) {
        parts.push(`=== <<< ACTIVE AREA END >>> ===`);
      }
    }
    if (insertAt === blockCount && to === blockCount - 1) {
      parts.push(`--- <<< USER RIGHT-CLICKED INSERTION POINT (index ${blockCount}) >>> ---`);
    }
    return parts;
  };

  const fullText = pushRangeWithArea(0, blockCount - 1).join("\n\n");
  if (fullText.length <= maxChars) {
    return {
      documentMap: fullText,
      blockCount,
      targetDescription,
      truncated: false,
      area,
    };
  }

  // Sliding window centered on the clicked area, preserving original indices.
  let start = area ? area.startIndex : anchor;
  let end = area ? area.endIndex : anchor;
  let length = 0;
  for (let i = start; i <= end; i++) length += rendered[i].length + 2;

  while (start > 0 || end < blockCount - 1) {
    let expanded = false;
    if (start > 0 && length + rendered[start - 1].length + 2 <= maxChars) {
      start -= 1;
      length += rendered[start].length + 2;
      expanded = true;
    }
    if (end < blockCount - 1 && length + rendered[end + 1].length + 2 <= maxChars) {
      end += 1;
      length += rendered[end].length + 2;
      expanded = true;
    }
    if (!expanded) break;
  }

  const windowParts: string[] = [];
  if (start > 0) windowParts.push(`... (${start} earlier blocks omitted) ...`);
  windowParts.push(...pushRangeWithArea(start, end));
  if (end < blockCount - 1) {
    windowParts.push(`... (${blockCount - 1 - end} later blocks omitted) ...`);
  }

  return {
    documentMap: windowParts.join("\n\n"),
    blockCount,
    targetDescription,
    truncated: true,
    area,
  };
}

/**
 * Validate and sanitize raw patch operations returned from the API or model.
 */
export function sanitizeEditOps(rawOps: unknown, blockCount: number): EditPatchOp[] {
  if (!Array.isArray(rawOps)) return [];
  const valid: EditPatchOp[] = [];

  for (const item of rawOps) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const op = rec.op;

    if (op === "updateCell") {
      const blockIndex = Number(rec.blockIndex);
      const colIndex = Number(rec.colIndex);
      const rowIndex = rec.section === "head" ? 0 : Number(rec.rowIndex ?? 0);
      const section = rec.section === "head" ? "head" : "body";
      if (
        Number.isInteger(blockIndex) &&
        blockIndex >= 0 &&
        blockIndex < blockCount &&
        Number.isInteger(colIndex) &&
        colIndex >= 0 &&
        Number.isInteger(rowIndex) &&
        rowIndex >= 0 &&
        typeof rec.value === "string"
      ) {
        valid.push({ op: "updateCell", blockIndex, section, rowIndex, colIndex, value: rec.value });
      }
    } else if (op === "replaceBlock") {
      const blockIndex = Number(rec.blockIndex);
      if (
        Number.isInteger(blockIndex) &&
        blockIndex >= 0 &&
        blockIndex < blockCount &&
        typeof rec.markdown === "string"
      ) {
        valid.push({ op: "replaceBlock", blockIndex, markdown: rec.markdown });
      }
    } else if (op === "deleteBlock") {
      const blockIndex = Number(rec.blockIndex);
      if (Number.isInteger(blockIndex) && blockIndex >= 0 && blockIndex < blockCount) {
        valid.push({ op: "deleteBlock", blockIndex });
      }
    } else if (op === "insertAt") {
      const index = Number(rec.index);
      if (Number.isInteger(index) && typeof rec.markdown === "string" && rec.markdown.trim()) {
        const clamped = Math.max(0, Math.min(blockCount, index));
        valid.push({ op: "insertAt", index: clamped, markdown: rec.markdown });
      }
    } else if (op === "replaceSelection") {
      const blockIndex = Number(rec.blockIndex);
      if (
        Number.isInteger(blockIndex) &&
        blockIndex >= 0 &&
        blockIndex < blockCount &&
        typeof rec.oldText === "string" &&
        rec.oldText.length > 0 &&
        typeof rec.newText === "string"
      ) {
        valid.push({
          op: "replaceSelection",
          blockIndex,
          oldText: rec.oldText,
          newText: rec.newText,
        });
      }
    }
  }

  return valid;
}

/**
 * Apply an array of EditPatchOp operations atomically against ORIGINAL 0-based
 * block indices using slot buckets, so ops never shift or collide regardless of
 * ordering. Untouched blocks keep their exact text, type, indent, size, and cells.
 */
export function applyEditOps(markdown: string, ops: EditPatchOp[]): string {
  const originalBlocks = parseMarkdown(markdown);
  const origCount = originalBlocks.length;
  const sanitized = sanitizeEditOps(ops, origCount);
  if (sanitized.length === 0) return markdown;

  const slots: NoteBlock[][] = originalBlocks.map((b) => [cloneBlock(b)]);
  const insertsAt: NoteBlock[][] = Array.from({ length: origCount + 1 }, () => []);

  for (const op of sanitized) {
    if (op.op === "insertAt") {
      const parsed = parseMarkdown(op.markdown);
      if (parsed.length > 0) {
        insertsAt[op.index].push(...parsed);
      }
      continue;
    }

    if (op.op === "deleteBlock") {
      slots[op.blockIndex] = [];
      continue;
    }

    if (op.op === "updateCell") {
      const slot = slots[op.blockIndex];
      const target = slot.find((b) => b.type === "table" && b.table);
      if (!target || !target.table) continue;
      const nextTable = {
        headers: [...target.table.headers],
        rows: target.table.rows.map((r) => [...r]),
      };
      const cleanedVal = op.value.replace(/\r?\n/g, " ").trim();
      if (op.section === "head") {
        if (op.colIndex < nextTable.headers.length) {
          nextTable.headers[op.colIndex] = cleanedVal;
        }
      } else {
        if (op.rowIndex < nextTable.rows.length && op.colIndex < nextTable.headers.length) {
          nextTable.rows[op.rowIndex][op.colIndex] = cleanedVal;
        }
      }
      target.table = nextTable;
      continue;
    }

    if (op.op === "replaceSelection") {
      const slot = slots[op.blockIndex];
      const target = slot[0];
      if (!target || target.type === "table") continue;
      if (!target.text.includes(op.oldText)) continue;
      const replaced = target.text.replace(op.oldText, op.newText);
      const cleaned = op.newText === "" ? replaced.replace(/\s{2,}/g, " ").trim() : replaced;
      if (!cleaned) {
        slots[op.blockIndex] = [];
      } else {
        target.text = cleaned;
      }
      continue;
    }

    if (op.op === "replaceBlock") {
      const trimmed = op.markdown.trim();
      if (!trimmed || trimmed === DELETE_TOKEN) {
        slots[op.blockIndex] = [];
        continue;
      }
      const orig = originalBlocks[op.blockIndex];
      const replacementBlocks = parseMarkdown(trimmed);
      if (replacementBlocks.length === 0) continue;
      if (replacementBlocks.length === 1) {
        const rep = replacementBlocks[0];
        if (rep.indent === 0 && orig.indent > 0) {
          rep.indent = orig.indent;
        }
        if (!rep.size && orig.size && rep.type === orig.type) {
          rep.size = orig.size;
        }
        if (rep.type === "ol" && rep.order === undefined && orig.order !== undefined) {
          rep.order = orig.order;
        }
      }
      slots[op.blockIndex] = replacementBlocks;
    }
  }

  const nextBlocks: NoteBlock[] = [];
  for (let i = 0; i < origCount; i++) {
    nextBlocks.push(...insertsAt[i]);
    nextBlocks.push(...slots[i]);
  }
  nextBlocks.push(...insertsAt[origCount]);

  return serializeBlocks(nextBlocks);
}

/**
 * Map a character offset inside rendered plain text (as returned by DOM Range
 * APIs after inline Markdown tags like **bold**, *italic*, and `code` have been
 * rendered to HTML) back to the exact character offset inside the raw Markdown
 * string.
 */
export function mapPlainOffsetToMarkdownOffset(
  markdownText: string,
  plainOffset: number
): number {
  const target = Math.max(0, Math.round(plainOffset));
  if (target === 0 || markdownText.length === 0) return 0;

  const isSyntax = new Array<boolean>(markdownText.length).fill(false);
  const occupied = new Array<boolean>(markdownText.length).fill(false);
  const codeRe = /`([^`]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = codeRe.exec(markdownText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    isSyntax[start] = true;
    isSyntax[end - 1] = true;
    for (let i = start; i < end; i++) occupied[i] = true;
  }

  const markDelimited = (re: RegExp, delimLen: number) => {
    while ((m = re.exec(markdownText)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      let overlaps = false;
      for (let i = start; i < end; i++) {
        if (occupied[i] || isSyntax[i]) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
      for (let i = 0; i < delimLen; i++) {
        isSyntax[start + i] = true;
        isSyntax[end - 1 - i] = true;
      }
    }
  };

  markDelimited(/\*\*([^*]+)\*\*/g, 2);
  markDelimited(/\*([^*]+)\*/g, 1);

  let renderedCount = 0;
  for (let i = 0; i < markdownText.length; i++) {
    if (isSyntax[i]) continue;
    if (renderedCount >= target) {
      return i;
    }
    renderedCount += 1;
  }
  return markdownText.length;
}

/**
 * Extract the exact word and a short surrounding phrase at character offset
 * `charOffset` inside plain or inline-Markdown text (works for Persian, Arabic,
 * and English words including code/unit tokens).
 */
export function extractWordAndPhraseAtOffset(
  text: string,
  charOffset: number
): { word: string; phrase: string } {
  if (!text.trim()) return { word: "", phrase: "" };
  const safeOffset = Math.max(0, Math.min(text.length, charOffset));
  const isWordChar = (ch: string) => /[^\s.,;:!?()[\]{}"'«»،؛؟]/.test(ch);

  let start = safeOffset;
  while (start > 0 && isWordChar(text[start - 1])) start -= 1;
  let end = safeOffset;
  while (end < text.length && isWordChar(text[end])) end += 1;

  // If clicked right on whitespace or punctuation, snap to the nearest word.
  if (start === end) {
    let r = safeOffset;
    while (r < text.length && !isWordChar(text[r])) r += 1;
    if (r < text.length) {
      start = r;
      end = r;
      while (end < text.length && isWordChar(text[end])) end += 1;
    } else {
      let l = safeOffset;
      while (l > 0 && !isWordChar(text[l - 1])) l -= 1;
      end = l;
      start = l;
      while (start > 0 && isWordChar(text[start - 1])) start -= 1;
    }
  }

  const word = text.slice(start, end).replace(/[`*]/g, "").trim();
  const phraseStart = Math.max(0, start - 28);
  const phraseEnd = Math.min(text.length, end + 28);
  const rawPhrase = text.slice(phraseStart, phraseEnd).replace(/\s+/g, " ").trim();
  const phrase = `${phraseStart > 0 ? "…" : ""}${rawPhrase}${phraseEnd < text.length ? "…" : ""}`;

  return { word, phrase };
}

/**
 * Strip any accidental POINTER_MARKER left behind by the AI response.
 */
export function stripPointerMarker(markdown: string): string {
  return markdown
    .replace(new RegExp(`^[ \\t]*${POINTER_MARKER}[ \\t]*\\n?`, "gm"), "")
    .replace(new RegExp(` ${POINTER_MARKER} `, "g"), " ")
    .replaceAll(POINTER_MARKER, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface PointedDocumentResult {
  pointedMarkdown: string;
  pointerSummary: string;
}

/**
 * Embed the invisible POINTER_MARKER directly inside a cloned copy of the ENTIRE
 * note Markdown at the exact spot the user right-clicked (word offset inside a
 * paragraph/heading/bullet/callout, exact table cell, or empty-space insertion
 * slot). The user never sees this marker — only Gemini receives it so it knows
 * exactly where the user was pointing while rewriting the entire note.
 */
/**
 * Snap a character offset inside text to the start of the word it lies within
 * (or the nearest word if on whitespace/punctuation). Prevents <<<POINTER>>>
 * from splitting Persian or English words in half when tokenizing.
 */
function snapOffsetToWordStart(text: string, charOffset: number): number {
  if (!text) return 0;
  const safeOffset = Math.max(0, Math.min(text.length, charOffset));
  const isWordChar = (ch: string) => /[^\s.,;:!?()[\]{}"'«»،؛؟]/.test(ch);

  let start = safeOffset;
  while (start > 0 && isWordChar(text[start - 1])) start -= 1;

  // If safeOffset was inside a word, return its start.
  if (start < text.length && isWordChar(text[start])) {
    return start;
  }

  // Otherwise snap forward to the next word, or backward to the previous word's start.
  let r = safeOffset;
  while (r < text.length && !isWordChar(text[r])) r += 1;
  if (r < text.length) return r;

  let l = safeOffset;
  while (l > 0 && !isWordChar(text[l - 1])) l -= 1;
  while (l > 0 && isWordChar(text[l - 1])) l -= 1;
  return l;
}

function summarizeBlockSnippet(block: NoteBlock, maxLen = 96): string {
  if (block.type === "table") return "the table";
  const cleaned = block.text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

export function buildPointedDocument(
  markdown: string,
  params: {
    kind: "block" | "table" | "insert";
    blockIndex?: number;
    insertAtIndex?: number;
    charOffset?: number;
    clickedWord?: string;
    markerLabel?: string;
    tableCell?: {
      section: "head" | "body";
      rowIndex: number;
      colIndex: number;
    };
  }
): PointedDocumentResult {
  const blocks = parseMarkdown(markdown).map(cloneBlock);

  if (blocks.length === 0) {
    return {
      pointedMarkdown: POINTER_MARKER,
      pointerSummary: "empty note",
    };
  }

  if (params.kind === "insert") {
    const idx = Math.max(0, Math.min(blocks.length, params.insertAtIndex ?? blocks.length));
    const markerBlock: NoteBlock = {
      id: "pointer-marker",
      type: "p",
      text: POINTER_MARKER,
      indent: 0,
    };
    const next = [...blocks.slice(0, idx), markerBlock, ...blocks.slice(idx)];
    const prev = idx > 0 ? blocks[idx - 1] : undefined;
    const after = idx < blocks.length ? blocks[idx] : undefined;
    let summary: string;
    if (prev && after) {
      summary = `empty space between "${summarizeBlockSnippet(prev, 64)}" (above) and "${summarizeBlockSnippet(after, 64)}" (below)`;
    } else if (prev) {
      summary = `empty space right after "${summarizeBlockSnippet(prev, 72)}"`;
    } else if (after) {
      summary = `start of the note, right before "${summarizeBlockSnippet(after, 72)}"`;
    } else {
      summary = "empty space in the note";
    }
    return {
      pointedMarkdown: serializeBlocks(next),
      pointerSummary: summary,
    };
  }

  const blockIndex = Math.max(0, Math.min(blocks.length - 1, params.blockIndex ?? 0));
  const target = blocks[blockIndex];

  if (params.kind === "table" && target.type === "table" && target.table) {
    const cell = params.tableCell ?? { section: "body" as const, rowIndex: 0, colIndex: 0 };
    const colIndex = Math.max(0, Math.min(target.table.headers.length - 1, cell.colIndex));
    const headerName = target.table.headers[colIndex] ?? `Column ${colIndex + 1}`;
    if (cell.section === "head") {
      const origHeader = target.table.headers[colIndex] ?? "";
      target.table.headers[colIndex] = `${POINTER_MARKER}${origHeader}`;
      return {
        pointedMarkdown: serializeBlocks(blocks),
        pointerSummary: `table header column "${headerName}"`,
      };
    }
    const rowIndex = Math.max(0, Math.min(target.table.rows.length - 1, cell.rowIndex));
    const origCell = target.table.rows[rowIndex]?.[colIndex] ?? "";
    const rowLabel = target.table.rows[rowIndex]?.[0] ?? `row ${rowIndex + 1}`;
    if (target.table.rows[rowIndex]) {
      target.table.rows[rowIndex][colIndex] = `${POINTER_MARKER}${origCell}`;
    }
    return {
      pointedMarkdown: serializeBlocks(blocks),
      pointerSummary: `table cell at row ${rowIndex + 1} ("${rowLabel}"), column "${headerName}" (current value: "${origCell}")`,
    };
  }

  const text = target.text;
  const lineSnippet = summarizeBlockSnippet(target, 120);

  // Direct click on a list marker (e.g., "۳.", "•", "○"): place <<<POINTER>>> right
  // before the serialized line prefix so the model sees it points at the marker itself.
  if (params.markerLabel) {
    const serializedAll = blocks.map((b, i) => {
      const line = serializeBlocks([b]);
      return i === blockIndex ? `${POINTER_MARKER}${line}` : line;
    });
    const detail =
      target.type === "ol"
        ? `directly on the list number "${params.markerLabel}" of this numbered item (line: "${lineSnippet}")`
        : `directly on the bullet marker "${params.markerLabel}" of this ${BLOCK_TYPE_LABELS[target.type].toLowerCase()} (line: "${lineSnippet}")`;
    return {
      pointedMarkdown: serializedAll.join("\n\n"),
      pointerSummary: detail,
    };
  }

  // Text block: insert POINTER_MARKER at the WORD START (never mid-word) so words
  // stay intact for the model's tokenizer — especially in Persian/Arabic.
  let insertPos = 0;
  let detail = `on ${BLOCK_TYPE_LABELS[target.type].toLowerCase()} (line: "${lineSnippet}")`;

  if (params.charOffset !== undefined && Number.isFinite(params.charOffset)) {
    const clamped = Math.max(0, Math.min(text.length, Math.round(params.charOffset)));
    insertPos = snapOffsetToWordStart(text, clamped);
    const { word, phrase } = extractWordAndPhraseAtOffset(text, clamped);
    if (word) {
      detail = `right on "${word}" inside ${BLOCK_TYPE_LABELS[target.type].toLowerCase()} (line: "${phrase}")`;
    }
  } else if (params.clickedWord && text.includes(params.clickedWord)) {
    insertPos = text.indexOf(params.clickedWord);
    detail = `right on "${params.clickedWord}" inside ${BLOCK_TYPE_LABELS[target.type].toLowerCase()} (line: "${lineSnippet}")`;
  }

  target.text = `${text.slice(0, insertPos)}${POINTER_MARKER}${text.slice(insertPos)}`;

  return {
    pointedMarkdown: serializeBlocks(blocks),
    pointerSummary: detail,
  };
}

