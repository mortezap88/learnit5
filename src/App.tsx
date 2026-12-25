import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LearnerStore } from "../shared/types";
import { api } from "./api";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { NotebookWorkspace } from "./components/NotebookWorkspace";
import { useCloudSync } from "./hooks/useCloudSync";
import { useDualMassDrawer } from "./hooks/useDualMassDrawer";
import { syncTagsOnTextbookRename } from "../shared/tagging";

const SPLIT_STORAGE_KEY = "matn_chat_split_ratio_v1";
const SELECTED_TB_STORAGE_KEY = "matn_selected_textbook_id_v1";

function loadSplitRatio(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
    const num = raw ? Number(raw) : NaN;
    if (Number.isFinite(num) && num >= 28 && num <= 72) return num;
  } catch {
    // ignore storage errors
  }
  return 46;
}

export default function App() {
  const [store, setStore] = useState<LearnerStore | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedTextbookId, setSelectedTextbookId] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(SELECTED_TB_STORAGE_KEY);
    } catch {
      return null;
    }
  });

  const [splitPercent, setSplitPercent] = useState<number>(loadSplitRatio);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [isChatStreaming, setIsChatStreaming] = useState(false);
  const [structuringTextbookId, setStructuringTextbookId] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<"chat" | "notebook">("chat");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerContainer, setDrawerContainer] = useState<HTMLElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pendingPersistTimersRef = useRef<Map<string, number>>(new Map());

  const handleCloseDrawer = useCallback(() => setDrawerOpen(false), []);
  const handleToggleDrawer = useCallback(() => setDrawerOpen((o) => !o), []);

  const {
    setStageRef,
    drawerRef,
    chatRef,
    docRef,
    dividerRef,
    chatScrimRef,
    docScrimRef,
  } = useDualMassDrawer({
    isOpen: drawerOpen,
    onClose: handleCloseDrawer,
    drawerWidth: 248,
    gutter: 18,
    splitRatio: splitPercent / 100,
    compactBreakpoint: 1024,
    activeMobilePane: mobilePane,
    dividerRgb: "229, 231, 235",
    darkDividerRgb: "30, 30, 30",
  });

  const setStageNode = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node;
      setStageRef(node);
    },
    [setStageRef]
  );

  const setDrawerNode = useCallback(
    (node: HTMLElement | null) => {
      drawerRef.current = node;
      setDrawerContainer(node);
    },
    [drawerRef]
  );

  const cloudSync = useCloudSync({
    store,
    setStore,
    pausedTextbookId: structuringTextbookId,
    isStreaming: isChatStreaming,
  });

  // Automatically follow the user's system/browser light or dark theme in real time.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = (isDark: boolean) => {
      document.documentElement.classList.toggle("dark", isDark);
      document.documentElement.style.colorScheme = isDark ? "dark" : "light";
    };
    applyTheme(mediaQuery.matches);
    const onChange = (event: MediaQueryListEvent) => applyTheme(event.matches);
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", onChange);
      return () => mediaQuery.removeEventListener("change", onChange);
    }
    mediaQuery.addListener(onChange);
    return () => mediaQuery.removeListener(onChange);
  }, []);

  // Load shared learner store (contains textbooks, active selections, chats, state, questions).
  useEffect(() => {
    let cancelled = false;
    api
      .getStore()
      .then((res) => {
        if (cancelled) return;
        setStore(res.store);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : "Failed to load workspace.");
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync font scale for chat prose from shared settings.
  useEffect(() => {
    if (!store) return;
    document.documentElement.style.setProperty(
      "--app-font-scale",
      String((store.settings.font_scale || 100) / 100)
    );
  }, [store?.settings.font_scale]);

  // Persist selected textbook tab id & split ratio.
  useEffect(() => {
    if (selectedTextbookId) {
      try {
        window.localStorage.setItem(SELECTED_TB_STORAGE_KEY, selectedTextbookId);
      } catch {
        // ignore
      }
    }
  }, [selectedTextbookId]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SPLIT_STORAGE_KEY, String(splitPercent));
    } catch {
      // ignore
    }
  }, [splitPercent]);

  // Non-archived textbooks are shared 1:1 between Chat and Notebook.
  const sharedTextbooks = useMemo(
    () => (store ? store.textbooks.filter((t) => !t.archived) : []),
    [store]
  );

  const activeTextbookIds = useMemo(() => {
    if (!store) return [];
    const validSet = new Set(sharedTextbooks.map((t) => t.id));
    const raw = Array.isArray(store.active_textbook_ids)
      ? store.active_textbook_ids
      : store.active_textbook_id
        ? [store.active_textbook_id]
        : [];
    const firstValid = raw.find((id) => validSet.has(id));
    return firstValid ? [firstValid] : [];
  }, [store, sharedTextbooks]);

  const prevActiveIdRef = useRef<string | null>(null);
  const syncedInitRef = useRef(false);

  // Sync the right-side viewed tab when switching chats without ever force-activating a textbook on a neutral chat.
  useEffect(() => {
    if (!store) return;
    if (sharedTextbooks.length === 0) {
      if (selectedTextbookId !== null) setSelectedTextbookId(null);
      prevActiveIdRef.current = null;
      return;
    }

    const activeId = activeTextbookIds[0] ?? null;
    const selectedIsValid = sharedTextbooks.some((t) => t.id === selectedTextbookId);

    if (!syncedInitRef.current) {
      syncedInitRef.current = true;
      prevActiveIdRef.current = activeId;
      const targetId = activeId ?? (selectedIsValid ? (selectedTextbookId as string) : sharedTextbooks[0].id);
      if (selectedTextbookId !== targetId) {
        setSelectedTextbookId(targetId);
      }
      return;
    }

    if (!selectedIsValid) {
      const nextId = activeId ?? sharedTextbooks[0].id;
      setSelectedTextbookId(nextId);
      prevActiveIdRef.current = activeId;
      return;
    }

    // Only jump the right-hand tab when the current chat's active textbook actually changed to a specific textbook.
    if (activeId && activeId !== prevActiveIdRef.current && activeId !== selectedTextbookId) {
      setSelectedTextbookId(activeId);
    }
    prevActiveIdRef.current = activeId;
  }, [store, sharedTextbooks, selectedTextbookId, activeTextbookIds]);

  // Drag handler for split-screen divider.
  useEffect(() => {
    if (!isDraggingSplit) return;
    const onMove = (e: PointerEvent) => {
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const rawPct = ((e.clientX - rect.left) / rect.width) * 100;
      setSplitPercent(Math.min(72, Math.max(28, rawPct)));
    };
    const onUp = () => setIsDraggingSplit(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [isDraggingSplit]);

  // Clear pending timers on unmount.
  useEffect(() => {
    const timers = pendingPersistTimersRef.current;
    return () => {
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId);
      }
      timers.clear();
    };
  }, []);

  // Immediate shared state update + server persistence when Notebook edits a textbook.
  const handleUpdateTextbookContent = useCallback(
    (id: string, nextContent: string, persist = true) => {
      const nowIso = new Date().toISOString();
      setStore((curr) => {
        if (!curr) return curr;
        return {
          ...curr,
          textbooks: curr.textbooks.map((tb) =>
            tb.id === id ? { ...tb, content: nextContent, updated_at: nowIso } : tb
          ),
        };
      });

      if (!persist) return;

      const existingTimer = pendingPersistTimersRef.current.get(id);
      if (existingTimer) window.clearTimeout(existingTimer);
      pendingPersistTimersRef.current.delete(id);

      api
        .updateTextbook(id, { content: nextContent })
        .catch(() => {
          // Keep local edit visible; next explicit save/reload reconciles cleanly.
        });
    },
    []
  );

  const handleRenameTextbook = useCallback((id: string, nextTitle: string) => {
    const cleaned = nextTitle.trim();
    if (!cleaned) return;
    const nowIso = new Date().toISOString();
    setStore((curr) => {
      if (!curr) return curr;
      const target = curr.textbooks.find((tb) => tb.id === id);
      if (!target) return curr;
      const oldTitle = target.title;
      const nextTextbooks = curr.textbooks.map((tb) =>
        tb.id === id ? { ...tb, title: cleaned, updated_at: nowIso } : tb
      );
      if (cleaned === oldTitle) {
        return { ...curr, textbooks: nextTextbooks };
      }
      const syncedQuestions = syncTagsOnTextbookRename(
        curr.questions,
        id,
        oldTitle,
        cleaned,
        nowIso,
        { ensureNewTag: true }
      ).items;
      const syncedStateItems = syncTagsOnTextbookRename(
        curr.state_items,
        id,
        oldTitle,
        cleaned,
        nowIso,
        { ensureNewTag: true }
      ).items;
      return {
        ...curr,
        textbooks: nextTextbooks,
        questions: syncedQuestions,
        state_items: syncedStateItems,
      };
    });
    api
      .updateTextbook(id, { title: cleaned })
      .then((res) => {
        if (res?.store) setStore(res.store);
      })
      .catch(() => {});
  }, []);

  const handleCreateTextbook = useCallback(
    async (input: { title: string; content: string; activate?: boolean }) => {
      try {
        const res = await api.createTextbook({
          title: input.title,
          content: input.content,
          activate: true,
        });
        setStore(res.store);
        setSelectedTextbookId(res.textbook.id);
      } catch (err) {
        console.error("Failed to create notebook:", err);
      }
    },
    []
  );

  const handleDeleteTextbook = useCallback(async (id: string) => {
    try {
      const res = await api.deleteTextbook(id);
      setStore(res.store);
      setSelectedTextbookId(res.store.active_textbook_id ?? null);
    } catch (err) {
      console.error("Failed to delete notebook:", err);
    }
  }, []);

  const handleSelectActiveTextbook = useCallback(
    async (id: string) => {
      setSelectedTextbookId(id);
      if (!store) return;
      const currentSingle =
        Array.isArray(store.active_textbook_ids) && store.active_textbook_ids.length === 1
          ? store.active_textbook_ids[0]
          : null;
      if (currentSingle === id && store.active_textbook_id === id) return;
      const prevStore = store;
      const nextIds = [id];
      const nextThreads = (store.chat_threads ?? []).map((t) =>
        t.id === store.active_thread_id
          ? { ...t, textbook_ids: nextIds, textbook_id: id }
          : t
      );
      setStore({
        ...store,
        active_textbook_ids: nextIds,
        active_textbook_id: id,
        chat_threads: nextThreads,
      });
      try {
        const res = await api.setActiveTextbooks(nextIds);
        setStore(res.store);
      } catch {
        setStore(prevStore);
      }
    },
    [store]
  );

  const handleDeactivateTextbook = useCallback(async () => {
    if (!store) return;
    const prevStore = store;
    const nextThreads = (store.chat_threads ?? []).map((t) =>
      t.id === store.active_thread_id
        ? { ...t, textbook_ids: [], textbook_id: null }
        : t
    );
    setStore({
      ...store,
      active_textbook_ids: [],
      active_textbook_id: null,
      chat_threads: nextThreads,
    });
    try {
      const res = await api.setActiveTextbooks([]);
      setStore(res.store);
    } catch {
      setStore(prevStore);
    }
  }, [store]);

  const handleOpenTextbookInNotebook = useCallback(
    (id: string) => {
      setMobilePane("notebook");
      void handleSelectActiveTextbook(id);
    },
    [handleSelectActiveTextbook]
  );

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-white dark:bg-[#141414] text-sm text-neutral-500 dark:text-[#8a8a8a]">
        Loading workspace…
      </div>
    );
  }

  if (loadError || !store) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-white dark:bg-[#141414] p-6 text-neutral-900 dark:text-[#e8e8e8]">
        <p className="text-sm font-medium">{loadError ?? "Unable to load workspace."}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="cursor-pointer rounded-full bg-neutral-900 dark:bg-[#f2f2f2] px-4 py-1.5 text-xs font-medium text-white dark:text-[#141414]"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[#f6f6f6] dark:bg-[#121212]">
      {/* Mobile pane switcher (< lg) */}
      <div className="flex shrink-0 border-b border-neutral-200 dark:border-[#262626] bg-[#f6f6f6] dark:bg-[#121212] p-1 lg:hidden">
        <button
          type="button"
          onClick={() => {
            setMobilePane("chat");
            setDrawerOpen(false);
          }}
          className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
            mobilePane === "chat"
              ? "bg-white text-neutral-950 shadow-xs dark:bg-[#242424] dark:text-[#f4f4f4] dark:shadow-none"
              : "text-neutral-500 hover:text-neutral-800 dark:text-[#8a8a8a] dark:hover:text-[#d0d0d0]"
          }`}
        >
          Chat
        </button>
        <button
          type="button"
          onClick={() => {
            setMobilePane("notebook");
            setDrawerOpen(false);
          }}
          className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
            mobilePane === "notebook"
              ? "bg-white text-neutral-950 shadow-xs dark:bg-[#242424] dark:text-[#f4f4f4] dark:shadow-none"
              : "text-neutral-500 hover:text-neutral-800 dark:text-[#8a8a8a] dark:hover:text-[#d0d0d0]"
          }`}
        >
          Notebook
        </button>
      </div>

      {/* Desktop dual-mass spring split workspace (Recessed Drawer | Chat Card | Divider | Notebook Card) */}
      <div
        ref={setStageNode}
        className={`dual-stage flex-1 min-h-0 ${
          isDraggingSplit ? "select-none cursor-col-resize" : ""
        }`}
      >
        {/* 1. Always-mounted recessed left sidebar (populated via portal from ChatWorkspace) */}
        <aside
          ref={setDrawerNode}
          aria-label="Workspace menu"
          aria-hidden={!drawerOpen}
          className="dual-drawer"
        />

        {/* 2. Right: Textbook Notebook card */}
        <section
          ref={docRef}
          aria-label="Textbook notebook"
          className={`dual-doc ${mobilePane === "notebook" ? "flex" : "hidden lg:flex"}`}
        >
          <NotebookWorkspace
            textbooks={sharedTextbooks}
            activeTextbookIds={activeTextbookIds}
            selectedTextbookId={selectedTextbookId}
            onSelectTextbook={(id) => {
              void handleSelectActiveTextbook(id);
            }}
            onUpdateContent={handleUpdateTextbookContent}
            onRenameTextbook={handleRenameTextbook}
            onCreateTextbook={handleCreateTextbook}
            onDeleteTextbook={handleDeleteTextbook}
            onToggleActivateTextbook={(id) => {
              void handleSelectActiveTextbook(id);
            }}
            onStructuringChange={setStructuringTextbookId}
          />
          <div
            ref={docScrimRef}
            className="dual-scrim"
            onClick={handleCloseDrawer}
          />
        </section>

        {/* 3. Left: Chat card (slightly higher z-index so overshoot skims cleanly over doc) */}
        <section
          ref={chatRef}
          aria-label="Chat workspace"
          className={`dual-chat ${mobilePane === "chat" ? "flex" : "hidden lg:flex"}`}
        >
          <ChatWorkspace
            store={store}
            setStore={setStore}
            cloudSync={cloudSync}
            drawerOpen={drawerOpen}
            drawerContainer={drawerContainer}
            onToggleDrawer={handleToggleDrawer}
            onCloseDrawer={handleCloseDrawer}
            onStreamingChange={setIsChatStreaming}
            onOpenTextbookInNotebook={handleOpenTextbookInNotebook}
            onDeactivateTextbook={handleDeactivateTextbook}
          />
          <div
            ref={chatScrimRef}
            className="dual-scrim"
            onClick={handleCloseDrawer}
          />
        </section>

        {/* 4. Draggable split divider (desktop only; fades seamlessly when drawer opens) */}
        <div
          ref={dividerRef}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize chat and notebook panels"
          aria-valuemin={28}
          aria-valuemax={72}
          aria-valuenow={Math.round(splitPercent)}
          tabIndex={drawerOpen ? -1 : 0}
          onPointerDown={(e) => {
            e.preventDefault();
            setIsDraggingSplit(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              setSplitPercent((p) => Math.max(28, p - 3));
            } else if (e.key === "ArrowRight") {
              setSplitPercent((p) => Math.min(72, p + 3));
            }
          }}
          className="dual-divider group hidden cursor-col-resize items-center justify-center bg-neutral-200 dark:bg-[#1e1e1e] transition-colors hover:bg-neutral-300 dark:hover:bg-[#3a3a3a] focus-visible:bg-neutral-400 dark:focus-visible:bg-[#4a4a4a] focus-visible:outline-none lg:flex"
        >
          <span
            aria-hidden="true"
            className="h-8 w-[1px] rounded-full bg-neutral-400 dark:bg-[#383838] transition-colors group-hover:bg-neutral-600 dark:group-hover:bg-[#707070]"
          />
        </div>
      </div>
    </div>
  );
}
