import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BlockType,
  type FontSize,
  type NoteBlock,
  type TableData,
  getEffectiveFontSize,
  insertTableRow,
  parseMarkdown,
  renderInlineMarkdownToHtml,
  serializeBlocks,
  shiftBlockIndent,
  stepBlockSize,
} from "../utils/markdown";
import { type TextDirection, formatListNumber } from "../utils/direction";
import { mergeBlockWithPrevious, splitBlockAtOffset } from "../utils/edit";
import type { ContextMenuTarget } from "./ContextMenu";

export interface ActiveEditTarget {
  blockIndex?: number;
  tableCell?: {
    blockIndex: number;
    section: "head" | "body";
    rowIndex: number;
    colIndex: number;
  };
  insertAtIndex?: number;
  areaStart?: number;
  areaEnd?: number;
}

interface RenderedEditorProps {
  tabId: string;
  markdown: string;
  dir: TextDirection;
  scrollTop: number;
  isStreaming: boolean;
  activeEditTarget?: ActiveEditTarget | null;
  pointerPin?: { x: number; y: number } | null;
  onCommitMarkdown: (nextMarkdown: string, pushHistory?: boolean) => void;
  onScrollChange: (scrollTop: number) => void;
  onOpenContextMenu: (
    x: number,
    y: number,
    target: ContextMenuTarget,
    markdownOverride?: string
  ) => void;
  onDirtyChange: (isDirty: boolean) => void;
  onSmartPaste?: (pastedText: string) => void;
}

interface EditingBlockState {
  index: number;
  initialText: string;
  initialCaret?: number | "end";
  isNewEmpty?: boolean;
  newType?: BlockType;
  newIndent?: number;
  newOrder?: number;
}

interface ActiveTableCell {
  blockIndex: number;
  section: "head" | "body";
  rowIndex: number;
  colIndex: number;
}

function getCaretCharacterOffset(el: HTMLElement): number {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return 0;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer)) return 0;
  const preRange = range.cloneRange();
  preRange.selectNodeContents(el);
  preRange.setEnd(range.startContainer, range.startOffset);
  return preRange.toString().length;
}

function isSelectionCollapsed(el: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return true;
  if (!el.contains(sel.anchorNode)) return true;
  return sel.isCollapsed;
}

function setCaretCharacterOffset(el: HTMLElement, targetOffset: number): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  let remaining = Math.max(0, targetOffset);

  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  let lastTextNode: Node | null = null;
  while (node) {
    lastTextNode = node;
    const len = node.textContent?.length ?? 0;
    if (remaining <= len) {
      range.setStart(node, remaining);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    remaining -= len;
    node = walker.nextNode();
  }

  if (lastTextNode) {
    const len = lastTextNode.textContent?.length ?? 0;
    range.setStart(lastTextNode, len);
    range.collapse(true);
  } else {
    range.selectNodeContents(el);
    range.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

function getClickOffsetInElement(el: HTMLElement, clientX: number, clientY: number): number | undefined {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };

  let node: Node | null = null;
  let offset = 0;

  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const r = doc.caretRangeFromPoint(clientX, clientY);
    if (r) {
      node = r.startContainer;
      offset = r.startOffset;
    }
  }

  if (!node || !el.contains(node)) return undefined;
  const preRange = document.createRange();
  preRange.selectNodeContents(el);
  try {
    preRange.setEnd(node, offset);
  } catch {
    return undefined;
  }
  return preRange.toString().length;
}

const FONT_SIZE_CLASS: Record<FontSize, string> = {
  lg: "matn-fs-lg",
  md: "matn-fs-md",
  sm: "matn-fs-sm",
};

