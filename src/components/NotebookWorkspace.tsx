import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, Square } from "lucide-react";
import type { Textbook } from "../../shared/types";
import { TabBar } from "./TabBar";
import { type ActiveEditTarget, RenderedEditor } from "./RenderedEditor";
import { TidyToast, type TidyToastState } from "./TidyToast";
import {
  type ContextMenuAction,
  type ContextMenuTarget,
} from "./ContextMenu";
import { InlineEditBox, type InlineEditRequest } from "./InlineEditBox";
import {
  applyBlockEdit,
  applyEditOps,
  buildEditContext,
  buildEditDocumentMap,
  extractWordAndPhraseAtOffset,
  mapPlainOffsetToMarkdownOffset,
  normalizeEditResponse,
  sanitizeEditOps,
  stripPointerMarker,
} from "../utils/edit";
import { detectDirection } from "../utils/direction";
import {
  type NoteHistory,
  createHistory,
  pushSnapshot,
  redoSnapshot,
  undoSnapshot,
} from "../utils/history";
import {
  changeBlockType,
  deleteTableColumn,
  deleteTableRow,
  deriveNoteTitle,
  insertTableColumn,
  insertTableRow,
  parseMarkdown,
  serializeBlocks,
} from "../utils/markdown";
import type { NoteTab } from "../utils/storage";

interface NotebookWorkspaceProps {
  textbooks: Textbook[];
  activeTextbookIds: string[];
  selectedTextbookId: string | null;
  onSelectTextbook: (id: string) => void;
  onUpdateContent: (id: string, nextContent: string, persist?: boolean) => void;
  onRenameTextbook: (id: string, nextTitle: string) => void;
  onCreateTextbook: (input: { title: string; content: string; activate?: boolean }) => Promise<void> | void;
  onDeleteTextbook: (id: string) => Promise<void> | void;
  onToggleActivateTextbook: (id: string) => void;
  onStructuringChange?: (textbookId: string | null) => void;
}

