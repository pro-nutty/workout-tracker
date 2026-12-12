import { formatDuration, roundTo } from './metrics.ts';
import type {
  BreathProtocol,
  ChallengeLevel,
  CoherenceZone,
  KpiSummary,
  MindMetricToggle,
  MindSessionMode,
  MindSessionSummary,
  MindTimelinePoint,
  RawRrBeat,
} from './types.ts';

export const MIN_COHERENCE_DURATION_SECONDS = 60;
const COHERENCE_WINDOW_MS = 64_000;
const FFT_SIZE = 256; // 64s * 4 Hz = 256 samples (exact power of 2)
const SAMPLE_RATE_HZ = 4;
const FREQ_RES_HZ = SAMPLE_RATE_HZ / FFT_SIZE; // 0.015625 Hz

export const CHALLENGE_THRESHOLDS: Record<ChallengeLevel, { medium: number; high: number }> = {
  standard: { medium: 35, high: 55 },
  high: { medium: 45, high: 68 },
  master: { medium: 55, high: 78 },
};

export interface FilteredRrBeat {
  beatIndex: number;
  elapsedMs: number;
  rrMs: number;
  cleanRrMs: number;
  isArtifact: boolean;
}

export interface WindowCoherenceResult {
  score: number;
  zone: CoherenceZone;
  coherenceRatio: number;
  peakFreqHz: number;
}

export interface AnalyzedMindSession {
  filteredBeats: FilteredRrBeat[];
  timeline: MindTimelinePoint[];
  coherenceScore: number;
  peakCoherence: number;
  pctLow: number;
  pctMedium: number;
  pctHigh: number;
  rmssdMs: number;
  avgHr: number;
  hrDropBpm: number;
  rsaSwingBpm: number;
  artifactCount: number;
}

/**
 * Filters physiological outliers (<300ms or >2000ms) and rolling 5-beat median deviations (>20%)
 * from raw Polar RR intervals. Preserves `isArtifact` flags for RMSSD exclusion and bridges
 * `cleanRrMs` linearly for uniform spectral resampling.
 */
export function filterRrArtifacts(rawBeats: RawRrBeat[]): FilteredRrBeat[] {
  if (rawBeats.length === 0) return [];
  const sorted = [...rawBeats].sort((a, b) => a.elapsedMs - b.elapsedMs);

  const boundsValid = sorted.map((b) => b.rrMs >= 300 && b.rrMs <= 2000);
  const isArtifactFlags = sorted.map((_, idx) => !boundsValid[idx]);

  // Rolling 5-beat local median deviation check (>20% jump from neighbors = ectopic/posture artifact)
  for (let i = 0; i < sorted.length; i++) {
    if (isArtifactFlags[i]) continue;
    const neighbors: number[] = [];
    for (let j = Math.max(0, i - 3); j <= Math.min(sorted.length - 1, i + 3); j++) {
      if (j === i || !boundsValid[j]) continue;
      neighbors.push(sorted[j].rrMs);
      if (neighbors.length >= 5) break;
    }
    if (neighbors.length >= 2) {
      neighbors.sort((a, b) => a - b);
      const mid = Math.floor(neighbors.length / 2);
      const median =
        neighbors.length % 2 === 0
          ? (neighbors[mid - 1] + neighbors[mid]) / 2
          : neighbors[mid];
      if (Math.abs(sorted[i].rrMs - median) / median > 0.2) {
        isArtifactFlags[i] = true;
      }
    }
  }

  // Linearly bridge cleanRrMs across flagged artifacts for smooth spectral interpolation
  const cleanIndices: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (!isArtifactFlags[i]) cleanIndices.push(i);
  }

  if (cleanIndices.length === 0) {
    // Fallback if all beats were extreme: clamp to physiological range
    return sorted.map((b, idx) => {
      const clamped = Math.min(2000, Math.max(300, b.rrMs));
      return {
        beatIndex: idx,
        elapsedMs: Math.round(b.elapsedMs),
        rrMs: roundTo(b.rrMs, 2),
        cleanRrMs: roundTo(clamped, 2),
        isArtifact: true,
      };
    });
  }

  const cleanRrValues = new Array<number>(sorted.length);
  const firstClean = cleanIndices[0];
  const lastClean = cleanIndices[cleanIndices.length - 1];

  for (let i = 0; i < firstClean; i++) {
    cleanRrValues[i] = sorted[firstClean].rrMs;
  }
  for (let c = 0; c < cleanIndices.length; c++) {
    const curIdx = cleanIndices[c];
    cleanRrValues[curIdx] = sorted[curIdx].rrMs;
    if (c < cleanIndices.length - 1) {
      const nextIdx = cleanIndices[c + 1];
      const span = nextIdx - curIdx;
      for (let k = curIdx + 1; k < nextIdx; k++) {
        const ratio = (k - curIdx) / span;
        cleanRrValues[k] =
          sorted[curIdx].rrMs + (sorted[nextIdx].rrMs - sorted[curIdx].rrMs) * ratio;
      }
    }
  }
  for (let i = lastClean + 1; i < sorted.length; i++) {
    cleanRrValues[i] = sorted[lastClean].rrMs;
  }

  return sorted.map((b, idx) => ({
    beatIndex: idx,
    elapsedMs: Math.round(b.elapsedMs),
    rrMs: roundTo(b.rrMs, 2),
    cleanRrMs: roundTo(cleanRrValues[idx], 2),
    isArtifact: isArtifactFlags[idx],
  }));
}

