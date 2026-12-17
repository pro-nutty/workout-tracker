import { deleteDoc, doc, setDoc } from 'firebase/firestore';
import {
  JOURNAL_ID_REGEX,
  parseNdjsonEvents,
  reconstructJournalSession,
} from '../../shared/journal.ts';
import type { RecoveredJournalSession, WorkoutJournalEvent } from '../../shared/journal.ts';
import { firestoreDb } from './firebase.ts';

const LOCAL_STORAGE_ROOT = 'ergon:journal:';
const LOCAL_THROTTLE_MS = 1500;
const REMOTE_FLUSH_INTERVAL_MS = 5000;
const MAX_CLOUD_NDJSON_BYTES = 490_000;

let activeJournalUid = 'anonymous';

export function setJournalUser(uid: string | null): void {
  activeJournalUid = uid || 'anonymous';
}

function getUserStoragePrefix(): string {
  return `${LOCAL_STORAGE_ROOT}${activeJournalUid}:`;
}

export type JournalSyncStatus = 'synced' | 'buffering' | 'local_only';

function safeLocalStorageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore quota/private-mode errors; Firestore journal remains active
  }
}

function safeLocalStorageRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage access errors
  }
}

export function deleteLocalJournal(journalId: string): void {
  safeLocalStorageRemove(`${getUserStoragePrefix()}${journalId}`);
}

export function readLocalRawNdjson(journalId: string): string | null {
  return safeLocalStorageGet(`${getUserStoragePrefix()}${journalId}`);
}

export function listLocalRecoveredJournals(): RecoveredJournalSession[] {
  const recovered: RecoveredJournalSession[] = [];
  const prefix = getUserStoragePrefix();
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const journalId = key.slice(prefix.length);
      if (!JOURNAL_ID_REGEX.test(journalId)) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const events = parseNdjsonEvents(raw);
      const session = reconstructJournalSession(journalId, events);
      if (session) {
        recovered.push(session);
      }
    }
  } catch {
    return [];
  }
  return recovered.sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
  );
}

/**
 * Merges cloud Firestore journals and browser localStorage journals by journalId,
 * keeping whichever copy captured more raw events (e.g., if offline mid-workout).
 */
export function mergePendingJournals(
  serverJournals: RecoveredJournalSession[],
  localJournals: RecoveredJournalSession[],
): RecoveredJournalSession[] {
  const byId = new Map<string, RecoveredJournalSession>();
  for (const s of serverJournals) {
    byId.set(s.journalId, s);
  }
  for (const local of localJournals) {
    const existing = byId.get(local.journalId);
    if (!existing || local.eventCount > existing.eventCount) {
      byId.set(local.journalId, local);
    }
  }
  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
  );
}

/**
 * Dual-layer durable workout event journal writer:
 *  1. Writes raw NDJSON to user-scoped browser localStorage (immediate on lifecycle events, <=1.5s on 1Hz ticks)
 *  2. Periodically syncs snapshot to Firestore (`users/{uid}/pendingJournals/{journalId}`, backed by IndexedDB cache)
 *  3. NEVER deletes either copy until explicitly confirmed saved in Firestore (or explicitly discarded).
 */
export class WorkoutJournalWriter {
  readonly journalId: string;
  private allEvents: WorkoutJournalEvent[] = [];
  private dirtyRemote = false;
  private flushing = false;
  private flushTimer: number | null = null;
  private lastLocalSaveMs = 0;
  private closed = false;
  private onStatusChange?: (status: JournalSyncStatus) => void;

  constructor(journalId: string, opts?: { onStatusChange?: (status: JournalSyncStatus) => void }) {
    this.journalId = journalId;
    this.onStatusChange = opts?.onStatusChange;

    const existingRaw = readLocalRawNdjson(journalId);
    if (existingRaw) {
      this.allEvents = parseNdjsonEvents(existingRaw);
    }

    this.flushTimer = window.setInterval(() => {
      if (!this.closed && this.dirtyRemote) {
        void this.flushRemote();
      }
    }, REMOTE_FLUSH_INTERVAL_MS);
  }

  record(event: WorkoutJournalEvent, opts?: { immediate?: boolean }): void {
    if (this.closed) return;
    this.allEvents.push(event);
    this.dirtyRemote = true;

    const now = performance.now();
    if (opts?.immediate || now - this.lastLocalSaveMs >= LOCAL_THROTTLE_MS) {
      this.flushLocalNow();
    }

    if (opts?.immediate) {
      void this.flushRemote();
    } else {
      this.onStatusChange?.('buffering');
    }
  }

  flushLocalNow(): void {
    if (this.allEvents.length === 0) return;
    const ndjson = `${this.allEvents.map((e) => JSON.stringify(e)).join('\n')}\n`;
    safeLocalStorageSet(`${getUserStoragePrefix()}${this.journalId}`, ndjson);
    this.lastLocalSaveMs = performance.now();
  }

  async flushRemote(): Promise<boolean> {
    if (this.closed || this.flushing || !this.dirtyRemote) {
      return true;
    }
    if (!activeJournalUid || activeJournalUid === 'anonymous') {
      this.onStatusChange?.('local_only');
      return false;
    }
    const startEvent = this.allEvents.find((e) => e.type === 'session_start');
    if (!startEvent) {
      return false;
    }

    this.flushing = true;
    this.dirtyRemote = false;
    try {
      const ndjson = `${this.allEvents.map((e) => JSON.stringify(e)).join('\n')}\n`;
      if (ndjson.length > MAX_CLOUD_NDJSON_BYTES) {
        this.onStatusChange?.('local_only');
        return false;
      }

      const kind = startEvent.kind;
      const startedAt = startEvent.startedAt;

      await setDoc(doc(firestoreDb, 'users', activeJournalUid, 'pendingJournals', this.journalId), {
        journalId: this.journalId,
        kind,
        startedAt,
        updatedAt: new Date().toISOString(),
        eventsNdjson: ndjson,
      });

      this.onStatusChange?.(this.dirtyRemote ? 'buffering' : 'synced');
      return true;
    } catch {
      this.dirtyRemote = true;
      this.onStatusChange?.('local_only');
      return false;
    } finally {
      this.flushing = false;
    }
  }

  flushOnPageHide(): void {
    if (this.closed) return;
    this.flushLocalNow();
    if (this.dirtyRemote) {
      void this.flushRemote();
    }
  }

  markSavedAndCleanupLocal(): void {
    this.stop();
    deleteLocalJournal(this.journalId);
  }

  async discardAndCleanupEverywhere(): Promise<void> {
    this.stop();
    deleteLocalJournal(this.journalId);
    if (activeJournalUid && activeJournalUid !== 'anonymous') {
      try {
        await deleteDoc(
          doc(firestoreDb, 'users', activeJournalUid, 'pendingJournals', this.journalId),
        );
      } catch {
        // Ignore if offline
      }
    }
  }

  stop(): void {
    this.closed = true;
    if (this.flushTimer !== null) {
      window.clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }
}
