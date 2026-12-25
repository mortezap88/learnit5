import React, { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut as firebaseSignOut, type User } from 'firebase/auth';
import type { LearnerStore } from '../../shared/types';
import { api } from '../api';
import { auth, googleProvider, testConnection } from '../firebase';
import {
  buildCloudBaselineFingerprints,
  buildStoreSyncFingerprints,
  diffStoreFingerprints,
  mergeCloudAndLocalStore,
  stripDeletesFromDiff,
  toSafeDocId,
  type StoreSyncFingerprints,
} from '../services/cloudSyncHelpers';
import {
  pullCloudSnapshot,
  pushStoreToCloud,
  resetFirestoreSyncCache,
  syncStoreDiffToCloud,
} from '../services/firestoreSync';

export interface CloudSyncController {
  authReady: boolean;
  user: User | null;
  busy: 'auth' | 'push' | 'pull' | 'auto' | null;
  lastSyncedAt: string | null;
  message: { kind: 'ok' | 'error'; text: string } | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  syncNow: () => Promise<boolean>;
  restoreNow: () => Promise<boolean>;
  retrySync: () => Promise<boolean>;
  dismissMessage: () => void;
  markThreadDeleted: (threadId: string) => void;
}

function formatCloudError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  let text = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: string };
    if (parsed && typeof parsed.error === 'string') {
      text = parsed.error;
    }
  } catch {
    // plain error message
  }
  const lower = text.toLowerCase();
  if (lower.includes('auth/unauthorized-domain') || lower.includes('unauthorized-domain')) {
    const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
    return `Domain "${host}" is not authorized for Firebase sign-in. Add it in Firebase Console → Authentication → Settings → Authorized domains, or re-run Firebase setup for this app.`;
  }
  if (lower.includes('popup-closed-by-user')) return 'Sign-in window was closed before completing.';
  if (lower.includes('popup-blocked')) return 'Sign-in popup was blocked by your browser.';
  if (lower.includes('quota') || lower.includes('resource-exhausted')) {
    return 'Cloud storage quota exceeded. Please try again later.';
  }
  if (lower.includes('permission-denied') || lower.includes('insufficient permissions')) {
    return 'Access denied. Make sure you are signed in with a verified Google account.';
  }
  if (
    lower.includes('client is offline') ||
    lower.includes('could not reach cloud firestore') ||
    lower.includes('unavailable')
  ) {
    return 'Could not reach cloud storage right now. Your changes are queued locally and will sync automatically when reconnected.';
  }
  return text || 'Cloud sync operation failed.';
}

const PUSH_RETRY_DELAY_MS = 2000;
const PUSH_MAX_AUTO_RETRIES = 5;
const PULL_RETRY_DELAY_MS = 3000;
const PULL_MAX_AUTO_RETRIES = 4;
const PULL_FOCUS_RETRY_COOLDOWN_MS = 8_000;
const DELETED_THREADS_KEY_PREFIX = 'matn_deleted_thread_ids_v1_';
const KNOWN_CLOUD_THREADS_KEY_PREFIX = 'matn_known_cloud_threads_v1_';
const MAX_DELETED_TOMBSTONES = 200;

function readStoredIdList(key: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function writeStoredIdList(key: string, ids: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // ignore storage quota/access errors
  }
}

function loadDeletedThreadIds(uid: string): Set<string> {
  const result = new Set<string>();
  for (const id of readStoredIdList(`${DELETED_THREADS_KEY_PREFIX}${uid}`)) {
    result.add(toSafeDocId(id, 'chat'));
  }
  for (const id of readStoredIdList(`${DELETED_THREADS_KEY_PREFIX}anon`)) {
    result.add(toSafeDocId(id, 'chat'));
  }
  return result;
}

