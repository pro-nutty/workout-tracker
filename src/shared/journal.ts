import { integrateHeartRateSamples, roundTo } from './metrics.ts';
import type { RawHrReading } from './metrics.ts';
import type {
  BreathProtocol,
  ChallengeLevel,
  MindSessionMode,
  MindTimerType,
  RawRrBeat,
  StrengthSessionRound,
  TemplateId,
} from './types.ts';

export const JOURNAL_ID_REGEX = /^[a-zA-Z0-9_-]{8,80}$/;

export type JournalKind = 'strength' | 'mind';

export interface StrengthStartEvent {
  type: 'session_start';
  ts: string;
  journalId: string;
  kind: 'strength';
  startedAt: string;
  isSimulated: boolean;
  templateId: TemplateId;
  templateNameSnapshot: string;
  intervalSeconds: number;
  plannedRounds: number;
  initialRounds: StrengthSessionRound[];
}

export interface MindStartEvent {
  type: 'session_start';
  ts: string;
  journalId: string;
  kind: 'mind';
  startedAt: string;
  isSimulated: boolean;
  mode: MindSessionMode;
  protocol: BreathProtocol;
  targetBreathBpm: number | null;
  challengeLevel: ChallengeLevel;
  timerType: MindTimerType;
  plannedDurationSeconds: number | null;
}

export interface HrSampleEvent {
  type: 'hr_sample';
  ts: string;
  elapsedSecond: number;
  bpm: number;
  rrIntervalsMs?: number[];
  sensorContactDetected?: boolean | null;
}

export interface RrBatchEvent {
  type: 'rr_batch';
  ts: string;
  beats: RawRrBeat[];
}

export interface RoundStartEvent {
  type: 'round_start';
  ts: string;
  roundNumber: number;
  elapsedSecond: number;
  emomElapsedMs: number;
}

export interface RoundAdjustEvent {
  type: 'round_adjust';
  ts: string;
  roundNumber: number;
  completedReps: number;
  weightLbs: number;
  elapsedSecond: number;
}

export interface PauseResumeEvent {
  type: 'pause' | 'resume';
  ts: string;
  elapsedSecond: number;
  emomElapsedMs?: number;
}

export interface StrengthFinishEvent {
  type: 'session_finish';
  ts: string;
  kind: 'strength';
  endedAt: string;
  wallDurationSeconds: number;
  completedRounds: number;
  isPartial: boolean;
  rounds: StrengthSessionRound[];
}

export interface MindFinishEvent {
  type: 'session_finish';
  ts: string;
  kind: 'mind';
  endedAt: string;
  actualDurationSeconds: number;
  isPartial: boolean;
}

export interface SummaryEditEvent {
  type: 'summary_edit';
  ts: string;
  rounds?: StrengthSessionRound[];
  notes?: string;
}

export interface SaveAttemptFailedEvent {
  type: 'save_attempt_failed';
  ts: string;
  error: string;
}

export type WorkoutJournalEvent =
  | StrengthStartEvent
  | MindStartEvent
  | HrSampleEvent
  | RrBatchEvent
  | RoundStartEvent
  | RoundAdjustEvent
  | PauseResumeEvent
  | StrengthFinishEvent
  | MindFinishEvent
  | SummaryEditEvent
  | SaveAttemptFailedEvent;

export interface RecoveredStrengthSession {
  kind: 'strength';
  journalId: string;
  eventCount: number;
  lastEventAt: string;
  wasInterrupted: boolean;
  lastSaveError: string | null;
  templateId: TemplateId;
  templateNameSnapshot: string;
  startedAt: string;
  endedAt: string;
  wallDurationSeconds: number;
  plannedRounds: number;
  completedRounds: number;
  isPartial: boolean;
  isSimulated: boolean;
  notes: string;
  rounds: StrengthSessionRound[];
  rawHrReadings: RawHrReading[];
  previewTonnageLbs: number;
  previewAvgHr: number | null;
  sampleCount: number;
}

