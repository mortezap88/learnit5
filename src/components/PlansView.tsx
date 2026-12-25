import React, { useEffect, useMemo, useState } from 'react';
import { Bell, Check, Pencil, Plus, Trash2 } from 'lucide-react';
import type { LearnerStore, PlanItem, PlanRecurrence, PlanStatus } from '../../shared/types';
import {
  DEFAULT_PLAN_REMINDER_MINUTES,
  formatRecurrenceLabel,
  formatReminderOffsetLabel,
  formatTehranDateTime,
  getTehranTimeContext,
  isPlanOverdue,
  TEHRAN_OFFSET,
} from '../../shared/time';
import { detectTextDirection } from '../../shared/learnerLogic';

type PlanFilterTab = 'open' | 'done' | 'all';
type RecurrenceFilter = 'all' | PlanRecurrence;

interface PlansViewProps {
  store: LearnerStore;
  onCreatePlan: (input: {
    text: string;
    due_at: string | null;
    due_label?: string;
    recurrence: PlanRecurrence;
    reminder_minutes_before: number | null;
    tags: string[];
  }) => Promise<void>;
  onUpdatePlan: (
    id: number,
    patch: {
      text?: string;
      status?: PlanStatus;
      due_at?: string | null;
      due_label?: string | null;
      recurrence?: PlanRecurrence;
      reminder_minutes_before?: number | null;
      tags?: string[];
    },
  ) => Promise<void>;
  onDeletePlan: (id: number) => Promise<void>;
  onOpenMyState?: () => void;
}

