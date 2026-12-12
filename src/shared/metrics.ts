import type {
  CardioCategory,
  CardioCategoryFilter,
  CardioDurationBucket,
  CardioSessionSummary,
  DateRangeFilter,
  KpiSummary,
  StrengthFilterTemplate,
  StrengthHrSample,
  StrengthSessionSummary,
  WorkoutTemplateSlot,
} from './types.ts';

export interface RawHrReading {
  elapsedSecond: number;
  bpm: number;
  rrIntervalsMs?: number[];
}

export interface IntegratedHeartRateResult {
  samples: StrengthHrSample[];
  totalHeartbeats: number;
  avgHr: number;
  bleDropoutSeconds: number;
  exceededDropoutWarning: boolean;
}

export const BLE_DROPOUT_WARNING_SECONDS = 60;

/**
 * Calculates planned tonnage for an alternating rotation template across `totalRounds`.
 */
export function calculateTemplateTargetTonnage(
  slots: Pick<WorkoutTemplateSlot, 'targetReps' | 'weightLbs' | 'isRest'>[],
  totalRounds: number,
): number {
  if (slots.length === 0 || totalRounds <= 0) return 0;
  let total = 0;
  for (let r = 0; r < totalRounds; r++) {
    const slot = slots[r % slots.length];
    if (!slot.isRest) {
      total += slot.targetReps * slot.weightLbs;
    }
  }
  return roundTo(total, 2);
}

/**
 * Counts how many rounds a specific slot index will execute across `totalRounds`.
 */
export function countSlotRounds(slotIndex: number, slotCount: number, totalRounds: number): number {
  if (slotCount <= 0 || totalRounds <= 0 || slotIndex < 0 || slotIndex >= slotCount) return 0;
  const fullCycles = Math.floor(totalRounds / slotCount);
  const remainder = totalRounds % slotCount;
  return fullCycles + (slotIndex < remainder ? 1 : 0);
}

/**
 * Integrates 1Hz BPM across wall-clock elapsed seconds [0 .. wallDurationSeconds - 1].
 * Missing seconds (BLE signal dropouts) are linearly interpolated between neighboring readings
 * (or held from nearest reading at boundaries) so dropped packets never undercount heartbeats
 * or artificially inflate lbs/beat.
 */
