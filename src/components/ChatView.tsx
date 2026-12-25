import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Redo2,
  Undo2,
  X,
} from 'lucide-react';
import type {
  ChatImageAttachment,
  ChatNotebookEditRecord,
  LearnerStore,
  Textbook,
} from '../../shared/types';
import { extractTextbookSections } from '../../shared/tagging';
import {
  buildChatRenderEntries,
  estimateTokens,
  extractInlineSources,
  formatCompactedSummaryMarkdown,
  formatTokenCount,
  mergeWebSources,
  stripStreamingMetaBlocks,
} from '../../shared/learnerLogic';
import { MarkdownText } from './MarkdownText';
import { BidiText } from './BidiText';
import { MessageTraceBox } from './MessageTraceBox';
import { SttMicButton } from './SttMicButton';
import { useLiveTranscription } from '../hooks/useLiveTranscription';
import { mergeTranscript } from '../utils/stt';

interface ChatViewProps {
  store: LearnerStore;
  sending: boolean;
  extractingQuestions: boolean;
  onSendMessage: (text: string, images?: ChatImageAttachment[]) => Promise<void>;
  onExtractQuestionsFromTextbook: (tbId: string) => Promise<void>;
  onAcceptProposedQuestion: (messageId: string, proposalId: string) => Promise<void>;
  onUnacceptProposedQuestion?: (messageId: string, proposalId: string) => Promise<void>;
  onUndoNotebookEdit?: (messageId: string, editId: string) => Promise<void>;
  onRedoNotebookEdit?: (messageId: string, editId: string) => Promise<void>;
  onOpenTextbooks: () => void;
  hideSourceToggle?: boolean;
}