/**
 * Computes RMSSD (ms) across clean adjacent RR-interval pairs, skipping pairs spanning artifacts
 * or BLE signal gaps (>2.5s between consecutive beats).
 */
export function computeRmssd(beats: FilteredRrBeat[]): number {
  let sumSq = 0;
  let count = 0;
  for (let i = 1; i < beats.length; i++) {
    const prev = beats[i - 1];
    const cur = beats[i];
    if (prev.isArtifact || cur.isArtifact) continue;
    if (cur.elapsedMs - prev.elapsedMs > 2500) continue;
    const diff = cur.rrMs - prev.rrMs;
    sumSq += diff * diff;
    count++;
  }
  if (count < 2) return 0;
  return roundTo(Math.sqrt(sumSq / count), 1);
}

export function classifyCoherenceZone(
  score: number,
  challengeLevel: ChallengeLevel,
): Exclude<CoherenceZone, 'warmup'> {
  const thresh = CHALLENGE_THRESHOLDS[challengeLevel];
  if (score >= thresh.high) return 'high';
  if (score >= thresh.medium) return 'medium';
  return 'low';
}

/**
 * In-place radix-2 Cooley-Tukey FFT. Length must be a power of 2 (256 for our 64s @ 4Hz window).
 */
export function radix2Fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tmpRe = re[i];
      re[i] = re[j];
      re[j] = tmpRe;
      const tmpIm = im[i];
      im[i] = im[j];
      im[j] = tmpIm;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;

        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;

        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Computes HeartMath / emWave2-style spectral Cardiac Coherence (0-100) over a trailing 64s window.
 */
