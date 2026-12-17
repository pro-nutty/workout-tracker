import { calculateCardioYield, classifyConcept2WorkoutType } from './metrics.ts';
import type { CardioCategory } from './types.ts';

export interface Concept2ApiResult {
  id: number | string;
  date: string;
  timezone?: string | null;
  type?: string;
  distance: number;
  time: number; // tenths of a second
  rest_time?: number | null;
  workout_type?: string | null;
  comments?: string | null;
  heart_rate?: {
    average?: number | string | null;
    max?: number | string | null;
  } | null;
}

export interface UpsertCardioSessionInput {
  concept2ResultId: string;
  performedAt: string;
  workoutType: string;
  category: CardioCategory;
  workDistanceM: number;
  workTimeTenths: number;
  restTimeTenths: number;
  avgHr: number | null;
  maxHr: number | null;
  totalHeartbeats: number | null;
  yieldMPerBeat: number | null;
  missingHr: boolean;
  source: 'api' | 'csv';
  notes: string;
  rawJson: string | null;
}

export function getConcept2BaseUrl(env: 'production' | 'development'): string {
  return env === 'development' ? 'https://log-dev.concept2.com' : 'https://log.concept2.com';
}

export function buildConcept2AuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  environment: 'production' | 'development';
  state?: string;
}): string {
  const baseUrl = getConcept2BaseUrl(params.environment);
  const url = new URL('/oauth/authorize', baseUrl);
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('scope', 'results:read');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', params.redirectUri);
  if (params.state) {
    url.searchParams.set('state', params.state);
  }
  return url.toString();
}

