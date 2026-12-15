import fs from 'node:fs';
import path from 'node:path';
import {
  JOURNAL_ID_REGEX,
  parseNdjsonEvents,
  reconstructJournalSession,
} from '../shared/journal.ts';
import type { RecoveredJournalSession, WorkoutJournalEvent } from '../shared/journal.ts';

/**
 * Durable append-only NDJSON raw event log store for in-progress workouts.
 * Lives alongside SQLite (`<dirname(dbPath)>/workout-journal/<journalId>.ndjson`),
 * and is ONLY deleted after a session is confirmed persisted in SQLite (or explicitly discarded).
 */
export class WorkoutJournalStore {
  readonly journalDir: string | null;
  private readonly memoryLogs = new Map<string, string>();

  constructor(journalDir: string | null) {
    this.journalDir = journalDir;
    if (this.journalDir) {
      fs.mkdirSync(this.journalDir, { recursive: true });
    }
  }

  static forDatabasePath(dbPath: string): WorkoutJournalStore {
    if (dbPath === ':memory:') {
      return new WorkoutJournalStore(null);
    }
    return new WorkoutJournalStore(path.join(path.dirname(dbPath), 'workout-journal'));
  }

  isValidJournalId(journalId: string): boolean {
    return JOURNAL_ID_REGEX.test(journalId);
  }

  private getFilePath(journalId: string): string {
    if (!this.isValidJournalId(journalId)) {
      throw new Error(`Invalid journalId: ${journalId}`);
    }
    if (!this.journalDir) {
      throw new Error('Memory-only journal store has no file path');
    }
    return path.join(this.journalDir, `${journalId}.ndjson`);
  }

  appendEvents(journalId: string, events: WorkoutJournalEvent[]): number {
    if (!this.isValidJournalId(journalId)) {
      throw new Error('Invalid journalId');
    }
    if (events.length === 0) return 0;

    const lines = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;

    if (this.journalDir) {
      fs.mkdirSync(this.journalDir, { recursive: true });
      const filePath = this.getFilePath(journalId);
      fs.appendFileSync(filePath, lines, 'utf8');
    } else {
      const prev = this.memoryLogs.get(journalId) ?? '';
      this.memoryLogs.set(journalId, prev + lines);
    }
    return events.length;
  }

  readRawNdjson(journalId: string): string | null {
    if (!this.isValidJournalId(journalId)) return null;
    if (this.journalDir) {
      const filePath = this.getFilePath(journalId);
      if (!fs.existsSync(filePath)) return null;
      return fs.readFileSync(filePath, 'utf8');
    }
    return this.memoryLogs.get(journalId) ?? null;
  }

  listRecoveredSessions(): RecoveredJournalSession[] {
    const ids: string[] = [];
    if (this.journalDir) {
      if (!fs.existsSync(this.journalDir)) return [];
      for (const entry of fs.readdirSync(this.journalDir)) {
        if (!entry.endsWith('.ndjson')) continue;
        const id = entry.slice(0, -'.ndjson'.length);
        if (this.isValidJournalId(id)) {
          ids.push(id);
        }
      }
    } else {
      for (const id of this.memoryLogs.keys()) {
        ids.push(id);
      }
    }

    const recovered: RecoveredJournalSession[] = [];
    for (const id of ids) {
      const raw = this.readRawNdjson(id);
      if (!raw) continue;
      const events = parseNdjsonEvents(raw);
      const session = reconstructJournalSession(id, events);
      if (session) {
        recovered.push(session);
      }
    }

    return recovered.sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    );
  }

  deleteJournal(journalId: string): boolean {
    if (!this.isValidJournalId(journalId)) return false;
    if (this.journalDir) {
      const filePath = this.getFilePath(journalId);
      if (!fs.existsSync(filePath)) return false;
      fs.unlinkSync(filePath);
      return true;
    }
    return this.memoryLogs.delete(journalId);
  }
}