export const ChatView: React.FC<ChatViewProps> = ({
  store,
  sending,
  extractingQuestions,
  onSendMessage,
  onExtractQuestionsFromTextbook,
  onAcceptProposedQuestion,
  onUnacceptProposedQuestion,
  onUndoNotebookEdit,
  onRedoNotebookEdit,
  onOpenTextbooks,
  hideSourceToggle = false,
}) => {
  const [draft, setDraft] = useState('');
  const [pastedImages, setPastedImages] = useState<ChatImageAttachment[]>([]);
  const [showReader, setShowReader] = useState(false);
  const [compactedSummaryOpen, setCompactedSummaryOpen] = useState(true);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const [approvingIds, setApprovingIds] = useState<Record<string, boolean>>({});
  const [togglingEditIds, setTogglingEditIds] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sttBaseDraftRef = useRef('');
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const stt = useLiveTranscription({
    onSessionStart: () => {
      sttBaseDraftRef.current = draftRef.current;
    },
    onTranscriptUpdate: (committed, interim) => {
      setDraft(mergeTranscript(sttBaseDraftRef.current, committed, interim, ' '));
    },
  });

  const activeTextbookIds = Array.isArray(store.active_textbook_ids)
    ? store.active_textbook_ids
    : store.active_textbook_id
      ? [store.active_textbook_id]
      : [];
  const activeTextbooks: Textbook[] = store.textbooks.filter(
    (t) => !t.archived && activeTextbookIds.includes(t.id),
  );

  const activeThread =
    store.active_thread_id && Array.isArray(store.chat_threads)
      ? store.chat_threads.find((t) => t.id === store.active_thread_id) ?? null
      : null;
  const compactedSummary = activeThread?.compacted_summary ?? null;
  const formattedCompactedSummary = compactedSummary
    ? formatCompactedSummaryMarkdown(compactedSummary.text)
    : '';
  const compactedSinceIso = activeThread?.created_at || compactedSummary?.updated_at || null;
  const compactedSinceLabel = (() => {
    if (!compactedSinceIso) return null;
    const date = new Date(compactedSinceIso);
    if (Number.isNaN(date.getTime())) return null;
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    });
  })();
  const compactedOriginalTokens =
    typeof compactedSummary?.original_tokens === 'number' &&
    Number.isFinite(compactedSummary.original_tokens) &&
    compactedSummary.original_tokens > 0
      ? compactedSummary.original_tokens
      : null;
  const compactedOriginalTokensPartial = Boolean(compactedSummary?.original_tokens_partial);
  const compactedSummaryTokens = compactedSummary
    ? typeof compactedSummary.compacted_tokens === 'number' &&
      Number.isFinite(compactedSummary.compacted_tokens) &&
      compactedSummary.compacted_tokens >= 0
      ? compactedSummary.compacted_tokens
      : estimateTokens(formattedCompactedSummary)
    : 0;
  const compactedReductionPct =
    compactedOriginalTokens !== null &&
    !compactedOriginalTokensPartial &&
    compactedOriginalTokens > compactedSummaryTokens
      ? Math.round((1 - compactedSummaryTokens / compactedOriginalTokens) * 100)
      : null;
  const compactedHeaderTooltip = (() => {
    const parts: string[] = [];
    if (compactedSinceIso) {
      const d = new Date(compactedSinceIso);
      if (!Number.isNaN(d.getTime())) {
        parts.push(`Since ${d.toLocaleString()}`);
      }
    }
    if (compactedOriginalTokens !== null && !compactedOriginalTokensPartial) {
      parts.push(
        compactedReductionPct !== null && compactedReductionPct > 0
          ? `Original uncompacted estimate → current summary (${compactedReductionPct}% smaller)`
          : 'Original uncompacted estimate → current summary',
      );
    } else if (compactedOriginalTokens !== null && compactedOriginalTokensPartial) {
      parts.push(
        `Tracked raw tokens from new sessions (~${formatTokenCount(compactedOriginalTokens)}+) → current summary (older compacted messages were deleted before tracking began)`,
      );
    } else if (compactedSummary) {
      parts.push(
        'Original raw tokens (?) were deleted before tracking began → right side is current summary size. New sessions will record original → summary totals.',
      );
    }
    return parts.join(' · ');
  })();
  const renderEntries = buildChatRenderEntries(
    store.active_chat,
    activeThread?.interpretation_markers,
    store.settings.hide_user_messages,
  );

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [renderEntries.length, compactedSummary?.updated_at, sending]);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const MAX_HEIGHT = 200;
    const MIN_HEIGHT = 44;
    // Measure natural height cleanly without a scrollbar forcing extra line wraps
    el.style.overflowY = 'hidden';
    el.style.height = 'auto';
    const nextHeight = Math.max(MIN_HEIGHT, Math.min(el.scrollHeight, MAX_HEIGHT));
    el.style.height = `${nextHeight}px`;
    const isOverflowing = el.scrollHeight > MAX_HEIGHT;
    el.style.overflowY = isOverflowing ? 'auto' : 'hidden';
    if (!isOverflowing) {
      el.scrollTop = 0;
    } else if (stt.isActive) {
      el.scrollTop = el.scrollHeight;
    }
  }, [stt.isActive]);

  useLayoutEffect(() => {
    resizeTextarea();
  }, [draft, resizeTextarea]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    let rafId: number | null = null;
    const schedule = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        resizeTextarea();
      });
    };
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            const nextWidth = entries[0]?.contentRect.width ?? el.clientWidth;
            if (Math.abs(nextWidth - lastWidth) > 0.5) {
              lastWidth = nextWidth;
              schedule();
            }
          })
        : null;
    ro?.observe(el);
    void document.fonts?.ready?.then(schedule);
    return () => {
      ro?.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [resizeTextarea]);

  const submit = async () => {
    if (stt.isActive) {
      stt.stop();
    }
    const trimmed = draft.trim();
    if ((!trimmed && pastedImages.length === 0) || sending) return;
    const imagesToSend = pastedImages.length > 0 ? pastedImages : undefined;
    setDraft('');
    setPastedImages([]);
    await onSendMessage(trimmed, imagesToSend);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItems = items.filter((item) => item.type.startsWith('image/'));
    if (imageItems.length === 0) return;
    e.preventDefault();
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = result.indexOf(',');
        if (commaIdx < 0) return;
        const base64 = result.slice(commaIdx + 1);
        setPastedImages((prev) =>
          prev.length >= 4 ? prev : [...prev, { mime_type: file.type || 'image/png', data: base64 }],
        );
      };
      reader.readAsDataURL(file);
    }
  };

  const toggleTrace = (id: string) => {
    setExpandedTraces((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleToggleProposal = async (messageId: string, proposalId: string, saved: boolean) => {
    if (approvingIds[proposalId]) return;
    if (saved && !onUnacceptProposedQuestion) return;
    setApprovingIds((prev) => ({ ...prev, [proposalId]: true }));
    try {
      if (saved && onUnacceptProposedQuestion) {
        await onUnacceptProposedQuestion(messageId, proposalId);
      } else {
        await onAcceptProposedQuestion(messageId, proposalId);
      }
    } finally {
      setApprovingIds((prev) => ({ ...prev, [proposalId]: false }));
    }
  };

  const handleToggleNotebookEdit = async (
    messageId: string,
    edit: ChatNotebookEditRecord,
  ) => {
    if (togglingEditIds[edit.id] || edit.failed_reason) return;
    if (edit.reverted && !onRedoNotebookEdit) return;
    if (!edit.reverted && !onUndoNotebookEdit) return;
    setTogglingEditIds((prev) => ({ ...prev, [edit.id]: true }));
    try {
      if (edit.reverted && onRedoNotebookEdit) {
        await onRedoNotebookEdit(messageId, edit.id);
      } else if (!edit.reverted && onUndoNotebookEdit) {
        await onUndoNotebookEdit(messageId, edit.id);
      }
    } finally {
      setTogglingEditIds((prev) => ({ ...prev, [edit.id]: false }));
    }
  };

  const getNotebookEditLabel = (edit: ChatNotebookEditRecord): string => {
    if (edit.failed_reason) return 'Not applied';
    if (edit.reverted) return 'Undone';
    if (edit.op === 'replace') return 'Replaced';
    if (edit.op === 'delete') return 'Removed';
    return 'Added';
  };

  return (
    <div className="flex h-full min-h-0">
      {/* Main Chat Column */}
      <div className="relative flex flex-col flex-1 min-w-0 h-full">
        {activeTextbooks.length > 0 && !hideSourceToggle && (
          <button
            type="button"
            onClick={() => setShowReader((v) => !v)}
            aria-label={showReader ? 'Hide textbook pane' : 'Show textbook pane'}
            className="hidden xl:flex items-center gap-1.5 absolute top-3 right-4 z-10 px-2.5 py-1 text-xs font-medium rounded-md border border-neutral-200 dark:border-neutral-700 bg-white/80 dark:bg-[#121212]/80 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 whitespace-nowrap"
          >
            {showReader ? <PanelRightClose className="w-3.5 h-3.5" /> : <PanelRightOpen className="w-3.5 h-3.5" />}
            <span>{showReader ? 'Hide Source' : activeTextbooks.length > 1 ? `Source (${activeTextbooks.length})` : 'Source'}</span>
          </button>
        )}

        {/* Messages */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-5 md:px-8 pt-14 pb-6 lg:py-6">
          <div
            className={`max-w-3xl mx-auto ${
              renderEntries.length === 0 && !compactedSummary && !sending
                ? 'h-full flex items-center justify-center'
                : store.settings.hide_user_messages
                  ? 'space-y-2'
                  : 'space-y-5'
            }`}
          >
            {compactedSummary && (
              <section
                data-testid="compacted-summary-card"
                aria-label={`Compacted conversation summary from session ${compactedSummary.session_id}`}
                className="space-y-3"
              >
                <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-[#171717] overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setCompactedSummaryOpen((v) => !v)}
                    aria-expanded={compactedSummaryOpen}
                    aria-label={compactedSummaryOpen ? 'Collapse prior chat summary' : 'Expand prior chat summary'}
                    className="w-full flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-neutral-100/70 dark:hover:bg-neutral-800/40 transition-colors cursor-pointer"
                  >
                    <span className="flex items-center gap-2 min-w-0 text-xs font-medium text-neutral-700 dark:text-neutral-300">
                      {compactedSummaryOpen ? (
                        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                      )}
                      <span className="truncate">Prior conversation summary</span>
                    </span>
                    <span
                      title={compactedHeaderTooltip || undefined}
                      className="shrink-0 font-mono text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums whitespace-nowrap"
                    >
                      {compactedSinceLabel ? `Since ${compactedSinceLabel} · ` : ''}
                      {compactedSummary.compacted_message_count} msgs ·{' '}
                      {compactedOriginalTokens !== null
                        ? `~${formatTokenCount(compactedOriginalTokens)}${compactedOriginalTokensPartial ? '+' : ''} → ~${formatTokenCount(compactedSummaryTokens)} tok${compactedReductionPct !== null && compactedReductionPct > 0 ? ` (-${compactedReductionPct}%)` : ''}`
                        : `? → ~${formatTokenCount(compactedSummaryTokens)} tok`}
                    </span>
                  </button>
                  {compactedSummaryOpen && (
                    <div className="px-4 pb-3.5 pt-2 border-t border-neutral-200/70 dark:border-neutral-800/80">
                      <MarkdownText
                        content={formattedCompactedSummary}
                        className="prose-scale text-neutral-700 dark:text-neutral-300 rtl-auto"
                      />
                    </div>
                  )}
                </div>

                <div
                  data-testid="interpretation-divider"
                  role="separator"
                  aria-label={`Interpretation session ${compactedSummary.session_id} — compacted`}
                  className={`flex items-center gap-3 select-none ${
                    store.settings.hide_user_messages ? 'py-0.5' : 'py-1.5'
                  }`}
                >
                  <div className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
                  <span className="shrink-0 text-[11px] text-neutral-500 dark:text-neutral-400 tracking-tight whitespace-nowrap">
                    Interpretation session #{compactedSummary.session_id} · compacted
                  </span>
                  <div className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
                </div>
              </section>
            )}

            {renderEntries.length === 0 && !compactedSummary && !sending ? (
              <p className="text-lg md:text-xl font-medium tracking-tight text-neutral-400 dark:text-neutral-500 text-center">
                What would you like to work on?
              </p>
            ) : (
              renderEntries.map((entry, idx) => {
                if (entry.kind === 'marker') {
                  const m = entry.marker;
                  return (
                    <div
                      key={m.id}
                      data-testid="interpretation-divider"
                      role="separator"
                      aria-label={`Interpretation session ${m.session_id} — messages above have been interpreted`}
                      className={`flex items-center gap-3 select-none ${
                        store.settings.hide_user_messages ? 'py-1.5' : 'py-3'
                      }`}
                    >
                      <div className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
                      <span className="shrink-0 text-[11px] text-neutral-500 dark:text-neutral-400 tracking-tight whitespace-nowrap">
                        Interpretation session #{m.session_id} · above interpreted
                      </span>
                      <div className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
                    </div>
                  );
                }

                const msg = entry.msg;
                const isUser = msg.role === 'user';
                const traceOpen = Boolean(expandedTraces[msg.id]);
                const meta = msg.metadata;
                const followedByMarker = renderEntries[idx + 1]?.kind === 'marker';

                return (
                  <article
                    key={msg.id}
                    className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                  >
                    {isUser ? (
                      <div className="max-w-[85%] space-y-2 px-4 py-3 rounded-xl bg-black text-white dark:bg-white dark:text-black text-sm leading-relaxed rtl-auto whitespace-pre-wrap">
                        {msg.images && msg.images.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {msg.images.map((img, i) => (
                              <img
                                key={i}
                                src={`data:${img.mime_type};base64,${img.data}`}
                                alt={`Attachment ${i + 1}`}
                                className="max-h-40 rounded-lg object-cover border border-black/15 dark:border-white/20"
                              />
                            ))}
                          </div>
                        )}
                        {msg.text && <span>{msg.text}</span>}
                      </div>
                    ) : (
                      <div
                        className={`w-full space-y-2 ${
                          store.settings.hide_user_messages && !followedByMarker
                            ? 'pb-2 border-b border-neutral-400 dark:border-neutral-500'
                            : ''
                        }`}
                      >
                        {(() => {
                          const proposedQuestions = msg.proposed_questions ?? [];
                          const isLiveStreamMsg = !meta;
                          const strippedText =
                            isLiveStreamMsg || proposedQuestions.length > 0
                              ? stripStreamingMetaBlocks(msg.text)
                              : stripStreamingMetaBlocks(msg.text);
                          const extractedSources = extractInlineSources(strippedText);
                          const displayText = extractedSources.cleanText;
                          const mergedSources = mergeWebSources(
                            meta?.web_search_sources,
                            extractedSources.sources,
                          );
                          const canToggleTrace = Boolean(meta || mergedSources.length > 0);
                          const handleMessageClick = (e: React.MouseEvent<HTMLDivElement>) => {
                            if (!canToggleTrace) return;
                            const target = e.target as HTMLElement | null;
                            if (target?.closest('a, button')) return;
                            const selection = window.getSelection();
                            if (selection && selection.toString().trim().length > 0) return;
                            toggleTrace(msg.id);
                          };
                          const handleMessageKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
                            if (!canToggleTrace) return;
                            if (e.target !== e.currentTarget) return;
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              toggleTrace(msg.id);
                            }
                          };
                          return (
                            <>
                              {displayText && (
                                <div
                                  data-testid="assistant-message-text"
                                  data-has-trace={canToggleTrace ? 'true' : 'false'}
                                  tabIndex={canToggleTrace ? 0 : undefined}
                                  aria-expanded={canToggleTrace ? traceOpen : undefined}
                                  title={canToggleTrace ? (traceOpen ? 'Click to hide thoughts' : 'Click to view thoughts') : undefined}
                                  onClick={handleMessageClick}
                                  onKeyDown={handleMessageKeyDown}
                                  className={
                                    canToggleTrace
                                      ? 'cursor-pointer rounded-lg px-2 py-1 -mx-2 transition-colors hover:bg-neutral-100/60 dark:hover:bg-neutral-800/35 focus:outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/50 dark:focus-visible:ring-white/30'
                                      : undefined
                                  }
                                >
                                  <MarkdownText
                                    content={displayText}
                                    className="prose-scale"
                                  />
                                </div>
                              )}

                              {canToggleTrace && (
                                <MessageTraceBox
                                  meta={meta}
                                  sources={mergedSources}
                                  open={traceOpen}
                                  onToggle={() => toggleTrace(msg.id)}
                                />
                              )}

                              {proposedQuestions.length > 0 && (
                                <div
                                  aria-label="Extracted questions awaiting approval"
                                  className={`${strippedText ? 'mt-2' : ''} space-y-2`}
                                >
                                  {proposedQuestions.map((q) => {
                              const saved = typeof q.added_question_id === 'number';
                              const busy = Boolean(approvingIds[q.id]);
                              return (
                                <div
                                  key={q.id}
                                  className="flex items-start justify-between gap-3 rounded-lg border border-neutral-200/90 dark:border-neutral-800 bg-white/80 dark:bg-[#121212] px-3.5 py-2.5"
                                >
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <BidiText
                                      text={q.prompt}
                                      className="text-sm font-medium text-neutral-900 dark:text-neutral-100 leading-snug"
                                    />
                                    <BidiText
                                      text={q.answer}
                                      className="text-xs text-neutral-600 dark:text-neutral-400 leading-relaxed"
                                    />
                                  </div>
                                  <button
                                    type="button"
                                    disabled={busy || (saved && !onUnacceptProposedQuestion)}
                                    aria-label={
                                      saved
                                        ? `Added to Question List as Q#${q.added_question_id}. Click to remove`
                                        : `Approve and add question: ${q.prompt}`
                                    }
                                    aria-pressed={saved}
                                    title={
                                      saved
                                        ? `Added (Q#${q.added_question_id}) — click to remove`
                                        : 'Add to Question List'
                                    }
                                    onClick={() => void handleToggleProposal(msg.id, q.id, saved)}
                                    className={`shrink-0 mt-0.5 inline-flex items-center justify-center h-8 w-8 rounded-lg border transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default ${
                                      saved
                                        ? 'border-black bg-black text-white dark:border-white dark:bg-white dark:text-black hover:bg-neutral-800 hover:border-neutral-800 dark:hover:bg-neutral-200 dark:hover:border-neutral-200'
                                        : 'border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-500 dark:text-neutral-400 hover:border-black hover:bg-neutral-100 hover:text-black dark:hover:border-white dark:hover:bg-neutral-800 dark:hover:text-white'
                                    }`}
                                  >
                                    {busy ? (
                                      <Loader2 className="w-4 h-4 animate-spin" />
                                    ) : (
                                      <Check className={`w-4 h-4 ${saved ? 'stroke-[2.5]' : ''}`} />
                                    )}
                                  </button>
                                </div>
                              );
                                  })}
                                </div>
                              )}

                              {(meta?.notebook_edits?.length ?? 0) > 0 && (
                                <div
                                  aria-label="Notebook changes"
                                  data-testid="chat-notebook-edits"
                                  className={`${displayText || proposedQuestions.length > 0 ? 'mt-2' : ''} space-y-2`}
                                >
                                  {meta!.notebook_edits!.map((edit) => {
                                    const failed = Boolean(edit.failed_reason);
                                    const reverted = Boolean(edit.reverted);
                                    const busy = Boolean(togglingEditIds[edit.id]);
                                    const canToggle =
                                      !failed && (reverted ? Boolean(onRedoNotebookEdit) : Boolean(onUndoNotebookEdit));
                                    return (
                                      <div
                                        key={edit.id}
                                        data-testid="chat-notebook-edit-card"
                                        data-reverted={reverted ? 'true' : 'false'}
                                        data-failed={failed ? 'true' : 'false'}
                                        className="flex items-start justify-between gap-3 rounded-lg border border-neutral-200/90 dark:border-neutral-800 bg-white/80 dark:bg-[#121212] px-3.5 py-2.5"
                                      >
                                        <div className="min-w-0 flex-1 space-y-1">
                                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                                            {failed ? (
                                              <AlertCircle className="w-3.5 h-3.5 shrink-0 text-neutral-500 dark:text-neutral-400" />
                                            ) : (
                                              <BookOpen className="w-3.5 h-3.5 shrink-0 text-neutral-500 dark:text-neutral-400" />
                                            )}
                                            <span
                                              className={
                                                failed || reverted
                                                  ? 'text-neutral-500 dark:text-neutral-400'
                                                  : 'text-neutral-800 dark:text-neutral-200'
                                              }
                                            >
                                              {getNotebookEditLabel(edit)}
                                            </span>
                                            {edit.textbook_title && (
                                              <>
                                                <span aria-hidden="true">·</span>
                                                <BidiText
                                                  text={edit.textbook_title}
                                                  className="truncate max-w-[220px]"
                                                />
                                              </>
                                            )}
                                          </div>
                                          <BidiText
                                            text={edit.summary}
                                            className={`text-sm leading-snug ${
                                              reverted || failed
                                                ? 'text-neutral-500 dark:text-neutral-400'
                                                : 'text-neutral-900 dark:text-neutral-100'
                                            } ${reverted ? 'line-through' : ''}`}
                                          />
                                          {edit.failed_reason && (
                                            <p className="text-xs text-neutral-500 dark:text-neutral-400 leading-relaxed">
                                              {edit.failed_reason}
                                            </p>
                                          )}
                                        </div>

                                        {!failed && (
                                          <button
                                            type="button"
                                            disabled={busy || !canToggle}
                                            aria-label={
                                              reverted
                                                ? `Redo notebook edit: ${edit.summary}`
                                                : `Undo notebook edit: ${edit.summary}`
                                            }
                                            onClick={() => void handleToggleNotebookEdit(msg.id, edit)}
                                            className="shrink-0 mt-0.5 inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:border-black hover:bg-neutral-100 hover:text-black dark:hover:border-white dark:hover:bg-neutral-800 dark:hover:text-white transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default whitespace-nowrap"
                                          >
                                            {busy ? (
                                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                            ) : reverted ? (
                                              <Redo2 className="w-3.5 h-3.5" />
                                            ) : (
                                              <Undo2 className="w-3.5 h-3.5" />
                                            )}
                                            <span>{reverted ? 'Redo' : 'Undo'}</span>
                                          </button>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    )}
                  </article>
                );
              })
            )}

            {sending && (
              <div className="py-2" role="status" aria-live="polite">
                <span className="quiet-breath">Working</span>
              </div>
            )}
          </div>
        </div>

        {/* Minimal single-box Composer (Enter to send, paste images directly) */}
        <div className="px-5 md:px-8 pb-5 pt-2 shrink-0">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="max-w-3xl mx-auto"
          >
            <div className="rounded-xl border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171717] focus-within:ring-2 focus-within:ring-neutral-400/40 dark:focus-within:ring-white/25 transition-shadow">
              {pastedImages.length > 0 && (
                <div className="flex flex-wrap gap-2 px-3 pt-3">
                  {pastedImages.map((img, idx) => (
                    <div key={idx} className="relative group">
                      <img
                        src={`data:${img.mime_type};base64,${img.data}`}
                        alt={`Pasted image ${idx + 1}`}
                        className="h-14 w-14 rounded-lg object-cover border border-neutral-200 dark:border-neutral-700"
                      />
                      <button
                        type="button"
                        aria-label={`Remove image ${idx + 1}`}
                        onClick={() => setPastedImages((prev) => prev.filter((_, i) => i !== idx))}
                        className="absolute -top-1.5 -right-1.5 h-5 w-5 rounded-full bg-neutral-900 text-white dark:bg-neutral-200 dark:text-neutral-900 flex items-center justify-center shadow"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex items-end gap-1.5">
                <textarea
                  ref={textareaRef}
                  aria-label="Message input"
                  rows={1}
                  value={draft}
                  onChange={(e) => {
                    if (stt.isActive) sttBaseDraftRef.current = e.target.value;
                    setDraft(e.target.value);
                  }}
                  onPaste={handlePaste}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void submit();
                    }
                  }}
                  placeholder="Ask anything..."
                  className="chat-scroll block box-border flex-1 min-w-0 resize-none pl-4 pr-1 py-2.5 text-sm leading-6 min-h-[44px] max-h-[200px] overflow-y-hidden bg-transparent text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-400 focus:outline-none rtl-auto"
                />
                <div className="flex h-[44px] shrink-0 items-center justify-center pr-2">
                  <SttMicButton
                    status={stt.status}
                    onClick={stt.toggle}
                    disabled={sending}
                    label="message dictation"
                  />
                </div>
              </div>
            </div>
            {stt.error && (
              <p role="alert" className="mt-1.5 px-1 text-[11px] text-neutral-400">
                {stt.error}
              </p>
            )}
          </form>
        </div>
      </div>

      {/* Right Verbatim Active Textbooks Pane */}
      {showReader && (
        <aside className="hidden xl:flex flex-col w-96 shrink-0 border-l border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#121212] h-full">
          <div className="flex items-center justify-between h-11 px-4 border-b border-neutral-200 dark:border-neutral-800 shrink-0">
            <div className="flex items-center gap-2 text-xs font-medium text-neutral-900 dark:text-neutral-100">
              <BookOpen className="w-3.5 h-3.5 text-neutral-500" />
              <span>Active Textbook</span>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6">
            {activeTextbooks.length > 0 ? (
              activeTextbooks.map((tb, idx) => {
                const sections = extractTextbookSections(tb.content);
                return (
                  <div
                    key={tb.id}
                    className={`space-y-4 ${idx > 0 ? 'pt-6 border-t-2 border-neutral-200 dark:border-neutral-800' : ''}`}
                  >
                    <div className="space-y-1.5 pb-3 border-b border-neutral-200 dark:border-neutral-800">
                      <div className="flex items-start justify-between gap-2">
                        <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 leading-snug">
                          {tb.title}
                        </h2>
                        <button
                          type="button"
                          disabled={extractingQuestions}
                          onClick={() => onExtractQuestionsFromTextbook(tb.id)}
                          className="text-xs font-medium text-neutral-900 dark:text-neutral-100 hover:underline disabled:opacity-50 whitespace-nowrap shrink-0"
                        >
                          {extractingQuestions ? 'Extracting...' : 'Extract'}
                        </button>
                      </div>
                      <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 break-all">
                        {tb.subject_path}
                      </p>
                      {tb.domain_tags.length > 0 && (
                        <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                          {tb.domain_tags.join(' · ')}
                        </p>
                      )}
                    </div>

                    {sections.length > 1 && (
                      <div className="pb-3 border-b border-neutral-200 dark:border-neutral-800 space-y-1">
                        <p className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">Sections</p>
                        <ul className="space-y-1">
                          {sections.map((s) => (
                            <li key={s.id} className="text-xs text-neutral-700 dark:text-neutral-300 truncate">
                              {s.heading}{' '}
                              <span className="font-mono text-[11px] text-neutral-400 tabular-nums">({s.word_count}w)</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <MarkdownText content={tb.content} className="text-xs leading-relaxed" />
                  </div>
                );
              })
            ) : (
              <div className="py-12 space-y-3 text-center">
                <p className="text-sm font-medium text-neutral-800 dark:text-neutral-200">
                  No active textbook
                </p>
                <p className="text-xs text-neutral-500 dark:text-neutral-400 leading-relaxed">
                  Select a textbook in the sidebar or right pane to include it verbatim.
                </p>
                <button
                  type="button"
                  onClick={onOpenTextbooks}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  Open Textbooks
                </button>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
};
