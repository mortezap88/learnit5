import React from 'react';
import { ExternalLink, X } from 'lucide-react';
import type {
  ChatMessageMetadata,
  DecisionChoiceTrace,
  TraceStage,
  WebSearchSource,
} from '../../shared/types';
import { mergeWebSources, sanitizeSourceUrl } from '../../shared/learnerLogic';
import { MarkdownText } from './MarkdownText';

interface MessageTraceBoxProps {
  meta?: ChatMessageMetadata;
  sources?: WebSearchSource[];
  open: boolean;
  onToggle: () => void;
}

function getSourceHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url;
  }
}

function formatProbabilities(trace: DecisionChoiceTrace<string | number>): string {
  const entries = Object.entries(trace.probabilities ?? {});
  if (entries.length === 0) return '';
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}:${Math.round(v * 100)}%`)
    .join(' · ');
}

function buildFallbackStages(meta: ChatMessageMetadata): TraceStage[] {
  const imgCount = meta.image_count ?? 0;
  return [
    {
      name: 'Input Check',
      status: 'completed',
      detail: imgCount > 0 ? `Text + ${imgCount} attached image${imgCount === 1 ? '' : 's'}` : 'Text message (no images attached)',
    },
    {
      name: 'Decision 2 Routing',
      status: 'completed',
      latency_ms: meta.decision_latency_ms,
      detail: `mode=${meta.mode}, cap=${meta.retrieval_capacity}, thinking=${meta.thinking_level}, stance=${meta.decision_plan.response_stance.value}, style=${meta.decision_plan.response_style.value}, rigor=${meta.decision_plan.advisory_rigor.value}`,
    },
    {
      name: 'My State Retrieval',
      status: meta.retrieved_state.length > 0 ? 'completed' : 'empty',
      detail: `${meta.retrieved_state.length} matched${meta.full_profile_triggered ? ' (full profile triggered)' : ''}`,
    },
    {
      name: 'Active Textbook Questions',
      status: (meta.retrieved_questions?.length ?? 0) > 0 ? 'completed' : 'empty',
      detail: `${meta.retrieved_questions?.length ?? 0} carried verbatim (Decision 2 bypassed)`,
    },
    ...(meta.has_compacted_summary
      ? [
          {
            name: 'Prior Chat Summary',
            status: 'completed' as const,
            detail: `Fed verbatim: ${meta.compacted_summary_words ?? 0} words (this chat's compacted past)`,
          },
        ]
      : []),
    {
      name: 'Active Textbook Feed',
      status: meta.active_textbook_words > 0 ? 'completed' : 'skipped',
      detail:
        meta.active_textbook_words > 0
          ? `Fed verbatim: ${meta.active_textbook_words} words${meta.active_textbook_title ? ` (${meta.active_textbook_title})` : ''}`
          : 'No textbook selected for this chat',
    },
    {
      name: 'Web Search',
      status: meta.used_web_search ? 'completed' : 'skipped',
      detail: meta.used_web_search
        ? `Used${meta.web_search_queries?.length ? ` (${meta.web_search_queries.join(', ')})` : ''}`
        : 'Not used',
    },
    {
      name: 'Model Generation',
      status: 'completed',
      latency_ms: meta.generation_latency_ms,
      detail: `${meta.model_used} · thinking=${meta.thinking_level}`,
    },
  ];
}