/** Converts an ISO or YYYY-MM-DD / naive string into a datetime-local value in Asia/Tehran. */
function toTehranDateTimeInput(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T09:00`;
  }
  const formatted = formatTehranDateTime(trimmed); // "YYYY-MM-DD HH:mm"
  const match = formatted.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/);
  return match ? `${match[1]}T${match[2]}` : '';
}

function getBrowserNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  try {
    return window.Notification.permission;
  } catch {
    return 'unsupported';
  }
}

export const PlansView: React.FC<PlansViewProps> = ({
  store,
  onCreatePlan,
  onUpdatePlan,
  onDeletePlan,
  onOpenMyState,
}) => {
  const [activeTab, setActiveTab] = useState<PlanFilterTab>('open');
  const [recurrenceFilter, setRecurrenceFilter] = useState<RecurrenceFilter>('all');
  const [now, setNow] = useState(() => new Date());
  const [notifPerm, setNotifPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission(),
  );

  // Inline create / edit form
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [dueInput, setDueInput] = useState('');
  const [dueLabel, setDueLabel] = useState('');
  const [recurrence, setRecurrence] = useState<PlanRecurrence>('once');
  const [reminderInput, setReminderInput] = useState(String(DEFAULT_PLAN_REMINDER_MINUTES));
  const [tagsRaw, setTagsRaw] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Keep Tehran clock & overdue state fresh every minute
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const plans = Array.isArray(store.plans) ? store.plans : [];
  const generalStatePlans = useMemo(
    () =>
      (Array.isArray(store.state_items) ? store.state_items : []).filter((s) =>
        (s.tags ?? []).some((t) => t.toLowerCase() === 'plan'),
      ),
    [store.state_items],
  );
  const tehranNow = useMemo(() => getTehranTimeContext(now), [now]);

  const counts = useMemo(() => {
    let open = 0;
    let done = 0;
    for (const p of plans) {
      if (p.status === 'open') open += 1;
      else if (p.status === 'done') done += 1;
    }
    return { open, done, all: plans.length };
  }, [plans]);

  const filteredPlans = useMemo(() => {
    const list = plans.filter((p) => {
      if (activeTab === 'open' && p.status !== 'open') return false;
      if (activeTab === 'done' && p.status !== 'done') return false;
      const rec: PlanRecurrence = p.recurrence ?? 'once';
      if (recurrenceFilter !== 'all' && rec !== recurrenceFilter) return false;
      return true;
    });
    return [...list].sort((a, b) => {
      if (a.status === 'open' && b.status !== 'open') return -1;
      if (a.status !== 'open' && b.status === 'open') return 1;
      const aOverdue = isPlanOverdue(a.due_at, a.status, now);
      const bOverdue = isPlanOverdue(b.due_at, b.status, now);
      if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
      if (a.due_at && b.due_at) return a.due_at.localeCompare(b.due_at);
      if (a.due_at) return -1;
      if (b.due_at) return 1;
      return b.id - a.id;
    });
  }, [plans, activeTab, recurrenceFilter, now]);

  const startNew = () => {
    setEditingId(null);
    setText('');
    setDueInput('');
    setDueLabel('');
    setRecurrence('once');
    setReminderInput(String(DEFAULT_PLAN_REMINDER_MINUTES));
    setTagsRaw('');
    setFormError(null);
    setShowForm(true);
  };

  const startEdit = (plan: PlanItem) => {
    setEditingId(plan.id);
    setText(plan.text);
    setDueInput(toTehranDateTimeInput(plan.due_at));
    setDueLabel(plan.due_label ?? '');
    setRecurrence(plan.recurrence ?? 'once');
    setReminderInput(
      plan.reminder_minutes_before === null
        ? ''
        : String(
            typeof plan.reminder_minutes_before === 'number'
              ? plan.reminder_minutes_before
              : DEFAULT_PLAN_REMINDER_MINUTES,
          ),
    );
    setTagsRaw(plan.tags.join(', '));
    setFormError(null);
    setShowForm(true);
  };

  const handleEnableAlerts = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    try {
      const next = await window.Notification.requestPermission();
      setNotifPerm(next);
    } catch {
      setNotifPerm('unsupported');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedText = text.trim();
    if (!cleanedText) return;
    setFormError(null);
    const dueAt = dueInput.trim() ? `${dueInput.trim()}:00${TEHRAN_OFFSET}` : null;
    const cleanedLabel = dueLabel.trim();
    const trimmedReminder = reminderInput.trim();
    const reminderMinutes: number | null =
      trimmedReminder === ''
        ? null
        : Number.isFinite(Number(trimmedReminder))
          ? Math.max(0, Math.min(10080, Math.round(Number(trimmedReminder))))
          : DEFAULT_PLAN_REMINDER_MINUTES;
    const tags = tagsRaw
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);

    setSubmitting(true);
    try {
      if (editingId !== null) {
        await onUpdatePlan(editingId, {
          text: cleanedText,
          due_at: dueAt,
          due_label: cleanedLabel || null,
          recurrence,
          reminder_minutes_before: reminderMinutes,
          tags,
        });
      } else {
        await onCreatePlan({
          text: cleanedText,
          due_at: dueAt,
          ...(cleanedLabel ? { due_label: cleanedLabel } : {}),
          recurrence,
          reminder_minutes_before: reminderMinutes,
          tags,
        });
      }
      setShowForm(false);
      setEditingId(null);
      setText('');
      setDueInput('');
      setDueLabel('');
      setRecurrence('once');
      setReminderInput(String(DEFAULT_PLAN_REMINDER_MINUTES));
      setTagsRaw('');
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Failed to save plan.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleDone = (plan: PlanItem) => {
    const nextStatus: PlanStatus = plan.status === 'done' ? 'open' : 'done';
    void onUpdatePlan(plan.id, { status: nextStatus });
  };

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden px-4 md:px-6 pt-3">
      {/* Header Row with Inline Tabs */}
      <div className="w-full max-w-4xl mx-auto shrink-0 border-b border-neutral-200 dark:border-neutral-800">
        <div className="flex items-center justify-between gap-2 pb-1">
          <div className="flex items-center gap-4 min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-100 whitespace-nowrap">
              Plans
            </h1>
            <div role="tablist" aria-label="Plans filter" className="flex items-center gap-4 text-xs font-medium">
              {(
                [
                  { id: 'open', label: `Open (${counts.open})` },
                  { id: 'done', label: `Done (${counts.done})` },
                  { id: 'all', label: `All (${counts.all})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`py-1.5 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                    activeTab === tab.id
                      ? 'border-black text-black dark:border-white dark:text-white'
                      : 'border-transparent text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {notifPerm === 'default' && (
              <button
                type="button"
                onClick={() => void handleEnableAlerts()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 whitespace-nowrap cursor-pointer"
              >
                <Bell className="w-3.5 h-3.5" />
                <span>Enable alerts</span>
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
        </div>
      </div>

      {/* Quiet Sari / Tehran Time & Schedule Filter Line */}
      <div className="w-full max-w-4xl mx-auto shrink-0 py-2 text-[11px] text-neutral-500 dark:text-neutral-400 flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200/70 dark:border-neutral-800/70">
        <span>Sari, Mazandaran · Asia/Tehran ({TEHRAN_OFFSET})</span>
        <div className="flex items-center gap-3">
          <select
            aria-label="Filter plans by schedule"
            value={recurrenceFilter}
            onChange={(e) => setRecurrenceFilter(e.target.value as RecurrenceFilter)}
            className="bg-transparent text-[11px] text-neutral-600 dark:text-neutral-300 outline-none cursor-pointer"
          >
            <option value="all" className="bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
              All schedules
            </option>
            <option value="once" className="bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
              One-time
            </option>
            <option value="daily" className="bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
              Daily
            </option>
            <option value="weekly" className="bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
              Weekly
            </option>
            <option value="monthly" className="bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
              Monthly
            </option>
            <option value="yearly" className="bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
              Yearly
            </option>
          </select>
          <span className="font-mono tabular-nums">
            {tehranNow.dateKey} {tehranNow.isoTehran.slice(11, 16)}
          </span>
        </div>
      </div>

      {/* Inline Create / Edit Form */}
      {showForm && (
        <div className="w-full max-w-4xl mx-auto shrink-0 pt-3">
          <form
            onSubmit={handleSubmit}
            className="p-4 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#171717] space-y-3"
          >
            <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
              {editingId !== null ? 'Edit Plan' : 'New Plan'}
            </h2>
            <div>
              <label htmlFor="plan-text" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                Plan
              </label>
              <textarea
                id="plan-text"
                required
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="e.g. Mina's free discussion class, call supplier for iPhone 15 screen..."
                className="w-full px-3 py-2 text-sm rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100 rtl-auto"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label htmlFor="plan-due" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                  Due (Tehran time)
                </label>
                <input
                  id="plan-due"
                  type="datetime-local"
                  value={dueInput}
                  onChange={(e) => setDueInput(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100"
                />
              </div>
              <div>
                <label htmlFor="plan-recurrence" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                  Repeat
                </label>
                <select
                  id="plan-recurrence"
                  value={recurrence}
                  onChange={(e) => setRecurrence(e.target.value as PlanRecurrence)}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100"
                >
                  <option value="once">One-time</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="yearly">Yearly</option>
                </select>
              </div>
              <div>
                <label htmlFor="plan-reminder" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                  Remind (min before)
                </label>
                <input
                  id="plan-reminder"
                  type="number"
                  min={0}
                  max={10080}
                  step={5}
                  value={reminderInput}
                  onChange={(e) => setReminderInput(e.target.value)}
                  placeholder="Off"
                  className="w-full px-3 py-2 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100"
                />
              </div>
              <div>
                <label htmlFor="plan-tags" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                  Tags (comma-separated)
                </label>
                <input
                  id="plan-tags"
                  type="text"
                  value={tagsRaw}
                  onChange={(e) => setTagsRaw(e.target.value)}
                  placeholder="e.g. personal, shop"
                  className="w-full px-3 py-2 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100 rtl-auto"
                />
              </div>
            </div>
            <div>
              <label htmlFor="plan-label" className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1.5">
                Time note (optional)
              </label>
              <input
                id="plan-label"
                type="text"
                value={dueLabel}
                onChange={(e) => setDueLabel(e.target.value)}
                placeholder="e.g. every Friday afternoon"
                className="w-full px-3 py-2 text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100 rtl-auto"
              />
            </div>
            {formError && (
              <p className="text-xs text-red-600 dark:text-red-400">{formError}</p>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowForm(false);
                  setEditingId(null);
                  setFormError(null);
                }}
                className="px-3 py-1.5 text-xs font-medium rounded-lg text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || !text.trim()}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-black text-white dark:bg-white dark:text-black hover:bg-neutral-800 dark:hover:bg-neutral-200 disabled:opacity-50 cursor-pointer"
              >
                {submitting ? 'Saving...' : editingId !== null ? 'Save' : 'Add Plan'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Plans List */}
      <div className="flex-1 min-h-0 overflow-y-auto chat-scroll pt-3 pb-10">
        <div className="w-full max-w-4xl mx-auto">
          {filteredPlans.length === 0 ? (
            <div className="py-12 text-center text-xs text-neutral-500 dark:text-neutral-400">
              {activeTab === 'open'
                ? 'No scheduled plans yet. Mention a timed or recurring plan in chat — it saves here automatically with a 45-minute reminder.'
                : activeTab === 'done'
                  ? 'No completed plans yet.'
                  : 'No scheduled plans recorded yet.'}
            </div>
          ) : (
            <div className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {filteredPlans.map((plan) => {
                const isDone = plan.status === 'done';
                const overdue = isPlanOverdue(plan.due_at, plan.status, now);
                const dir = detectTextDirection(plan.text);
                const formattedDue = plan.due_at ? formatTehranDateTime(plan.due_at) : '';
                const rec = plan.recurrence ?? 'once';
                const metaParts: string[] = [];
                if (formattedDue) metaParts.push(formattedDue);
                if (plan.due_label && plan.due_label !== formattedDue) metaParts.push(plan.due_label);
                if (rec !== 'once') metaParts.push(formatRecurrenceLabel(rec));
                if (plan.due_at && plan.status === 'open') {
                  metaParts.push(formatReminderOffsetLabel(plan.reminder_minutes_before));
                }
                return (
                  <div
                    key={plan.id}
                    className="group flex items-start gap-3 py-3"
                  >
                    <button
                      type="button"
                      onClick={() => handleToggleDone(plan)}
                      aria-label={
                        isDone
                          ? 'Mark plan as open'
                          : rec !== 'once'
                            ? 'Complete current occurrence and advance to next'
                            : 'Mark plan as done'
                      }
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors cursor-pointer ${
                        isDone
                          ? 'border-neutral-900 bg-neutral-900 text-white dark:border-neutral-100 dark:bg-neutral-100 dark:text-neutral-950'
                          : 'border-neutral-400 dark:border-neutral-600 hover:border-neutral-900 dark:hover:border-neutral-200'
                      }`}
                    >
                      {isDone && <Check className="h-3 w-3" strokeWidth={2.5} />}
                    </button>

                    <div className="min-w-0 flex-1">
                      <p
                        dir={dir}
                        className={`text-sm leading-relaxed break-words ${
                          isDone
                            ? 'line-through text-neutral-400 dark:text-neutral-500'
                            : 'text-neutral-900 dark:text-neutral-100'
                        }`}
                      >
                        {plan.text}
                      </p>
                      {(overdue || metaParts.length > 0 || plan.tags.length > 0 || plan.status === 'cancelled') && (
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-neutral-500 dark:text-neutral-400">
                          {overdue && (
                            <span className="font-medium text-neutral-900 dark:text-neutral-200">
                              Overdue
                            </span>
                          )}
                          {plan.status === 'cancelled' && <span>Cancelled</span>}
                          {metaParts.map((part, idx) => (
                            <React.Fragment key={`${part}-${idx}`}>
                              {(overdue || idx > 0 || plan.status === 'cancelled') && (
                                <span aria-hidden="true">·</span>
                              )}
                              <span
                                className={
                                  /^\d{4}-\d{2}-\d{2}/.test(part) ? 'font-mono tabular-nums' : 'rtl-auto'
                                }
                              >
                                {part}
                              </span>
                            </React.Fragment>
                          ))}
                          {plan.tags.map((tag) => (
                            <React.Fragment key={tag}>
                              <span aria-hidden="true">·</span>
                              <span className="rtl-auto">#{tag}</span>
                            </React.Fragment>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      <button
                        type="button"
                        onClick={() => startEdit(plan)}
                        aria-label="Edit plan"
                        className="p-1 text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100 cursor-pointer"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void onDeletePlan(plan.id)}
                        aria-label="Delete plan"
                        className="p-1 text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Untimed / General Future Plans saved in My State (#plan) */}
          {generalStatePlans.length > 0 && activeTab !== 'done' && (
            <div className="mt-8 pt-4 border-t border-neutral-200 dark:border-neutral-800">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-[11px] font-medium tracking-[0.02em] text-neutral-500 dark:text-neutral-400">
                  General plans in My State ({generalStatePlans.length})
                </h2>
                {onOpenMyState && (
                  <button
                    type="button"
                    onClick={onOpenMyState}
                    className="text-[11px] text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100 cursor-pointer"
                  >
                    View in My State
                  </button>
                )}
              </div>
              <div className="divide-y divide-neutral-200/70 dark:divide-neutral-800/70">
                {generalStatePlans.map((item) => (
                  <div key={item.id} className="py-2.5">
                    <p
                      dir={detectTextDirection(item.text)}
                      className="text-xs leading-relaxed text-neutral-700 dark:text-neutral-300"
                    >
                      {item.text}
                    </p>
                    <p className="mt-0.5 text-[11px] text-neutral-500 dark:text-neutral-500">
                      No reminder · #{item.tags.join(' #')}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