export function integrateHeartRateSamples(
  rawReadings: RawHrReading[],
  wallDurationSeconds: number,
): IntegratedHeartRateResult {
  const duration = Math.max(1, Math.round(wallDurationSeconds));
  if (rawReadings.length === 0) {
    throw new Error('At least one heart rate reading is required to compute cardiac cost.');
  }

  // Deduplicate by second (keep latest reading per second, merge RR intervals)
  const bySecond = new Map<number, { bpm: number; rrIntervalsMs: number[] }>();
  for (const reading of rawReadings) {
    const sec = Math.min(duration - 1, Math.max(0, Math.floor(reading.elapsedSecond)));
    const existing = bySecond.get(sec);
    const mergedRr = [
      ...(existing?.rrIntervalsMs ?? []),
      ...(reading.rrIntervalsMs ?? []),
    ];
    bySecond.set(sec, { bpm: reading.bpm, rrIntervalsMs: mergedRr });
  }

  const knownSeconds = Array.from(bySecond.keys()).sort((a, b) => a - b);
  const firstKnownSec = knownSeconds[0];
  const lastKnownSec = knownSeconds[knownSeconds.length - 1];

  const samples: StrengthHrSample[] = new Array(duration);
  let bleDropoutSeconds = 0;

  // Fill leading gap before first reading
  const firstBpm = bySecond.get(firstKnownSec)!.bpm;
  for (let s = 0; s < firstKnownSec; s++) {
    samples[s] = { elapsedSecond: s, bpm: firstBpm, isInterpolated: true };
    bleDropoutSeconds++;
  }

  // Fill known points and linearly interpolate internal gaps
  for (let i = 0; i < knownSeconds.length; i++) {
    const curSec = knownSeconds[i];
    const curEntry = bySecond.get(curSec)!;
    samples[curSec] = {
      elapsedSecond: curSec,
      bpm: roundTo(curEntry.bpm, 1),
      isInterpolated: false,
      ...(curEntry.rrIntervalsMs.length > 0 ? { rrIntervalsMs: curEntry.rrIntervalsMs } : {}),
    };

    if (i < knownSeconds.length - 1) {
      const nextSec = knownSeconds[i + 1];
      const nextBpm = bySecond.get(nextSec)!.bpm;
      const gapSpan = nextSec - curSec;
      // Note: slight 1-second jitter isn't a real BLE dropout; gaps >= 2 missing seconds count toward dropout
      const isTrueDropout = gapSpan - 1 >= 2;
      for (let s = curSec + 1; s < nextSec; s++) {
        const ratio = (s - curSec) / gapSpan;
        const interpBpm = curEntry.bpm + (nextBpm - curEntry.bpm) * ratio;
        samples[s] = {
          elapsedSecond: s,
          bpm: roundTo(interpBpm, 1),
          isInterpolated: true,
        };
        if (isTrueDropout) {
          bleDropoutSeconds++;
        }
      }
    }
  }

  // Fill trailing gap after last reading
  const lastBpm = bySecond.get(lastKnownSec)!.bpm;
  const trailingMissing = duration - 1 - lastKnownSec;
  for (let s = lastKnownSec + 1; s < duration; s++) {
    samples[s] = { elapsedSecond: s, bpm: roundTo(lastBpm, 1), isInterpolated: true };
    if (trailingMissing >= 2) {
      bleDropoutSeconds++;
    }
  }

  let totalBeats = 0;
  let sumBpm = 0;
  for (const sample of samples) {
    totalBeats += sample.bpm / 60;
    sumBpm += sample.bpm;
  }

  const avgHr = sumBpm / samples.length;

  return {
    samples,
    totalHeartbeats: roundTo(totalBeats, 2),
    avgHr: roundTo(avgHr, 1),
    bleDropoutSeconds,
    exceededDropoutWarning: bleDropoutSeconds > BLE_DROPOUT_WARNING_SECONDS,
  };
}

export function calculateStrengthYield(tonnageLbs: number, totalHeartbeats: number): number {
  if (totalHeartbeats <= 0 || tonnageLbs <= 0) return 0;
  return roundTo(tonnageLbs / totalHeartbeats, 3);
}

/**
 * Classifies Concept2 API or CSV workout_type into 'steady_state' vs 'intervals'.
 */
export function classifyConcept2WorkoutType(workoutType: string): CardioCategory {
  const normalized = workoutType.trim().toLowerCase();
  if (normalized.includes('interval')) {
    return 'intervals';
  }
  return 'steady_state';
}

export interface CardioYieldCalculation {
  missingHr: boolean;
  totalHeartbeats: number | null;
  yieldMPerBeat: number | null;
}

/**
 * Computes m/beat from Concept2 work distance (meters), work time (tenths of a second), and average work HR.
 */
export function calculateCardioYield(
  workDistanceM: number,
  workTimeTenths: number,
  avgHr: number | null | undefined,
): CardioYieldCalculation {
  if (!avgHr || avgHr <= 0 || workTimeTenths <= 0 || workDistanceM <= 0) {
    return {
      missingHr: true,
      totalHeartbeats: null,
      yieldMPerBeat: null,
    };
  }

  const workSeconds = workTimeTenths / 10;
  const workMinutes = workSeconds / 60;
  const totalHeartbeats = avgHr * workMinutes;
  const yieldMPerBeat = workDistanceM / totalHeartbeats;

  return {
    missingHr: false,
    totalHeartbeats: roundTo(totalHeartbeats, 2),
    yieldMPerBeat: roundTo(yieldMPerBeat, 3),
  };
}

