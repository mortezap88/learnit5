import React, { useRef, useState } from 'react';
import { Download, LogIn, LogOut, Upload } from 'lucide-react';
import {
  CHAT_MODEL_OPTIONS,
  type AppSettings,
  type LearnerStore,
} from '../../shared/types';
import { api } from '../api';
import type { CloudSyncController } from '../hooks/useCloudSync';
import { parseBackupPayload, serializeBackupPayload } from '../utils/backup';

interface SettingsViewProps {
  store: LearnerStore;
  cloudSync: CloudSyncController;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onImportStore: (incoming: LearnerStore) => Promise<void>;
  onNotify: (msg: string) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  store,
  cloudSync,
  onUpdateSettings,
  onImportStore,
  onNotify,
}) => {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [backupMessage, setBackupMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const s = store.settings;
  const { authReady, user, busy: cloudBusy, lastSyncedAt, message: cloudMessage } = cloudSync;
  const isAuthBusy = cloudBusy === 'auth';
  const isSaving = cloudBusy === 'auto' || cloudBusy === 'push' || cloudBusy === 'pull';

  const handleLogIn = async () => {
    await cloudSync.signIn();
  };

  const handleLogOut = async () => {
    await cloudSync.signOut();
    onNotify('Logged out.');
  };

  const handleExportBackup = async () => {
    setBackupBusy('export');
    setBackupMessage(null);
    try {
      let snapshot = store;
      try {
        const res = await api.getStore();
        snapshot = res.store;
      } catch {
        // Fallback to the live in-memory store if refreshing fails.
      }
      const json = serializeBackupPayload(snapshot);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'mnemos-atelier-backup.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      const msg = 'Backup exported as JSON.';
      setBackupMessage({ kind: 'ok', text: msg });
      onNotify(msg);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to export backup.';
      setBackupMessage({ kind: 'error', text: msg });
      onNotify(msg);
    } finally {
      setBackupBusy(null);
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBackupBusy('import');
    setBackupMessage(null);
    try {
      const text = await file.text();
      const parsed = parseBackupPayload(text);
      await onImportStore(parsed);
      const msg = `Imported ${parsed.textbooks.length} notebooks and ${parsed.state_items.length} state items.`;
      setBackupMessage({ kind: 'ok', text: msg });
      onNotify(msg);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to import backup JSON.';
      setBackupMessage({ kind: 'error', text: msg });
      onNotify(msg);
    } finally {
      e.target.value = '';
      setBackupBusy(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto px-5 md:px-10 pt-16 pb-8 lg:py-8">
      <div className="max-w-3xl mx-auto space-y-8">
        {/* LLM State (Universal TTT Model) */}
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            Pillar 1 — Universal TTT Model (Read-Only)
          </h2>
          <div className="grid grid-cols-1 gap-3">
            {CHAT_MODEL_OPTIONS.map((opt) => {
              const active = s.selected_model === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onUpdateSettings({ selected_model: opt.id })}
                  className={`text-left p-4 rounded-xl border transition-colors space-y-1 ${
                    active
                      ? 'border-black bg-neutral-100 dark:border-white dark:bg-neutral-900'
                      : 'border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#171717] hover:border-neutral-300 dark:hover:border-neutral-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 leading-tight">
                      {opt.label}
                    </span>
                    <span className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 shrink-0">
                      {opt.providerLabel}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-600 dark:text-neutral-400">{opt.subtitle}</p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Appearance */}
        <section className="space-y-4 pt-4 border-t border-neutral-200 dark:border-neutral-800">
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">Display</h2>
          <label className="flex items-center justify-between text-xs text-neutral-700 dark:text-neutral-300">
            <span>Hide User Messages Visually</span>
            <input
              type="checkbox"
              checked={s.hide_user_messages}
              onChange={(e) => onUpdateSettings({ hide_user_messages: e.target.checked })}
            />
          </label>
        </section>

        {/* Account */}
        <section className="space-y-3 pt-4 border-t border-neutral-200 dark:border-neutral-800">
          {!authReady ? (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">Checking account…</p>
          ) : !user ? (
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                Account
              </h2>
              <button
                type="button"
                disabled={isAuthBusy}
                onClick={handleLogIn}
                className="cursor-pointer inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-neutral-900 text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-neutral-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>{isAuthBusy ? 'Logging in…' : 'Log in'}</span>
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#171717] p-4">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100 truncate">
                  {user.displayName || user.email}
                </p>
                {user.displayName && user.email && (
                  <p className="text-xs text-neutral-500 dark:text-neutral-400 truncate">
                    {user.email}
                  </p>
                )}
                <p className="pt-1 text-[11px] text-neutral-500 dark:text-neutral-400">
                  {isSaving
                    ? 'Saving…'
                    : lastSyncedAt
                      ? `Last sync ${new Date(lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                      : 'Last sync —'}
                </p>
              </div>
              <button
                type="button"
                disabled={isAuthBusy}
                onClick={handleLogOut}
                className="cursor-pointer inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Log out</span>
              </button>
            </div>
          )}

          {cloudMessage?.kind === 'error' && (
            <div className="flex items-center justify-between gap-3 text-xs text-red-600 dark:text-red-400">
              <p className="min-w-0 break-words">{cloudMessage.text}</p>
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void cloudSync.retrySync()}
                className="shrink-0 cursor-pointer font-medium underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
              >
                Retry
              </button>
            </div>
          )}
        </section>

        {/* Backup */}
        <section className="space-y-3 pt-4 border-t border-neutral-200 dark:border-neutral-800">
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">Backup & Portability</h2>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={backupBusy !== null}
              onClick={() => void handleExportBackup()}
              className="inline-flex cursor-pointer items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{backupBusy === 'export' ? 'Exporting…' : 'Export JSON Backup'}</span>
            </button>
            <button
              type="button"
              disabled={backupBusy !== null}
              onClick={() => fileRef.current?.click()}
              className="inline-flex cursor-pointer items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{backupBusy === 'import' ? 'Importing…' : 'Import JSON Backup'}</span>
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={handleImportFile}
            />
          </div>
          {backupMessage && (
            <p
              role={backupMessage.kind === 'error' ? 'alert' : 'status'}
              className={`text-xs ${
                backupMessage.kind === 'error'
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-emerald-700 dark:text-emerald-400'
              }`}
            >
              {backupMessage.text}
            </p>
          )}
        </section>
      </div>
    </div>
  );
};