function addDeletedThreadIds(uid: string | null, rawIds: string[]): void {
  if (rawIds.length === 0) return;
  const key = `${DELETED_THREADS_KEY_PREFIX}${uid || 'anon'}`;
  const existing = readStoredIdList(key);
  const next = new Set(existing);
  for (const raw of rawIds) {
    if (typeof raw === 'string' && raw.trim()) {
      next.add(toSafeDocId(raw, 'chat'));
    }
  }
  const capped = Array.from(next).slice(-MAX_DELETED_TOMBSTONES);
  writeStoredIdList(key, capped);
}

function clearAnonDeletedThreadIds(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(`${DELETED_THREADS_KEY_PREFIX}anon`);
  } catch {
    // ignore storage errors
  }
}

function loadKnownCloudThreadIds(uid: string): Set<string> {
  const result = new Set<string>();
  for (const id of readStoredIdList(`${KNOWN_CLOUD_THREADS_KEY_PREFIX}${uid}`)) {
    result.add(toSafeDocId(id, 'chat'));
  }
  return result;
}

function saveKnownCloudThreadIds(uid: string, threads: Array<{ id: string }>): void {
  const ids = Array.from(
    new Set(
      threads
        .map((t) => (typeof t.id === 'string' && t.id.trim() ? toSafeDocId(t.id, 'chat') : ''))
        .filter(Boolean),
    ),
  );
  writeStoredIdList(`${KNOWN_CLOUD_THREADS_KEY_PREFIX}${uid}`, ids);
}

function unmarkKnownCloudThreadIds(uid: string, rawIds: string[]): void {
  if (rawIds.length === 0) return;
  const remove = new Set(rawIds.map((id) => toSafeDocId(id, 'chat')));
  const current = readStoredIdList(`${KNOWN_CLOUD_THREADS_KEY_PREFIX}${uid}`).filter(
    (id) => !remove.has(toSafeDocId(id, 'chat')),
  );
  writeStoredIdList(`${KNOWN_CLOUD_THREADS_KEY_PREFIX}${uid}`, current);
}

function computeEffectiveFingerprints(
  store: LearnerStore,
  prevFp: StoreSyncFingerprints | null,
  pausedTextbookId: string | null,
): StoreSyncFingerprints {
  const fp = buildStoreSyncFingerprints(store);
  if (!pausedTextbookId || !prevFp) return fp;
  const prevTbHash = prevFp.textbooks.get(pausedTextbookId);
  if (prevTbHash !== undefined) {
    const nextTextbooks = new Map(fp.textbooks);
    nextTextbooks.set(pausedTextbookId, prevTbHash);
    return { ...fp, textbooks: nextTextbooks };
  }
  return fp;
}