export function computeWindowCoherence(
  beats: FilteredRrBeat[],
  windowEndMs: number,
  challengeLevel: ChallengeLevel,
  minSpanMs: number = 55_000,
): WindowCoherenceResult {
  if (beats.length < 15) {
    return { score: 0, zone: 'warmup', coherenceRatio: 0, peakFreqHz: 0 };
  }

  const windowStartMs = windowEndMs - COHERENCE_WINDOW_MS;
  const inWindow = beats.filter(
    (b) => b.elapsedMs >= windowStartMs - 2000 && b.elapsedMs <= windowEndMs,
  );
  if (inWindow.length < 15) {
    return { score: 0, zone: 'warmup', coherenceRatio: 0, peakFreqHz: 0 };
  }

  const spanMs = inWindow[inWindow.length - 1].elapsedMs - inWindow[0].elapsedMs;
  if (spanMs < minSpanMs) {
    return { score: 0, zone: 'warmup', coherenceRatio: 0, peakFreqHz: 0 };
  }

  // Linearly resample instantaneous HR (60000 / cleanRrMs) onto uniform 4Hz grid (256 samples)
  const hrSeries = new Float64Array(FFT_SIZE);
  let meanHr = 0;
  let cursor = 0;
  const stepMs = 1000 / SAMPLE_RATE_HZ;

  for (let s = 0; s < FFT_SIZE; s++) {
    const t = windowStartMs + s * stepMs;
    while (cursor < inWindow.length - 2 && inWindow[cursor + 1].elapsedMs < t) {
      cursor++;
    }
    const b0 = inWindow[cursor];
    const b1 = inWindow[Math.min(inWindow.length - 1, cursor + 1)];
    const hr0 = 60000 / b0.cleanRrMs;
    const hr1 = 60000 / b1.cleanRrMs;

    let val: number;
    if (t <= b0.elapsedMs || b1.elapsedMs <= b0.elapsedMs) {
      val = hr0;
    } else if (t >= b1.elapsedMs) {
      val = hr1;
    } else {
      const ratio = (t - b0.elapsedMs) / (b1.elapsedMs - b0.elapsedMs);
      val = hr0 + (hr1 - hr0) * ratio;
    }
    hrSeries[s] = val;
    meanHr += val;
  }
  meanHr /= FFT_SIZE;

  // Guard against completely flat zero-variance HR (not real RSA)
  let variance = 0;
  for (let s = 0; s < FFT_SIZE; s++) {
    const d = hrSeries[s] - meanHr;
    variance += d * d;
  }
  variance /= FFT_SIZE;
  if (variance < 0.25) {
    return { score: 0, zone: 'low', coherenceRatio: 0, peakFreqHz: 0 };
  }

  // Detrend + apply Hanning window
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  for (let s = 0; s < FFT_SIZE; s++) {
    const hann = 0.5 * (1 - Math.cos((2 * Math.PI * s) / (FFT_SIZE - 1)));
    re[s] = (hrSeries[s] - meanHr) * hann;
  }

  radix2Fft(re, im);

  const half = FFT_SIZE / 2;
  const psd = new Float64Array(half + 1);
  for (let k = 0; k <= half; k++) {
    psd[k] = re[k] * re[k] + im[k] * im[k];
  }

  // Total power across 0.0033 Hz - 0.40 Hz
  const minTotalBin = Math.max(1, Math.ceil(0.0033 / FREQ_RES_HZ));
  const maxTotalBin = Math.min(half, Math.floor(0.4 / FREQ_RES_HZ));
  let totalPower = 0;
  for (let k = minTotalBin; k <= maxTotalBin; k++) {
    totalPower += psd[k];
  }

  // Dominant spectral peak inside respiratory band 0.04 Hz - 0.26 Hz
  const minRespBin = Math.max(1, Math.ceil(0.04 / FREQ_RES_HZ)); // bin 3 = 0.0469 Hz
  const maxRespBin = Math.min(maxTotalBin, Math.floor(0.26 / FREQ_RES_HZ)); // bin 16 = 0.25 Hz
  let peakBin = minRespBin;
  let peakBinPower = -1;
  for (let k = minRespBin; k <= maxRespBin; k++) {
    if (psd[k] > peakBinPower) {
      peakBinPower = psd[k];
      peakBin = k;
    }
  }

  // Integrate peak power within +/- 0.015625 Hz (~0.031 Hz window around peak, matching HeartMath)
  const loPeak = Math.max(minTotalBin, peakBin - 1);
  const hiPeak = Math.min(maxTotalBin, peakBin + 1);
  let peakPower = 0;
  for (let k = loPeak; k <= hiPeak; k++) {
    peakPower += psd[k];
  }

  const remainingPower = Math.max(1e-9, totalPower - peakPower);
  const coherenceRatio = totalPower > 1e-6 ? peakPower / remainingPower : 0;

  // Fixed monotonic 0-100 mapping (independent of Challenge Level so long-term trends stay comparable)
  const score = Math.min(100, Math.max(0, Math.round(100 * (coherenceRatio / (coherenceRatio + 1.5)))));
  const zone = classifyCoherenceZone(score, challengeLevel);

  return {
    score,
    zone,
    coherenceRatio: roundTo(coherenceRatio, 3),
    peakFreqHz: roundTo(peakBin * FREQ_RES_HZ, 4),
  };
}

