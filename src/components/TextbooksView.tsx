import React, { useRef, useState } from 'react';
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import type { LearnerStore, Textbook } from '../../shared/types';
import { countWords, extractTextbookSections } from '../../shared/tagging';
import { SttMicButton } from './SttMicButton';
import { useLiveTranscription } from '../hooks/useLiveTranscription';
import { mergeTranscript } from '../utils/stt';

interface TextbooksViewProps {
  store: LearnerStore;
  extracting: boolean;
  onCreate: (input: {
    title: string;
    content: string;
    activate: boolean;
  }) => Promise<void>;
  onUpdate: (id: string, patch: Partial<Textbook>) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onExtractQuestions: (id: string) => Promise<void>;
}

export const TextbooksView: React.FC<TextbooksViewProps> = ({
  store,
  extracting,
  onCreate,
  onUpdate,
  onDelete,
  onExtractQuestions,
}) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const titleRef = useRef(title);
  titleRef.current = title;
  const contentRef = useRef(content);
  contentRef.current = content;
  const titleBaseRef = useRef('');
  const contentBaseRef = useRef('');

  const titleStt = useLiveTranscription({
    onSessionStart: () => {
      titleBaseRef.current = titleRef.current;
    },
    onTranscriptUpdate: (committed, interim) => {
      setTitle(mergeTranscript(titleBaseRef.current, committed, interim, ' '));
    },
  });

  const contentStt = useLiveTranscription({
    onSessionStart: () => {
      contentBaseRef.current = contentRef.current;
    },
    onTranscriptUpdate: (committed, interim) => {
      setContent(mergeTranscript(contentBaseRef.current, committed, interim, ' '));
    },
  });

  const toggleTitleStt = () => {
    if (contentStt.isActive) contentStt.stop();
    titleStt.toggle();
  };

  const toggleContentStt = () => {
    if (titleStt.isActive) titleStt.stop();
    contentStt.toggle();
  };

  const startNew = () => {
    setEditingId(null);
    setTitle('');
    setContent('');
    setShowForm(true);
  };

  const startEdit = (tb: Textbook) => {
    setEditingId(tb.id);
    setTitle(tb.title);
    setContent(tb.content);
    setShowForm(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (titleStt.isActive) titleStt.stop();
    if (contentStt.isActive) contentStt.stop();
    if (!title.trim()) return;
    setSubmitting(true);
    try {
      if (editingId) {
        await onUpdate(editingId, {
          title: title.trim(),
          content: content.trim(),
        });
      } else {
        await onCreate({
          title: title.trim(),
          content: content.trim(),
          activate: true,
        });
      }
      setShowForm(false);
      setEditingId(null);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto px-5 md:px-10 pt-16 pb-8 lg:py-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-neutral-200 dark:border-neutral-800">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-100">
              Textbooks
            </h1>
            <p className="text-sm text-neutral-600 dark:text-neutral-400">
              Active source material passes verbatim to Gemini Helium without Decision 2 filtering and is never tagged personal.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={startNew}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-black text-white dark:bg-white dark:text-black hover:bg-neutral-800 dark:hover:bg-neutral-200 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Textbook</span>
            </button>
          </div>
        </div>

        {showForm && (
          <form
            onSubmit={handleSubmit}
            className="p-6 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#171717] space-y-4"
          >
            <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
              {editingId ? 'Edit Textbook' : 'New Textbook'}
            </h2>
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="tb-title" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  Title
                </label>
                <SttMicButton
                  status={titleStt.status}
                  onClick={toggleTitleStt}
                  disabled={submitting}
                  label="title dictation"
                />
              </div>
              <input
                id="tb-title"
                required
                value={title}
                onChange={(e) => {
                  if (titleStt.isActive) titleBaseRef.current = e.target.value;
                  setTitle(e.target.value);
                }}
                placeholder="e.g. iPhone 16 Pro — Charging & USB-C Path"
                className="w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100 rtl-auto"
              />
              {titleStt.error && (
                <p role="alert" className="mt-1 text-[11px] text-neutral-400">
                  {titleStt.error}
                </p>
              )}
            </div>
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="tb-content" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  Verbatim Content (Markdown headings supported)
                </label>
                <SttMicButton
                  status={contentStt.status}
                  onClick={toggleContentStt}
                  disabled={submitting}
                  label="content dictation"
                />
              </div>
              <textarea
                id="tb-content"
                rows={10}
                value={content}
                onChange={(e) => {
                  if (contentStt.isActive) contentBaseRef.current = e.target.value;
                  setContent(e.target.value);
                }}
                placeholder="# Overview&#10;Paste full schematics notes, chapter text, or documentation..."
                className="w-full px-3 py-2.5 text-sm font-mono rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100 rtl-auto"
              />
              {contentStt.error && (
                <p role="alert" className="mt-1 text-[11px] text-neutral-400">
                  {contentStt.error}
                </p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (titleStt.isActive) titleStt.stop();
                  if (contentStt.isActive) contentStt.stop();
                  setShowForm(false);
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
                {submitting ? 'Saving...' : editingId ? 'Save Changes' : 'Create Textbook'}
              </button>
            </div>
          </form>
        )}

        {store.textbooks.length === 0 ? (
          <div className="py-16 text-center space-y-3 border border-dashed border-neutral-300 dark:border-neutral-700 rounded-xl">
            <p className="text-sm font-medium text-neutral-800 dark:text-neutral-200">No textbooks yet</p>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              Add a reference source or continue chatting in open LLM-only mode.
            </p>
            <button
              type="button"
              onClick={startNew}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-black text-white dark:bg-white dark:text-black"
            >
              Add First Textbook
            </button>
          </div>
        ) : (
          <div className="divide-y divide-neutral-200 dark:divide-neutral-800 border-t border-b border-neutral-200 dark:border-neutral-800">
            {store.textbooks.map((tb) => {
              const secs = extractTextbookSections(tb.content);

              return (
                <div key={tb.id} className="py-5 flex flex-col md:flex-row md:items-start justify-between gap-4">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400">
                      <span className="font-mono tabular-nums">{countWords(tb.content)} words</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{secs.length} sections</span>
                    </div>

                    <h3 className="text-base font-semibold text-neutral-900 dark:text-neutral-100">
                      {tb.title}
                    </h3>
                    <p className="font-mono text-xs text-neutral-500 dark:text-neutral-400">
                      {tb.subject_path}
                    </p>
                    {tb.domain_tags.length > 0 && (
                      <p className="text-xs text-neutral-500 dark:text-neutral-400">
                        {tb.domain_tags.join(' · ')}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    <button
                      type="button"
                      disabled={extracting}
                      onClick={() => onExtractQuestions(tb.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
                    >
                      {extracting && <Loader2 className="w-3 h-3 animate-spin" />}
                      <span>Extract Questions</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => startEdit(tb)}
                      aria-label={`Edit ${tb.title}`}
                      className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onDelete(tb.id)}
                      aria-label={`Delete ${tb.title}`}
                      className="p-1.5 rounded-lg text-neutral-500 hover:text-black dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-neutral-800"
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
  );
};
