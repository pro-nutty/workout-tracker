import type {
  CardioSessionSummary,
  MindSessionSummary,
  StrengthSessionSummary,
} from './types.ts';

export type ActivityRowKind = 'strength' | 'cardio' | 'mind';
export type StrengthDayBadge = 'A' | 'B' | 'AB' | null;
export type MindDayKind = 'breath' | 'meditation' | 'both' | null;

export interface ActivityDayCell {
  index: number; // 0..27
  dateKey: string; // Local YYYY-MM-DD
  date: Date; // Local noon to avoid DST shift
  weekdayLetter: string; // S, M, T, W, T, F, S
  shortDateLabel: string; // e.g. "Thu, Dec 10"
  dayOfMonth: number;
  isToday: boolean;
  strength: StrengthSessionSummary[];
  cardio: CardioSessionSummary[];
  mind: MindSessionSummary[];
  strengthBadge: StrengthDayBadge;
  mindKind: MindDayKind;
  hasAnyActivity: boolean;
}

export interface ActivityWeekBlock {
  weekIndex: number; // 0..3
  label: string; // e.g. "Nov 15" or "This Wk"
  rangeLabel: string; // e.g. "Nov 15 – 21"
  days: ActivityDayCell[];
}

export interface FourWeekActivityGrid {
  days: ActivityDayCell[];
  weeks: ActivityWeekBlock[];
  dateRangeLabel: string; // e.g. "Nov 15 – Dec 12"
  activeDays: number;
  totalSessions: number;
  totalMinutes: number;
  strengthDays: number;
  strengthCount: number;
  cardioDays: number;
  cardioCount: number;
  mindDays: number;
  mindCount: number;
  breathCount: number;
  meditationCount: number;
}

const WEEKDAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

/**
 * Formats a Date into a local calendar key (`YYYY-MM-DD`) so evening workouts
 * in US timezones never shift into the next UTC day.
 */
