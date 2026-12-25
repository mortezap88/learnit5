import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Brain,
  CalendarCheck,
  History,
  Loader2,
  Pencil,
  Plus,
  Repeat,
  Settings,
  Trash2,
} from 'lucide-react';
import type { LearnerStore } from '../../shared/types';
import { summarizeQuestionQueue } from '../../shared/spacedRepetition';
import { getUninterpretedMessages } from '../../shared/learnerLogic';

export type NavSection = 'chat' | 'textbooks' | 'state' | 'plans' | 'questions' | 'settings';

interface SidebarProps {
  store: LearnerStore;
  activeSection: NavSection;
  interpreting: boolean;
  onSelectSection: (section: NavSection) => void;
  onCreateChat: () => void;
  onSelectChat: (id: string) => void;
  onRenameChat: (id: string, nextTitle: string) => void | Promise<void>;
  onDeleteChat: (id: string) => void;
  onInterpretSession: () => void;
  onCloseDrawer: () => void;
}

interface ChatContextMenuState {
  threadId: string;
  x: number;
  y: number;
}

export const Sidebar: React.FC<SidebarProps> = ({
  store,
  activeSection,
  interpreting,
  onSelectSection,
  onCreateChat,
  onSelectChat,
  onRenameChat,
  onDeleteChat,
  onInterpretSession,
  onCloseDrawer,
}) => {
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [contextMenu, setContextMenu] = useState<ChatContextMenuState | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (editingThreadId && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingThreadId]);

  useEffect(() => {
    if (!contextMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      setContextMenu(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    const handleClose = () => setContextMenu(null);

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleClose);
    window.addEventListener('scroll', handleClose, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleClose);
      window.removeEventListener('scroll', handleClose, true);
    };
  }, [contextMenu]);

  const qSummary = summarizeQuestionQueue(store.questions);
  const threads = Array.isArray(store.chat_threads)
    ? [...store.chat_threads].sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))
    : [];
  const activeThread = store.active_thread_id
    ? threads.find((t) => t.id === store.active_thread_id) ?? null
    : null;
  const pendingInterpretCount = activeThread
    ? getUninterpretedMessages(activeThread).length
    : store.active_chat.length;
  const contextThread = contextMenu
    ? threads.find((t) => t.id === contextMenu.threadId) ?? null
    : null;

  const commitRename = () => {
    if (!editingThreadId) return;
    const targetId = editingThreadId;
    const currentThread = threads.find((t) => t.id === targetId);
    const cleaned = draftTitle.trim();
    setEditingThreadId(null);
    if (cleaned && cleaned !== (currentThread?.title ?? '').trim()) {
      void onRenameChat(targetId, cleaned);
    }
  };

  const openPlansCount = (store.plans ?? []).filter((p) => p.status === 'open').length;

  const navItems: Array<{
    id: NavSection;
    label: string;
    icon: React.ReactNode;
    meta?: string;
  }> = [
    {
      id: 'state',
      label: 'My State',
      icon: <Brain className="w-4 h-4" />,
    },
    {
      id: 'plans',
      label: 'Plans',
      icon: <CalendarCheck className="w-4 h-4" />,
      meta: openPlansCount > 0 ? String(openPlansCount) : undefined,
    },
    {
      id: 'questions',
      label: 'Question List',
      icon: <Repeat className="w-4 h-4" />,
      meta: qSummary.due > 0 ? `${qSummary.due} due` : String(qSummary.total),
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: <Settings className="w-4 h-4" />,
    },
  ];

  const handleNav = (id: NavSection) => {
    onSelectSection(id);
    onCloseDrawer();
  };

  return (
    <div className="flex flex-col h-full w-full bg-transparent">
      {/* Primary Nav */}
      <nav aria-label="Workspace navigation" className="px-3 py-4 space-y-1 shrink-0">
        {navItems.map((item) => {
          const isActive = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNav(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                isActive
                  ? 'bg-neutral-900 text-white shadow-xs dark:bg-white dark:text-neutral-950 dark:shadow-none'
                  : 'text-neutral-700 dark:text-neutral-300 hover:bg-black/[0.055] dark:hover:bg-white/[0.07] hover:text-neutral-950 dark:hover:text-white'
              }`}
            >
              <span className="flex items-center gap-2.5 truncate">
                {item.icon}
                <span>{item.label}</span>
              </span>
              {item.meta && (
                <span
                  className={`font-mono text-xs tabular-nums ${
                    isActive ? 'text-neutral-300 dark:text-neutral-600' : 'text-neutral-500 dark:text-neutral-500'
                  }`}
                >
                  {item.meta}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Multi-Chat Threads */}
      <div className="flex-1 min-h-0 flex flex-col px-3 pb-3 pt-1">
        <div className="flex items-center gap-2.5 px-1 mb-2.5 shrink-0 select-none">
          <span className="h-px flex-1 bg-black/[0.1] dark:bg-white/[0.1]" />
          <span className="text-[11px] font-medium tracking-[0.02em] text-neutral-500 dark:text-neutral-400">
            Chats
          </span>
          <span className="h-px flex-1 bg-black/[0.1] dark:bg-white/[0.1]" />
        </div>

        <div className="flex-1 overflow-y-auto chat-scroll space-y-0.5 pr-0.5">
          {threads.length === 0 ? (
            <p className="px-2 py-1 text-xs text-neutral-500 dark:text-neutral-500">
              No chats yet
            </p>
          ) : (
            threads.map((thread) => {
              const isSelected = activeSection === 'chat' && store.active_thread_id === thread.id;
              const isRenaming = editingThreadId === thread.id;
              const isPastReview = thread.kind === 'past_review';
              const displayTitle = thread.title || 'New chat';
              return (
                <div
                  key={thread.id}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const menuWidth = 148;
                    const menuHeight = 84;
                    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8);
                    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8);
                    setContextMenu({
                      threadId: thread.id,
                      x: Math.max(8, x),
                      y: Math.max(8, y),
                    });
                  }}
                  className={`flex items-center rounded-md px-2 py-1.5 text-xs transition-colors ${
                    isSelected
                      ? 'bg-white/90 dark:bg-white/[0.1] text-neutral-950 dark:text-white font-medium shadow-xs dark:shadow-none'
                      : 'text-neutral-600 dark:text-neutral-400 hover:bg-black/[0.05] dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-neutral-100'
                  }`}
                >
                  {isRenaming ? (
                    <input
                      ref={inputRef}
                      type="text"
                      value={draftTitle}
                      maxLength={120}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      onBlur={commitRename}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingThreadId(null);
                        }
                      }}
                      aria-label="Rename chat session"
                      className="rtl-auto w-full rounded bg-neutral-100 px-1.5 py-0.5 text-xs font-normal text-neutral-950 outline-none ring-1 ring-neutral-400 dark:bg-[#262626] dark:text-[#f4f4f4] dark:ring-[#444444]"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        onSelectChat(thread.id);
                        onCloseDrawer();
                      }}
                      className="flex flex-1 min-w-0 items-center gap-1.5 text-left cursor-pointer"
                      title={displayTitle}
                    >
                      {isPastReview && (
                        <History className="w-3 h-3 shrink-0 opacity-65" />
                      )}
                      <span className="flex-1 min-w-0 truncate rtl-auto">{displayTitle}</span>
                    </button>
                  )}
                </div>
              );
            })
          )}

          <button
            type="button"
            onClick={() => {
              onCreateChat();
              onCloseDrawer();
            }}
            aria-label="New chat"
            className="mt-1 flex w-full items-center justify-center rounded-md py-1.5 text-neutral-500 transition-colors hover:bg-black/[0.05] hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-white/[0.06] dark:hover:text-white cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            onInterpretSession();
            onCloseDrawer();
          }}
          disabled={pendingInterpretCount === 0 || interpreting}
          className="mt-2.5 w-full flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-black/[0.12] dark:border-white/[0.14] bg-white/75 dark:bg-white/[0.04] text-neutral-800 dark:text-neutral-200 hover:bg-white dark:hover:bg-white/[0.09] disabled:opacity-40 shrink-0 whitespace-nowrap transition-colors cursor-pointer"
        >
          {interpreting && <Loader2 className="w-3 h-3 animate-spin" />}
          <span>{interpreting ? 'Interpreting...' : 'Interpret Session'}</span>
        </button>
      </div>

      {contextMenu &&
        contextThread &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={`Actions for ${contextThread.title || 'New chat'}`}
            style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            className="fixed z-50 min-w-[144px] rounded-lg border border-neutral-200 bg-white p-1 shadow-xl dark:border-neutral-700 dark:bg-[#1a1a1a]"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = contextThread;
                setContextMenu(null);
                setEditingThreadId(target.id);
                setDraftTitle(target.title || '');
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] text-neutral-800 transition-colors hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800 dark:hover:text-white"
            >
              <Pencil
                className="h-3.5 w-3.5 shrink-0 text-neutral-500 dark:text-neutral-400"
                strokeWidth={1.75}
              />
              <span>Rename</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetId = contextThread.id;
                setContextMenu(null);
                onDeleteChat(targetId);
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] text-neutral-800 transition-colors hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800 dark:hover:text-white"
            >
              <Trash2
                className="h-3.5 w-3.5 shrink-0 text-neutral-500 dark:text-neutral-400"
                strokeWidth={1.75}
              />
              <span>Delete</span>
            </button>
          </div>,
          document.body
        )}
    </div>
  );
};