export interface RecoveredMindSession {
  kind: 'mind';
  journalId: string;
  eventCount: number;
  lastEventAt: string;
  wasInterrupted: boolean;
  lastSaveError: string | null;
  mode: MindSessionMode;
  protocol: BreathProtocol;
  targetBreathBpm: number | null;
  challengeLevel: ChallengeLevel;
  timerType: MindTimerType;
  plannedDurationSeconds: number | null;
  actualDurationSeconds: number;
  startedAt: string;
  endedAt: string;
  isPartial: boolean;
  isSimulated: boolean;
  notes: string;
  rawRrBeats: RawRrBeat[];
  sampleCount: number;
}

export type RecoveredJournalSession = RecoveredStrengthSession | RecoveredMindSession;

export function generateJournalId(kind: JournalKind): string {
  const prefix = kind === 'strength' ? 'str' : 'mnd';
  const stamp = new Date()
    .toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${stamp}_${rand}`;
}

/**
 * Parses an append-only NDJSON journal string, tolerating blank lines or a truncated
 * final line in case of abrupt process termination or power loss.
 */
export function parseNdjsonEvents(content: string): WorkoutJournalEvent[] {
  const events: WorkoutJournalEvent[] = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as WorkoutJournalEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        events.push(parsed);
      }
    } catch {
      // Ignore partial/corrupt trailing line so prior durable events are never lost
    }
  }
  return events;
}

/**
 * Deterministically reconstructs a saveable Strength or Mind session from raw journal events.
 * Works both for completed sessions (whose DB save failed) and mid-workout crashes/refreshes.
 */
export function reconstructJournalSession(
  journalId: string,
  events: WorkoutJournalEvent[],
): RecoveredJournalSession | null {
  if (events.length === 0) return null;

  const startEvt = events.find(
    (e): e is StrengthStartEvent | MindStartEvent => e.type === 'session_start',
  );
  if (!startEvt) return null;

  const lastEventAt = events[events.length - 1]?.ts || startEvt.startedAt;
  let lastSaveError: string | null = null;
  for (const e of events) {
    if (e.type === 'save_attempt_failed') {
      lastSaveError = e.error;
    }
  }

  if (startEvt.kind === 'strength') {
    const rounds: StrengthSessionRound[] = startEvt.initialRounds.map((r) => ({ ...r }));
    const rawHrReadings: RawHrReading[] = [];
    let highestRoundReached = 1;
    let maxElapsedSecond = 0;
    let notes = '';
    let finishEvt: StrengthFinishEvent | null = null;
    let latestSummaryRounds: StrengthSessionRound[] | null = null;

    for (const evt of events) {
      if (evt.type === 'hr_sample') {
        maxElapsedSecond = Math.max(maxElapsedSecond, evt.elapsedSecond);
        rawHrReadings.push({
          elapsedSecond: evt.elapsedSecond,
          bpm: evt.bpm,
          ...(evt.rrIntervalsMs && evt.rrIntervalsMs.length > 0
            ? { rrIntervalsMs: evt.rrIntervalsMs }
            : {}),
        });
      } else if (evt.type === 'round_start') {
        highestRoundReached = Math.max(highestRoundReached, evt.roundNumber);
        maxElapsedSecond = Math.max(maxElapsedSecond, evt.elapsedSecond);
      } else if (evt.type === 'round_adjust') {
        maxElapsedSecond = Math.max(maxElapsedSecond, evt.elapsedSecond);
        const idx = rounds.findIndex((r) => r.roundNumber === evt.roundNumber);
        if (idx >= 0 && !rounds[idx].isRest) {
          rounds[idx] = {
            ...rounds[idx],
            completedReps: evt.completedReps,
            weightLbs: evt.weightLbs,
            tonnageLbs: roundTo(evt.completedReps * evt.weightLbs, 2),
          };
        }
      } else if (evt.type === 'pause' || evt.type === 'resume') {
        maxElapsedSecond = Math.max(maxElapsedSecond, evt.elapsedSecond);
      } else if (evt.type === 'session_finish' && evt.kind === 'strength') {
        finishEvt = evt;
      } else if (evt.type === 'summary_edit') {
        if (typeof evt.notes === 'string') notes = evt.notes;
        if (Array.isArray(evt.rounds) && evt.rounds.length > 0) {
          latestSummaryRounds = evt.rounds.map((r) => ({
            ...r,
            tonnageLbs: r.isRest ? 0 : roundTo(r.completedReps * r.weightLbs, 2),
          }));
        }
      }
    }

    const wasInterrupted = finishEvt === null;
    const finalRounds = latestSummaryRounds
      ? latestSummaryRounds
      : finishEvt
        ? finishEvt.rounds.map((r) => ({
            ...r,
            tonnageLbs: r.isRest ? 0 : roundTo(r.completedReps * r.weightLbs, 2),
          }))
        : rounds.map((r) =>
            r.roundNumber > highestRoundReached
              ? { ...r, completedReps: 0, tonnageLbs: 0 }
              : r,
          );

    const startMs = new Date(startEvt.startedAt).getTime();
    const lastMs = new Date(lastEventAt).getTime();
    const fallbackWallSec = Math.max(
      1,
      maxElapsedSecond + 1,
      Number.isFinite(startMs) && Number.isFinite(lastMs)
        ? Math.round((lastMs - startMs) / 1000)
        : 1,
    );

    const wallDurationSeconds = finishEvt ? finishEvt.wallDurationSeconds : fallbackWallSec;
    const endedAt = finishEvt ? finishEvt.endedAt : lastEventAt;
    const completedRounds = finishEvt
      ? finishEvt.completedRounds
      : Math.min(startEvt.plannedRounds, highestRoundReached);
    const isPartial = finishEvt ? finishEvt.isPartial : true;

    const previewTonnageLbs = roundTo(
      finalRounds.reduce((acc, r) => acc + (r.isRest ? 0 : r.completedReps * r.weightLbs), 0),
      2,
    );
    const previewAvgHr =
      rawHrReadings.length > 0
        ? integrateHeartRateSamples(rawHrReadings, wallDurationSeconds).avgHr
        : null;

    return {
      kind: 'strength',
      journalId,
      eventCount: events.length,
      lastEventAt,
      wasInterrupted,
      lastSaveError,
      templateId: startEvt.templateId,
      templateNameSnapshot: startEvt.templateNameSnapshot,
      startedAt: startEvt.startedAt,
      endedAt,
      wallDurationSeconds,
      plannedRounds: startEvt.plannedRounds,
      completedRounds,
      isPartial,
      isSimulated: startEvt.isSimulated,
      notes,
      rounds: finalRounds,
      rawHrReadings,
      previewTonnageLbs,
      previewAvgHr,
      sampleCount: rawHrReadings.length,
    };
  }

  // Mind & Breath reconstruction
  const rawRrBeats: RawRrBeat[] = [];
  let maxElapsedMs = 0;
  let notes = '';
  let finishEvt: MindFinishEvent | null = null;

  for (const evt of events) {
    if (evt.type === 'rr_batch') {
      for (const b of evt.beats) {
        rawRrBeats.push({ elapsedMs: b.elapsedMs, rrMs: b.rrMs });
        if (b.elapsedMs > maxElapsedMs) maxElapsedMs = b.elapsedMs;
      }
    } else if (evt.type === 'session_finish' && evt.kind === 'mind') {
      finishEvt = evt;
    } else if (evt.type === 'summary_edit') {
      if (typeof evt.notes === 'string') notes = evt.notes;
    }
  }

  const wasInterrupted = finishEvt === null;
  const startMs = new Date(startEvt.startedAt).getTime();
  const lastMs = new Date(lastEventAt).getTime();
  const fallbackDurationSec = Math.max(
    1,
    Math.round(maxElapsedMs / 1000),
    Number.isFinite(startMs) && Number.isFinite(lastMs)
      ? Math.round((lastMs - startMs) / 1000)
      : 1,
  );

  return {
    kind: 'mind',
    journalId,
    eventCount: events.length,
    lastEventAt,
    wasInterrupted,
    lastSaveError,
    mode: startEvt.mode,
    protocol: startEvt.protocol,
    targetBreathBpm: startEvt.targetBreathBpm,
    challengeLevel: startEvt.challengeLevel,
    timerType: startEvt.timerType,
    plannedDurationSeconds: startEvt.plannedDurationSeconds,
    actualDurationSeconds: finishEvt ? finishEvt.actualDurationSeconds : fallbackDurationSec,
    startedAt: startEvt.startedAt,
    endedAt: finishEvt ? finishEvt.endedAt : lastEventAt,
    isPartial: finishEvt ? finishEvt.isPartial : true,
    isSimulated: startEvt.isSimulated,
    notes,
    rawRrBeats,
    sampleCount: rawRrBeats.length,
  };
}
