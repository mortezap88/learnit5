import { useEffect, useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { NoteTab } from "../utils/storage";

interface TabBarProps {
  tabs: NoteTab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewTab: () => void;
  onRenameTab: (id: string, nextTitle: string) => void;
  activeInChatIds?: string[];
}

interface TabContextMenuState {
  tabId: string;
  x: number;
  y: number;
}

export function TabBar({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onRenameTab,
  activeInChatIds = [],
}: TabBarProps) {
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (editingTabId && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingTabId]);

  useEffect(() => {
    if (!contextMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      setContextMenu(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const handleClose = () => setContextMenu(null);

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleClose);
    window.addEventListener("scroll", handleClose, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleClose);
      window.removeEventListener("scroll", handleClose, true);
    };
  }, [contextMenu]);

  const commitRename = () => {
    if (editingTabId) {
      const cleaned = draftTitle.trim();
      if (cleaned) {
        onRenameTab(editingTabId, cleaned);
      }
      setEditingTabId(null);
    }
  };

  const contextTab = contextMenu ? tabs.find((t) => t.id === contextMenu.tabId) ?? null : null;

  return (
    <header
      className="flex h-[38px] shrink-0 items-center justify-between border-b border-neutral-200 dark:border-[#252525] bg-[#f6f6f6] dark:bg-[#121212] select-none"
      aria-label="Note tabs and view controls"
    >
      {/* Left: minimal note tabs */}
      <div
        className="matn-tabs-scroll flex h-full min-w-0 flex-1 items-center overflow-x-auto"
        role="tablist"
        aria-label="Open notes"
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isRenaming = editingTabId === tab.id;

          return (
            <div
              key={tab.id}
              className={`group relative flex h-full shrink-0 items-center transition-colors ${
                isActive
                  ? "bg-white text-neutral-950 dark:bg-[#1a1a1a] dark:text-[#f2f2f2]"
                  : "bg-transparent text-neutral-500 hover:bg-neutral-200/60 hover:text-neutral-900 dark:text-[#888888] dark:hover:bg-[#171717] dark:hover:text-[#d0d0d0]"
              }`}
            >
              {isRenaming ? (
                <input
                  ref={inputRef}
                  type="text"
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitRename();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setEditingTabId(null);
                    }
                  }}
                  aria-label="Rename note tab"
                  className="mx-2.5 w-36 rounded bg-neutral-100 px-1.5 py-0.5 text-[12px] text-neutral-950 outline-none ring-1 ring-neutral-400 dark:bg-[#262626] dark:text-[#f4f4f4] dark:ring-[#444444]"
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => onSelectTab(tab.id)}
                  onDoubleClick={() => {
                    setEditingTabId(tab.id);
                    setDraftTitle(tab.title);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const menuWidth = 148;
                    const menuHeight = 84;
                    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8);
                    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8);
                    setContextMenu({ tabId: tab.id, x: Math.max(8, x), y: Math.max(8, y) });
                  }}
                  className="flex h-full cursor-pointer items-center whitespace-nowrap px-3.5 text-[12px] font-medium tracking-[0.01em] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-neutral-400/60 dark:focus-visible:ring-white/30"
                >
                  <span className="max-w-[180px] truncate">{tab.title}</span>
                </button>
              )}

              {isActive && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-neutral-900 dark:bg-[#eaeaea]"
                />
              )}
            </div>
          );
        })}

        <button
          type="button"
          onClick={onNewTab}
          aria-label="New note"
          title="New note"
          className="flex h-full shrink-0 cursor-pointer items-center px-3 text-neutral-500 transition-colors hover:text-neutral-950 dark:text-[#7a7a7a] dark:hover:text-[#e8e8e8] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-neutral-400/60 dark:focus-visible:ring-white/30"
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </div>

      {contextMenu && contextTab && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Actions for ${contextTab.title}`}
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          className="fixed z-50 min-w-[144px] rounded-lg border border-neutral-200 bg-white p-1 shadow-xl dark:border-neutral-700 dark:bg-[#1a1a1a]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = contextTab;
              setContextMenu(null);
              setEditingTabId(target.id);
              setDraftTitle(target.title);
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] text-neutral-800 transition-colors hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800 dark:hover:text-white"
          >
            <Pencil className="h-3.5 w-3.5 shrink-0 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
            <span>Rename</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const targetId = contextTab.id;
              setContextMenu(null);
              onCloseTab(targetId);
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] text-neutral-800 transition-colors hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800 dark:hover:text-white"
          >
            <Trash2 className="h-3.5 w-3.5 shrink-0 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
            <span>Delete</span>
          </button>
        </div>
      )}
    </header>
  );
}