export function NotebookWorkspace({
  textbooks,
  activeTextbookIds,
  selectedTextbookId,
  onSelectTextbook,
  onUpdateContent,
  onRenameTextbook,
  onCreateTextbook,
  onDeleteTextbook,
  onToggleActivateTextbook,
  onStructuringChange,
}: NotebookWorkspaceProps) {
  const [scrollMap, setScrollMap] = useState<Record<string, number>>({});
  const [histories, setHistories] = useState<Record<string, NoteHistory>>({});
  const [isEditorDirty, setIsEditorDirty] = useState(false);

  const [inlineEdit, setInlineEdit] = useState<InlineEditRequest | null>(null);
  const [isApplyingInlineEdit, setIsApplyingInlineEdit] = useState(false);
  const [inlineEditError, setInlineEditError] = useState<string | null>(null);

  const [tidyToast, setTidyToast] = useState<TidyToastState | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [isStructuring, setIsStructuring] = useState(false);

  const preTidySnapshotRef = useRef<{ tabId: string; content: string } | null>(null);
  const tidyAbortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const textbooksRef = useRef<Textbook[]>(textbooks);
  textbooksRef.current = textbooks;

  const tabs: NoteTab[] = useMemo(
    () =>
      textbooks.map((tb) => ({
        id: tb.id,
        title: tb.title,
        customTitle: true,
        content: tb.content,
        scrollRendered: scrollMap[tb.id] ?? 0,
        scrollRaw: 0,
        updatedAt: Date.parse(tb.updated_at) || Date.now(),
      })),
    [textbooks, scrollMap]
  );

  const activeTab = useMemo(() => {
    if (tabs.length === 0) return null;
    return tabs.find((t) => t.id === selectedTextbookId) ?? tabs[0];
  }, [tabs, selectedTextbookId]);

  const activeDir = useMemo(() => detectDirection(activeTab?.content ?? ""), [activeTab?.content]);
  const activeHistory = activeTab ? histories[activeTab.id] ?? createHistory() : createHistory();

  // Dismiss success toast gently after a few seconds if user didn't expand logs or click Undo.
  useEffect(() => {
    if (!tidyToast || tidyToast.kind === "error") return;
    const timer = setTimeout(() => {
      setTidyToast((prev) => (prev?.id === tidyToast.id ? null : prev));
    }, 9000);
    return () => clearTimeout(timer);
  }, [tidyToast]);

  const updateTabContent = useCallback(
    (tabId: string, nextContent: string, recordSnapshot: boolean, persist = true) => {
      const currentTb = textbooksRef.current.find((t) => t.id === tabId);
      if (recordSnapshot && currentTb && currentTb.content !== nextContent) {
        const previousContent = currentTb.content;
        setHistories((prevH) => ({
          ...prevH,
          [tabId]: pushSnapshot(prevH[tabId] ?? createHistory(), previousContent, nextContent),
        }));
      }
      onUpdateContent(tabId, nextContent, persist);
    },
    [onUpdateContent]
  );

  const handleScrollChange = useCallback(
    (scrollTop: number) => {
      if (!activeTab) return;
      setScrollMap((prev) => (prev[activeTab.id] === scrollTop ? prev : { ...prev, [activeTab.id]: scrollTop }));
    },
    [activeTab]
  );

  const handleUndo = useCallback(() => {
    if (!activeTab) return;
    const history = histories[activeTab.id] ?? createHistory();
    const res = undoSnapshot(history, activeTab.content);
    if (!res.changed) return;
    setHistories((prev) => ({ ...prev, [activeTab.id]: res.history }));
    onUpdateContent(activeTab.id, res.value, true);
  }, [activeTab, histories, onUpdateContent]);

  const handleRedo = useCallback(() => {
    if (!activeTab) return;
    const history = histories[activeTab.id] ?? createHistory();
    const res = redoSnapshot(history, activeTab.content);
    if (!res.changed) return;
    setHistories((prev) => ({ ...prev, [activeTab.id]: res.history }));
    onUpdateContent(activeTab.id, res.value, true);
  }, [activeTab, histories, onUpdateContent]);

  // Keyboard shortcuts: Snapshot Undo/Redo only when NOT typing in an input/textarea/editable (so Chat input keeps native undo).
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "INPUT" ||
        Boolean(target?.isContentEditable && isEditorDirty);
      if (inInput) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        if (e.shiftKey) {
          e.preventDefault();
          handleRedo();
        } else {
          e.preventDefault();
          handleUndo();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleRedo, handleUndo, isEditorDirty]);

  // Abort any in-flight paste restructuring on unmount.
  useEffect(() => {
    return () => {
      tidyAbortRef.current?.abort();
    };
  }, []);

  const handleStopStructuring = useCallback(() => {
    tidyAbortRef.current?.abort();
  }, []);

  const runTidyRequest = useCallback(
    async (
      rawText: string,
      onPartial: (accumulated: string) => void,
      signal: AbortSignal
    ): Promise<{ text: string; fallbackUsed: boolean }> => {
      let accumulated = "";
      let gotDone = false;
      let finalText = "";
      let fallbackUsed = false;
      let decidedThinkingLevel: string | undefined;

      try {
        const res = await fetch("/api/tidy", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: rawText }),
          signal,
        });

        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let currentEvent = "message";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const rawLine of lines) {
            const line = rawLine.trimEnd();
            if (!line) {
              currentEvent = "message";
              continue;
            }
            if (line.startsWith("event:")) {
              currentEvent = line.slice(6).trim();
              continue;
            }
            if (!line.startsWith("data:")) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr) continue;
            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(dataStr) as Record<string, unknown>;
            } catch {
              continue;
            }

            if (currentEvent === "decision" && typeof payload.thinkingLevel === "string") {
              decidedThinkingLevel = payload.thinkingLevel;
            } else if (currentEvent === "delta" && typeof payload.text === "string") {
              accumulated += payload.text;
              onPartial(accumulated);
            } else if (currentEvent === "replace" && typeof payload.text === "string") {
              accumulated = payload.text;
              onPartial(accumulated);
            } else if (currentEvent === "done" && typeof payload.text === "string") {
              gotDone = true;
              finalText = payload.text;
              fallbackUsed = Boolean(payload.fallbackUsed);
              if (typeof payload.thinkingLevel === "string") {
                decidedThinkingLevel = payload.thinkingLevel;
              }
            } else if (currentEvent === "error") {
              throw new Error(typeof payload.error === "string" ? payload.error : "Tidy failed");
            }
          }
        }

        if (gotDone && finalText.trim()) {
          return { text: finalText, fallbackUsed };
        }
        if (accumulated.trim()) {
          return { text: accumulated, fallbackUsed };
        }
        throw new Error("Empty tidy stream");
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        // Fallback to non-streaming /api/tidy/sync
        const syncRes = await fetch("/api/tidy/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: rawText,
            ...(decidedThinkingLevel ? { thinkingLevel: decidedThinkingLevel } : {}),
          }),
          signal,
        });
        const syncBody = await syncRes.json().catch(() => ({}));
        if (!syncRes.ok || typeof syncBody.text !== "string" || !syncBody.text.trim()) {
          throw new Error(
            typeof syncBody.error === "string"
              ? syncBody.error
              : err instanceof Error
                ? err.message
                : "Could not restructure pasted text"
          );
        }
        return { text: syncBody.text, fallbackUsed: true };
      }
    },
    []
  );

  const handleSmartPaste = useCallback(
    async (rawText: string) => {
      if (!activeTab || isStructuring) return;
      const cleaned = rawText.replace(/\r\n/g, "\n").trim();
      if (!cleaned) return;

      const targetTabId = activeTab.id;
      const originalContent = activeTab.content;
      const wasEmpty = !originalContent.trim();

      setInlineEdit(null);
      setInlineEditError(null);

      // Auto-name untitled tabs from the pasted heading/first line.
      if (wasEmpty && /^Untitled (?:textbook|note)/i.test(activeTab.title)) {
        const derived = deriveNoteTitle(cleaned);
        if (derived && !/^Untitled/i.test(derived)) {
          onRenameTextbook(targetTabId, derived);
        }
      }

      const rawCombined = wasEmpty
        ? cleaned
        : `${originalContent.trimEnd()}\n\n${cleaned}`;

      // Show pasted content immediately so the panel responds instantaneously.
      preTidySnapshotRef.current = {
        tabId: targetTabId,
        content: wasEmpty ? cleaned : originalContent,
      };
      updateTabContent(targetTabId, rawCombined, true, true);

      const abortController = new AbortController();
      tidyAbortRef.current = abortController;
      setIsStructuring(true);
      onStructuringChange?.(targetTabId);

      try {
        const prefix = wasEmpty ? "" : `${originalContent.trimEnd()}\n\n`;
        const { text: tidiedChunk, fallbackUsed } = await runTidyRequest(
          cleaned,
          (partial) => {
            if (!wasEmpty) return; // keep existing content stable while appending
            if (partial.trim()) {
              onUpdateContent(targetTabId, partial, false);
            }
          },
          abortController.signal
        );

        const finalMarkdown = `${prefix}${tidiedChunk.trim()}`;
        const changedFromRaw = finalMarkdown.trim() !== rawCombined.trim();
        onStructuringChange?.(null);
        updateTabContent(targetTabId, finalMarkdown, changedFromRaw, true);
        setTidyToast({
          id: Date.now(),
          kind: "success",
          message: changedFromRaw
            ? "Structured into textbook layout"
            : "Pasted cleanly",
          fallbackUsed,
          canUndo: true,
        });
      } catch (err) {
        onStructuringChange?.(null);
        // Always keep the cleanly parsed pasted text visible even if restructuring fails or stops.
        onUpdateContent(targetTabId, rawCombined, true);
        if (abortController.signal.aborted) {
          setTidyToast({
            id: Date.now(),
            kind: "success",
            message: "Stopped — kept pasted text",
            canUndo: true,
          });
        } else {
          setTidyToast({
            id: Date.now(),
            kind: "success",
            message:
              err instanceof Error && /API key/i.test(err.message)
                ? "Pasted cleanly (AI restructuring unavailable)"
                : "Pasted cleanly",
            canUndo: true,
          });
        }
      } finally {
        if (tidyAbortRef.current === abortController) {
          tidyAbortRef.current = null;
        }
        onStructuringChange?.(null);
        setIsStructuring(false);
      }
    },
    [activeTab, isStructuring, onRenameTextbook, onStructuringChange, onUpdateContent, runTidyRequest, updateTabContent]
  );

  // Fallback Ctrl+V listener so pasting works right after clicking the Notebook tab
  // or anywhere in the Notebook pane without clicking directly inside text first.
  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || isStructuring || !activeTab) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable ||
        Boolean(target?.closest('[aria-label="Chat workspace"]')) ||
        Boolean(target?.closest('[role="dialog"]'))
      ) {
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text.trim()) return;
      e.preventDefault();
      void handleSmartPaste(text);
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [activeTab, handleSmartPaste, isStructuring]);

  const handleNewTab = async () => {
    setInlineEdit(null);
    setInlineEditError(null);
    const nextNum = textbooks.length + 1;
    await onCreateTextbook({
      title: nextNum > 1 ? `Untitled textbook ${nextNum}` : "Untitled textbook",
      content: "",
      activate: true,
    });
  };

  const handleCloseTab = async (id: string) => {
    setInlineEdit(null);
    setInlineEditError(null);
    await onDeleteTextbook(id);
  };

  // Drag-and-drop plain text / markdown files onto the notebook pane to create a shared textbook.
  const hasFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const handleDragEnter = (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFile(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFile(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFile(false);

    const files = Array.from(e.dataTransfer?.files ?? []).filter(
      (f) =>
        f.type.startsWith("text/") ||
        /\.(txt|md|markdown|csv|log|notes)$/i.test(f.name) ||
        f.type === ""
    );
    for (const file of files) {
      try {
        const text = await file.text();
        const title = file.name.replace(/\.[^.]+$/, "") || "Untitled textbook";
        await onCreateTextbook({ title, content: text, activate: true });
      } catch {
        // Ignore unreadable file cleanly.
      }
    }
  };

  const handleOpenEditPopup = useCallback(
    (x: number, y: number, target: ContextMenuTarget, markdownOverride?: string) => {
      if (!activeTab) return;
      const sourceMarkdown = markdownOverride ?? activeTab.content;
      const ctx = buildEditContext(sourceMarkdown, {
        kind: target.kind,
        blockIndex: target.kind === "insert" ? undefined : target.blockIndex,
        selectedText: target.kind === "block" ? target.selectedText : undefined,
        insertAtIndex: target.kind === "insert" ? target.insertAtIndex : undefined,
        tableCell:
          target.kind === "table"
            ? {
                section: target.section,
                rowIndex: target.rowIndex,
                colIndex: target.colIndex,
              }
            : undefined,
      });

      const blocks = parseMarkdown(sourceMarkdown);
      let pointerWord = "";
      let resolvedTarget: ContextMenuTarget = target;
      if (target.kind === "table") {
        const table = blocks[target.blockIndex]?.table;
        if (table) {
          pointerWord =
            target.section === "head"
              ? table.headers[target.colIndex] ?? ""
              : table.rows[target.rowIndex]?.[target.colIndex] ?? "";
        }
      } else if (target.kind === "block") {
        const blk = blocks[target.blockIndex];
        if (target.markerLabel) {
          pointerWord = target.markerLabel;
          resolvedTarget = { ...target, charOffset: undefined };
        } else if (blk && blk.type !== "table" && target.charOffset !== undefined) {
          const mdOffset = mapPlainOffsetToMarkdownOffset(blk.text, target.charOffset);
          resolvedTarget = { ...target, charOffset: mdOffset };
          pointerWord = extractWordAndPhraseAtOffset(blk.text, mdOffset).word;
        }
      }

      setInlineEditError(null);
      setInlineEdit({
        x,
        y,
        preview: ctx.preview,
        label: ctx.label,
        mode: ctx.mode,
        targetType: ctx.targetType,
        source: "rendered",
        blockIndex: ctx.blockIndex,
        insertAtIndex: ctx.insertAtIndex,
        selectedText: ctx.targetMarkdown,
        beforeContext: ctx.beforeContext,
        afterContext: ctx.afterContext,
        tableMeta: ctx.tableMeta,
        contextTarget: resolvedTarget,
        context: ctx,
        pointerWord,
      });
    },
    [activeTab]
  );

  const handleManualAction = (action: ContextMenuAction) => {
    if (!inlineEdit || !activeTab) return;
    const target = inlineEdit.contextTarget;

    if (action.type === "clear-note") {
      updateTabContent(activeTab.id, "", true, true);
      setInlineEdit(null);
      setInlineEditError(null);
      return;
    }

    if (target.kind === "insert") return;

    const blocks = parseMarkdown(activeTab.content);
    const block = blocks[target.blockIndex];
    if (!block) return;

    let nextBlocks = [...blocks];
    if (target.kind === "block") {
      switch (action.type) {
        case "set-type": {
          const letterIndex = blocks
            .slice(0, target.blockIndex)
            .filter((b) => b.type === "h3").length;
          nextBlocks[target.blockIndex] = changeBlockType(
            block,
            action.blockType,
            activeDir,
            letterIndex
          );
          break;
        }
        case "reset-size":
          nextBlocks[target.blockIndex] = { ...block, size: undefined };
          break;
        case "reset-indent":
          nextBlocks[target.blockIndex] = { ...block, indent: 0 };
          break;
        case "delete-block":
          nextBlocks = blocks.filter((_, idx) => idx !== target.blockIndex);
          break;
        default:
          break;
      }
    } else if (target.kind === "table" && block.table) {
      const table = block.table;
      switch (action.type) {
        case "table-add-row-above":
          nextBlocks[target.blockIndex] = {
            ...block,
            table: insertTableRow(table, target.section === "head" ? 0 : target.rowIndex),
          };
          break;
        case "table-add-row-below":
          nextBlocks[target.blockIndex] = {
            ...block,
            table: insertTableRow(table, target.section === "head" ? 0 : target.rowIndex + 1),
          };
          break;
        case "table-delete-row":
          if (target.section === "body") {
            const updated = deleteTableRow(table, target.rowIndex);
            if (!updated) {
              nextBlocks = blocks.filter((_, idx) => idx !== target.blockIndex);
            } else {
              nextBlocks[target.blockIndex] = { ...block, table: updated };
            }
          }
          break;
        case "table-add-col-before":
          nextBlocks[target.blockIndex] = {
            ...block,
            table: insertTableColumn(table, target.colIndex),
          };
          break;
        case "table-add-col-after":
          nextBlocks[target.blockIndex] = {
            ...block,
            table: insertTableColumn(table, target.colIndex + 1),
          };
          break;
        case "table-delete-col": {
          const updated = deleteTableColumn(table, target.colIndex);
          if (!updated) {
            nextBlocks = blocks.filter((_, idx) => idx !== target.blockIndex);
          } else {
            nextBlocks[target.blockIndex] = { ...block, table: updated };
          }
          break;
        }
        case "delete-table":
          nextBlocks = blocks.filter((_, idx) => idx !== target.blockIndex);
          break;
        default:
          break;
      }
    }

    updateTabContent(activeTab.id, serializeBlocks(nextBlocks), true, true);
    setInlineEdit(null);
    setInlineEditError(null);
  };

  const handlePasteInlineText = (rawText: string) => {
    if (!inlineEdit || !activeTab) return;
    const cleaned = rawText.replace(/\r\n/g, "\n").trim();
    if (!cleaned) return;
    const targetTabId = activeTab.id;
    const originalContent = activeTab.content;

    let nextMarkdown: string;
    if (!originalContent.trim()) {
      nextMarkdown = cleaned;
    } else {
      const existingBlocks = parseMarkdown(originalContent);
      const pastedBlocks = parseMarkdown(cleaned);
      const target = inlineEdit.contextTarget;
      const insertIndex =
        target.kind === "insert"
          ? Math.max(0, Math.min(existingBlocks.length, target.insertAtIndex))
          : Math.max(0, Math.min(existingBlocks.length, target.blockIndex + 1));
      const merged = [
        ...existingBlocks.slice(0, insertIndex),
        ...pastedBlocks,
        ...existingBlocks.slice(insertIndex),
      ];
      nextMarkdown = serializeBlocks(merged);
    }

    preTidySnapshotRef.current = { tabId: targetTabId, content: originalContent };
    updateTabContent(targetTabId, nextMarkdown, true, true);
    setInlineEdit(null);
    setInlineEditError(null);
    setTidyToast({
      id: Date.now(),
      kind: "success",
      message: "Text inserted",
      canUndo: true,
    });
  };

  const handleQuickDelete = () => {
    if (!inlineEdit || inlineEdit.mode === "insert" || !activeTab) return;
    const originalContent = activeTab.content;
    const targetTabId = activeTab.id;
    const nextMarkdown = applyBlockEdit(
      originalContent,
      inlineEdit.blockIndex ?? 0,
      inlineEdit.mode === "selection" ? inlineEdit.selectedText : "",
      { text: "", deleted: true },
      { mode: inlineEdit.mode, tableMeta: inlineEdit.tableMeta }
    );
    preTidySnapshotRef.current = { tabId: targetTabId, content: originalContent };
    updateTabContent(targetTabId, nextMarkdown, true, true);
    setInlineEdit(null);
    setInlineEditError(null);
    setTidyToast({
      id: Date.now(),
      kind: "success",
      message: "Removed",
      canUndo: true,
    });
  };

  const handleUndoTidyFromToast = () => {
    const snap = preTidySnapshotRef.current;
    if (!snap) return;
    updateTabContent(snap.tabId, snap.content, false, true);
    preTidySnapshotRef.current = null;
  };

  const handleApplyInlineEdit = async (instruction: string) => {
    if (!inlineEdit || isApplyingInlineEdit || !activeTab) return;
    const targetTabId = activeTab.id;
    const originalContent = activeTab.content;

    setIsApplyingInlineEdit(true);
    setInlineEditError(null);

    const target = inlineEdit.contextTarget;
    const selectedText = inlineEdit.mode === "selection" ? inlineEdit.selectedText : "";
    const mapped = buildEditDocumentMap(
      originalContent,
      {
        mode: inlineEdit.mode,
        targetType: inlineEdit.targetType,
        blockIndex: target.kind === "insert" ? undefined : target.blockIndex,
        insertAtIndex: target.kind === "insert" ? target.insertAtIndex : undefined,
        targetMarkdown: selectedText,
        tableMeta: inlineEdit.tableMeta,
        area: inlineEdit.context?.area,
      },
      {
        fullDocument: true,
        charOffset: target.kind === "block" ? target.charOffset : undefined,
        markerLabel: target.kind === "block" ? target.markerLabel : undefined,
        clickedWord: target.kind === "block" && target.markerLabel ? undefined : inlineEdit.pointerWord,
        selectedText,
      }
    );

    try {
      const response = await fetch("/api/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          documentMap: mapped.documentMap,
          blockCount: mapped.blockCount,
          targetDescription: mapped.targetDescription,
          selectedText,
          instruction,
          mode: inlineEdit.mode,
          targetType: inlineEdit.targetType,
          tableMeta: inlineEdit.tableMeta,
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(body.error || `Request failed with status ${response.status}`);
      }

      let nextMarkdown: string;
      let toastMessage: string;

      if (body.clearDocument === true) {
        nextMarkdown = "";
        toastMessage =
          typeof body.summary === "string" && body.summary.trim()
            ? body.summary.trim()
            : "Textbook cleared";
      } else if (Array.isArray(body.ops)) {
        const blockCount = parseMarkdown(originalContent).length;
        const ops = sanitizeEditOps(body.ops, blockCount);
        if (ops.length === 0) {
          throw new Error("No valid changes were returned for that instruction.");
        }
        nextMarkdown = applyEditOps(originalContent, ops);
        toastMessage =
          typeof body.summary === "string" && body.summary.trim()
            ? body.summary.trim()
            : "Updated";
      } else if (body.fullDocument) {
        nextMarkdown = body.deleted
          ? ""
          : stripPointerMarker(typeof body.text === "string" ? body.text : "");
        toastMessage = body.deleted ? "Textbook cleared" : "Updated";
      } else {
        const result = body.deleted
          ? { text: "", deleted: true }
          : normalizeEditResponse(typeof body.text === "string" ? body.text : "");
        nextMarkdown = applyBlockEdit(
          originalContent,
          inlineEdit.blockIndex ?? 0,
          selectedText,
          result,
          {
            mode: inlineEdit.mode,
            tableMeta: inlineEdit.tableMeta,
            insertAtIndex: inlineEdit.insertAtIndex,
          }
        );
        toastMessage = result.deleted
          ? "Removed"
          : inlineEdit.mode === "insert"
            ? "Added"
            : "Updated";
      }

      const unchanged = nextMarkdown.trim() === originalContent.trim();
      if (!unchanged) {
        preTidySnapshotRef.current = { tabId: targetTabId, content: originalContent };
        updateTabContent(targetTabId, nextMarkdown, true, true);
      }
      setInlineEdit(null);
      setTidyToast({
        id: Date.now(),
        kind: "success",
        message: unchanged ? "No changes made" : toastMessage,
        canUndo: !unchanged,
      });
    } catch (err) {
      setInlineEditError(err instanceof Error ? err.message : "Could not apply edit.");
    } finally {
      setIsApplyingInlineEdit(false);
    }
  };

  const activeEditTarget: ActiveEditTarget | null = useMemo(() => {
    if (!inlineEdit) return null;
    const area = inlineEdit.context?.area;
    const areaFields = area ? { areaStart: area.startIndex, areaEnd: area.endIndex } : {};
    if (inlineEdit.contextTarget.kind === "table") {
      return {
        ...areaFields,
        tableCell: {
          blockIndex: inlineEdit.contextTarget.blockIndex,
          section: inlineEdit.contextTarget.section,
          rowIndex: inlineEdit.contextTarget.rowIndex,
          colIndex: inlineEdit.contextTarget.colIndex,
        },
      };
    }
    if (inlineEdit.contextTarget.kind === "block") {
      return { ...areaFields, blockIndex: inlineEdit.contextTarget.blockIndex };
    }
    return { ...areaFields, insertAtIndex: inlineEdit.contextTarget.insertAtIndex };
  }, [inlineEdit]);

  return (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden bg-white text-[#1a1a1a] dark:bg-[#1a1a1a] dark:text-[#e8e8e8]"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <TabBar
        tabs={tabs}
        activeTabId={activeTab?.id ?? ""}
        activeInChatIds={activeTextbookIds}
        onSelectTab={(id) => {
          onSelectTextbook(id);
          setInlineEdit(null);
          setInlineEditError(null);
        }}
        onCloseTab={handleCloseTab}
        onNewTab={handleNewTab}
        onRenameTab={onRenameTextbook}
      />

      {activeTab ? (
        <main className="relative min-h-0 flex-1 overflow-hidden">
          <RenderedEditor
            tabId={activeTab.id}
            markdown={activeTab.content}
            dir={activeDir}
            scrollTop={activeTab.scrollRendered}
            isStreaming={isStructuring}
            activeEditTarget={activeEditTarget}
            pointerPin={inlineEdit ? { x: inlineEdit.x, y: inlineEdit.y } : null}
            onCommitMarkdown={(nextMd, recordSnapshot = true) =>
              updateTabContent(activeTab.id, nextMd, recordSnapshot, true)
            }
            onScrollChange={handleScrollChange}
            onOpenContextMenu={handleOpenEditPopup}
            onDirtyChange={setIsEditorDirty}
            onSmartPaste={(text) => {
              void handleSmartPaste(text);
            }}
          />
          {isStructuring && (
            <div
              role="status"
              aria-live="polite"
              className="absolute top-3 right-4 z-30 flex items-center gap-2 rounded-full border border-neutral-300 bg-white/95 px-3 py-1.5 text-[12px] text-neutral-900 shadow-lg backdrop-blur-xs dark:border-[#3a3a3a] dark:bg-[#202020]/95 dark:text-[#e8e8e8]"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin text-neutral-500 dark:text-[#b8b8b8]" />
              <span>Structuring…</span>
              <button
                type="button"
                onClick={handleStopStructuring}
                aria-label="Stop restructuring"
                className="ml-0.5 inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-neutral-600 hover:bg-neutral-200/80 hover:text-neutral-950 dark:text-[#bdbdbd] dark:hover:bg-[#303030] dark:hover:text-white"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                <span>Stop</span>
              </button>
            </div>
          )}
        </main>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-sm text-neutral-500 dark:text-[#9c9c9c]">No textbooks yet.</p>
          <button
            type="button"
            onClick={handleNewTab}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-neutral-900 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-neutral-800 dark:bg-[#f2f2f2] dark:text-[#141414] dark:hover:bg-white"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New textbook</span>
          </button>
        </div>
      )}

      {inlineEdit && (
        <InlineEditBox
          request={inlineEdit}
          dir={activeDir}
          isSubmitting={isApplyingInlineEdit}
          errorMessage={inlineEditError}
          onSubmit={handleApplyInlineEdit}
          onPasteText={handlePasteInlineText}
          onQuickDelete={handleQuickDelete}
          onManualAction={handleManualAction}
          onClose={() => {
            if (!isApplyingInlineEdit) {
              setInlineEdit(null);
              setInlineEditError(null);
            }
          }}
        />
      )}

      <TidyToast
        toast={tidyToast}
        onUndo={handleUndoTidyFromToast}
        onDismiss={() => setTidyToast(null)}
      />

      {isDraggingFile && (
        <div
          aria-live="polite"
          className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-white/60 backdrop-blur-[2px] dark:bg-black/55"
        >
          <div className="rounded-xl border border-neutral-300 bg-white px-7 py-5 text-[14px] font-medium text-neutral-900 shadow-2xl dark:border-[#444444] dark:bg-[#202020] dark:text-[#f2f2f2]">
            Drop text file to add as a shared textbook
          </div>
        </div>
      )}
    </div>
  );
}
