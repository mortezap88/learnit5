import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, History, Loader2, MessageSquare, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import type { LearnerStore, StateItem, StateScope, StateTimePrecision } from '../../shared/types';
import {
  buildStateProvenanceMap,
  detectStateHygieneIssues,
} from '../../shared/stateHygiene';
import {
  formatExactTextbookTag,
  normalizeSingleTag,
  normalizeTagList,
  SCOPE_META,
  STATE_SCOPES,
} from '../../shared/tagging';
import { detectTextDirection } from '../../shared/learnerLogic';
import {
  formatStateTimeTag,
  formatTehranDateTime,
  getTehranTimeContext,
  TEHRAN_OFFSET,
} from '../../shared/time';
import { api } from '../api';
import { SessionsView } from './SessionsView';
import { compareByLastModifiedAsc, formatItemTimestamp } from '../utils/timestamps';

interface MyStateViewProps {
  store: LearnerStore;
  interpreting: boolean;
  startingPastReview?: boolean;
  onStartPastReview?: () => Promise<void>;
  onInterpretNow: () => Promise<void>;
  onAcceptProposal: (sessionId: number, proposalId: string) => Promise<void>;
  onUnacceptProposal?: (sessionId: number, proposalId: string) => Promise<void>;
  onOpenQuestions: () => void;
  onCreateState: (input: {
    text: string;
    tags: string[];
    scope: StateScope;
    time_precision?: StateTimePrecision | null;
    time_ref?: string | null;
  }) => Promise<void>;
  onUpdateState: (
    id: number,
    patch: {
      text: string;
      tags: string[];
      scope: StateScope;
      time_precision?: StateTimePrecision | null;
      time_ref?: string | null;
    },
  ) => Promise<void>;
  onDeleteState: (id: number) => Promise<void>;
  onOpenChatThread?: (threadId: string) => Promise<void>;
}