export function toLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatMonthDay(date: Date): string {
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatShortWeekdayDate(date: Date): string {
  return date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

function sortByIsoDesc<T>(items: T[], getIso: (item: T) => string): T[] {
  return [...items].sort((a, b) => new Date(getIso(b)).getTime() - new Date(getIso(a)).getTime());
}

/**
 * Builds a rolling 28-day (4 × 7-day) activity matrix ending on `now` (local date)
 * across Strength, Cardio, and combined Mind & Breath sessions.
 */
export function buildFourWeekActivityGrid(params: {
  strengthSessions: StrengthSessionSummary[];
  cardioSessions: CardioSessionSummary[];
  mindSessions: MindSessionSummary[];
  showSimulated?: boolean;
  now?: Date;
}): FourWeekActivityGrid {
  const {
    strengthSessions,
    cardioSessions,
    mindSessions,
    showSimulated = false,
    now = new Date(),
  } = params;

  // Anchor at local noon so subtracting N days is immune to DST 23h/25h transitions
  const todayNoon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0);
  const todayKey = toLocalDateKey(todayNoon);

  const dayMap = new Map<string, ActivityDayCell>();
  const days: ActivityDayCell[] = [];

  for (let i = 0; i < 28; i++) {
    const offset = 27 - i;
    const d = new Date(
      todayNoon.getFullYear(),
      todayNoon.getMonth(),
      todayNoon.getDate() - offset,
      12,
      0,
      0,
      0,
    );
    const dateKey = toLocalDateKey(d);
    const cell: ActivityDayCell = {
      index: i,
      dateKey,
      date: d,
      weekdayLetter: WEEKDAY_LETTERS[d.getDay()],
      shortDateLabel: formatShortWeekdayDate(d),
      dayOfMonth: d.getDate(),
      isToday: dateKey === todayKey,
      strength: [],
      cardio: [],
      mind: [],
      strengthBadge: null,
      mindKind: null,
      hasAnyActivity: false,
    };
    days.push(cell);
    dayMap.set(dateKey, cell);
  }

  let totalDurationSec = 0;

  // 1. Bucket Strength
  for (const s of strengthSessions) {
    if (!showSimulated && s.isSimulated) continue;
    const dt = new Date(s.startedAt);
    if (Number.isNaN(dt.getTime())) continue;
    const cell = dayMap.get(toLocalDateKey(dt));
    if (!cell) continue;
    cell.strength.push(s);
    totalDurationSec += Math.max(0, s.wallDurationSeconds || 0);
  }

  // 2. Bucket Cardio
  for (const c of cardioSessions) {
    const dt = new Date(c.performedAt);
    if (Number.isNaN(dt.getTime())) continue;
    const cell = dayMap.get(toLocalDateKey(dt));
    if (!cell) continue;
    cell.cardio.push(c);
    totalDurationSec += Math.max(0, (c.workTimeTenths || 0) / 10);
  }

  // 3. Bucket Mind & Breath (combined Row 3)
  for (const m of mindSessions) {
    if (!showSimulated && m.isSimulated) continue;
    const dt = new Date(m.startedAt);
    if (Number.isNaN(dt.getTime())) continue;
    const cell = dayMap.get(toLocalDateKey(dt));
    if (!cell) continue;
    cell.mind.push(m);
    totalDurationSec += Math.max(0, m.actualDurationSeconds || 0);
  }

  let activeDays = 0;
  let strengthDays = 0;
  let strengthCount = 0;
  let cardioDays = 0;
  let cardioCount = 0;
  let mindDays = 0;
  let mindCount = 0;
  let breathCount = 0;
  let meditationCount = 0;

  for (const cell of days) {
    if (cell.strength.length > 0) {
      cell.strength = sortByIsoDesc(cell.strength, (s) => s.startedAt);
      const hasA = cell.strength.some((s) => s.templateId === 'A');
      const hasB = cell.strength.some((s) => s.templateId === 'B');
      cell.strengthBadge = hasA && hasB ? 'AB' : hasA ? 'A' : 'B';
      strengthDays += 1;
      strengthCount += cell.strength.length;
    }

    if (cell.cardio.length > 0) {
      cell.cardio = sortByIsoDesc(cell.cardio, (c) => c.performedAt);
      cardioDays += 1;
      cardioCount += cell.cardio.length;
    }

    if (cell.mind.length > 0) {
      cell.mind = sortByIsoDesc(cell.mind, (m) => m.startedAt);
      const hasBreath = cell.mind.some((m) => m.mode === 'breath');
      const hasMed = cell.mind.some((m) => m.mode === 'meditation');
      cell.mindKind = hasBreath && hasMed ? 'both' : hasBreath ? 'breath' : 'meditation';
      mindDays += 1;
      mindCount += cell.mind.length;
      for (const m of cell.mind) {
        if (m.mode === 'breath') breathCount += 1;
        else meditationCount += 1;
      }
    }

    cell.hasAnyActivity =
      cell.strength.length > 0 || cell.cardio.length > 0 || cell.mind.length > 0;
    if (cell.hasAnyActivity) activeDays += 1;
  }

  const weeks: ActivityWeekBlock[] = [0, 1, 2, 3].map((weekIndex) => {
    const slice = days.slice(weekIndex * 7, weekIndex * 7 + 7);
    const first = slice[0].date;
    const last = slice[slice.length - 1].date;
    const startLabel = formatMonthDay(first);
    const endLabel =
      first.getMonth() === last.getMonth() ? String(last.getDate()) : formatMonthDay(last);
    return {
      weekIndex,
      label: weekIndex === 3 ? 'This Wk' : startLabel,
      rangeLabel: `${startLabel} – ${endLabel}`,
      days: slice,
    };
  });

  const dateRangeLabel = `${formatMonthDay(days[0].date)} – ${formatMonthDay(days[27].date)}`;

  return {
    days,
    weeks,
    dateRangeLabel,
    activeDays,
    totalSessions: strengthCount + cardioCount + mindCount,
    totalMinutes: Math.round(totalDurationSec / 60),
    strengthDays,
    strengthCount,
    cardioDays,
    cardioCount,
    mindDays,
    mindCount,
    breathCount,
    meditationCount,
  };
}