export function filterByDateRange<T>(
  items: T[],
  getIsoDate: (item: T) => string,
  range: DateRangeFilter,
  nowMs: number = Date.now(),
): T[] {
  if (range === 'ALL') return items;
  const daysMap: Record<Exclude<DateRangeFilter, 'ALL'>, number> = {
    '30D': 30,
    '90D': 90,
    '6M': 183,
  };
  const cutoffMs = nowMs - daysMap[range] * 24 * 60 * 60 * 1000;
  return items.filter((item) => new Date(getIsoDate(item)).getTime() >= cutoffMs);
}

export function filterCardioSessions(
  sessions: CardioSessionSummary[],
  opts: {
    category: CardioCategoryFilter;
    durationBucket: CardioDurationBucket;
    zone2Only: boolean;
    maxZone2Hr: number;
    dateRange: DateRangeFilter;
  },
  nowMs: number = Date.now(),
): CardioSessionSummary[] {
  const valid = sessions.filter((s) => !s.missingHr && s.yieldMPerBeat !== null);
  const byCategory = valid.filter((s) => {
    if (opts.zone2Only) {
      return s.category === 'steady_state' && s.avgHr !== null && s.avgHr <= opts.maxZone2Hr;
    }
    if (opts.category === 'ALL') return true;
    return s.category === opts.category;
  });

  const byDuration = byCategory.filter((s) => {
    if (opts.durationBucket === 'ALL') return true;
    const minutes = s.workTimeTenths / 10 / 60;
    if (opts.durationBucket === 'UNDER_20M') return minutes < 20;
    if (opts.durationBucket === '20M_TO_45M') return minutes >= 20 && minutes <= 45;
    return minutes > 45;
  });

  return filterByDateRange(byDuration, (s) => s.performedAt, opts.dateRange, nowMs);
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Strength KPI strip computation:
 * - Selects latest session matching `templateFilter` (ALL, A, or B).
 * - Always compares against the trailing 30-day rolling average of FULL, NON-SIMULATED sessions
 *   from THAT SAME TEMPLATE (`templateId`), excluding `Partial` and `Simulated` sessions from the baseline.
 */
export function computeStrengthKpi(
  allSessions: StrengthSessionSummary[],
  templateFilter: StrengthFilterTemplate,
  showSimulated: boolean,
): KpiSummary {
  const visible = allSessions
    .filter((s) => (showSimulated ? true : !s.isSimulated))
    .filter((s) => (templateFilter === 'ALL' ? true : s.templateId === templateFilter))
    .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime());

  if (visible.length === 0) {
    return {
      latestYield: null,
      latestLabel: null,
      rolling30dAvg: null,
      deltaAbs: null,
      deltaPct: null,
      baselineCount: 0,
      primaryStatLabel: 'Tonnage',
      primaryStatValue: '—',
      avgHr: null,
      durationSeconds: null,
    };
  }

  const latest = visible[visible.length - 1];
  const latestTime = new Date(latest.startedAt).getTime();
  const windowStart = latestTime - THIRTY_DAYS_MS;

  // Baseline: strictly same templateId, non-partial, non-simulated, prior 30 days
  const baselineSessions = allSessions.filter((s) => {
    if (s.id === latest.id) return false;
    if (s.templateId !== latest.templateId) return false;
    if (s.isPartial || s.isSimulated) return false;
    const t = new Date(s.startedAt).getTime();
    return t >= windowStart && t <= latestTime;
  });

  let rolling30dAvg: number | null = null;
  let deltaAbs: number | null = null;
  let deltaPct: number | null = null;

  if (baselineSessions.length > 0) {
    const avg =
      baselineSessions.reduce((acc, s) => acc + s.yieldLbsPerBeat, 0) / baselineSessions.length;
    rolling30dAvg = roundTo(avg, 3);
    deltaAbs = roundTo(latest.yieldLbsPerBeat - avg, 3);
    deltaPct = avg > 0 ? roundTo(((latest.yieldLbsPerBeat - avg) / avg) * 100, 1) : null;
  }

  return {
    latestYield: latest.yieldLbsPerBeat,
    latestLabel: `Workout ${latest.templateId}`,
    rolling30dAvg,
    deltaAbs,
    deltaPct,
    baselineCount: baselineSessions.length,
    primaryStatLabel: 'Tonnage',
    primaryStatValue: `${Math.round(latest.totalTonnageLbs).toLocaleString()} lbs`,
    avgHr: latest.avgHr,
    durationSeconds: latest.wallDurationSeconds,
  };
}