/**
 * Full offline/post-session analysis of a Mind & Breath session from raw Polar RR beats.
 */
export function analyzeMindSession(
  rawBeats: RawRrBeat[],
  actualDurationSeconds: number,
  challengeLevel: ChallengeLevel,
): AnalyzedMindSession {
  const duration = Math.max(1, Math.round(actualDurationSeconds));
  const filteredBeats = filterRrArtifacts(rawBeats);
  const artifactCount = filteredBeats.filter((b) => b.isArtifact).length;

  const timeline: MindTimelinePoint[] = [];
  let cursor = 0;
  let lastScored: WindowCoherenceResult = {
    score: 0,
    zone: 'warmup',
    coherenceRatio: 0,
    peakFreqHz: 0,
  };
  let lastWindowRmssd = 0;

  let scoredCount = 0;
  let scoredSum = 0;
  let peakCoherence = 0;
  let lowCount = 0;
  let medCount = 0;
  let highCount = 0;

  for (let sec = 0; sec < duration; sec++) {
    const tMs = sec * 1000;
    while (cursor < filteredBeats.length - 1 && filteredBeats[cursor + 1].elapsedMs <= tMs) {
      cursor++;
    }
    const nearest = filteredBeats[cursor];
    const instantHr = nearest ? roundTo(60000 / nearest.cleanRrMs, 1) : 60;

    if (sec >= 60) {
      // Recompute 64s spectral window every 5 seconds for crisp emWave2 cadence & sub-10ms speed
      if (sec === 60 || sec % 5 === 0) {
        lastScored = computeWindowCoherence(filteredBeats, tMs, challengeLevel, 50_000);
        const recentBeats = filteredBeats.filter(
          (b) => b.elapsedMs >= tMs - 60_000 && b.elapsedMs <= tMs,
        );
        lastWindowRmssd = computeRmssd(recentBeats);
      }
      if (lastScored.zone !== 'warmup') {
        scoredCount++;
        scoredSum += lastScored.score;
        if (lastScored.score > peakCoherence) peakCoherence = lastScored.score;
        if (lastScored.zone === 'high') highCount++;
        else if (lastScored.zone === 'medium') medCount++;
        else lowCount++;
      }
    } else if (sec % 5 === 0 && sec >= 15) {
      const recentBeats = filteredBeats.filter((b) => b.elapsedMs <= tMs);
      lastWindowRmssd = computeRmssd(recentBeats);
    }

    timeline.push({
      elapsedSecond: sec,
      instantHr,
      coherenceScore: sec >= 60 ? lastScored.score : 0,
      coherenceZone: sec >= 60 ? lastScored.zone : 'warmup',
      rmssdWindowMs: lastWindowRmssd,
    });
  }

  const coherenceScore = scoredCount > 0 ? roundTo(scoredSum / scoredCount, 1) : 0;
  const pctHigh = scoredCount > 0 ? roundTo((highCount / scoredCount) * 100, 1) : 0;
  const pctMedium = scoredCount > 0 ? roundTo((medCount / scoredCount) * 100, 1) : 0;
  const pctLow =
    scoredCount > 0 ? roundTo(Math.max(0, 100 - pctHigh - pctMedium), 1) : 0;

  const rmssdMs = computeRmssd(filteredBeats);
  const avgHr =
    timeline.length > 0
      ? roundTo(timeline.reduce((acc, p) => acc + p.instantHr, 0) / timeline.length, 1)
      : 0;

  // HR Drop: first 2 min avg minus final 2 min avg (or first half vs second half if <4 min)
  const chunkLen = Math.min(120, Math.floor(timeline.length / 2));
  let hrDropBpm = 0;
  if (chunkLen >= 10) {
    const startAvg =
      timeline.slice(0, chunkLen).reduce((acc, p) => acc + p.instantHr, 0) / chunkLen;
    const endAvg =
      timeline.slice(timeline.length - chunkLen).reduce((acc, p) => acc + p.instantHr, 0) /
      chunkLen;
    hrDropBpm = roundTo(startAvg - endAvg, 1);
  }

  // RSA Swing: mean peak-to-trough HR swing across 15s chunks
  const swings: number[] = [];
  for (let start = 0; start + 15 <= timeline.length; start += 15) {
    let minHr = Infinity;
    let maxHr = -Infinity;
    for (let j = start; j < start + 15; j++) {
      if (timeline[j].instantHr < minHr) minHr = timeline[j].instantHr;
      if (timeline[j].instantHr > maxHr) maxHr = timeline[j].instantHr;
    }
    if (Number.isFinite(minHr) && Number.isFinite(maxHr)) {
      swings.push(maxHr - minHr);
    }
  }
  const rsaSwingBpm =
    swings.length > 0
      ? roundTo(swings.reduce((acc, v) => acc + v, 0) / swings.length, 1)
      : 0;

  return {
    filteredBeats,
    timeline,
    coherenceScore,
    peakCoherence,
    pctLow,
    pctMedium,
    pctHigh,
    rmssdMs,
    avgHr,
    hrDropBpm,
    rsaSwingBpm,
    artifactCount,
  };
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export function computeMindKpi(
  allSessions: MindSessionSummary[],
  mode: MindSessionMode,
  metric: MindMetricToggle,
  showSimulated: boolean,
): KpiSummary {
  const visible = allSessions
    .filter((s) => s.mode === mode)
    .filter((s) => (showSimulated ? true : !s.isSimulated))
    .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime());

  const getValue = (s: MindSessionSummary) =>
    metric === 'coherence' ? s.coherenceScore : s.rmssdMs;

  if (visible.length === 0) {
    return {
      latestYield: null,
      latestLabel: null,
      rolling30dAvg: null,
      deltaAbs: null,
      deltaPct: null,
      baselineCount: 0,
      primaryStatLabel: '% High Coh',
      primaryStatValue: '—',
      avgHr: null,
      durationSeconds: null,
    };
  }

  const latest = visible[visible.length - 1];
  const latestVal = getValue(latest);
  const latestTime = new Date(latest.startedAt).getTime();
  const windowStart = latestTime - THIRTY_DAYS_MS;

  // Baseline: strictly same mode, non-simulated, prior 30 days
  const baseline = allSessions.filter((s) => {
    if (s.id === latest.id) return false;
    if (s.mode !== mode) return false;
    if (s.isSimulated) return false;
    const t = new Date(s.startedAt).getTime();
    return t >= windowStart && t <= latestTime;
  });

  let rolling30dAvg: number | null = null;
  let deltaAbs: number | null = null;
  let deltaPct: number | null = null;

  if (baseline.length > 0) {
    const avg = baseline.reduce((acc, s) => acc + getValue(s), 0) / baseline.length;
    rolling30dAvg = roundTo(avg, 1);
    deltaAbs = roundTo(latestVal - avg, 1);
    deltaPct = avg > 0 ? roundTo(((latestVal - avg) / avg) * 100, 1) : null;
  }

  return {
    latestYield: latestVal,
    latestLabel: formatProtocolLabel(latest.protocol, latest.targetBreathBpm),
    rolling30dAvg,
    deltaAbs,
    deltaPct,
    baselineCount: baseline.length,
    primaryStatLabel: '% High Coh',
    primaryStatValue: `${Math.round(latest.pctHigh)}%`,
    avgHr: latest.avgHr,
    durationSeconds: latest.actualDurationSeconds,
  };
}

export function formatProtocolLabel(
  protocol: BreathProtocol,
  targetBreathBpm: number | null,
): string {
  switch (protocol) {
    case 'resonance_equal':
      return targetBreathBpm ? `Resonance ${targetBreathBpm} bpm` : 'Resonance';
    case 'extended_exhale':
      return 'Extended Exhale 4-6';
    case 'box':
      return 'Box 4-4-4-4';
    case 'free':
      return 'Free Biofeedback';
    case 'open_meditation':
      return 'Open Meditation';
  }
}

export function formatShortMindDesc(session: MindSessionSummary): string {
  const label = formatProtocolLabel(session.protocol, session.targetBreathBpm);
  const dur = formatDuration(session.actualDurationSeconds);
  return `${label} (${dur}) · ${Math.round(session.coherenceScore)} coh · ${Math.round(
    session.rmssdMs,
  )} ms`;
}