export function normalizeConcept2Date(raw: string): string {
  const trimmed = raw.trim();
  const parsed = new Date(trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T'));
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  const fallback = new Date(trimmed);
  if (!Number.isNaN(fallback.getTime())) {
    return fallback.toISOString();
  }
  throw new Error(`Unable to parse Concept2 workout date: "${raw}"`);
}

export function mapConcept2ApiResult(item: Concept2ApiResult): UpsertCardioSessionInput {
  const workDistanceM = Math.max(0, Math.round(Number(item.distance) || 0));
  const workTimeTenths = Math.max(0, Math.round(Number(item.time) || 0));
  const restTimeTenths = Math.max(0, Math.round(Number(item.rest_time ?? 0) || 0));

  const rawAvgHr = item.heart_rate?.average;
  const parsedAvgHr =
    rawAvgHr !== null && rawAvgHr !== undefined && Number(rawAvgHr) > 0
      ? Number(rawAvgHr)
      : null;

  const rawMaxHr = item.heart_rate?.max;
  const parsedMaxHr =
    rawMaxHr !== null && rawMaxHr !== undefined && Number(rawMaxHr) > 0
      ? Number(rawMaxHr)
      : null;

  const workoutType = (item.workout_type || 'unknown').trim();
  const category = classifyConcept2WorkoutType(workoutType);
  const calc = calculateCardioYield(workDistanceM, workTimeTenths, parsedAvgHr);

  return {
    concept2ResultId: String(item.id),
    performedAt: normalizeConcept2Date(item.date),
    workoutType,
    category,
    workDistanceM,
    workTimeTenths,
    restTimeTenths,
    avgHr: calc.missingHr ? null : parsedAvgHr,
    maxHr: parsedMaxHr,
    totalHeartbeats: calc.totalHeartbeats,
    yieldMPerBeat: calc.yieldMPerBeat,
    missingHr: calc.missingHr,
    source: 'api',
    notes: (item.comments ?? '').trim(),
    rawJson: JSON.stringify(item),
  };
}

export function formatConcept2UpdatedAfter(isoTimestamp: string): string {
  // Subtract 5 minutes overlap window to avoid clock-skew gaps; deduplication handles overlaps safely
  const d = new Date(new Date(isoTimestamp).getTime() - 5 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
    d.getUTCHours(),
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * Pure TypeScript deterministic 64-bit hex fingerprint (dual FNV-1a) for CSV fallback IDs.
 * Runs identically across Browser, React Native, and Node/Cloud Functions with zero Node built-ins.
 */
function deterministicHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Parses a Concept2 Logbook Season CSV export into UpsertCardioSessionInput rows.
 * Supports RFC-4180 quoted values, filters out non-rowing ergs (SkiErg, BikeErg),
 * and classifies steady-state vs interval pieces from workout_type or interval descriptions (e.g. "8x500m").
 */
export function parseConcept2Csv(csvText: string): UpsertCardioSessionInput[] {
  const rows = parseCsvMatrix(csvText.replace(/^\uFEFF/, ''));
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const findCol = (...candidates: string[]): number => {
    for (const c of candidates) {
      const idx = headers.indexOf(c.toLowerCase());
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const dateCol = findCol('date', 'workout date');
  const descCol = findCol('description', 'workout');
  const workoutTypeCol = findCol('workout type', 'workout_type');
  const ergTypeCol = findCol('type', 'machine', 'erg type');
  const distCol = findCol('work distance', 'distance', 'meters', 'total distance');
  const timeSecCol = findCol('work time (seconds)', 'time (seconds)');
  const timeFmtCol = findCol('work time (formatted)', 'work time', 'time');
  const restSecCol = findCol('rest time (seconds)');
  const avgHrCol = findCol('avg heart rate', 'heart rate', 'average heart rate', 'avg hr');
  const maxHrCol = findCol('max heart rate', 'max hr');
  const commentsCol = findCol('comments', 'notes');
  const idCol = findCol('log id', 'id', 'result id', 'result_id');

  if (dateCol === -1 || distCol === -1 || (timeSecCol === -1 && timeFmtCol === -1)) {
    throw new Error(
      'Unrecognized CSV format: expected Date, Work Distance (or Meters), and Work Time columns from Concept2 Logbook.',
    );
  }

  const results: UpsertCardioSessionInput[] = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.every((cell) => cell.trim() === '')) continue;

    if (ergTypeCol !== -1) {
      const erg = (r[ergTypeCol] ?? '').trim().toLowerCase();
      if (erg && (erg.includes('ski') || erg.includes('bike'))) {
        continue;
      }
    }

    const rawDate = (r[dateCol] ?? '').trim();
    if (!rawDate) continue;

    const performedAt = normalizeConcept2Date(rawDate);
    const workDistanceM = Math.max(
      0,
      Math.round(parseFloat((r[distCol] ?? '0').replace(/,/g, '')) || 0),
    );

    let workTimeTenths = 0;
    if (timeSecCol !== -1 && (r[timeSecCol] ?? '').trim() !== '') {
      workTimeTenths = Math.max(0, Math.round((parseFloat(r[timeSecCol]) || 0) * 10));
    } else if (timeFmtCol !== -1) {
      workTimeTenths = parseFormattedDurationTenths(r[timeFmtCol] ?? '');
    }

    if (workDistanceM <= 0 || workTimeTenths <= 0) continue;

    const restTimeTenths =
      restSecCol !== -1 && (r[restSecCol] ?? '').trim() !== ''
        ? Math.max(0, Math.round((parseFloat(r[restSecCol]) || 0) * 10))
        : 0;

    const rawHrStr = avgHrCol !== -1 ? (r[avgHrCol] ?? '').trim() : '';
    const parsedAvgHr = rawHrStr && Number(rawHrStr) > 0 ? Number(rawHrStr) : null;

    const rawMaxHrStr = maxHrCol !== -1 ? (r[maxHrCol] ?? '').trim() : '';
    const parsedMaxHr = rawMaxHrStr && Number(rawMaxHrStr) > 0 ? Number(rawMaxHrStr) : null;

    const rawDesc = descCol !== -1 ? (r[descCol] ?? '').trim() : '';
    const rawWt = workoutTypeCol !== -1 ? (r[workoutTypeCol] ?? '').trim() : '';
    const isIntervalFromDesc =
      restTimeTenths > 0 ||
      /\b\d+\s*x\s*\d+/i.test(rawDesc) ||
      rawDesc.toLowerCase().includes('interval');

    const workoutType =
      rawWt || (isIntervalFromDesc ? 'VariableInterval' : rawDesc || 'FixedDistanceSplits');
    const category = isIntervalFromDesc
      ? 'intervals'
      : classifyConcept2WorkoutType(workoutType);

    const calc = calculateCardioYield(workDistanceM, workTimeTenths, parsedAvgHr);
    const notes = commentsCol !== -1 ? (r[commentsCol] ?? '').trim() : '';

    const rawId = idCol !== -1 ? (r[idCol] ?? '').trim() : '';
    const concept2ResultId =
      rawId || `csv-${deterministicHex64(`${performedAt}|${workDistanceM}|${workTimeTenths}`)}`;

    results.push({
      concept2ResultId,
      performedAt,
      workoutType,
      category,
      workDistanceM,
      workTimeTenths,
      restTimeTenths,
      avgHr: calc.missingHr ? null : parsedAvgHr,
      maxHr: parsedMaxHr,
      totalHeartbeats: calc.totalHeartbeats,
      yieldMPerBeat: calc.yieldMPerBeat,
      missingHr: calc.missingHr,
      source: 'csv',
      notes,
      rawJson: null,
    });
  }

  return results;
}

export function parseFormattedDurationTenths(raw: string): number {
  const cleaned = raw.trim();
  if (!cleaned) return 0;
  const parts = cleaned.split(':');
  if (parts.length === 1) {
    return Math.max(0, Math.round((parseFloat(parts[0]) || 0) * 10));
  }
  if (parts.length === 2) {
    const mins = parseInt(parts[0], 10) || 0;
    const secs = parseFloat(parts[1]) || 0;
    return Math.max(0, Math.round((mins * 60 + secs) * 10));
  }
  if (parts.length === 3) {
    const hrs = parseInt(parts[0], 10) || 0;
    const mins = parseInt(parts[1], 10) || 0;
    const secs = parseFloat(parts[2]) || 0;
    return Math.max(0, Math.round((hrs * 3600 + mins * 60 + secs) * 10));
  }
  return 0;
}

function parseCsvMatrix(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}