export function useCloudSync({
  store,
  setStore,
  pausedTextbookId = null,
}: {
  store: LearnerStore | null;
  setStore: React.Dispatch<React.SetStateAction<LearnerStore | null>>;
  /** Optional textbook id currently receiving transient streaming preview chunks (already persisted before stream starts and after it ends). */
  pausedTextbookId?: string | null;
  /** Retained for caller compatibility; streaming never blocks user-message or notebook cloud saves. */
  isStreaming?: boolean;
}): CloudSyncController {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [busy, setBusy] = useState<'auth' | 'push' | 'pull' | 'auto' | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [pullRetryTick, setPullRetryTick] = useState(0);

  const storeRef = useRef<LearnerStore | null>(store);
  storeRef.current = store;
  const userRef = useRef<User | null>(user);
  userRef.current = user;
  const pausedTextbookIdRef = useRef<string | null>(pausedTextbookId);
  pausedTextbookIdRef.current = pausedTextbookId;

  const hydratedForUidRef = useRef<string | null>(null);
  const pullingForUidRef = useRef<string | null>(null);
  const pullRetryCountRef = useRef(0);
  const lastPullAttemptAtRef = useRef(0);
  const pullRetryTimerRef = useRef<number | null>(null);
  const lastSyncedFpRef = useRef<StoreSyncFingerprints | null>(null);
  const preHydrationFpRef = useRef<StoreSyncFingerprints | null>(null);
  const preHydrationUidRef = useRef<string | null>(null);
  const pushRetryTimerRef = useRef<number | null>(null);
  const pushRetryCountRef = useRef(0);
  const inFlightSyncRef = useRef(false);
  const pendingResyncRef = useRef(false);

  const clearPushRetryTimer = useCallback(() => {
    if (pushRetryTimerRef.current !== null) {
      window.clearTimeout(pushRetryTimerRef.current);
      pushRetryTimerRef.current = null;
    }
  }, []);

  const clearPullRetryTimer = useCallback(() => {
    if (pullRetryTimerRef.current !== null) {
      window.clearTimeout(pullRetryTimerRef.current);
      pullRetryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (!nextUser) {
        clearPushRetryTimer();
        clearPullRetryTimer();
        resetFirestoreSyncCache();
        hydratedForUidRef.current = null;
        pullingForUidRef.current = null;
        pullRetryCountRef.current = 0;
        pushRetryCountRef.current = 0;
        lastPullAttemptAtRef.current = 0;
        lastSyncedFpRef.current = null;
        preHydrationFpRef.current = null;
        preHydrationUidRef.current = null;
        setLastSyncedAt(null);
      }
    });
    return () => {
      unsubscribe();
      clearPushRetryTimer();
      clearPullRetryTimer();
    };
  }, [clearPushRetryTimer, clearPullRetryTimer]);

  const runIncrementalPush = useCallback(async () => {
    const currentUser = userRef.current;
    const currentStore = storeRef.current;
    if (!currentUser || !currentUser.emailVerified || !currentStore) return;

    const isHydrated = hydratedForUidRef.current === currentUser.uid;
    if (inFlightSyncRef.current) {
      pendingResyncRef.current = true;
      return;
    }

    // Before initial cloud pull finishes (or if pull temporarily failed), still push
    // every new/edited notebook, chat, message, note, plan, and question immediately
    // using additive-only mode (zero cloud deletes).
    if (!isHydrated) {
      if (preHydrationUidRef.current !== currentUser.uid || !preHydrationFpRef.current) {
        preHydrationUidRef.current = currentUser.uid;
        preHydrationFpRef.current = buildStoreSyncFingerprints(currentStore);
        return;
      }
      const nextFp = computeEffectiveFingerprints(
        currentStore,
        preHydrationFpRef.current,
        pausedTextbookIdRef.current,
      );
      const additiveDiff = stripDeletesFromDiff(
        diffStoreFingerprints(preHydrationFpRef.current, nextFp),
      );
      if (!additiveDiff.hasAnyChange) return;

      clearPushRetryTimer();
      inFlightSyncRef.current = true;
      setBusy((prev) => prev ?? 'auto');
      try {
        await syncStoreDiffToCloud(currentUser, currentStore, additiveDiff);
        preHydrationFpRef.current = nextFp;
        pushRetryCountRef.current = 0;
        setLastSyncedAt(new Date().toISOString());
        setMessage((prev) => (prev?.kind === 'error' ? null : prev));
      } catch (err: unknown) {
        setMessage({ kind: 'error', text: formatCloudError(err) });
        if (pushRetryCountRef.current < PUSH_MAX_AUTO_RETRIES) {
          pushRetryCountRef.current += 1;
          clearPushRetryTimer();
          pushRetryTimerRef.current = window.setTimeout(() => {
            pushRetryTimerRef.current = null;
            void runIncrementalPush();
          }, PUSH_RETRY_DELAY_MS * pushRetryCountRef.current);
        }
      } finally {
        inFlightSyncRef.current = false;
        setBusy((prev) => (prev === 'auto' ? null : prev));
        if (pendingResyncRef.current) {
          pendingResyncRef.current = false;
          queueMicrotask(() => {
            void runIncrementalPush();
          });
        }
      }
      return;
    }

    const prevFp = lastSyncedFpRef.current;
    if (!prevFp) {
      lastSyncedFpRef.current = buildStoreSyncFingerprints(currentStore);
      return;
    }

    const nextFp = computeEffectiveFingerprints(
      currentStore,
      prevFp,
      pausedTextbookIdRef.current,
    );
    const diff = diffStoreFingerprints(prevFp, nextFp);
    if (!diff.hasAnyChange) return;

    clearPushRetryTimer();
    inFlightSyncRef.current = true;
    setBusy((prev) => prev ?? 'auto');
    try {
      if (diff.deletedThreadIds.length > 0) {
        addDeletedThreadIds(currentUser.uid, diff.deletedThreadIds);
        unmarkKnownCloudThreadIds(currentUser.uid, diff.deletedThreadIds);
      }
      await syncStoreDiffToCloud(currentUser, currentStore, diff);
      lastSyncedFpRef.current = nextFp;
      saveKnownCloudThreadIds(currentUser.uid, currentStore.chat_threads ?? []);
      pushRetryCountRef.current = 0;
      setLastSyncedAt(new Date().toISOString());
      setMessage((prev) => (prev?.kind === 'error' ? null : prev));
    } catch (err: unknown) {
      setMessage({ kind: 'error', text: formatCloudError(err) });
      if (pushRetryCountRef.current < PUSH_MAX_AUTO_RETRIES) {
        pushRetryCountRef.current += 1;
        clearPushRetryTimer();
        pushRetryTimerRef.current = window.setTimeout(() => {
          pushRetryTimerRef.current = null;
          void runIncrementalPush();
        }, PUSH_RETRY_DELAY_MS * pushRetryCountRef.current);
      }
    } finally {
      inFlightSyncRef.current = false;
      setBusy((prev) => (prev === 'auto' ? null : prev));
      if (pendingResyncRef.current) {
        pendingResyncRef.current = false;
        queueMicrotask(() => {
          void runIncrementalPush();
        });
      }
    }
  }, [clearPushRetryTimer]);

  const hasStore = store !== null;

  // Automatically restore & merge cloud data whenever the user is signed in and the workspace loads.
  useEffect(() => {
    if (!authReady || !user || !hasStore) return;
    if (!user.emailVerified) {
      setMessage({
        kind: 'error',
        text: 'Your Google email must be verified to use cloud sync.',
      });
      return;
    }
    if (hydratedForUidRef.current === user.uid || pullingForUidRef.current === user.uid) {
      return;
    }

    let cancelled = false;
    clearPullRetryTimer();
    void testConnection();
    pullingForUidRef.current = user.uid;
    lastPullAttemptAtRef.current = Date.now();
    setBusy('pull');

    (async () => {
      try {
        const localAtStart = storeRef.current;
        if (!localAtStart) return;
        if (preHydrationUidRef.current !== user.uid || !preHydrationFpRef.current) {
          preHydrationUidRef.current = user.uid;
          preHydrationFpRef.current = buildStoreSyncFingerprints(localAtStart);
        }
        const syncStartedAt = new Date().toISOString();
        const { cloudStore, snapshot } = await pullCloudSnapshot(user, localAtStart);
        if (cancelled) return;

        const latestLocal = storeRef.current ?? localAtStart;
        const anonDeletes = readStoredIdList(`${DELETED_THREADS_KEY_PREFIX}anon`);
        if (anonDeletes.length > 0) {
          addDeletedThreadIds(user.uid, anonDeletes);
          clearAnonDeletedThreadIds();
        }
        const { merged, didPullCloudData, needsInitialPush } = mergeCloudAndLocalStore(
          latestLocal,
          cloudStore,
          snapshot,
          {
            deletedThreadIds: loadDeletedThreadIds(user.uid),
            knownCloudThreadIds: loadKnownCloudThreadIds(user.uid),
          },
        );

        let effectiveStore = latestLocal;
        let baselineFp: StoreSyncFingerprints;
        if (didPullCloudData) {
          const imported = await api.importStore(merged, {
            preserveNewerLocal: true,
            syncStartedAt,
          });
          if (cancelled) return;
          effectiveStore = imported.store;
          setStore(imported.store);
          baselineFp = buildCloudBaselineFingerprints(cloudStore, snapshot);
        } else {
          baselineFp = buildStoreSyncFingerprints(effectiveStore);
        }

        lastSyncedFpRef.current = baselineFp;
        hydratedForUidRef.current = user.uid;
        pullRetryCountRef.current = 0;

        const postMergeDiff = diffStoreFingerprints(
          baselineFp,
          buildStoreSyncFingerprints(effectiveStore),
        );
        const shouldPushDiff = needsInitialPush || (didPullCloudData && postMergeDiff.hasAnyChange);

        if (shouldPushDiff) {
          if (!didPullCloudData) {
            const pushed = await pushStoreToCloud(user, effectiveStore);
            if (cancelled) return;
            lastSyncedFpRef.current = buildStoreSyncFingerprints(effectiveStore);
            saveKnownCloudThreadIds(user.uid, effectiveStore.chat_threads ?? []);
            setLastSyncedAt(new Date().toISOString());
            setMessage({
              kind: 'ok',
              text: `Backed up ${pushed.textbooks} notebooks, ${pushed.stateItems} state items, ${pushed.plans} plans, ${pushed.questions} questions, ${pushed.sessions} sessions, and ${pushed.threads} chats.`,
            });
          } else {
            if (postMergeDiff.hasAnyChange) {
              await syncStoreDiffToCloud(user, effectiveStore, postMergeDiff);
              if (cancelled) return;
              lastSyncedFpRef.current = buildStoreSyncFingerprints(effectiveStore);
            }
            saveKnownCloudThreadIds(user.uid, effectiveStore.chat_threads ?? []);
            setLastSyncedAt(new Date().toISOString());
            setMessage((prev) => (prev?.kind === 'error' ? null : prev));
          }
        } else if (didPullCloudData) {
          lastSyncedFpRef.current = buildStoreSyncFingerprints(effectiveStore);
          saveKnownCloudThreadIds(user.uid, effectiveStore.chat_threads ?? []);
          setLastSyncedAt(new Date().toISOString());
          setMessage({
            kind: 'ok',
            text: `Synced ${effectiveStore.textbooks.length} notebooks, ${effectiveStore.state_items.length} state items, ${(effectiveStore.plans ?? []).length} plans, ${effectiveStore.questions.length} questions, ${effectiveStore.sessions.length} sessions, and ${effectiveStore.chat_threads.length} chats.`,
          });
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setMessage({ kind: 'error', text: formatCloudError(err) });
          if (pullRetryCountRef.current < PULL_MAX_AUTO_RETRIES) {
            pullRetryCountRef.current += 1;
            clearPullRetryTimer();
            pullRetryTimerRef.current = window.setTimeout(() => {
              pullRetryTimerRef.current = null;
              setPullRetryTick((t) => t + 1);
            }, PULL_RETRY_DELAY_MS * pullRetryCountRef.current);
          }
        }
      } finally {
        if (pullingForUidRef.current === user.uid) {
          pullingForUidRef.current = null;
        }
        if (!cancelled) {
          setBusy((prev) => (prev === 'pull' ? null : prev));
        }
        // Drain any edit that arrived while pull was finishing.
        if (pendingResyncRef.current) {
          pendingResyncRef.current = false;
          queueMicrotask(() => {
            void runIncrementalPush();
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authReady, user, hasStore, pullRetryTick, setStore, clearPullRetryTimer, runIncrementalPush]);

  // Automatically retry cloud pull or pending push on focus or reconnect.
  useEffect(() => {
    const maybeRetry = () => {
      const currentUser = userRef.current;
      if (!currentUser || !currentUser.emailVerified || !storeRef.current) return;
      pushRetryCountRef.current = 0;
      if (hydratedForUidRef.current !== currentUser.uid) {
        if (pullingForUidRef.current !== currentUser.uid) {
          if (Date.now() - lastPullAttemptAtRef.current >= PULL_FOCUS_RETRY_COOLDOWN_MS) {
            setPullRetryTick((t) => t + 1);
          }
        }
        void runIncrementalPush();
        return;
      }
      void runIncrementalPush();
    };
    window.addEventListener('online', maybeRetry);
    window.addEventListener('focus', maybeRetry);
    return () => {
      window.removeEventListener('online', maybeRetry);
      window.removeEventListener('focus', maybeRetry);
    };
  }, [runIncrementalPush]);

  // Immediate (0ms) automatic cloud sync whenever ANY notebook, chat, message, note, plan,
  // question, or setting changes — runs simultaneously alongside AI streaming.
  useEffect(() => {
    if (!authReady || !user || !user.emailVerified || !store) return;

    const isHydrated = hydratedForUidRef.current === user.uid;
    if (!isHydrated) {
      if (preHydrationUidRef.current !== user.uid || !preHydrationFpRef.current) {
        preHydrationUidRef.current = user.uid;
        preHydrationFpRef.current = buildStoreSyncFingerprints(store);
        return;
      }
      const nextFp = computeEffectiveFingerprints(
        store,
        preHydrationFpRef.current,
        pausedTextbookId,
      );
      const additiveDiff = stripDeletesFromDiff(
        diffStoreFingerprints(preHydrationFpRef.current, nextFp),
      );
      if (!additiveDiff.hasAnyChange) return;
      pushRetryCountRef.current = 0;
      void runIncrementalPush();
      return;
    }

    const prevFp = lastSyncedFpRef.current;
    if (!prevFp) {
      lastSyncedFpRef.current = buildStoreSyncFingerprints(store);
      return;
    }

    const nextFp = computeEffectiveFingerprints(store, prevFp, pausedTextbookId);
    const diff = diffStoreFingerprints(prevFp, nextFp);
    if (!diff.hasAnyChange) return;

    pushRetryCountRef.current = 0;
    void runIncrementalPush();
  }, [authReady, user, store, pausedTextbookId, runIncrementalPush]);

  // Flush any pending unsaved changes immediately when the user leaves, hides, or refreshes the tab.
  useEffect(() => {
    const flushNow = () => {
      void runIncrementalPush();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushNow();
      }
    };
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushNow);
      window.removeEventListener('beforeunload', flushNow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [runIncrementalPush]);

  const signIn = useCallback(async () => {
    setBusy('auth');
    setMessage(null);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      if (cred.user && !cred.user.emailVerified) {
        setMessage({
          kind: 'error',
          text: 'Your Google email must be verified to use cloud sync.',
        });
      }
    } catch (err: unknown) {
      setMessage({ kind: 'error', text: formatCloudError(err) });
    } finally {
      setBusy(null);
    }
  }, []);

  const signOut = useCallback(async () => {
    clearPushRetryTimer();
    clearPullRetryTimer();
    setBusy('auth');
    setMessage(null);
    try {
      await firebaseSignOut(auth);
      resetFirestoreSyncCache();
      hydratedForUidRef.current = null;
      pullingForUidRef.current = null;
      pullRetryCountRef.current = 0;
      pushRetryCountRef.current = 0;
      lastPullAttemptAtRef.current = 0;
      lastSyncedFpRef.current = null;
      preHydrationFpRef.current = null;
      preHydrationUidRef.current = null;
      setLastSyncedAt(null);
    } catch (err: unknown) {
      setMessage({ kind: 'error', text: formatCloudError(err) });
    } finally {
      setBusy(null);
    }
  }, [clearPushRetryTimer, clearPullRetryTimer]);

  const syncNow = useCallback(async (): Promise<boolean> => {
    const currentUser = userRef.current;
    const currentStore = storeRef.current;
    if (!authReady || !currentUser || !currentStore) return false;
    clearPushRetryTimer();
    setBusy('push');
    setMessage(null);
    try {
      const result = await pushStoreToCloud(currentUser, currentStore);
      lastSyncedFpRef.current = buildStoreSyncFingerprints(currentStore);
      saveKnownCloudThreadIds(currentUser.uid, currentStore.chat_threads ?? []);
      setLastSyncedAt(new Date().toISOString());
      setMessage({
        kind: 'ok',
        text: `Synced ${result.textbooks} notebooks, ${result.stateItems} state items, ${result.plans} plans, ${result.questions} questions, ${result.sessions} sessions, and ${result.threads} chats (${result.newMessages} new messages).`,
      });
      return true;
    } catch (err: unknown) {
      setMessage({ kind: 'error', text: formatCloudError(err) });
      return false;
    } finally {
      setBusy(null);
    }
  }, [authReady, clearPushRetryTimer]);

  const restoreNow = useCallback(async (): Promise<boolean> => {
    const currentUser = userRef.current;
    const currentStore = storeRef.current;
    if (!authReady || !currentUser || !currentStore) return false;
    clearPushRetryTimer();
    setBusy('pull');
    setMessage(null);
    try {
      const syncStartedAt = new Date().toISOString();
      const { cloudStore, snapshot } = await pullCloudSnapshot(currentUser, currentStore);
      if (!snapshot.hasAnyCloudData) {
        setMessage({ kind: 'ok', text: 'No cloud backup found for this account yet.' });
        return false;
      }
      const latestLocal = storeRef.current ?? currentStore;
      const { merged } = mergeCloudAndLocalStore(latestLocal, cloudStore, snapshot, {
        deletedThreadIds: loadDeletedThreadIds(currentUser.uid),
        knownCloudThreadIds: loadKnownCloudThreadIds(currentUser.uid),
      });
      const imported = await api.importStore(merged, {
        preserveNewerLocal: true,
        syncStartedAt,
      });
      setStore(imported.store);
      hydratedForUidRef.current = currentUser.uid;
      const baselineFp = buildCloudBaselineFingerprints(cloudStore, snapshot);
      lastSyncedFpRef.current = baselineFp;
      const restoreDiff = diffStoreFingerprints(
        baselineFp,
        buildStoreSyncFingerprints(imported.store),
      );
      if (restoreDiff.hasAnyChange) {
        await syncStoreDiffToCloud(currentUser, imported.store, restoreDiff);
        lastSyncedFpRef.current = buildStoreSyncFingerprints(imported.store);
      }
      saveKnownCloudThreadIds(currentUser.uid, imported.store.chat_threads ?? []);
      setLastSyncedAt(new Date().toISOString());
      setMessage({
        kind: 'ok',
        text: `Restored ${imported.store.textbooks.length} notebooks, ${imported.store.state_items.length} state items, ${(imported.store.plans ?? []).length} plans, ${imported.store.questions.length} questions, ${imported.store.sessions.length} sessions, and ${imported.store.chat_threads.length} chats.`,
      });
      return true;
    } catch (err: unknown) {
      setMessage({ kind: 'error', text: formatCloudError(err) });
      return false;
    } finally {
      setBusy(null);
    }
  }, [authReady, clearPushRetryTimer, setStore]);

  const retrySync = useCallback(async (): Promise<boolean> => {
    const currentUser = userRef.current;
    if (!currentUser) return false;
    pullRetryCountRef.current = 0;
    pushRetryCountRef.current = 0;
    if (hydratedForUidRef.current !== currentUser.uid) {
      setMessage(null);
      setPullRetryTick((t) => t + 1);
      return true;
    }
    return syncNow();
  }, [syncNow]);

  const dismissMessage = useCallback(() => {
    setMessage(null);
  }, []);

  const markThreadDeleted = useCallback((threadId: string) => {
    const uid = userRef.current?.uid ?? null;
    addDeletedThreadIds(uid, [threadId]);
    if (uid) {
      unmarkKnownCloudThreadIds(uid, [threadId]);
    }
  }, []);

  return {
    authReady,
    user,
    busy,
    lastSyncedAt,
    message,
    signIn,
    signOut,
    syncNow,
    restoreNow,
    retrySync,
    dismissMessage,
    markThreadDeleted,
  };
}