export function RenderedEditor({
  tabId,
  markdown,
  dir,
  scrollTop,
  isStreaming,
  activeEditTarget,
  pointerPin,
  onCommitMarkdown,
  onScrollChange,
  onOpenContextMenu,
  onDirtyChange,
  onSmartPaste,
}: RenderedEditorProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const restoredForTabRef = useRef<string | null>(null);

  const [editing, setEditing] = useState<EditingBlockState | null>(null);
  const [selectedBlockIndex, setSelectedBlockIndex] = useState<number | null>(null);
  const [pendingCellFocus, setPendingCellFocus] = useState<ActiveTableCell | null>(null);

  const editingNodeRef = useRef<HTMLElement | null>(null);
  const cancelEditFlagRef = useRef(false);
  const draftTextRef = useRef("");
  const cellDraftRef = useRef("");
  const cancelCellFlagRef = useRef(false);
  const suppressFocusRef = useRef(false);
  const tableCellRefs = useRef<Map<string, HTMLElement>>(new Map());

  const parsedBlocks = useMemo(() => parseMarkdown(markdown), [markdown]);

  // Splice a newly created empty block (from Enter or clicking empty space) so the
  // caret stays visible on the new line without polluting saved Markdown with blank sentinels.
  const blocks = useMemo(() => {
    if (!editing?.isNewEmpty) return parsedBlocks;
    const idx = Math.max(0, Math.min(parsedBlocks.length, editing.index));
    const tempBlock: NoteBlock = {
      id: `temp-new-${editing.index}`,
      type: editing.newType ?? "p",
      text: "",
      indent: editing.newIndent ?? 0,
      order: editing.newOrder,
    };
    return [...parsedBlocks.slice(0, idx), tempBlock, ...parsedBlocks.slice(idx)];
  }, [parsedBlocks, editing]);

  // Precompute display sequence numbers for ordered lists so RTL renders Persian digits cleanly.
  const listNumbers = useMemo(() => {
    const map = new Map<number, number>();
    let counter = 0;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const prev = i > 0 ? blocks[i - 1] : undefined;
      if (b.type === "ol") {
        if (prev && (prev.type === "ol" || prev.type === "subul")) {
          counter = prev.type === "ol" ? counter + 1 : counter + 1;
        } else {
          counter = b.order ?? 1;
        }
        map.set(i, counter);
      } else if (b.type !== "subul") {
        counter = 0;
      }
    }
    return map;
  }, [blocks]);

  // Reset editing state when switching tabs or starting streaming.
  useEffect(() => {
    setEditing(null);
    setSelectedBlockIndex(null);
    onDirtyChange(false);
    restoredForTabRef.current = null;
  }, [tabId, onDirtyChange]);

  useEffect(() => {
    if (isStreaming) {
      setEditing(null);
      onDirtyChange(false);
    }
  }, [isStreaming, onDirtyChange]);

  // Restore saved scroll position when switching tabs or returning from Raw mode.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (restoredForTabRef.current !== tabId) {
      el.scrollTop = scrollTop;
      restoredForTabRef.current = tabId;
    }
  }, [tabId, scrollTop]);

  // Focus active block contentEditable immediately when entering edit mode, preserving caret offset.
  useEffect(() => {
    if (!editing || !editingNodeRef.current) return;
    const el = editingNodeRef.current;
    el.innerText = editing.initialText;
    draftTextRef.current = editing.initialText;
    el.focus();

    if (editing.initialCaret === "end" || editing.initialCaret === undefined) {
      setCaretCharacterOffset(el, editing.initialText.length);
    } else {
      setCaretCharacterOffset(el, Math.min(editing.initialCaret, editing.initialText.length));
    }
  }, [editing]);

  // Focus queued table cell after Tab/Enter navigation or row creation.
  useEffect(() => {
    if (!pendingCellFocus) return;
    const key = `${pendingCellFocus.blockIndex}:${pendingCellFocus.section}:${pendingCellFocus.rowIndex}:${pendingCellFocus.colIndex}`;
    const node = tableCellRefs.current.get(key);
    if (node) {
      node.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(node);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      setPendingCellFocus(null);
    }
  }, [pendingCellFocus, blocks]);

  const commitBlockText = useCallback(
    (blockIndex: number, rawText: string, activeEdit?: EditingBlockState | null): string | undefined => {
      const cleaned = rawText.replace(/\r\n/g, "\n").trimEnd();
      if (activeEdit?.isNewEmpty) {
        if (!cleaned.trim()) return undefined;
        const idx = Math.max(0, Math.min(parsedBlocks.length, blockIndex));
        const newBlock: NoteBlock = {
          id: `b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: activeEdit.newType ?? "p",
          text: cleaned,
          indent: activeEdit.newIndent ?? 0,
          order: activeEdit.newOrder,
        };
        const nextBlocks = [
          ...parsedBlocks.slice(0, idx),
          newBlock,
          ...parsedBlocks.slice(idx),
        ];
        const nextMd = serializeBlocks(nextBlocks);
        onCommitMarkdown(nextMd, true);
        return nextMd;
      }
      const current = parsedBlocks[blockIndex];
      if (!current) return undefined;
      if (cleaned === current.text) return undefined;
      const nextBlocks = parsedBlocks.map((b, idx) =>
        idx === blockIndex ? { ...b, text: cleaned } : { ...b }
      );
      const nextMd = serializeBlocks(nextBlocks);
      onCommitMarkdown(nextMd, true);
      return nextMd;
    },
    [parsedBlocks, onCommitMarkdown]
  );

  const commitBlockUpdate = useCallback(
    (blockIndex: number, updater: (block: NoteBlock) => NoteBlock) => {
      const nextBlocks = blocks.map((b, idx) => (idx === blockIndex ? updater({ ...b }) : { ...b }));
      onCommitMarkdown(serializeBlocks(nextBlocks), true);
    },
    [blocks, onCommitMarkdown]
  );

  const handleStartEdit = (
    blockIndex: number,
    initialCaret: number | "end" = "end"
  ) => {
    if (isStreaming) return;
    const block = blocks[blockIndex];
    if (!block || block.type === "table") return;
    setSelectedBlockIndex(blockIndex);
    cancelEditFlagRef.current = false;
    setEditing({ index: blockIndex, initialText: block.text, initialCaret });
    onDirtyChange(false);
  };

  /**
   * Normal document editing behavior:
   * - Plain Left/Right/Up/Down arrows move the caret normally inside the text.
   * - Up at start / Down at end navigates smoothly to the adjacent editable block.
   * - Enter splits the block at the caret (keeping list type for bullets/numbers).
   * - Backspace at start unwraps headings/lists, removes empty blocks, or merges upward.
   * - Tab / Shift+Tab indents or outdents the block.
   * - Alt+Arrow keys remain available as optional quick shortcuts for indent/size.
   */
  const handleBlockKeyDown = (e: React.KeyboardEvent<HTMLElement>, blockIndex: number) => {
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEditFlagRef.current = true;
      setEditing(null);
      onDirtyChange(false);
      (e.currentTarget as HTMLElement).blur();
      return;
    }

    // Save shortcut commits immediately and exits edit mode cleanly.
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      const latestText = draftTextRef.current;
      const prevEdit = editing;
      cancelEditFlagRef.current = true;
      setEditing(null);
      onDirtyChange(false);
      commitBlockText(blockIndex, latestText, prevEdit);
      (e.currentTarget as HTMLElement).blur();
      return;
    }

    // Tab / Shift+Tab indents or outdents without stealing normal arrow keys.
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget as HTMLElement;
      const caret = getCaretCharacterOffset(el);
      const currentDraft = draftTextRef.current;
      const direction = e.shiftKey ? "left" : "right";
      const visualArrow =
        dir === "rtl" ? (direction === "left" ? "right" : "left") : direction;
      commitBlockUpdate(blockIndex, (b) =>
        shiftBlockIndent({ ...b, text: currentDraft.trimEnd() }, visualArrow, dir)
      );
      setEditing({ index: blockIndex, initialText: currentDraft.trimEnd(), initialCaret: caret });
      return;
    }

    // Optional Alt+Arrow shortcuts for block indent / font size (never hijack plain arrows).
    if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      (e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown")
    ) {
      e.preventDefault();
      const el = e.currentTarget as HTMLElement;
      const caret = getCaretCharacterOffset(el);
      const currentDraft = draftTextRef.current;
      commitBlockUpdate(blockIndex, (b) => {
        const withDraft = { ...b, text: currentDraft.trimEnd() };
        if (e.key === "ArrowLeft") return shiftBlockIndent(withDraft, "left", dir);
        if (e.key === "ArrowRight") return shiftBlockIndent(withDraft, "right", dir);
        if (e.key === "ArrowUp") return stepBlockSize(withDraft, "up");
        return stepBlockSize(withDraft, "down");
      });
      setEditing({ index: blockIndex, initialText: currentDraft.trimEnd(), initialCaret: caret });
      return;
    }

    // Normal Enter splits the block at the cursor (Shift+Enter stays inside the block).
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget as HTMLElement;
      const caret = getCaretCharacterOffset(el);
      const currentDraft = el.innerText.replace(/\r\n/g, "\n");
      const res = splitBlockAtOffset(blocks, blockIndex, currentDraft, caret);
      const nextBlock = res.blocks[res.nextFocusIndex];
      const nextIsEmpty = !nextBlock || nextBlock.text.trim() === "";
      cancelEditFlagRef.current = true;
      onDirtyChange(false);

      if (nextIsEmpty && nextBlock && res.nextFocusIndex !== blockIndex) {
        // Save the non-empty blocks (without the blank placeholder) and keep the blank line active via editing state.
        const blocksToPersist = res.blocks.filter((_, idx) => idx !== res.nextFocusIndex);
        onCommitMarkdown(serializeBlocks(blocksToPersist), true);
        setSelectedBlockIndex(res.nextFocusIndex);
        setEditing({
          index: res.nextFocusIndex,
          initialText: "",
          initialCaret: 0,
          isNewEmpty: true,
          newType: nextBlock.type,
          newIndent: nextBlock.indent,
          newOrder: nextBlock.order,
        });
      } else {
        onCommitMarkdown(serializeBlocks(res.blocks), true);
        setSelectedBlockIndex(res.nextFocusIndex);
        setEditing({
          index: res.nextFocusIndex,
          initialText: nextBlock?.text ?? "",
          initialCaret: res.nextCaretOffset,
        });
      }
      return;
    }

    // Normal Backspace at caret 0 unwraps heading/list or merges upward into previous block.
    if (e.key === "Backspace" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const el = e.currentTarget as HTMLElement;
      if (isSelectionCollapsed(el) && getCaretCharacterOffset(el) === 0) {
        const currentDraft = el.innerText.replace(/\r\n/g, "\n");
        if (editing?.isNewEmpty && currentDraft.trim() === "") {
          e.preventDefault();
          cancelEditFlagRef.current = true;
          onDirtyChange(false);
          const prevIdx = Math.max(0, blockIndex - 1);
          const prevBlock = parsedBlocks[prevIdx];
          if (prevBlock && prevBlock.type !== "table") {
            setSelectedBlockIndex(prevIdx);
            setEditing({
              index: prevIdx,
              initialText: prevBlock.text,
              initialCaret: "end",
            });
          } else {
            setEditing(null);
          }
          return;
        }
        const res = mergeBlockWithPrevious(blocks, blockIndex, currentDraft);
        if (res) {
          e.preventDefault();
          cancelEditFlagRef.current = true;
          onDirtyChange(false);
          onCommitMarkdown(serializeBlocks(res.blocks), true);
          const nextBlock = res.blocks[res.nextFocusIndex];
          if (nextBlock && nextBlock.type !== "table") {
            setSelectedBlockIndex(res.nextFocusIndex);
            setEditing({
              index: res.nextFocusIndex,
              initialText: nextBlock.text,
              initialCaret: res.nextCaretOffset,
            });
          } else {
            setEditing(null);
          }
          return;
        }
      }
    }

    // Navigate smoothly to adjacent block when pressing Up at start or Down at end.
    if (e.key === "ArrowUp" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const el = e.currentTarget as HTMLElement;
      if (isSelectionCollapsed(el) && getCaretCharacterOffset(el) === 0) {
        for (let i = blockIndex - 1; i >= 0; i--) {
          if (blocks[i].type !== "table") {
            e.preventDefault();
            const currentDraft = draftTextRef.current;
            const prevEdit = editing;
            cancelEditFlagRef.current = true;
            commitBlockText(blockIndex, currentDraft, prevEdit);
            setSelectedBlockIndex(i);
            setEditing({ index: i, initialText: blocks[i].text, initialCaret: "end" });
            return;
          }
        }
      }
    }

    if (e.key === "ArrowDown" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const el = e.currentTarget as HTMLElement;
      const len = el.innerText.replace(/\r\n/g, "\n").length;
      if (isSelectionCollapsed(el) && getCaretCharacterOffset(el) >= len) {
        for (let i = blockIndex + 1; i < blocks.length; i++) {
          if (blocks[i].type !== "table") {
            e.preventDefault();
            const currentDraft = draftTextRef.current;
            const prevEdit = editing;
            const wasUnpersistedEmpty = Boolean(prevEdit?.isNewEmpty && !currentDraft.trim());
            const nextIdx = wasUnpersistedEmpty ? i - 1 : i;
            cancelEditFlagRef.current = true;
            commitBlockText(blockIndex, currentDraft, prevEdit);
            setSelectedBlockIndex(nextIdx);
            setEditing({ index: nextIdx, initialText: blocks[i].text, initialCaret: 0 });
            return;
          }
        }
      }
    }
  };

  const updateTableCellValue = useCallback(
    (
      blockIndex: number,
      section: "head" | "body",
      rowIndex: number,
      colIndex: number,
      nextValue: string
    ): string | undefined => {
      const currentBlock = blocks[blockIndex];
      if (!currentBlock || !currentBlock.table) return undefined;
      const cleaned = nextValue.replace(/\n/g, " ").trim();
      const currentValue =
        section === "head"
          ? currentBlock.table.headers[colIndex] ?? ""
          : currentBlock.table.rows[rowIndex]?.[colIndex] ?? "";
      if (cleaned === currentValue) return undefined;

      const nextTable: TableData = {
        headers: [...currentBlock.table.headers],
        rows: currentBlock.table.rows.map((r) => [...r]),
      };
      if (section === "head") {
        nextTable.headers[colIndex] = cleaned;
      } else {
        if (!nextTable.rows[rowIndex]) return undefined;
        nextTable.rows[rowIndex][colIndex] = cleaned;
      }
      const nextBlocks = blocks.map((b, idx) =>
        idx === blockIndex ? { ...b, table: nextTable } : { ...b }
      );
      const nextMd = serializeBlocks(nextBlocks);
      onCommitMarkdown(nextMd, true);
      return nextMd;
    },
    [blocks, onCommitMarkdown]
  );

  const handleTableKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    blockIndex: number,
    section: "head" | "body",
    rowIndex: number,
    colIndex: number,
    table: TableData
  ) => {
    const colCount = table.headers.length;
    const rowCount = table.rows.length;

    if (e.key === "Escape") {
      e.preventDefault();
      cancelCellFlagRef.current = true;
      const original =
        section === "head"
          ? table.headers[colIndex] ?? ""
          : table.rows[rowIndex]?.[colIndex] ?? "";
      e.currentTarget.innerText = original;
      onDirtyChange(false);
      e.currentTarget.blur();
      return;
    }

    if (e.key === "Tab") {
      e.preventDefault();
      const latestText = e.currentTarget.innerText;
      cancelCellFlagRef.current = false;

      if (e.shiftKey) {
        updateTableCellValue(blockIndex, section, rowIndex, colIndex, latestText);
        if (colIndex > 0) {
          setPendingCellFocus({ blockIndex, section, rowIndex, colIndex: colIndex - 1 });
        } else if (section === "body" && rowIndex > 0) {
          setPendingCellFocus({
            blockIndex,
            section: "body",
            rowIndex: rowIndex - 1,
            colIndex: colCount - 1,
          });
        } else if (section === "body" && rowIndex === 0) {
          setPendingCellFocus({
            blockIndex,
            section: "head",
            rowIndex: 0,
            colIndex: colCount - 1,
          });
        }
      } else {
        if (colIndex < colCount - 1) {
          updateTableCellValue(blockIndex, section, rowIndex, colIndex, latestText);
          setPendingCellFocus({ blockIndex, section, rowIndex, colIndex: colIndex + 1 });
        } else if (section === "head") {
          updateTableCellValue(blockIndex, section, rowIndex, colIndex, latestText);
          setPendingCellFocus({ blockIndex, section: "body", rowIndex: 0, colIndex: 0 });
        } else if (rowIndex < rowCount - 1) {
          updateTableCellValue(blockIndex, section, rowIndex, colIndex, latestText);
          setPendingCellFocus({
            blockIndex,
            section: "body",
            rowIndex: rowIndex + 1,
            colIndex: 0,
          });
        } else {
          // Last cell of last row: append a new row and jump into its first cell.
          const nextTableBase: TableData = {
            headers: [...table.headers],
            rows: table.rows.map((r) => [...r]),
          };
          nextTableBase.rows[rowIndex][colIndex] = latestText.replace(/\n/g, " ").trim();
          const withNewRow = insertTableRow(nextTableBase, rowCount);
          const nextBlocks = blocks.map((b, idx) =>
            idx === blockIndex ? { ...b, table: withNewRow } : { ...b }
          );
          onCommitMarkdown(serializeBlocks(nextBlocks), true);
          setPendingCellFocus({
            blockIndex,
            section: "body",
            rowIndex: rowCount,
            colIndex: 0,
          });
        }
      }
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const latestText = e.currentTarget.innerText;
      cancelCellFlagRef.current = false;

      if (section === "head") {
        updateTableCellValue(blockIndex, section, rowIndex, colIndex, latestText);
        setPendingCellFocus({ blockIndex, section: "body", rowIndex: 0, colIndex });
      } else if (rowIndex < rowCount - 1) {
        updateTableCellValue(blockIndex, section, rowIndex, colIndex, latestText);
        setPendingCellFocus({ blockIndex, section: "body", rowIndex: rowIndex + 1, colIndex });
      } else {
        // Last row: append a new row and move straight down into the same column.
        const nextTableBase: TableData = {
          headers: [...table.headers],
          rows: table.rows.map((r) => [...r]),
        };
        nextTableBase.rows[rowIndex][colIndex] = latestText.replace(/\n/g, " ").trim();
        const withNewRow = insertTableRow(nextTableBase, rowCount);
        const nextBlocks = blocks.map((b, idx) =>
          idx === blockIndex ? { ...b, table: withNewRow } : { ...b }
        );
        onCommitMarkdown(serializeBlocks(nextBlocks), true);
        setPendingCellFocus({
          blockIndex,
          section: "body",
          rowIndex: rowCount,
          colIndex,
        });
      }
    }
  };

  const handleCanvasPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (isStreaming) return;
    const target = e.target as HTMLElement | null;
    if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable) {
      return;
    }
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    if (!pasted.trim()) return;
    e.preventDefault();
    e.stopPropagation();
    if (onSmartPaste) {
      onSmartPaste(pasted);
    } else {
      onCommitMarkdown(pasted, true);
    }
  };

  const indentMarginStyle = (indent: number): React.CSSProperties | undefined => {
    if (indent <= 0) return undefined;
    return {
      marginInlineStart: `calc(${indent} * var(--matn-indent-step))`,
    };
  };

  const handleCanvasContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    // Only handle right-clicks on empty canvas space (blocks and table cells call stopPropagation).
    e.preventDefault();
    const article = e.currentTarget.querySelector("article");
    let insertAtIndex = blocks.length;
    if (article) {
      const wrappers = Array.from(article.querySelectorAll<HTMLElement>("[data-block-wrapper]"));
      for (const el of wrappers) {
        const rect = el.getBoundingClientRect();
        if (e.clientY < rect.top + rect.height / 2) {
          const idx = Number(el.dataset.blockWrapper);
          if (Number.isFinite(idx)) {
            insertAtIndex = idx;
            break;
          }
        }
      }
    }
    onOpenContextMenu(e.clientX, e.clientY, {
      kind: "insert",
      insertAtIndex,
    });
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isStreaming || e.button !== 0) return;
    // Only add a new paragraph when clicking directly on empty canvas below the last block.
    if (e.target !== e.currentTarget && (e.target as HTMLElement).tagName !== "ARTICLE") return;
    if (editing !== null) return;
    const nextIndex = parsedBlocks.length;
    setSelectedBlockIndex(nextIndex);
    setEditing({
      index: nextIndex,
      initialText: "",
      initialCaret: 0,
      isNewEmpty: true,
      newType: "p",
      newIndent: 0,
    });
  };

  return (
    <div
      ref={scrollRef}
      tabIndex={0}
      onScroll={(e) => onScrollChange(e.currentTarget.scrollTop)}
      onContextMenu={handleCanvasContextMenu}
      onPaste={handleCanvasPaste}
      dir={dir}
      className={`matn-scroll h-full w-full select-none overflow-y-auto bg-white dark:bg-[#1a1a1a] outline-none ${
        dir === "ltr" ? "matn-prose-ltr" : "matn-prose"
      }`}
    >
      <article
        className="mx-auto min-h-full w-full max-w-4xl cursor-default select-none px-5 pt-[60px] pb-28 sm:px-10 sm:pt-14 md:px-14 lg:px-16"
        aria-label="Rendered note page"
      >
        {blocks.length === 0 && (
          <p className="pointer-events-none select-none matn-fs-sm text-neutral-400 dark:text-[#585858]">
            Press Ctrl+V to paste and structure a note, right-click to add with AI, or drop a .txt / .md file…
          </p>
        )}
        {blocks.map((block, index) => {
          const effectiveSize = getEffectiveFontSize(block);
          const sizeClass = FONT_SIZE_CLASS[effectiveSize];

          const openBlockMenu = (e: React.MouseEvent<HTMLElement>) => {
            e.preventDefault();
            e.stopPropagation();
            if (isStreaming) return;
            const charOffset = getClickOffsetInElement(e.currentTarget, e.clientX, e.clientY);
            onOpenContextMenu(e.clientX, e.clientY, {
              kind: "block",
              blockIndex: index,
              currentType: block.type,
              hasCustomSize: Boolean(block.size),
              hasIndent: block.indent > 0,
              charOffset,
            });
          };

          const openMarkerMenu = (markerLabel: string) => (e: React.MouseEvent<HTMLElement>) => {
            e.preventDefault();
            e.stopPropagation();
            if (isStreaming) return;
            onOpenContextMenu(e.clientX, e.clientY, {
              kind: "block",
              blockIndex: index,
              currentType: block.type,
              hasCustomSize: Boolean(block.size),
              hasIndent: block.indent > 0,
              markerLabel,
            });
          };

          const openWrapperMenu = (e: React.MouseEvent<HTMLElement>) => {
            e.preventDefault();
            e.stopPropagation();
            if (isStreaming) return;
            // If the user clicked inside the block's padding/margin, still try to resolve
            // the nearest text offset within the inner text element rather than leaking as "insert".
            const textEl = e.currentTarget.querySelector<HTMLElement>("[data-block-index]");
            const charOffset = textEl
              ? getClickOffsetInElement(textEl, e.clientX, e.clientY)
              : undefined;
            onOpenContextMenu(e.clientX, e.clientY, {
              kind: "block",
              blockIndex: index,
              currentType: block.type,
              hasCustomSize: Boolean(block.size),
              hasIndent: block.indent > 0,
              charOffset,
            });
          };

          const staticBlockProps = {
            "data-editing": "false",
            "data-block-index": index,
            "data-block-type": block.type,
            "data-font-size": effectiveSize,
            "data-indent": block.indent,
            onContextMenu: openBlockMenu,
          };

          const renderTextElement = (extraClass = "", tag: "div" | "h1" | "h2" | "h3" = "div") => {
            const cls = `matn-block-editor matn-block-strong ${sizeClass} ${extraClass}`;
            const Tag = tag;
            return (
              <Tag
                dir={dir}
                className={cls}
                dangerouslySetInnerHTML={{
                  __html: renderInlineMarkdownToHtml(block.text) || "&nbsp;",
                }}
                {...staticBlockProps}
              />
            );
          };

          // Table block (dead static table; right-click anywhere inside opens the floating prompt)
          if (block.type === "table" && block.table) {
            const table = block.table;
            const handleTableWrapperContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
              e.preventDefault();
              e.stopPropagation();
              if (isStreaming) return;
              // Snap border/wrapper right-clicks to the nearest cell instead of leaking as "insert".
              const cells = Array.from(
                e.currentTarget.querySelectorAll<HTMLElement>("th[data-cell-coord], td[data-cell-coord]")
              );
              let best: HTMLElement | null = null;
              let bestDist = Infinity;
              for (const cell of cells) {
                const r = cell.getBoundingClientRect();
                const cx = Math.min(Math.max(e.clientX, r.left), r.right);
                const cy = Math.min(Math.max(e.clientY, r.top), r.bottom);
                const dist = Math.hypot(e.clientX - cx, e.clientY - cy);
                if (dist < bestDist) {
                  bestDist = dist;
                  best = cell;
                }
              }
              if (best?.dataset.cellCoord) {
                const [section, rStr, cStr] = best.dataset.cellCoord.split(":");
                onOpenContextMenu(e.clientX, e.clientY, {
                  kind: "table",
                  blockIndex: index,
                  section: section === "head" ? "head" : "body",
                  rowIndex: Number(rStr) || 0,
                  colIndex: Number(cStr) || 0,
                  rowCount: table.rows.length,
                  colCount: table.headers.length,
                });
                return;
              }
              onOpenContextMenu(e.clientX, e.clientY, {
                kind: "block",
                blockIndex: index,
                currentType: block.type,
                hasCustomSize: Boolean(block.size),
                hasIndent: block.indent > 0,
              });
            };
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={handleTableWrapperContextMenu}
                className="my-6 overflow-x-auto rounded-md"
                style={indentMarginStyle(block.indent)}
              >
                <table className="w-full border-collapse border border-neutral-300 dark:border-[#303030] text-[14.5px] tabular-nums">
                  <thead>
                    <tr className="bg-neutral-100 dark:bg-[#252525]">
                      {table.headers.map((header, colIdx) => {
                        const cellKey = `${index}:head:0:${colIdx}`;
                        return (
                          <th
                            key={cellKey}
                            dir={dir}
                            data-cell-coord={`head:0:${colIdx}`}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              if (isStreaming) return;
                              onOpenContextMenu(e.clientX, e.clientY, {
                                kind: "table",
                                blockIndex: index,
                                section: "head",
                                rowIndex: 0,
                                colIndex: colIdx,
                                rowCount: table.rows.length,
                                colCount: table.headers.length,
                              });
                            }}
                            className="cursor-default select-none border border-neutral-300 dark:border-[#343434] px-4 py-2.5 text-start font-semibold text-neutral-900 dark:text-[#f2f2f2] outline-none"
                            dangerouslySetInnerHTML={{
                              __html: renderInlineMarkdownToHtml(header) || "",
                            }}
                          />
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {table.rows.map((row, rowIdx) => (
                      <tr key={`${index}-r-${rowIdx}`} className="odd:bg-white even:bg-neutral-50 dark:odd:bg-[#1a1a1a] dark:even:bg-[#1f1f1f]">
                        {table.headers.map((_, colIdx) => {
                          const cellVal = row[colIdx] ?? "";
                          const cellKey = `${index}:body:${rowIdx}:${colIdx}`;
                          return (
                            <td
                              key={cellKey}
                              dir={dir}
                              data-cell-coord={`body:${rowIdx}:${colIdx}`}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                if (isStreaming) return;
                                onOpenContextMenu(e.clientX, e.clientY, {
                                  kind: "table",
                                  blockIndex: index,
                                  section: "body",
                                  rowIndex: rowIdx,
                                  colIndex: colIdx,
                                  rowCount: table.rows.length,
                                  colCount: table.headers.length,
                                });
                              }}
                              className="cursor-default select-none border border-neutral-200 dark:border-[#2d2d2d] px-4 py-2.5 text-start align-top leading-relaxed text-neutral-800 dark:text-[#dedede] outline-none"
                              dangerouslySetInnerHTML={{
                                __html: renderInlineMarkdownToHtml(cellVal) || "",
                              }}
                            />
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }

          // Horizontal Rule / Section Divider (avoid double rule right before an h2 heading)
          if (block.type === "hr") {
            const nextBlock = index + 1 < blocks.length ? blocks[index + 1] : undefined;
            const beforeH2 = nextBlock?.type === "h2";
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                data-block-index={index}
                data-block-type="hr"
                onContextMenu={openWrapperMenu}
                className={beforeH2 ? "my-3" : "my-7 py-1"}
              >
                {beforeH2 ? (
                  <div className="h-px w-full bg-transparent" aria-hidden="true" />
                ) : (
                  <hr className="border-0 border-t border-neutral-200 dark:border-[#2d2d2d]" />
                )}
              </div>
            );
          }

          // Main Title (h1)
          if (block.type === "h1") {
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="mb-5 mt-1 first:mt-0"
                style={indentMarginStyle(block.indent)}
              >
                {renderTextElement("font-bold text-neutral-950 dark:text-[#f5f5f5]", "h1")}
              </div>
            );
          }

          // Goal / Callout Box (monochrome textbook container)
          if (block.type === "callout") {
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="my-5 rounded-lg border border-neutral-200 border-s-[3px] border-s-neutral-500 bg-neutral-50 px-5 py-3.5 text-neutral-800 dark:border-[#2d2d2d] dark:border-s-[#666666] dark:bg-[#212121] dark:text-[#dcdcdc]"
                style={indentMarginStyle(block.indent)}
              >
                {renderTextElement("text-neutral-800 dark:text-[#e0e0e0]")}
              </div>
            );
          }

          // Numbered Section Heading (h2) with crisp bottom hairline divider
          if (block.type === "h2") {
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="mt-10 mb-4 border-b border-neutral-200 dark:border-[#323232] pb-2.5"
                style={indentMarginStyle(block.indent)}
              >
                {renderTextElement("font-bold text-neutral-900 dark:text-[#f2f2f2]", "h2")}
              </div>
            );
          }

          // Subsection Heading (h3)
          if (block.type === "h3") {
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="mt-7 mb-2.5"
                style={indentMarginStyle(block.indent)}
              >
                {renderTextElement("font-semibold text-neutral-900 dark:text-[#efefef]", "h3")}
              </div>
            );
          }

          // Minor Step / Item Subheading (h4) — subtle monochrome leading rule
          if (block.type === "h4") {
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="mt-5 mb-1.5 border-s-2 border-neutral-300 dark:border-[#424242] ps-3"
                style={indentMarginStyle(block.indent)}
              >
                {renderTextElement("font-semibold text-neutral-900 dark:text-[#ececec]", "h3")}
              </div>
            );
          }

          // Ordered List Item (Persian digits in RTL, Arabic digits in LTR)
          if (block.type === "ol") {
            const num = listNumbers.get(index) ?? block.order ?? 1;
            const label = formatListNumber(num, dir);
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="my-2 flex items-baseline gap-2.5 ps-2"
                style={indentMarginStyle(block.indent)}
              >
                <span
                  aria-hidden="true"
                  onContextMenu={openMarkerMenu(label)}
                  className="-mx-1 shrink-0 select-none px-1 text-[0.95em] font-medium text-neutral-500 dark:text-[#b5b5b5] tabular-nums"
                >
                  {label}
                </span>
                <div className="min-w-0 flex-1">{renderTextElement("text-neutral-800 dark:text-[#e6e6e6]")}</div>
              </div>
            );
          }

          // Top-level Bullet Item
          if (block.type === "ul") {
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="my-2 flex items-baseline gap-3 ps-4"
                style={indentMarginStyle(block.indent)}
              >
                <span
                  aria-hidden="true"
                  onContextMenu={openMarkerMenu("•")}
                  className="-m-1.5 inline-flex shrink-0 items-center justify-center p-1.5"
                >
                  <span className="h-[5px] w-[5px] translate-y-[-0.12em] rounded-full bg-neutral-700 dark:bg-[#cfcfcf]" />
                </span>
                <div className="min-w-0 flex-1">{renderTextElement("text-neutral-800 dark:text-[#e4e4e4]")}</div>
              </div>
            );
          }

          // Sub-bullet Item (hollow ring matching reference screenshot)
          if (block.type === "subul") {
            return (
              <div
                key={block.id}
                data-block-wrapper={index}
                onContextMenu={openWrapperMenu}
                className="my-1.5 flex items-baseline gap-3 ps-10"
                style={indentMarginStyle(block.indent)}
              >
                <span
                  aria-hidden="true"
                  onContextMenu={openMarkerMenu("○")}
                  className="-m-1.5 inline-flex shrink-0 items-center justify-center p-1.5"
                >
                  <span className="h-[5.5px] w-[5.5px] translate-y-[-0.1em] rounded-full border border-neutral-600 dark:border-[#cfcfcf]" />
                </span>
                <div className="min-w-0 flex-1">{renderTextElement("text-neutral-800 dark:text-[#dedede]")}</div>
              </div>
            );
          }

          // Regular Paragraph
          return (
            <div
              key={block.id}
              data-block-wrapper={index}
              onContextMenu={openWrapperMenu}
              className="my-2.5"
              style={indentMarginStyle(block.indent)}
            >
              {renderTextElement("text-neutral-800 dark:text-[#e2e2e2]")}
            </div>
          );
        })}
      </article>

      {pointerPin && (
        <div
          aria-hidden="true"
          data-pointer-pin="true"
          style={{ left: pointerPin.x, top: pointerPin.y }}
          className="pointer-events-none fixed z-40 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-neutral-900/80 ring-4 ring-neutral-900/15 dark:bg-white/80 dark:ring-white/20"
        />
      )}
    </div>
  );
}
