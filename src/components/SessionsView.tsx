import React from 'react';
import { Loader2 } from 'lucide-react';
import type { LearnerStore } from '../../shared/types';
import { formatTokenCount, getUninterpretedMessages } from '../../shared/learnerLogic';

interface SessionsViewProps {
  store: LearnerStore;
  interpreting: boolean;
  onInterpretNow: () => Promise<void>;
  onAcceptProposal?: (sessionId: number, proposalId: string) => Promise<void>;
  onUnacceptProposal?: (sessionId: number, proposalId: string) => Promise<void>;
  onOpenQuestions?: () => void;
  onOpenChatThread?: (threadId: string) => Promise<void>;
}

export const SessionsView: React.FC<SessionsViewProps> = ({
  store,
  interpreting,
  onInterpretNow,
  onOpenChatThread,
}) => {
  const activeThread = store.active_thread_id
    ? (store.chat_threads ?? []).find((t) => t.id === store.active_thread_id) ?? null
    : null;
  const pendingCount = activeThread
    ? getUninterpretedMessages(activeThread).length
    : store.active_chat.length;

  return (
    <div className="space-y-6">
      {/* Pending Queue */}
      <div className="p-6 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#171717] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <p className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 tabular-nums">
            {pendingCount} uninterpreted message{pendingCount === 1 ? '' : 's'} in current chat
          </p>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            Once a summary is saved, those past messages are removed and replaced by the compacted note. Idle chats auto-interpret after 30 minutes independently.
          </p>
        </div>
        <button
          type="button"
          disabled={pendingCount === 0 || interpreting}
          onClick={() => onInterpretNow()}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-black text-white dark:bg-white dark:text-black hover:bg-neutral-800 dark:hover:bg-neutral-200 disabled:opacity-40 whitespace-nowrap"
        >
          {interpreting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          <span>{interpreting ? 'Interpreting...' : 'Interpret Now'}</span>
        </button>
      </div>

      {/* History */}
      <div className="space-y-4">
        <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
          Session Audit Log ({store.sessions.length})
        </h2>

        {store.sessions.length === 0 ? (
          <p className="text-sm text-neutral-500 dark:text-neutral-400">No completed sessions yet.</p>
        ) : (
          <div className="divide-y divide-neutral-200 dark:divide-neutral-800 border-t border-b border-neutral-200 dark:border-neutral-800">
            {store.sessions.map((s) => (
              <div key={s.session_id} className="py-5 space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400 font-mono">
                  <span className="font-medium text-neutral-900 dark:text-neutral-100">
                    Session #{s.session_id}
                  </span>
                  {s.auto && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Auto (30m idle)</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{new Date(s.timestamp).toLocaleString()}</span>
                  {s.thread_title && (
                    <>
                      <span aria-hidden="true">·</span>
                      {s.thread_id &&
                      onOpenChatThread &&
                      (store.chat_threads ?? []).some((t) => t.id === s.thread_id) ? (
                        <button
                          type="button"
                          onClick={() => void onOpenChatThread(s.thread_id!)}
                          className="font-sans rtl-auto hover:text-neutral-900 dark:hover:text-neutral-100 hover:underline cursor-pointer"
                        >
                          {s.thread_title}
                        </button>
                      ) : (
                        <span className="font-sans rtl-auto">{s.thread_title}</span>
                      )}
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{s.textbook_title ?? 'Open Chat'}</span>
                  {typeof s.cumulative_original_tokens === 'number' &&
                    s.cumulative_original_tokens > 0 &&
                    typeof s.compacted_tokens === 'number' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span
                          className="tabular-nums"
                          title="Cumulative estimated raw tokens → compacted summary tokens"
                        >
                          ~{formatTokenCount(s.cumulative_original_tokens)} → ~{formatTokenCount(s.compacted_tokens)} tok
                        </span>
                      </>
                    )}
                </div>

                {s.added.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-neutral-800 dark:text-neutral-200">
                      Added to My State ({s.added.length})
                    </p>
                    <ul className="space-y-1 text-xs text-neutral-700 dark:text-neutral-300">
                      {s.added.map((a) => (
                        <li key={a.id}>
                          <span className="font-mono text-neutral-400">#{a.id} [{a.scope}/{a.stance}]</span>{' '}
                          {a.text}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {s.changed.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                      Updated ({s.changed.length})
                    </p>
                    <ul className="space-y-1 text-xs text-neutral-700 dark:text-neutral-300">
                      {s.changed.map((c) => (
                        <li key={c.id}>
                          <span className="font-mono text-neutral-400">#{c.id} [{c.scope}/{c.stance}]</span>{' '}
                          {c.new_text}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {s.removed.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                      Removed ({s.removed.length})
                    </p>
                    <ul className="space-y-1 text-xs text-neutral-500 dark:text-neutral-400">
                      {s.removed.map((r) => (
                        <li key={r.id} className="line-through">
                          <span className="font-mono text-neutral-400 no-underline inline-block mr-1">#{r.id}</span>
                          {r.text}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {s.rejected.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                      Rejected by Zero-Contamination Guard ({s.rejected.length})
                    </p>
                    <ul className="space-y-1 text-xs text-neutral-600 dark:text-neutral-400">
                      {s.rejected.map((r, i) => (
                        <li key={i}>
                          &ldquo;{r.text}&rdquo; — {r.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
