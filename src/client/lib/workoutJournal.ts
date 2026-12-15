import {
  JOURNAL_ID_REGEX,
  parseNdjsonEvents,
  reconstructJournalSession,
} from '../../shared/journal.ts';
import type { RecoveredJournalSession, WorkoutJournalEvent } from '../../shared/journal.ts';

const LOCAL_STORAGE_PREFIX = 'ergon:journal:';
const LOCAL_THROTTLE_MS = 1500;
const REMOTE_FLUSH_INTERVAL_MS = 3000;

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
    // Ignore quota/private-mode errors; server NDJSON journal remains active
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
  safeLocalStorageRemove(`${LOCAL_STORAGE_PREFIX}${journalId}`);
}

export function readLocalRawNdjson(journalId: string): string | null {
  return safeLocalStorageGet(`${LOCAL_STORAGE_PREFIX}${journalId}`);
}

export function listLocalRecoveredJournals(): RecoveredJournalSession[] {
  const recovered: RecoveredJournalSession[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(LOCAL_STORAGE_PREFIX)) continue;
      const journalId = key.slice(LOCAL_STORAGE_PREFIX.length);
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
 * Merges server NDJSON journals and browser localStorage journals by journalId,
 * keeping whichever copy captured more raw events (e.g., if the server restarted mid-workout).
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
 *  1. Writes raw NDJSON to browser localStorage (immediate on lifecycle events, <=1.5s on 1Hz HR ticks)
 *  2. Appends raw events to server NDJSON file (`POST /api/journals/:id/events`) every 3s & immediately
 *     on lifecycle events, retrying automatically if the local server temporarily restarts.
 *  3. Flushes buffered events synchronously + via `navigator.sendBeacon` on `pagehide`/`beforeunload`.
 *  4. NEVER deletes either copy until explicitly confirmed saved in SQLite (or explicitly discarded).
 */
export class WorkoutJournalWriter {
  readonly journalId: string;
  private allEvents: WorkoutJournalEvent[] = [];
  private pendingRemote: WorkoutJournalEvent[] = [];
  private flushing = false;
  private flushTimer: number | null = null;
  private lastLocalSaveMs = 0;
  private closed = false;
  private onStatusChange?: (status: JournalSyncStatus) => void;

  constructor(journalId: string, opts?: { onStatusChange?: (status: JournalSyncStatus) => void }) {
    this.journalId = journalId;
    this.onStatusChange = opts?.onStatusChange;

    // Seed from existing localStorage if resuming/editing a recovered journal
    const existingRaw = readLocalRawNdjson(journalId);
    if (existingRaw) {
      this.allEvents = parseNdjsonEvents(existingRaw);
    }

    this.flushTimer = window.setInterval(() => {
      if (!this.closed && this.pendingRemote.length > 0) {
        void this.flushRemote();
      }
    }, REMOTE_FLUSH_INTERVAL_MS);
  }

  record(event: WorkoutJournalEvent, opts?: { immediate?: boolean }): void {
    if (this.closed) return;
    this.allEvents.push(event);
    this.pendingRemote.push(event);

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
    safeLocalStorageSet(`${LOCAL_STORAGE_PREFIX}${this.journalId}`, ndjson);
    this.lastLocalSaveMs = performance.now();
  }

  async flushRemote(): Promise<boolean> {
    if (this.closed || this.flushing || this.pendingRemote.length === 0) {
      return true;
    }
    this.flushing = true;
    const batch = this.pendingRemote.slice();
    try {
      const resp = await fetch(`/api/journals/${encodeURIComponent(this.journalId)}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: batch }),
      });
      if (!resp.ok) {
        this.onStatusChange?.('local_only');
        return false;
      }
      // Remove only the exact acknowledged prefix so newly arrived events stay queued
      this.pendingRemote.splice(0, batch.length);
      this.onStatusChange?.(this.pendingRemote.length === 0 ? 'synced' : 'buffering');
      return true;
    } catch {
      this.onStatusChange?.('local_only');
      return false;
    } finally {
      this.flushing = false;
    }
  }

  flushOnPageHide(): void {
    if (this.closed) return;
    this.flushLocalNow();
    if (this.pendingRemote.length === 0) return;
    try {
      const payload = JSON.stringify({ events: this.pendingRemote });
      const blob = new Blob([payload], { type: 'application/json' });
      const sent = navigator.sendBeacon(
        `/api/journals/${encodeURIComponent(this.journalId)}/events`,
        blob,
      );
      if (sent) {
        this.pendingRemote = [];
      }
    } catch {
      // localStorage already holds the complete copy
    }
  }

  /**
   * Called ONLY after the database save endpoint returns a confirmed saved session ID.
   * Server has already deleted its NDJSON file after verifying SQLite persistence.
   */
  markSavedAndCleanupLocal(): void {
    this.stop();
    deleteLocalJournal(this.journalId);
  }

  /**
   * Called ONLY when the user explicitly clicks "Discard Without Saving".
   */
  async discardAndCleanupEverywhere(): Promise<void> {
    this.stop();
    deleteLocalJournal(this.journalId);
    try {
      await fetch(`/api/journals/${encodeURIComponent(this.journalId)}`, {
        method: 'DELETE',
      });
    } catch {
      // Ignore if server offline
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