/**
 * Cardio KPI strip computation:
 * - Operates on sessions matching the active Cardio Type / Duration / Zone 2 filters (across all dates so
 *   trailing 30-day window from the latest matching session isn't truncated by a chart zoom).
 */
export function computeCardioKpi(matchingFilterSessions: CardioSessionSummary[]): KpiSummary {
  const sorted = [...matchingFilterSessions]
    .filter((s) => !s.missingHr && s.yieldMPerBeat !== null)
    .sort((a, b) => new Date(a.performedAt).getTime() - new Date(b.performedAt).getTime());

  if (sorted.length === 0) {
    return {
      latestYield: null,
      latestLabel: null,
      rolling30dAvg: null,
      deltaAbs: null,
      deltaPct: null,
      baselineCount: 0,
      primaryStatLabel: 'Distance',
      primaryStatValue: '—',
      avgHr: null,
      durationSeconds: null,
    };
  }

  const latest = sorted[sorted.length - 1];
  const latestYield = latest.yieldMPerBeat!;
  const latestTime = new Date(latest.performedAt).getTime();
  const windowStart = latestTime - THIRTY_DAYS_MS;

  const baseline = sorted.filter((s) => {
    if (s.id === latest.id) return false;
    const t = new Date(s.performedAt).getTime();
    return t >= windowStart && t <= latestTime;
  });

  let rolling30dAvg: number | null = null;
  let deltaAbs: number | null = null;
  let deltaPct: number | null = null;

  if (baseline.length > 0) {
    const avg = baseline.reduce((acc, s) => acc + (s.yieldMPerBeat ?? 0), 0) / baseline.length;
    rolling30dAvg = roundTo(avg, 3);
    deltaAbs = roundTo(latestYield - avg, 3);
    deltaPct = avg > 0 ? roundTo(((latestYield - avg) / avg) * 100, 1) : null;
  }

  return {
    latestYield,
    latestLabel: latest.category === 'intervals' ? 'Intervals' : 'Steady State',
    rolling30dAvg,
    deltaAbs,
    deltaPct,
    baselineCount: baseline.length,
    primaryStatLabel: 'Distance',
    primaryStatValue: `${latest.workDistanceM.toLocaleString()} m`,
    avgHr: latest.avgHr,
    durationSeconds: Math.round(latest.workTimeTenths / 10),
  };
}

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function formatDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

/**
 * Formats an ISO timestamp into a concise relative calendar-day label ("today", "1 day ago", "N days ago").
 */
export function formatDaysAgo(isoDate: string, nowMs: number = Date.now()): string {
  const target = new Date(isoDate);
  const now = new Date(nowMs);
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();
  const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.max(0, Math.round((startOfNow - startOfTarget) / 86_400_000));
  if (diffDays === 0) return 'today';
  if (diffDays === 1) return '1 day ago';
  return `${diffDays} days ago`;
}

export function formatShortStrengthDesc(session: StrengthSessionSummary): string {
  const partialTag = session.isPartial ? ' (Partial)' : '';
  const tonnage = `${Math.round(session.totalTonnageLbs).toLocaleString()} lbs`;
  const yieldStr = `${session.yieldLbsPerBeat.toFixed(2)} lbs/beat`;
  return `${session.templateNameSnapshot}${partialTag} · ${tonnage} · ${yieldStr}`;
}

export function formatShortCardioDesc(session: CardioSessionSummary): string {
  const kind = session.category === 'intervals' ? 'Intervals' : 'Steady';
  const duration = formatDuration(Math.round(session.workTimeTenths / 10));
  const yieldStr =
    session.yieldMPerBeat !== null ? ` · ${session.yieldMPerBeat.toFixed(2)} m/beat` : '';
  return `${session.workDistanceM.toLocaleString()}m ${kind} (${duration})${yieldStr}`;
}