export const MyStateView: React.FC<MyStateViewProps> = ({
  store,
  interpreting,
  startingPastReview = false,
  onStartPastReview,
  onInterpretNow,
  onAcceptProposal,
  onUnacceptProposal,
  onOpenQuestions,
  onCreateState,
  onUpdateState,
  onDeleteState,
  onOpenChatThread,
}) => {
  const [activeTab, setActiveTab] = useState<'notes' | 'sessions'>('notes');
  const [search, setSearch] = useState('');
  const [selectedScope, setSelectedScope] = useState<StateScope | 'all'>('all');
  const [selectedTag, setSelectedTag] = useState<string>('all');

  // Decision 2 semantic search state (zero output tokens, ranked by meaning)
  const [semanticQuery, setSemanticQuery] = useState<string | null>(null);
  const [semanticScores, setSemanticScores] = useState<Map<number, number> | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchReqIdRef = useRef(0);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const shouldScrollBottomRef = useRef(true);

  // Simple create / edit form
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [tagsRaw, setTagsRaw] = useState('');
  const [scope, setScope] = useState<StateScope>('personal');
  const [timePrecision, setTimePrecision] = useState<StateTimePrecision>('timeless');
  const [timeRefInput, setTimeRefInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [showHygiene, setShowHygiene] = useState(false);

  const provenanceMap = useMemo(
    () => buildStateProvenanceMap(store.sessions, store.chat_threads ?? []),
    [store.sessions, store.chat_threads],
  );

  const hygieneReport = useMemo(
    () => detectStateHygieneIssues(store.state_items),
    [store.state_items],
  );

  const stateById = useMemo(() => {
    const map = new Map<number, StateItem>();
    for (const item of store.state_items) map.set(item.id, item);
    return map;
  }, [store.state_items]);

  const totalHygieneCount = hygieneReport.conflicts.length + hygieneReport.duplicates.length;

  const scopeCounts = useMemo(() => {
    const counts = new Map<StateScope, number>();
    for (const item of store.state_items) {
      counts.set(item.scope, (counts.get(item.scope) ?? 0) + 1);
    }
    return counts;
  }, [store.state_items]);

  const exactTextbookTitles = useMemo(() => {
    const set = new Set<string>();
    for (const tb of store.textbooks) {
      const cleaned = formatExactTextbookTag(tb.title);
      if (cleaned) set.add(cleaned);
    }
    for (const item of store.state_items) {
      const refTitle = formatExactTextbookTag(item.textbook_ref?.textbook_title);
      if (refTitle) set.add(refTitle);
    }
    return set;
  }, [store.textbooks, store.state_items]);

  const getCleanTags = (item: StateItem) =>
    normalizeTagList(item.tags ?? [], {
      forbidPersonalTag: item.scope !== 'personal',
      preserveExactTags: exactTextbookTitles,
    });

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of store.state_items) {
      if (selectedScope !== 'all' && item.scope !== selectedScope) continue;
      for (const tag of getCleanTags(item)) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [store.state_items, selectedScope, exactTextbookTitles]);

  const clearSemanticSearch = () => {
    searchReqIdRef.current += 1;
    setSearch('');
    setSemanticQuery(null);
    setSemanticScores(null);
    setSearchError(null);
    setSearching(false);
    shouldScrollBottomRef.current = true;
  };

  const handleSemanticSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const q = search.trim();
    if (!q) {
      clearSemanticSearch();
      return;
    }

    const reqId = ++searchReqIdRef.current;
    setSearching(true);
    setSearchError(null);
    try {
      const res = await api.searchStateSemantic(q);
      if (searchReqIdRef.current !== reqId) return;
      const scores = new Map<number, number>();
      for (const match of res.matches) {
        scores.set(match.id, match.score);
      }
      setSemanticQuery(q);
      setSemanticScores(scores);
    } catch (err: unknown) {
      if (searchReqIdRef.current !== reqId) return;
      setSemanticQuery(null);
      setSemanticScores(null);
      setSearchError(err instanceof Error ? err.message : 'Semantic search failed.');
    } finally {
      if (searchReqIdRef.current === reqId) {
        setSearching(false);
      }
    }
  };

  const filteredItems = useMemo(() => {
    const items = store.state_items.filter((item) => {
      if (selectedScope !== 'all' && item.scope !== selectedScope) return false;
      if (selectedTag !== 'all') {
        const exactSelected = formatExactTextbookTag(selectedTag);
        const normSelected =
          exactSelected && exactTextbookTitles.has(exactSelected)
            ? exactSelected
            : normalizeSingleTag(selectedTag) ?? selectedTag.toLowerCase();
        if (!getCleanTags(item).includes(normSelected)) return false;
      }
      if (semanticScores !== null && !semanticScores.has(item.id)) return false;
      return true;
    });
    if (semanticScores !== null) {
      return items.sort(
        (a, b) =>
          (semanticScores.get(b.id) ?? 0) - (semanticScores.get(a.id) ?? 0) ||
          compareByLastModifiedAsc(b, a),
      );
    }
    return items.sort(compareByLastModifiedAsc);
  }, [store.state_items, semanticScores, selectedScope, selectedTag, exactTextbookTitles]);

  useEffect(() => {
    if (activeTab !== 'notes') return;
    const el = listScrollRef.current;
    if (!el) return;
    if (semanticScores !== null) {
      el.scrollTop = 0;
      return;
    }
    if (shouldScrollBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      shouldScrollBottomRef.current = false;
    }
  }, [activeTab, filteredItems.length, semanticScores]);

  const startNew = () => {
    setEditingId(null);
    setText('');
    setTagsRaw('');
    setScope(selectedScope !== 'all' ? selectedScope : 'personal');
    setTimePrecision('timeless');
    setTimeRefInput('');
    setFormError(null);
    setShowForm(true);
  };

  const startEdit = (item: StateItem) => {
    setEditingId(item.id);
    setText(item.text);
    setTagsRaw(item.tags.join(', '));
    setScope(item.scope);
    if (item.time_precision === 'date' && item.time_ref) {
      setTimePrecision('date');
      setTimeRefInput(formatStateTimeTag(item));
    } else if (item.time_precision === 'datetime' && item.time_ref) {
      setTimePrecision('datetime');
      const formatted = formatTehranDateTime(item.time_ref);
      const match = formatted.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/);
      setTimeRefInput(match ? `${match[1]}T${match[2]}` : '');
    } else {
      setTimePrecision('timeless');
      setTimeRefInput('');
    }
    setFormError(null);
    setShowForm(true);
  };

  const handleTimePrecisionChange = (next: StateTimePrecision) => {
    setTimePrecision(next);
    if (next === 'timeless') {
      setTimeRefInput('');
      return;
    }
    const ctx = getTehranTimeContext(new Date());
    if (next === 'date') {
      setTimeRefInput((prev) =>
        /^\d{4}-\d{2}-\d{2}/.test(prev) ? prev.slice(0, 10) : ctx.dateKey,
      );
    } else {
      setTimeRefInput((prev) =>
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(prev)
          ? prev.slice(0, 16)
          : `${/^\d{4}-\d{2}-\d{2}$/.test(prev) ? prev : ctx.dateKey}T${ctx.isoTehran.slice(11, 16)}`,
      );
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!text.trim()) return;
    const tags = tagsRaw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    const temporalPayload: {
      time_precision: StateTimePrecision;
      time_ref: string | null;
    } =
      timePrecision === 'timeless'
        ? { time_precision: 'timeless', time_ref: null }
        : timePrecision === 'date'
          ? {
              time_precision: 'date',
              time_ref: timeRefInput.trim() ? timeRefInput.trim().slice(0, 10) : null,
            }
          : {
              time_precision: 'datetime',
              time_ref: timeRefInput.trim()
                ? `${timeRefInput.trim().slice(0, 16)}:00${TEHRAN_OFFSET}`
                : null,
            };

    setSubmitting(true);
    try {
      if (editingId !== null) {
        await onUpdateState(editingId, {
          text: text.trim(),
          tags,
          scope,
          ...temporalPayload,
        });
      } else {
        await onCreateState({
          text: text.trim(),
          tags,
          scope,
          ...temporalPayload,
        });
      }
      setShowForm(false);
      setEditingId(null);
      setText('');
      setTagsRaw('');
      setScope('personal');
      setTimePrecision('timeless');
      setTimeRefInput('');
      shouldScrollBottomRef.current = true;
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Failed to save note.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden px-4 md:px-6 pt-3">
      {/* Compact Header Row with Inline Tabs */}
      <div className="w-full max-w-4xl mx-auto shrink-0 border-b border-neutral-200 dark:border-neutral-800">
        <div className="flex items-center justify-between gap-2 pb-1">
          <div className="flex items-center gap-4 min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-100 whitespace-nowrap">
              My State
            </h1>
            <div role="tablist" aria-label="My State sections" className="flex items-center gap-4 text-xs font-medium">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'notes'}
                onClick={() => {
                  shouldScrollBottomRef.current = true;
                  setActiveTab('notes');
                }}
                className={`py-1.5 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  activeTab === 'notes'
                    ? 'border-black text-black dark:border-white dark:text-white'
                    : 'border-transparent text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200'
                }`}
              >
                Notes ({store.state_items.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'sessions'}
                onClick={() => setActiveTab('sessions')}
                className={`py-1.5 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  activeTab === 'sessions'
                    ? 'border-black text-black dark:border-white dark:text-white'
                    : 'border-transparent text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200'
                }`}
              >
                Sessions ({store.sessions.length})
              </button>
            </div>
          </div>
          {activeTab === 'notes' && (
            <div className="flex items-center gap-1.5 shrink-0">
              {onStartPastReview && (
                <button
                  type="button"
                  onClick={() => void onStartPastReview()}
                  disabled={startingPastReview}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-neutral-300 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {startingPastReview ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <History className="w-3.5 h-3.5" />
                  )}
                  <span>{startingPastReview ? 'Opening...' : 'Review Past Notes'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={startNew}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg bg-black text-white dark:bg-white dark:text-black hover:bg-neutral-800 dark:hover:bg-neutral-200 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {activeTab === 'sessions' ? (
        <div className="flex-1 min-h-0 overflow-y-auto pt-4 pb-8">
          <div className="w-full max-w-4xl mx-auto">
            <SessionsView
              store={store}
              interpreting={interpreting}
              onInterpretNow={onInterpretNow}
              onAcceptProposal={onAcceptProposal}
              onUnacceptProposal={onUnacceptProposal}
              onOpenQuestions={onOpenQuestions}
              onOpenChatThread={onOpenChatThread}
            />
          </div>
        </div>
      ) : (
        <>
        {/* Compact Pinned Search + Filters + Optional Form */}
        <div className="w-full max-w-4xl mx-auto shrink-0 pt-2.5 pb-2.5 space-y-2 border-b border-neutral-200 dark:border-neutral-800">
        {/* Minimal Create / Edit Form */}
        {showForm && (
          <form
            onSubmit={handleSubmit}
            className="p-4 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#171717] space-y-3 max-h-[55vh] overflow-y-auto"
          >
            <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
              {editingId !== null ? 'Edit Note' : 'New Note'}
            </h2>
            <div>
              <label htmlFor="state-text" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                Note
              </label>
              <textarea
                id="state-text"
                required
                rows={4}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Write a personal preference, strength, gap, or thought..."
                className="w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100 rtl-auto"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label htmlFor="state-tags" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                  Tags (optional, comma-separated — for manual lookup)
                </label>
                <input
                  id="state-tags"
                  value={tagsRaw}
                  onChange={(e) => setTagsRaw(e.target.value)}
                  placeholder="e.g. pmic, charging, mindset"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100 rtl-auto"
                />
              </div>
              <div>
                <label htmlFor="state-scope" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                  Scope
                </label>
                <select
                  id="state-scope"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as StateScope)}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100"
                >
                  {STATE_SCOPES.map((sc) => (
                    <option key={sc} value={sc}>
                      {SCOPE_META[sc].label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label htmlFor="state-time-precision" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                  Time anchor
                </label>
                <select
                  id="state-time-precision"
                  value={timePrecision}
                  onChange={(e) => handleTimePrecisionChange(e.target.value as StateTimePrecision)}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100"
                >
                  <option value="timeless">Timeless (always true)</option>
                  <option value="date">Day (Tehran date)</option>
                  <option value="datetime">Hour (Tehran date &amp; time)</option>
                </select>
              </div>
              {timePrecision !== 'timeless' && (
                <div className="sm:col-span-2">
                  <label htmlFor="state-time-ref" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                    {timePrecision === 'date' ? 'When true (Tehran date)' : 'When true (Tehran time)'}
                  </label>
                  <input
                    id="state-time-ref"
                    type={timePrecision === 'date' ? 'date' : 'datetime-local'}
                    value={timeRefInput}
                    onChange={(e) => setTimeRefInput(e.target.value)}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100"
                  />
                </div>
              )}
            </div>

            {formError && (
              <p role="alert" className="text-xs text-neutral-800 dark:text-neutral-200">
                {formError}
              </p>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowForm(false);
                  setEditingId(null);
                  setFormError(null);
                }}
                className="px-3.5 py-2 text-xs font-medium rounded-lg text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-black text-white dark:bg-white dark:text-black hover:bg-neutral-800 dark:hover:bg-neutral-200 disabled:opacity-50"
              >
                {submitting ? 'Saving...' : editingId !== null ? 'Save Changes' : 'Save Note'}
              </button>
            </div>
          </form>
        )}

        {/* Semantic Search (Decision 2) & Scope / Manual Tag Filters */}
        <div className="flex flex-wrap items-center gap-1.5">
          <form onSubmit={handleSemanticSearch} className="relative flex items-center flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none" />
            <input
              type="text"
              aria-label="Semantic search notes"
              value={search}
              onChange={(e) => {
                const val = e.target.value;
                setSearch(val);
                if (!val.trim()) {
                  searchReqIdRef.current += 1;
                  setSemanticQuery(null);
                  setSemanticScores(null);
                  setSearchError(null);
                  setSearching(false);
                  shouldScrollBottomRef.current = true;
                }
              }}
              placeholder="Search notes by meaning…"
              className="rtl-auto w-full pl-8 pr-16 py-1.5 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171717] text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-400 focus:outline-none focus:border-neutral-400 dark:focus:border-neutral-500"
            />
            <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
              {(search || semanticQuery) && !searching && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={clearSemanticSearch}
                  className="p-1 rounded text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
              <button
                type="submit"
                disabled={searching || !search.trim()}
                className="inline-flex items-center justify-center px-2.5 py-0.5 text-[11px] font-medium rounded-md bg-neutral-900 text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-neutral-200 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
              >
                {searching ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Find'}
              </button>
            </div>
          </form>

          <select
            aria-label="Filter by scope"
            value={selectedScope}
            onChange={(e) => {
              const nextScope = e.target.value as StateScope | 'all';
              setSelectedScope(nextScope);
              setSelectedTag('all');
            }}
            className="px-2.5 py-1.5 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171717] text-neutral-800 dark:text-neutral-200"
          >
            <option value="all">All scopes ({store.state_items.length})</option>
            {STATE_SCOPES.filter((sc) => (scopeCounts.get(sc) ?? 0) > 0).map((sc) => (
              <option key={sc} value={sc}>
                {SCOPE_META[sc].label} ({scopeCounts.get(sc) ?? 0})
              </option>
            ))}
          </select>
          {allTags.length > 0 && (
            <select
              aria-label="Filter by tag"
              value={selectedTag}
              title={selectedTag === 'all' ? 'All tags' : selectedTag}
              onChange={(e) => setSelectedTag(e.target.value)}
              className="px-2.5 py-1.5 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171717] text-neutral-800 dark:text-neutral-200 max-w-[220px]"
            >
              <option value="all">All tags ({allTags.length})</option>
              {allTags.map(([tag, count]) => (
                <option key={tag} value={tag}>
                  {tag} ({count})
                </option>
              ))}
            </select>
          )}
          {(selectedScope !== 'all' || selectedTag !== 'all' || semanticQuery) && (
            <button
              type="button"
              onClick={() => {
                setSelectedScope('all');
                setSelectedTag('all');
                clearSemanticSearch();
              }}
              className="text-xs text-neutral-500 dark:text-neutral-400 hover:text-black dark:hover:text-white underline cursor-pointer px-1"
            >
              Reset
            </button>
          )}
          <span className="text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums ml-auto whitespace-nowrap">
            {semanticQuery && !searchError
              ? `${filteredItems.length} related`
              : `${filteredItems.length}/${store.state_items.length}`}
          </span>
        </div>
        {searchError && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {searchError}
          </p>
        )}
        {totalHygieneCount > 0 && (
          <div
            data-testid="state-hygiene-banner"
            className="rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-[#141414] px-3 py-2 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-neutral-700 dark:text-neutral-300">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 text-neutral-500 dark:text-neutral-400" />
                <span>
                  {[
                    hygieneReport.conflicts.length > 0
                      ? `${hygieneReport.conflicts.length} potential conflict${hygieneReport.conflicts.length === 1 ? '' : 's'}`
                      : '',
                    hygieneReport.duplicates.length > 0
                      ? `${hygieneReport.duplicates.length} duplicate${hygieneReport.duplicates.length === 1 ? '' : 's'}`
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}{' '}
                  detected
                </span>
              </div>
              <div className="flex items-center gap-2">
                {showHygiene && onStartPastReview && (
                  <button
                    type="button"
                    disabled={startingPastReview}
                    onClick={() => void onStartPastReview()}
                    className="text-xs text-neutral-600 dark:text-neutral-400 hover:text-black dark:hover:text-white hover:underline cursor-pointer disabled:opacity-50"
                  >
                    Review in chat
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowHygiene((v) => !v)}
                  className="px-2 py-0.5 rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-xs font-medium text-neutral-800 dark:text-neutral-200 hover:border-black dark:hover:border-white cursor-pointer"
                >
                  {showHygiene ? 'Hide' : 'Review'}
                </button>
              </div>
            </div>

            {showHygiene && (
              <div
                data-testid="state-hygiene-list"
                className="space-y-2 max-h-72 overflow-y-auto pt-1 border-t border-neutral-200/80 dark:border-neutral-800"
              >
                {[...hygieneReport.conflicts, ...hygieneReport.duplicates].map((pair) => {
                  const left = stateById.get(pair.leftId);
                  const right = stateById.get(pair.rightId);
                  if (!left || !right) return null;
                  return (
                    <div
                      key={pair.id}
                      data-testid="state-hygiene-pair"
                      className="rounded-lg border border-neutral-200/90 dark:border-neutral-800 bg-white dark:bg-[#171717] p-2.5 space-y-2"
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                        <span className="text-neutral-800 dark:text-neutral-200">
                          {pair.kind === 'conflict' ? 'Conflict' : 'Duplicate'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{pair.reason}</span>
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        {[left, right].map((entry) => {
                          const prov = provenanceMap.get(entry.id);
                          return (
                            <div
                              key={entry.id}
                              className="rounded border border-neutral-200/80 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#121212] p-2 flex flex-col justify-between gap-2"
                            >
                              <div className="space-y-1">
                                <p className="text-xs text-neutral-900 dark:text-neutral-100 leading-relaxed rtl-auto">
                                  {entry.text}
                                </p>
                                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-neutral-500 dark:text-neutral-400">
                                  <span className="font-mono">#{entry.id}</span>
                                  <span aria-hidden="true">·</span>
                                  <span>{SCOPE_META[entry.scope].label}</span>
                                  <span aria-hidden="true">·</span>
                                  <span>{entry.stance}</span>
                                  {prov?.threadTitle && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="truncate max-w-[140px] rtl-auto">
                                        {prov.threadTitle}
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => startEdit(entry)}
                                  className="px-2 py-0.5 text-[11px] rounded border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:border-black dark:hover:border-white cursor-pointer"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void onDeleteState(entry.id)}
                                  className="px-2 py-0.5 text-[11px] rounded border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:border-black hover:bg-neutral-100 dark:hover:border-white dark:hover:bg-neutral-800 cursor-pointer"
                                >
                                  Delete
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
        </div>

        {/* Scrollable Notes List (oldest at top, newest / last modified at bottom — starts at bottom) */}
        <div ref={listScrollRef} className="flex-1 min-h-0 overflow-y-auto pb-8">
        <div className="w-full max-w-4xl mx-auto">
        {filteredItems.length === 0 ? (
          <div className="py-12 text-center space-y-2">
            <p className="text-sm font-medium text-neutral-800 dark:text-neutral-200">
              {store.state_items.length === 0
                ? 'No notes yet'
                : semanticQuery
                  ? 'No related notes found'
                  : 'No matching notes'}
            </p>
            {(selectedScope !== 'all' || selectedTag !== 'all' || semanticQuery) && (
              <button
                type="button"
                onClick={() => {
                  setSelectedScope('all');
                  setSelectedTag('all');
                  clearSemanticSearch();
                }}
                className="text-xs font-medium text-black dark:text-white hover:underline cursor-pointer"
              >
                Reset filters
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-neutral-200 dark:divide-neutral-800 border-b border-neutral-200 dark:border-neutral-800">
            {filteredItems.map((item) => {
              const matchScore = semanticScores?.get(item.id);
              return (
              <div key={item.id} className="py-3 flex items-start justify-between gap-3">
                <div className="space-y-1.5 min-w-0">
                  <p className="text-sm text-neutral-900 dark:text-neutral-100 leading-relaxed rtl-auto">
                    {item.text}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500 dark:text-neutral-400">
                    {typeof matchScore === 'number' && (
                      <>
                        <span className="font-mono text-[11px] text-neutral-700 dark:text-neutral-300">
                          {Math.round(matchScore * 100)}% match
                        </span>
                        <span aria-hidden="true">·</span>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedScope((prev) => (prev === item.scope ? 'all' : item.scope))
                      }
                      className={`font-medium hover:text-neutral-900 dark:hover:text-neutral-100 hover:underline ${
                        selectedScope === item.scope ? 'text-black dark:text-white' : ''
                      }`}
                    >
                      {SCOPE_META[item.scope].label}
                    </button>
                    {(() => {
                      const anchorTag = formatStateTimeTag(item);
                      if (!anchorTag) return null;
                      return (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            title="Timely anchor (Asia/Tehran)"
                            className="font-mono tabular-nums text-[11px] text-neutral-700 dark:text-neutral-300"
                          >
                            {anchorTag}
                          </span>
                        </>
                      );
                    })()}
                    {(() => {
                      const tsLabel = formatItemTimestamp(item.updated_at);
                      if (!tsLabel) return null;
                      return (
                        <>
                          <span aria-hidden="true">·</span>
                          <time
                            dateTime={item.updated_at}
                            title={`Last modified: ${new Date(item.updated_at).toLocaleString()}`}
                            className="tabular-nums text-[11px] text-neutral-400 dark:text-neutral-500"
                          >
                            {tsLabel}
                          </time>
                        </>
                      );
                    })()}
                    {(() => {
                      const prov = provenanceMap.get(item.id);
                      if (!prov) return null;
                      const canJump = Boolean(prov.threadExists && prov.threadId && onOpenChatThread);
                      const label = prov.threadTitle
                        ? `Session #${prov.createdSessionId} · ${prov.threadTitle}`
                        : `Session #${prov.createdSessionId}`;
                      return (
                        <>
                          <span aria-hidden="true">·</span>
                          {canJump ? (
                            <button
                              type="button"
                              data-testid="state-provenance-link"
                              title={`Open source chat: ${prov.threadTitle ?? ''}${prov.lastSessionId !== prov.createdSessionId ? ` (updated in session #${prov.lastSessionId})` : ''}`}
                              onClick={() => void onOpenChatThread!(prov.threadId!)}
                              className="inline-flex items-center gap-1 text-[11px] text-neutral-500 dark:text-neutral-400 hover:text-black dark:hover:text-white hover:underline cursor-pointer max-w-[220px]"
                            >
                              <MessageSquare className="w-3 h-3 shrink-0 opacity-70" />
                              <span className="truncate rtl-auto">{label}</span>
                            </button>
                          ) : (
                            <span
                              data-testid="state-provenance-label"
                              title={`From interpretation session #${prov.createdSessionId}${prov.threadTitle ? ` (${prov.threadTitle})` : ''}${prov.lastSessionId !== prov.createdSessionId ? ` · updated in #${prov.lastSessionId}` : ''}`}
                              className="inline-flex items-center gap-1 text-[11px] text-neutral-400 dark:text-neutral-500 max-w-[220px]"
                            >
                              <MessageSquare className="w-3 h-3 shrink-0 opacity-60" />
                              <span className="truncate rtl-auto">{label}</span>
                            </span>
                          )}
                        </>
                      );
                    })()}
                    {hygieneReport.flaggedIds.has(item.id) && (
                      <>
                        <span aria-hidden="true">·</span>
                        <button
                          type="button"
                          onClick={() => setShowHygiene(true)}
                          className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300 underline decoration-neutral-400/70 underline-offset-2 hover:text-black dark:hover:text-white cursor-pointer"
                        >
                          {hygieneReport.conflicts.some(
                            (p) => p.leftId === item.id || p.rightId === item.id,
                          )
                            ? 'Conflict'
                            : 'Duplicate'}
                        </button>
                      </>
                    )}
                    {getCleanTags(item).map((tag) => {
                      const isTitleTag = exactTextbookTitles.has(tag);
                      return (
                        <span key={tag} className="group/tag inline-flex items-baseline gap-1 min-w-0 max-w-full">
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-0.5 min-w-0 max-w-full">
                            <button
                              type="button"
                              title={tag}
                              onClick={() => setSelectedTag((prev) => (prev === tag ? 'all' : tag))}
                              className={`inline-flex items-baseline gap-0.5 min-w-0 max-w-full text-left hover:text-neutral-900 dark:hover:text-neutral-100 hover:underline cursor-pointer ${
                                isTitleTag ? 'whitespace-normal break-words' : 'whitespace-nowrap'
                              } ${selectedTag === tag ? 'font-medium text-black dark:text-white' : ''}`}
                            >
                              <span dir="ltr" className="shrink-0">#</span>
                              <span dir={detectTextDirection(tag)} className="min-w-0">{tag}</span>
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove tag ${tag} from note ${item.id}`}
                              title={`Remove tag ${tag}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                const nextTags = getCleanTags(item).filter((t) => t !== tag);
                                void onUpdateState(item.id, {
                                  text: item.text,
                                  scope: item.scope,
                                  tags: nextTags,
                                }).catch((err: unknown) => {
                                  setSearchError(
                                    err instanceof Error ? err.message : 'Failed to remove tag.'
                                  );
                                });
                              }}
                              className="inline-flex h-3.5 w-3.5 shrink-0 cursor-pointer items-center justify-center rounded text-neutral-400 opacity-0 transition-opacity hover:text-neutral-900 focus:opacity-100 group-hover/tag:opacity-100 dark:hover:text-white"
                            >
                              <X className="h-2.5 w-2.5" strokeWidth={2.25} />
                            </button>
                          </span>
                        </span>
                      );
                    })}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => startEdit(item)}
                    aria-label={`Edit note ${item.id}`}
                    className="p-1.5 rounded-md text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteState(item.id)}
                    aria-label={`Delete note ${item.id}`}
                    className="p-1.5 rounded-md text-neutral-500 hover:text-black dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              );
            })}
          </div>
        )}
        </div>
        </div>
        </>
        )}
    </div>
  );
};