export const MessageTraceBox: React.FC<MessageTraceBoxProps> = ({
  meta,
  sources,
  open,
  onToggle,
}) => {
  const mergedSources = mergeWebSources(meta?.web_search_sources, sources);

  if (!open) return null;

  const sourcesSection = mergedSources.length > 0 ? (
    <div
      data-testid="message-trace-sources"
      className="space-y-1.5"
    >
      <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
        Sources ({mergedSources.length})
      </p>
      <ul className="space-y-1.5">
        {mergedSources.map((src) => {
          const safeHref = sanitizeSourceUrl(src.url);
          if (!safeHref) return null;
          const host = getSourceHost(safeHref);
          return (
            <li
              key={safeHref}
              className="rounded-md border border-neutral-200/70 dark:border-neutral-800 bg-white/70 dark:bg-neutral-950/50 px-2.5 py-2"
            >
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="group flex items-start justify-between gap-2 text-[11px] text-neutral-800 dark:text-neutral-200 hover:text-black dark:hover:text-white"
              >
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block font-medium leading-snug group-hover:underline break-words">
                    {src.title}
                  </span>
                  <span className="block font-mono text-[10px] text-neutral-500 dark:text-neutral-400 truncate">
                    {host}
                  </span>
                </span>
                <ExternalLink className="w-3 h-3 mt-0.5 shrink-0 text-neutral-400 group-hover:text-neutral-900 dark:group-hover:text-neutral-100" />
              </a>
              {src.snippet && (
                <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400 leading-relaxed line-clamp-2">
                  {src.snippet}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  ) : null;

  if (!meta) {
    return (
      <div
        data-testid="message-trace-panel"
        className="rounded-lg border border-neutral-200/80 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-neutral-200/80 dark:border-neutral-800">
          <span className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300">Thoughts</span>
          <button
            type="button"
            onClick={onToggle}
            aria-label="Hide thoughts"
            className="inline-flex items-center justify-center rounded-md p-1 text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-neutral-200/60 dark:hover:bg-neutral-800 transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
        <div className="px-3.5 py-3 text-xs">
          {sourcesSection ?? (
            <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
              No sources attached to this message.
            </p>
          )}
        </div>
      </div>
    );
  }

  const plan = meta.decision_plan;
  const stages = meta.stages && meta.stages.length > 0 ? meta.stages : buildFallbackStages(meta);
  const usage = meta.token_usage;
  const thoughtTokens = usage?.thought_tokens;
  const hasImages = Boolean(meta.has_images || (meta.image_count ?? 0) > 0);
  const usedWeb = Boolean(meta.used_web_search);

  const decisionRows: Array<{ label: string; trace: DecisionChoiceTrace<string | number> }> = [
    { label: 'retrieval_mode', trace: plan.retrieval_mode },
    { label: 'retrieval_capacity', trace: plan.retrieval_capacity },
    { label: 'thinking_level', trace: plan.thinking_level },
    { label: 'response_style', trace: plan.response_style },
    { label: 'response_stance', trace: plan.response_stance },
    { label: 'advisory_rigor', trace: plan.advisory_rigor },
  ];

  return (
    <div
      data-testid="message-trace-panel"
      className="rounded-lg border border-neutral-200/80 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-neutral-200/80 dark:border-neutral-800">
        <span className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300">Thoughts</span>
        <button
          type="button"
          onClick={onToggle}
          aria-label="Hide thoughts"
          className="inline-flex items-center justify-center rounded-md p-1 text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-neutral-200/60 dark:hover:bg-neutral-800 transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="px-3.5 py-3 space-y-4 text-xs">
          {/* Web Sources */}
          {sourcesSection && (
            <div className="pb-3 border-b border-neutral-200/70 dark:border-neutral-800">
              {sourcesSection}
            </div>
          )}

          {/* Core Execution Summary */}
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-[11px]">
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Model</dt>
              <dd className="font-medium text-neutral-800 dark:text-neutral-200">{meta.model_used}</dd>
            </div>
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Thinking level</dt>
              <dd className="font-mono text-neutral-800 dark:text-neutral-200">{meta.thinking_level}</dd>
            </div>
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Thinking tokens</dt>
              <dd className="font-mono tabular-nums text-neutral-800 dark:text-neutral-200">
                {typeof thoughtTokens === 'number' ? thoughtTokens : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Total tokens</dt>
              <dd className="font-mono tabular-nums text-neutral-800 dark:text-neutral-200">
                {typeof usage?.total_tokens === 'number'
                  ? `${usage.total_tokens} (in:${usage.input_tokens ?? '—'} out:${usage.output_tokens ?? '—'})`
                  : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Web search</dt>
              <dd className="text-neutral-800 dark:text-neutral-200">
                {usedWeb ? 'Used' : 'Not used'}
              </dd>
            </div>
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Image input</dt>
              <dd className="text-neutral-800 dark:text-neutral-200">
                {hasImages ? `Yes (${meta.image_count ?? 1} attached)` : 'No'}
              </dd>
            </div>
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Decision 2 latency</dt>
              <dd className="font-mono tabular-nums text-neutral-800 dark:text-neutral-200">
                {meta.decision_latency_ms}ms
              </dd>
            </div>
            <div>
              <dt className="text-neutral-400 dark:text-neutral-500">Generation latency</dt>
              <dd className="font-mono tabular-nums text-neutral-800 dark:text-neutral-200">
                {typeof meta.generation_latency_ms === 'number' ? `${meta.generation_latency_ms}ms` : '—'}
              </dd>
            </div>
          </dl>

          {/* Pipeline Stages */}
          <div className="space-y-1.5 pt-2 border-t border-neutral-200/70 dark:border-neutral-800">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
              Pipeline Stages
            </p>
            <ol className="space-y-1">
              {stages.map((st, idx) => (
                <li
                  key={`${st.name}-${idx}`}
                  className="flex items-start justify-between gap-3 text-[11px]"
                >
                  <span className="min-w-0 flex-1">
                    <span className="font-mono text-neutral-400 mr-1.5">{idx + 1}.</span>
                    <span className="font-medium text-neutral-800 dark:text-neutral-200">{st.name}</span>
                    <span className="text-neutral-400 mx-1.5">—</span>
                    <span className="text-neutral-600 dark:text-neutral-400">{st.detail}</span>
                  </span>
                  <span className="font-mono text-[10px] text-neutral-400 dark:text-neutral-500 shrink-0 whitespace-nowrap tabular-nums">
                    {st.status}
                    {typeof st.latency_ms === 'number' ? ` · ${st.latency_ms}ms` : ''}
                  </span>
                </li>
              ))}
            </ol>
          </div>

          {/* Decision Model Choices */}
          <div className="space-y-1.5 pt-2 border-t border-neutral-200/70 dark:border-neutral-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
                Decision Model Decisions (gemini-decision-2)
              </p>
              <span className="font-mono text-[10px] text-neutral-400 dark:text-neutral-500">
                bridge: {plan.textbook_bridge_score.toFixed(2)} · profile: {plan.full_profile_score.toFixed(2)}
                {plan.full_profile_triggered ? ' (triggered)' : ''} · web: {(plan.web_search_score ?? 0).toFixed(2)}
                {plan.web_search_triggered
                  ? ` (${(plan.web_search_language ?? 'en').toUpperCase()})`
                  : ''}
              </span>
            </div>
            <div className="divide-y divide-neutral-200/60 dark:divide-neutral-800/80">
              {decisionRows.map(({ label, trace }) => {
                const probs = formatProbabilities(trace);
                return (
                  <div
                    key={label}
                    className="py-1 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[11px] font-mono"
                  >
                    <span className="text-neutral-500 dark:text-neutral-400">
                      {label}:{' '}
                      <span className="font-semibold text-neutral-900 dark:text-neutral-100">
                        {String(trace.value)}
                      </span>{' '}
                      <span className="text-neutral-400">
                        ({Math.round((trace.confidence ?? 0) * 100)}%)
                      </span>
                    </span>
                    {probs && (
                      <span className="text-[10px] text-neutral-400 dark:text-neutral-500 truncate">
                        {probs}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Thinking Process */}
          <div className="space-y-1 pt-2 border-t border-neutral-200/70 dark:border-neutral-800">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
              Thinking Process
            </p>
            {meta.thinking_summary?.trim() ? (
              <MarkdownText
                content={meta.thinking_summary}
                className="text-xs leading-relaxed text-neutral-700 dark:text-neutral-300"
              />
            ) : (
              <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                No thought summary text was returned for this turn.
              </p>
            )}
          </div>

          {/* Retrieved My State */}
          <div className="space-y-1.5 pt-2 border-t border-neutral-200/70 dark:border-neutral-800">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
              My State Entries Used ({meta.retrieved_state.length})
            </p>
            {meta.retrieved_state.length > 0 ? (
              <div className="divide-y divide-neutral-200/60 dark:divide-neutral-800/80">
                {meta.retrieved_state.map((hit) => (
                  <div key={hit.id} className="py-1.5 first:pt-0 last:pb-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-neutral-500 dark:text-neutral-400">
                      <span className="text-neutral-900 dark:text-neutral-200 font-medium">#{hit.id}</span>
                      <span>
                        {hit.scope} / {hit.stance}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        d2:{hit.decision_score.toFixed(2)} path:{hit.path_proximity.toFixed(2)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{hit.bridge_reason}</span>
                    </div>
                    <p className="text-[11px] text-neutral-700 dark:text-neutral-300 leading-relaxed rtl-auto">
                      {hit.text}
                    </p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                No My State items cleared the Decision 2 relevance gate for this turn.
              </p>
            )}
          </div>

          {/* Matched Question List */}
          {meta.retrieved_questions && meta.retrieved_questions.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-neutral-200/70 dark:border-neutral-800">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
                Active Textbook Questions Carried ({meta.retrieved_questions.length})
              </p>
              <div className="divide-y divide-neutral-200/60 dark:divide-neutral-800/80">
                {meta.retrieved_questions.map((qh) => (
                  <div key={qh.id} className="py-1.5 first:pt-0 last:pb-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-neutral-500 dark:text-neutral-400">
                      <span className="text-neutral-900 dark:text-neutral-200 font-medium">Q#{qh.id}</span>
                      <span>
                        {qh.due ? 'due' : `reps:${qh.repetitions}`} / lapses:{qh.lapses}
                      </span>
                      <span aria-hidden="true">·</span>
                      {qh.bridge_reason.startsWith('Active textbook') ? (
                        <span>always carried</span>
                      ) : (
                        <span className="tabular-nums">
                          d2:{qh.decision_score.toFixed(2)} path:{qh.path_proximity.toFixed(2)}
                        </span>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>{qh.bridge_reason}</span>
                    </div>
                    <p className="text-[11px] text-neutral-700 dark:text-neutral-300 leading-relaxed rtl-auto">
                      {qh.prompt}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Web Search Queries if used */}
          {usedWeb && meta.web_search_queries && meta.web_search_queries.length > 0 && (
            <div className="space-y-1 pt-2 border-t border-neutral-200/70 dark:border-neutral-800">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
                Web Search Queries
              </p>
              <p className="text-[11px] font-mono text-neutral-700 dark:text-neutral-300">
                {meta.web_search_queries.join(' · ')}
              </p>
            </div>
          )}
      </div>
    </div>
  );
};
