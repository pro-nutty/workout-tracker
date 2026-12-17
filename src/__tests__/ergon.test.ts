import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFourWeekActivityGrid, toLocalDateKey } from '../shared/activityRibbon.ts';
import { parseHeartRateMeasurement } from '../shared/bleHeartRate.ts';
import { parseNdjsonEvents, reconstructJournalSession } from '../shared/journal.ts';
import {
  analyzeMindSession,
  classifyCoherenceZone,
  computeMindKpi,
  computeRmssd,
  filterRrArtifacts,
  formatShortMindDesc,
} from '../shared/hrv.ts';
import {
  calculateCardioYield,
  calculateStrengthYield,
  calculateTemplateTargetTonnage,
  computeCardioKpi,
  computeStrengthKpi,
  filterCardioSessions,
  formatDaysAgo,
  formatShortCardioDesc,
  formatShortStrengthDesc,
  integrateHeartRateSamples,
} from '../shared/metrics.ts';
import type { StrengthSessionSummary } from '../shared/types.ts';
import { createApiApp } from '../server/app.ts';
import { mapConcept2ApiResult, parseConcept2Csv } from '../server/concept2.ts';
import { ErgonRepository } from '../server/db.ts';
import { WorkoutJournalStore } from '../server/journal.ts';

describe('Polar BLE 0x2A37 Heart Rate Measurement parser', () => {
  it('parses 8-bit BPM with Polar RR intervals (1/1024s units) and sensor contact', () => {
    // Flags: 0b00010110 (0x16) -> uint8 BPM, sensor contact supported & detected, RR present
    // BPM: 144 (0x90), RR1: 426 (416.02ms), RR2: 430 (419.92ms)
    const buf = new ArrayBuffer(6);
    const view = new DataView(buf);
    view.setUint8(0, 0x16);
    view.setUint8(1, 144);
    view.setUint16(2, 426, true);
    view.setUint16(4, 430, true);

    const parsed = parseHeartRateMeasurement(view);
    expect(parsed.bpm).toBe(144);
    expect(parsed.sensorContactDetected).toBe(true);
    expect(parsed.rrIntervalsRaw1024).toEqual([426, 430]);
    expect(parsed.rrIntervalsMs[0]).toBeCloseTo(416.02, 1);
    expect(parsed.rrIntervalsMs[1]).toBeCloseTo(419.92, 1);
  });

  it('parses 16-bit BPM and skips Energy Expended bytes before reading RR intervals', () => {
    // Flags: 0b00011001 (0x19) -> uint16 BPM, Energy Expended present, RR present
    const buf = new ArrayBuffer(7);
    const view = new DataView(buf);
    view.setUint8(0, 0x19);
    view.setUint16(1, 162, true);
    view.setUint16(3, 250, true); // Energy expended kJ
    view.setUint16(5, 512, true); // 512 / 1024 = 500ms

    const parsed = parseHeartRateMeasurement(view);
    expect(parsed.bpm).toBe(162);
    expect(parsed.energyExpendedKj).toBe(250);
    expect(parsed.rrIntervalsMs).toEqual([500]);
  });
});

describe('Strength yield & BLE dropout heartbeat integration', () => {
  it('integrates continuous 1Hz BPM accurately', () => {
    // 60 seconds at 120 BPM = exactly 120 heartbeats
    const readings = Array.from({ length: 60 }, (_, i) => ({
      elapsedSecond: i,
      bpm: 120,
    }));
    const res = integrateHeartRateSamples(readings, 60);
    expect(res.totalHeartbeats).toBe(120);
    expect(res.avgHr).toBe(120);
    expect(res.bleDropoutSeconds).toBe(0);
    expect(res.exceededDropoutWarning).toBe(false);
    expect(calculateStrengthYield(480, res.totalHeartbeats)).toBe(4);
  });

  it('linearly interpolates across BLE signal dropouts and flags >60s dropouts', () => {
    // Reading at t=0 (120 BPM) and t=70 (140 BPM) -> 69 missing seconds (> 60s threshold)
    const res = integrateHeartRateSamples(
      [
        { elapsedSecond: 0, bpm: 120 },
        { elapsedSecond: 70, bpm: 140 },
      ],
      71,
    );
    expect(res.bleDropoutSeconds).toBe(69);
    expect(res.exceededDropoutWarning).toBe(true);
    expect(res.avgHr).toBeCloseTo(130, 1);
    expect(res.samples[35].isInterpolated).toBe(true);
    expect(res.samples[35].bpm).toBeCloseTo(130, 1);
  });

  it('computes alternating rotation target tonnage including 4-slot Workout A cycle', () => {
    // Workout A default: [Swing 10x53, Pushups 8x90, Swing 10x53, Press 8x35] x 5 cycles = 20 rounds
    // Cycle tonnage = 530 + 720 + 530 + 280 = 2,060 lbs * 5 = 10,300 lbs
    const tonnage = calculateTemplateTargetTonnage(
      [
        { targetReps: 10, weightLbs: 53, isRest: false },
        { targetReps: 8, weightLbs: 90, isRest: false },
        { targetReps: 10, weightLbs: 53, isRest: false },
        { targetReps: 8, weightLbs: 35, isRest: false },
      ],
      20,
    );
    expect(tonnage).toBe(10300);
  });

  it('computes Strength 30-day rolling delta strictly within the same template and excludes Partial/Simulated', () => {
    const baseSession = (overrides: Partial<StrengthSessionSummary>): StrengthSessionSummary => ({
      id: '1',
      templateId: 'A',
      templateNameSnapshot: 'Workout A',
      startedAt: '2026-12-01T15:00:00.000Z',
      endedAt: '2026-12-01T15:20:00.000Z',
      wallDurationSeconds: 1200,
      plannedRounds: 20,
      completedRounds: 20,
      totalTonnageLbs: 10000,
      avgHr: 130,
      totalHeartbeats: 2600,
      yieldLbsPerBeat: 4.0,
      isPartial: false,
      isSimulated: false,
      bleDropoutSeconds: 0,
      notes: '',
      ...overrides,
    });

    const sessions: StrengthSessionSummary[] = [
      // Template A high yield (4.5) — must NOT skew Template B's baseline
      baseSession({ id: '1', templateId: 'A', startedAt: '2026-12-01T15:00:00Z', yieldLbsPerBeat: 4.5 }),
      // Template B full baseline session (2.0)
      baseSession({ id: '2', templateId: 'B', startedAt: '2026-12-03T15:00:00Z', yieldLbsPerBeat: 2.0 }),
      // Template B PARTIAL session (3.2) — must be excluded from 30d baseline
      baseSession({
        id: '3',
        templateId: 'B',
        startedAt: '2026-12-05T15:00:00Z',
        yieldLbsPerBeat: 3.2,
        isPartial: true,
      }),
      // Template B SIMULATED session (3.5) — must be excluded from 30d baseline
      baseSession({
        id: '4',
        templateId: 'B',
        startedAt: '2026-12-07T15:00:00Z',
        yieldLbsPerBeat: 3.5,
        isSimulated: true,
      }),
      // Latest session: Template B at 2.2 lbs/beat (+10% vs 2.0 baseline!)
      baseSession({ id: '5', templateId: 'B', startedAt: '2026-12-10T15:00:00Z', yieldLbsPerBeat: 2.2 }),
    ];

    const kpi = computeStrengthKpi(sessions, 'ALL', false);
    expect(kpi.latestLabel).toBe('Workout B');
    expect(kpi.latestYield).toBe(2.2);
    expect(kpi.rolling30dAvg).toBe(2.0);
    expect(kpi.baselineCount).toBe(1);
    expect(kpi.deltaPct).toBe(10);
  });
});

describe('Concept2 API mapper, CSV parser, and Zone 2 cardio filters', () => {
  it('calculates m/beat accurately and flags workouts missing HR', () => {
    // 6000m in 24:00.0 (14400 tenths) at 140 BPM -> 140 * 24 = 3360 beats -> 6000 / 3360 = 1.786 m/beat
    const valid = calculateCardioYield(6000, 14400, 140);
    expect(valid.missingHr).toBe(false);
    expect(valid.totalHeartbeats).toBe(3360);
    expect(valid.yieldMPerBeat).toBe(1.786);

    const noHr = mapConcept2ApiResult({
      id: 9991,
      date: '2026-12-02 07:30:00',
      distance: 5000,
      time: 12000,
      workout_type: 'FixedDistanceSplits',
      heart_rate: { average: 0 },
    });
    expect(noHr.missingHr).toBe(true);
    expect(noHr.yieldMPerBeat).toBeNull();
  });

  it('parses Concept2 Season CSV exports, skips BikeErg/SkiErg, and detects intervals', () => {
    const csv = [
      'Date,Description,Work Time (Formatted),Work Time (Seconds),Work Distance,Rest Time (Seconds),Avg Heart Rate,Type,Comments,Log ID',
      '2026-12-01 08:00:00,"30:00 row",30:00.0,1800,7200,0,138,RowErg,"Nasal Zone 2",1001',
      '2026-12-03 08:00:00,"8x500m/1:00r row",14:24.0,864,4000,420,168,RowErg,"VO2 intervals",1002',
      '2026-12-04 08:00:00,"5000m row",20:00.0,1200,5000,0,,RowErg,"Forgot strap",1003',
      '2026-12-05 08:00:00,"10000m ride",20:00.0,1200,10000,0,140,BikeErg,"Ignore bike",1004',
    ].join('\n');

    const rows = parseConcept2Csv(csv);
    expect(rows).toHaveLength(3); // BikeErg excluded
    expect(rows[0].category).toBe('steady_state');
    expect(rows[0].yieldMPerBeat).toBeCloseTo(7200 / (138 * 30), 3);
    expect(rows[1].category).toBe('intervals');
    expect(rows[2].missingHr).toBe(true);
  });

  it('formats relative days ago and short recent workout summaries cleanly', () => {
    const now = new Date('2026-12-11T15:00:00').getTime();
    expect(formatDaysAgo('2026-12-11T08:00:00', now)).toBe('today');
    expect(formatDaysAgo('2026-12-10T21:30:00', now)).toBe('1 day ago');
    expect(formatDaysAgo('2026-12-07T09:00:00', now)).toBe('4 days ago');

    const strengthDesc = formatShortStrengthDesc({
      id: '1',
      templateId: 'A',
      templateNameSnapshot: 'Workout A — Swings, Pushups & Press',
      startedAt: '2026-12-10T15:00:00Z',
      endedAt: '2026-12-10T15:20:00Z',
      wallDurationSeconds: 1200,
      plannedRounds: 20,
      completedRounds: 20,
      totalTonnageLbs: 10300,
      avgHr: 135,
      totalHeartbeats: 2700,
      yieldLbsPerBeat: 3.815,
      isPartial: false,
      isSimulated: false,
      bleDropoutSeconds: 0,
      notes: '',
    });
    expect(strengthDesc).toBe('Workout A — Swings, Pushups & Press · 10,300 lbs · 3.81 lbs/beat');

    const cardioDesc = formatShortCardioDesc({
      id: '2',
      concept2ResultId: '1001',
      performedAt: '2026-12-08T08:00:00Z',
      workoutType: 'FixedTimeSplits',
      category: 'steady_state',
      workDistanceM: 7200,
      workTimeTenths: 18000,
      restTimeTenths: 0,
      avgHr: 138,
      maxHr: 145,
      totalHeartbeats: 4140,
      yieldMPerBeat: 1.739,
      missingHr: false,
      source: 'csv',
      notes: '',
    });
    expect(cardioDesc).toBe('7,200m Steady (30:00) · 1.74 m/beat');
  });
});

describe('SQLite Repository & Hono API end-to-end integration', () => {
  it('seeds Workout A/B, preserves immutable session snapshots on template edit, and syncs Concept2', async () => {
    const repo = new ErgonRepository(':memory:');
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/users/me/results')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 5001,
                date: '2026-12-08 09:00:00',
                type: 'rower',
                distance: 8000,
                time: 20400, // 34 min
                workout_type: 'FixedTimeSplits',
                heart_rate: { average: 141, max: 149 },
                comments: 'Steady 34m',
              },
              {
                id: 5002,
                date: '2026-12-09 09:00:00',
                type: 'rower',
                distance: 2000,
                time: 4200, // 7 min
                workout_type: 'FixedDistanceSplits',
                heart_rate: null,
              },
            ],
            meta: { pagination: { total_pages: 1 } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const app = createApiApp(repo, { fetchImpl: mockFetch });

    // 1. Bootstrap returns pre-seeded Workout A (with 50% BW = 90 lb Pushups) and Workout B
    const bootResp = await app.request('http://localhost:5173/api/bootstrap');
    expect(bootResp.status).toBe(200);
    const boot = await bootResp.json();
    expect(boot.templates).toHaveLength(2);
    expect(boot.templates[0].id).toBe('A');
    expect(boot.templates[0].slots).toHaveLength(4);
    expect(boot.templates[0].slots[1].exerciseName).toBe('Pushups');
    expect(boot.templates[0].slots[1].weightLbs).toBe(90);

    // 2. Rejects creating a 3rd template C
    const badTpl = await app.request('http://localhost:5173/api/templates/C', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Workout C',
        intervalSeconds: 60,
        totalRounds: 10,
        slots: [{ exerciseName: 'Squat', targetReps: 10, weightLbs: 100, isRest: false }],
      }),
    });
    expect(badTpl.status).toBe(400);

    // 3. Save a completed strength session under Workout A
    const createResp = await app.request('http://localhost:5173/api/strength/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        templateId: 'A',
        templateNameSnapshot: 'Workout A — Swings, Pushups & Press',
        startedAt: '2026-12-10T18:00:00.000Z',
        endedAt: '2026-12-10T18:02:00.000Z',
        wallDurationSeconds: 120,
        plannedRounds: 2,
        completedRounds: 2,
        isPartial: false,
        isSimulated: false,
        notes: 'Felt crisp',
        rounds: [
          {
            roundNumber: 1,
            exerciseName: 'KB Swing',
            plannedReps: 10,
            completedReps: 10,
            weightLbs: 53,
            isRest: false,
          },
          {
            roundNumber: 2,
            exerciseName: 'Pushups',
            plannedReps: 8,
            completedReps: 10,
            weightLbs: 90,
            isRest: false,
          },
        ],
        rawHrReadings: [
          { elapsedSecond: 0, bpm: 120, rrIntervalsMs: [500] },
          { elapsedSecond: 60, bpm: 135, rrIntervalsMs: [444] },
          { elapsedSecond: 119, bpm: 135 },
        ],
      }),
    });
    expect(createResp.status).toBe(201);
    const createdSession = await createResp.json();
    expect(createdSession.totalTonnageLbs).toBe(530 + 900);
    expect(createdSession.hrSamples).toHaveLength(120);

    // 4. Edit Workout A weight to 70 lb KB -> historical session snapshot MUST remain 530 + 900 = 1430 lbs!
    const updateTplResp = await app.request('http://localhost:5173/api/templates/A', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Workout A — Heavy 70lb KB',
        intervalSeconds: 60,
        totalRounds: 20,
        slots: [{ exerciseName: 'KB Swing', targetReps: 10, weightLbs: 70, isRest: false }],
      }),
    });
    expect(updateTplResp.status).toBe(200);

    const detailResp = await app.request(
      `http://localhost:5173/api/strength/sessions/${createdSession.id}`,
    );
    const detailAfterEdit = await detailResp.json();
    expect(detailAfterEdit.templateNameSnapshot).toBe('Workout A — Swings, Pushups & Press');
    expect(detailAfterEdit.totalTonnageLbs).toBe(1430);

    // 5. Concept2 API sync + Zone 2 filter & KPI verification
    repo.saveConcept2Tokens({
      accessToken: 'test-token',
      refreshToken: 'test-refresh',
      expiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
    });

    const syncResp = await app.request('http://localhost:5173/api/concept2/sync', {
      method: 'POST',
    });
    expect(syncResp.status).toBe(200);
    const syncPayload = await syncResp.json();
    expect(syncPayload.importedOrUpdated).toBe(1);
    expect(syncPayload.skippedMissingHr).toBe(1);
    expect(syncPayload.settings.skippedNoHrCount).toBe(1);

    const z2Filtered = filterCardioSessions(syncPayload.cardioSessions, {
      category: 'ALL',
      durationBucket: '20M_TO_45M',
      zone2Only: true,
      maxZone2Hr: 145,
      dateRange: 'ALL',
    });
    expect(z2Filtered).toHaveLength(1);
    const cardioKpi = computeCardioKpi(z2Filtered);
    expect(cardioKpi.latestYield).toBeCloseTo(8000 / (141 * 34), 3);

    repo.close();
  });

  it('respects ERGON_DB_PATH environment variable when no explicit path is passed', () => {
    const prev = process.env.ERGON_DB_PATH;
    process.env.ERGON_DB_PATH = ':memory:';
    try {
      const repo = new ErgonRepository();
      expect(repo.getTemplates()).toHaveLength(2);
      repo.close();
    } finally {
      if (prev === undefined) {
        delete process.env.ERGON_DB_PATH;
      } else {
        process.env.ERGON_DB_PATH = prev;
      }
    }
  });

  it('persists and retrieves Mind & Breath sessions via Hono API', async () => {
    const repo = new ErgonRepository(':memory:');
    const app = createApiApp(repo);

    // Synthesize 150s of clean 0.1Hz (6 bpm) resonant breathing RR beats
    const rawRrBeats: Array<{ elapsedMs: number; rrMs: number }> = [];
    let tMs = 0;
    while (tMs < 150_000) {
      const hr = 65 + Math.sin(2 * Math.PI * 0.1 * (tMs / 1000)) * 10;
      const rrMs = 60000 / hr;
      tMs += rrMs;
      rawRrBeats.push({ elapsedMs: Math.round(tMs), rrMs: Number(rrMs.toFixed(1)) });
    }

    const createResp = await app.request('http://localhost:5173/api/mind/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'breath',
        protocol: 'resonance_equal',
        targetBreathBpm: 6.0,
        challengeLevel: 'standard',
        timerType: 'countdown',
        plannedDurationSeconds: 150,
        actualDurationSeconds: 150,
        startedAt: '2026-12-11T17:00:00.000Z',
        endedAt: '2026-12-11T17:02:30.000Z',
        isPartial: false,
        isSimulated: false,
        notes: 'Smooth 6 bpm resonance',
        rawRrBeats,
      }),
    });
    expect(createResp.status).toBe(201);
    const created = await createResp.json();
    expect(created.coherenceScore).toBeGreaterThanOrEqual(75);
    expect(created.pctHigh).toBeGreaterThanOrEqual(80);
    expect(created.rmssdMs).toBeGreaterThan(20);
    expect(created.timeline.length).toBe(150);
    expect(created.rrCount).toBe(rawRrBeats.length);

    const bootResp = await app.request('http://localhost:5173/api/bootstrap');
    const boot = await bootResp.json();
    expect(boot.mindSessions).toHaveLength(1);
    expect(boot.settings.defaultBreathBpm).toBe(5.5);

    const patchResp = await app.request(`http://localhost:5173/api/mind/sessions/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'Updated reflection' }),
    });
    expect(patchResp.status).toBe(200);
    expect((await patchResp.json()).notes).toBe('Updated reflection');

    const delResp = await app.request(`http://localhost:5173/api/mind/sessions/${created.id}`, {
      method: 'DELETE',
    });
    expect(delResp.status).toBe(200);
    expect(repo.listMindSessions()).toHaveLength(0);

    repo.close();
  });

  it('accepts Polar BLE contact-loss artifact RR intervals (>3000ms and <150ms) when saving sessions', async () => {
    const repo = new ErgonRepository(':memory:');
    const app = createApiApp(repo);

    // 1. Strength session containing contact-loss RR spike (>3000ms) and noise (<150ms)
    const strengthResp = await app.request('http://localhost:5173/api/strength/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        templateId: 'B',
        templateNameSnapshot: 'Workout B — Split Squat & 1-Arm Row',
        startedAt: '2026-12-14T18:00:00.000Z',
        endedAt: '2026-12-14T18:02:00.000Z',
        wallDurationSeconds: 120,
        plannedRounds: 2,
        completedRounds: 2,
        isPartial: false,
        isSimulated: false,
        notes: 'Brief strap glitch during split squats',
        rounds: [
          {
            roundNumber: 1,
            exerciseName: 'RFE Split Squat (5L + 5R)',
            plannedReps: 10,
            completedReps: 10,
            weightLbs: 35,
            isRest: false,
          },
          {
            roundNumber: 2,
            exerciseName: '1-Arm Row (5L + 5R)',
            plannedReps: 10,
            completedReps: 10,
            weightLbs: 44,
            isRest: false,
          },
        ],
        rawHrReadings: [
          { elapsedSecond: 0, bpm: 128, rrIntervalsMs: [468.75, 95.7] },
          { elapsedSecond: 30, bpm: 136, rrIntervalsMs: [4850.59, 12400.39] },
          { elapsedSecond: 119, bpm: 142, rrIntervalsMs: [422.85] },
        ],
      }),
    });
    expect(strengthResp.status).toBe(201);
    const createdStrength = await strengthResp.json();
    expect(createdStrength.templateId).toBe('B');
    expect(createdStrength.totalTonnageLbs).toBe(790);

    // 2. Mind session containing a >3000ms RR dropout artifact (filtered downstream by filterRrArtifacts)
    const rawRrBeats: Array<{ elapsedMs: number; rrMs: number }> = [];
    let tMs = 0;
    while (tMs < 90_000) {
      const rrMs = tMs > 40_000 && tMs < 42_000 ? 4500 : 900;
      tMs += rrMs;
      rawRrBeats.push({ elapsedMs: Math.round(tMs), rrMs });
    }
    const mindResp = await app.request('http://localhost:5173/api/mind/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'meditation',
        protocol: 'open_meditation',
        targetBreathBpm: null,
        challengeLevel: 'standard',
        timerType: 'countdown',
        plannedDurationSeconds: 90,
        actualDurationSeconds: 90,
        startedAt: '2026-12-14T19:00:00.000Z',
        endedAt: '2026-12-14T19:01:30.000Z',
        isPartial: false,
        isSimulated: false,
        notes: '',
        rawRrBeats,
      }),
    });
    expect(mindResp.status).toBe(201);
    const createdMind = await mindResp.json();
    expect(createdMind.artifactCount).toBeGreaterThanOrEqual(1);

    repo.close();
  });
});

describe('Mind & Breath HRV DSP engine (artifact filter, FFT coherence, RMSSD, KPIs)', () => {
  it('filters ectopic/posture RR artifacts and prevents fake RMSSD spikes', () => {
    const raw = [
      { elapsedMs: 900, rrMs: 900 },
      { elapsedMs: 1810, rrMs: 910 },
      { elapsedMs: 2700, rrMs: 890 },
      { elapsedMs: 3050, rrMs: 350 }, // Sudden posture/ectopic artifact (>20% jump)
      { elapsedMs: 3955, rrMs: 905 },
      { elapsedMs: 4850, rrMs: 895 },
    ];
    const filtered = filterRrArtifacts(raw);
    expect(filtered[3].isArtifact).toBe(true);
    expect(filtered[3].cleanRrMs).toBeCloseTo(897.5, 1);

    const rmssd = computeRmssd(filtered);
    // Clean pairs differ by ~10-20ms; without filtering, the 350ms artifact would blow RMSSD to >300ms
    expect(rmssd).toBeGreaterThan(5);
    expect(rmssd).toBeLessThan(30);
  });

  it('distinguishes coherent 0.1Hz resonance breathing from chaotic HR and flatlines', () => {
    // 1. Clean 0.1Hz sine wave -> High Coherence
    const coherentBeats: Array<{ elapsedMs: number; rrMs: number }> = [];
    let t1 = 0;
    while (t1 < 140_000) {
      const hr = 64 + Math.sin(2 * Math.PI * 0.1 * (t1 / 1000)) * 9;
      const rr = 60000 / hr;
      t1 += rr;
      coherentBeats.push({ elapsedMs: t1, rrMs: rr });
    }
    const coherentRes = analyzeMindSession(coherentBeats, 140, 'standard');
    expect(coherentRes.coherenceScore).toBeGreaterThanOrEqual(75);
    expect(coherentRes.rsaSwingBpm).toBeGreaterThan(14);

    // 2. Multi-frequency irregular signal -> significantly lower coherence
    const noisyBeats: Array<{ elapsedMs: number; rrMs: number }> = [];
    let t2 = 0;
    let idx = 0;
    while (t2 < 140_000) {
      const s = t2 / 1000;
      const hr =
        72 +
        Math.sin(2 * Math.PI * 0.03 * s) * 3 +
        Math.sin(2 * Math.PI * 0.19 * s) * 3 +
        Math.sin(2 * Math.PI * 0.34 * s) * 4 +
        ((idx % 3) - 1) * 3.5;
      const rr = 60000 / hr;
      t2 += rr;
      idx++;
      noisyBeats.push({ elapsedMs: t2, rrMs: rr });
    }
    const noisyRes = analyzeMindSession(noisyBeats, 140, 'standard');
    expect(noisyRes.coherenceScore).toBeLessThan(45);

    // 3. Flatline HR -> scores 0 (no fake coherence)
    const flatBeats = Array.from({ length: 140 }, (_, i) => ({
      elapsedMs: (i + 1) * 1000,
      rrMs: 1000,
    }));
    const flatRes = analyzeMindSession(flatBeats, 140, 'standard');
    expect(flatRes.coherenceScore).toBe(0);

    // 4. Challenge Levels tighten zones without changing underlying 0-100 score
    expect(classifyCoherenceZone(60, 'standard')).toBe('high');
    expect(classifyCoherenceZone(60, 'high')).toBe('medium');
    expect(classifyCoherenceZone(60, 'master')).toBe('medium');
    expect(classifyCoherenceZone(80, 'master')).toBe('high');
  });

  it('computes Mind 30-day rolling KPI strictly within the same mode and formats short desc', () => {
    const mk = (overrides: Record<string, unknown>) => ({
      id: '1',
      mode: 'meditation' as const,
      protocol: 'open_meditation' as const,
      targetBreathBpm: null,
      challengeLevel: 'standard' as const,
      timerType: 'countdown' as const,
      plannedDurationSeconds: 600,
      actualDurationSeconds: 600,
      startedAt: '2026-12-01T08:00:00Z',
      endedAt: '2026-12-01T08:10:00Z',
      coherenceScore: 50,
      peakCoherence: 68,
      pctLow: 25,
      pctMedium: 35,
      pctHigh: 40,
      rmssdMs: 48,
      avgHr: 64,
      hrDropBpm: 3.5,
      rsaSwingBpm: 8.2,
      artifactCount: 0,
      isPartial: false,
      isSimulated: false,
      notes: '',
      ...overrides,
    });

    const sessions = [
      // Breath session at 88 coherence must NOT pollute Meditation baseline
      mk({ id: '1', mode: 'breath', protocol: 'resonance_equal', targetBreathBpm: 5.5, coherenceScore: 88 }),
      // Meditation baseline at 50
      mk({ id: '2', mode: 'meditation', startedAt: '2026-12-04T08:00:00Z', coherenceScore: 50 }),
      // Simulated meditation at 90 must NOT pollute baseline
      mk({ id: '3', mode: 'meditation', startedAt: '2026-12-06T08:00:00Z', coherenceScore: 90, isSimulated: true }),
      // Latest Meditation at 60 (+20% vs 50)
      mk({ id: '4', mode: 'meditation', startedAt: '2026-12-10T08:00:00Z', coherenceScore: 60 }),
    ];

    const kpi = computeMindKpi(sessions, 'meditation', 'coherence', false);
    expect(kpi.latestYield).toBe(60);
    expect(kpi.rolling30dAvg).toBe(50);
    expect(kpi.deltaPct).toBe(20);
    expect(formatShortMindDesc(sessions[0])).toBe('Resonance 5.5 bpm (10:00) · 88 coh · 48 ms');
  });
});

describe('4-Week Activity Ribbon Grid (3 x 28)', () => {
  it('buckets Strength A/B, Cardio, and combined Breath+Meditation across rolling 28 local days', () => {
    const now = new Date(2026, 11, 12, 15, 0, 0); // Local Dec 12, 2026 15:00
    const mkLocalIso = (daysAgo: number, hour = 10) =>
      new Date(2026, 11, 12 - daysAgo, hour, 0, 0).toISOString();

    const strengthSessions: StrengthSessionSummary[] = [
      {
        id: '1',
        templateId: 'A',
        templateNameSnapshot: 'Workout A',
        startedAt: mkLocalIso(0, 9),
        endedAt: mkLocalIso(0, 9),
        wallDurationSeconds: 1200,
        plannedRounds: 20,
        completedRounds: 20,
        totalTonnageLbs: 7250,
        avgHr: 130,
        totalHeartbeats: 2600,
        yieldLbsPerBeat: 2.79,
        isPartial: false,
        isSimulated: false,
        bleDropoutSeconds: 0,
        notes: '',
      },
      {
        id: '2',
        templateId: 'B',
        templateNameSnapshot: 'Workout B',
        startedAt: mkLocalIso(2, 18),
        endedAt: mkLocalIso(2, 18),
        wallDurationSeconds: 1200,
        plannedRounds: 20,
        completedRounds: 20,
        totalTonnageLbs: 6400,
        avgHr: 125,
        totalHeartbeats: 2500,
        yieldLbsPerBeat: 2.56,
        isPartial: false,
        isSimulated: false,
        bleDropoutSeconds: 0,
        notes: '',
      },
      // Simulated session should be excluded when showSimulated=false
      {
        id: '3',
        templateId: 'A',
        templateNameSnapshot: 'Workout A',
        startedAt: mkLocalIso(1, 10),
        endedAt: mkLocalIso(1, 10),
        wallDurationSeconds: 600,
        plannedRounds: 20,
        completedRounds: 20,
        totalTonnageLbs: 5000,
        avgHr: 120,
        totalHeartbeats: 1200,
        yieldLbsPerBeat: 4.16,
        isPartial: false,
        isSimulated: true,
        bleDropoutSeconds: 0,
        notes: '',
      },
      // Out-of-window session (30 days ago) should be excluded
      {
        id: '4',
        templateId: 'A',
        templateNameSnapshot: 'Workout A',
        startedAt: mkLocalIso(30, 10),
        endedAt: mkLocalIso(30, 10),
        wallDurationSeconds: 1200,
        plannedRounds: 20,
        completedRounds: 20,
        totalTonnageLbs: 7000,
        avgHr: 130,
        totalHeartbeats: 2600,
        yieldLbsPerBeat: 2.69,
        isPartial: false,
        isSimulated: false,
        bleDropoutSeconds: 0,
        notes: '',
      },
    ];

    const cardioSessions = [
      {
        id: '10',
        concept2ResultId: 'c10',
        performedAt: mkLocalIso(0, 7),
        workoutType: 'FixedTimeSplits',
        category: 'steady_state' as const,
        workDistanceM: 7000,
        workTimeTenths: 18000, // 30m
        restTimeTenths: 0,
        avgHr: 140,
        maxHr: 148,
        totalHeartbeats: 4200,
        yieldMPerBeat: 1.67,
        missingHr: false,
        source: 'api' as const,
        notes: '',
      },
    ];

    const mindSessions = [
      {
        id: '20',
        mode: 'breath' as const,
        protocol: 'resonance_equal' as const,
        targetBreathBpm: 5.5,
        challengeLevel: 'standard' as const,
        timerType: 'countdown' as const,
        plannedDurationSeconds: 600,
        actualDurationSeconds: 600, // 10m
        startedAt: mkLocalIso(0, 8),
        endedAt: mkLocalIso(0, 8),
        coherenceScore: 76,
        peakCoherence: 88,
        pctLow: 10,
        pctMedium: 20,
        pctHigh: 70,
        rmssdMs: 55,
        avgHr: 64,
        hrDropBpm: 3,
        rsaSwingBpm: 10,
        artifactCount: 0,
        isPartial: false,
        isSimulated: false,
        notes: '',
      },
      {
        id: '21',
        mode: 'meditation' as const,
        protocol: 'open_meditation' as const,
        targetBreathBpm: null,
        challengeLevel: 'standard' as const,
        timerType: 'countdown' as const,
        plannedDurationSeconds: 900,
        actualDurationSeconds: 900, // 15m
        startedAt: mkLocalIso(0, 20),
        endedAt: mkLocalIso(0, 20),
        coherenceScore: 62,
        peakCoherence: 74,
        pctLow: 15,
        pctMedium: 40,
        pctHigh: 45,
        rmssdMs: 52,
        avgHr: 60,
        hrDropBpm: 4,
        rsaSwingBpm: 7,
        artifactCount: 0,
        isPartial: false,
        isSimulated: false,
        notes: '',
      },
      {
        id: '22',
        mode: 'meditation' as const,
        protocol: 'open_meditation' as const,
        targetBreathBpm: null,
        challengeLevel: 'standard' as const,
        timerType: 'countdown' as const,
        plannedDurationSeconds: 600,
        actualDurationSeconds: 600, // 10m
        startedAt: mkLocalIso(27, 8),
        endedAt: mkLocalIso(27, 8),
        coherenceScore: 58,
        peakCoherence: 70,
        pctLow: 20,
        pctMedium: 40,
        pctHigh: 40,
        rmssdMs: 50,
        avgHr: 61,
        hrDropBpm: 2,
        rsaSwingBpm: 6,
        artifactCount: 0,
        isPartial: false,
        isSimulated: false,
        notes: '',
      },
    ];

    const grid = buildFourWeekActivityGrid({
      strengthSessions,
      cardioSessions,
      mindSessions,
      showSimulated: false,
      now,
    });

    expect(grid.days).toHaveLength(28);
    expect(grid.weeks).toHaveLength(4);
    expect(grid.days[27].isToday).toBe(true);
    expect(grid.days[27].dateKey).toBe(toLocalDateKey(now));

    // Today has Strength A, Cardio, and BOTH Breath + Meditation
    expect(grid.days[27].strengthBadge).toBe('A');
    expect(grid.days[27].cardio).toHaveLength(1);
    expect(grid.days[27].mindKind).toBe('both');

    // Yesterday's simulated strength session was excluded
    expect(grid.days[26].strengthBadge).toBeNull();

    // 2 days ago has Strength B
    expect(grid.days[25].strengthBadge).toBe('B');

    // Day 0 (27 days ago) is inside window and has Meditation
    expect(grid.days[0].mindKind).toBe('meditation');

    // Active days: day 0, day 25, day 27 => 3 active days
    expect(grid.activeDays).toBe(3);
    expect(grid.strengthCount).toBe(2);
    expect(grid.cardioCount).toBe(1);
    expect(grid.mindCount).toBe(3);
    expect(grid.totalSessions).toBe(6);
    // Minutes: 20 + 20 + 30 + 10 + 15 + 10 = 105m
    expect(grid.totalMinutes).toBe(105);
  });
});

describe('Crash-proof raw workout event journal & post-DB-commit cleanup', () => {
  it('reconstructs interrupted mid-workout strength telemetry and tolerates a truncated trailing NDJSON line', () => {
    const journalId = 'str_20261214180000_crash01';
    const rawNdjson = [
      JSON.stringify({
        type: 'session_start',
        ts: '2026-12-14T18:00:00.000Z',
        journalId,
        kind: 'strength',
        startedAt: '2026-12-14T18:00:00.000Z',
        isSimulated: false,
        templateId: 'B',
        templateNameSnapshot: 'Workout B — Split Squat & 1-Arm Row',
        intervalSeconds: 60,
        plannedRounds: 4,
        initialRounds: [
          { roundNumber: 1, exerciseName: 'RFE Split Squat', plannedReps: 10, completedReps: 10, weightLbs: 35, tonnageLbs: 350, isRest: false },
          { roundNumber: 2, exerciseName: '1-Arm Row', plannedReps: 10, completedReps: 10, weightLbs: 44, tonnageLbs: 440, isRest: false },
          { roundNumber: 3, exerciseName: 'RFE Split Squat', plannedReps: 10, completedReps: 10, weightLbs: 35, tonnageLbs: 350, isRest: false },
          { roundNumber: 4, exerciseName: '1-Arm Row', plannedReps: 10, completedReps: 10, weightLbs: 44, tonnageLbs: 440, isRest: false },
        ],
      }),
      JSON.stringify({ type: 'round_start', ts: '2026-12-14T18:00:00.000Z', roundNumber: 1, elapsedSecond: 0, emomElapsedMs: 0 }),
      JSON.stringify({ type: 'hr_sample', ts: '2026-12-14T18:00:10.000Z', elapsedSecond: 10, bpm: 120, rrIntervalsMs: [500] }),
      JSON.stringify({ type: 'round_start', ts: '2026-12-14T18:01:00.000Z', roundNumber: 2, elapsedSecond: 60, emomElapsedMs: 60000 }),
      JSON.stringify({ type: 'round_adjust', ts: '2026-12-14T18:01:25.000Z', roundNumber: 2, completedReps: 8, weightLbs: 44, elapsedSecond: 85 }),
      JSON.stringify({ type: 'hr_sample', ts: '2026-12-14T18:01:30.000Z', elapsedSecond: 90, bpm: 140, rrIntervalsMs: [428.5] }),
      '{"type":"hr_sample","ts":"2026-12-14T18:01:31.000Z","elap', // Simulated power-loss truncated trailing line
    ].join('\n');

    const events = parseNdjsonEvents(rawNdjson);
    expect(events).toHaveLength(6);

    const recovered = reconstructJournalSession(journalId, events);
    expect(recovered).not.toBeNull();
    expect(recovered?.kind).toBe('strength');
    if (recovered?.kind !== 'strength') throw new Error('Expected strength journal');

    expect(recovered.wasInterrupted).toBe(true);
    expect(recovered.isPartial).toBe(true);
    expect(recovered.completedRounds).toBe(2);
    expect(recovered.wallDurationSeconds).toBe(91);
    expect(recovered.rawHrReadings).toHaveLength(2);
    // Round 2 adjusted to 8 reps, unreached rounds 3 & 4 zeroed out
    expect(recovered.rounds[0].completedReps).toBe(10);
    expect(recovered.rounds[1].completedReps).toBe(8);
    expect(recovered.rounds[2].completedReps).toBe(0);
    expect(recovered.rounds[3].completedReps).toBe(0);
    expect(recovered.previewTonnageLbs).toBe(350 + 8 * 44);
  });

  it('persists raw NDJSON journal on disk, preserves it on failed DB save, and cleans up ONLY after confirmed DB commit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ergon-journal-test-'));
    try {
      const dbPath = path.join(tmpDir, 'ergon.db');
      const repo = new ErgonRepository(dbPath);
      const journalStore = WorkoutJournalStore.forDatabasePath(dbPath);
      const app = createApiApp(repo, { journalStore });

      const journalId = 'str_20261214180500_e2etest';
      const expectedFile = path.join(tmpDir, 'workout-journal', `${journalId}.ndjson`);

      // 1. Stream raw events (including text/plain payload like navigator.sendBeacon)
      const appendResp = await app.request(
        `http://localhost:5173/api/journals/${journalId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({
            events: [
              {
                type: 'session_start',
                ts: '2026-12-14T18:05:00.000Z',
                journalId,
                kind: 'strength',
                startedAt: '2026-12-14T18:05:00.000Z',
                isSimulated: false,
                templateId: 'B',
                templateNameSnapshot: 'Workout B — Split Squat & 1-Arm Row',
                intervalSeconds: 60,
                plannedRounds: 2,
                initialRounds: [
                  { roundNumber: 1, exerciseName: 'RFE Split Squat', plannedReps: 10, completedReps: 10, weightLbs: 35, tonnageLbs: 350, isRest: false },
                  { roundNumber: 2, exerciseName: '1-Arm Row', plannedReps: 10, completedReps: 10, weightLbs: 44, tonnageLbs: 440, isRest: false },
                ],
              },
              { type: 'hr_sample', ts: '2026-12-14T18:05:05.000Z', elapsedSecond: 5, bpm: 130, rrIntervalsMs: [461.5] },
              {
                type: 'session_finish',
                ts: '2026-12-14T18:07:00.000Z',
                kind: 'strength',
                endedAt: '2026-12-14T18:07:00.000Z',
                wallDurationSeconds: 120,
                completedRounds: 2,
                isPartial: false,
                rounds: [
                  { roundNumber: 1, exerciseName: 'RFE Split Squat', plannedReps: 10, completedReps: 10, weightLbs: 35, tonnageLbs: 350, isRest: false },
                  { roundNumber: 2, exerciseName: '1-Arm Row', plannedReps: 10, completedReps: 10, weightLbs: 44, tonnageLbs: 440, isRest: false },
                ],
              },
            ],
          }),
        },
      );
      expect(appendResp.status).toBe(200);
      expect(fs.existsSync(expectedFile)).toBe(true);

      // 2. Bootstrap & /api/journals expose the unsaved recovered session
      const bootResp = await app.request('http://localhost:5173/api/bootstrap');
      const boot = await bootResp.json();
      expect(boot.pendingJournals).toHaveLength(1);
      expect(boot.pendingJournals[0].journalId).toBe(journalId);

      // 3. Failed DB save (e.g. validation error) MUST NOT delete the raw NDJSON journal!
      const badSave = await app.request('http://localhost:5173/api/strength/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          templateId: 'B',
          templateNameSnapshot: 'Workout B',
          startedAt: '2026-12-14T18:05:00.000Z',
          endedAt: '2026-12-14T18:07:00.000Z',
          wallDurationSeconds: 120,
          plannedRounds: 2,
          completedRounds: 2,
          isPartial: false,
          isSimulated: false,
          notes: '',
          journalId,
          rounds: [], // Invalid: min 1 round
          rawHrReadings: [{ elapsedSecond: 5, bpm: 130 }],
        }),
      });
      expect(badSave.status).toBe(400);
      expect(fs.existsSync(expectedFile)).toBe(true);

      // 4. Raw NDJSON download works while pending
      const rawResp = await app.request(`http://localhost:5173/api/journals/${journalId}/raw`);
      expect(rawResp.status).toBe(200);
      expect(await rawResp.text()).toContain('"session_start"');

      // 5. Successful DB save with journalId persists to SQLite AND THEN cleans up the NDJSON file
      const goodSave = await app.request('http://localhost:5173/api/strength/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          templateId: 'B',
          templateNameSnapshot: 'Workout B — Split Squat & 1-Arm Row',
          startedAt: '2026-12-14T18:05:00.000Z',
          endedAt: '2026-12-14T18:07:00.000Z',
          wallDurationSeconds: 120,
          plannedRounds: 2,
          completedRounds: 2,
          isPartial: false,
          isSimulated: false,
          notes: 'Saved cleanly',
          journalId,
          rounds: [
            { roundNumber: 1, exerciseName: 'RFE Split Squat', plannedReps: 10, completedReps: 10, weightLbs: 35, isRest: false },
            { roundNumber: 2, exerciseName: '1-Arm Row', plannedReps: 10, completedReps: 10, weightLbs: 44, isRest: false },
          ],
          rawHrReadings: [{ elapsedSecond: 5, bpm: 130, rrIntervalsMs: [461.5] }],
        }),
      });
      expect(goodSave.status).toBe(201);
      const savedSession = await goodSave.json();
      expect(repo.getStrengthSessionDetail(savedSession.id)).not.toBeNull();
      expect(fs.existsSync(expectedFile)).toBe(false);

      const listAfter = await app.request('http://localhost:5173/api/journals');
      expect(await listAfter.json()).toHaveLength(0);

      // 6. Rejects path-traversal journalIds
      const traversalResp = await app.request(
        'http://localhost:5173/api/journals/..%2Fevil/events',
        { method: 'POST', body: JSON.stringify({ events: [] }) },
      );
      expect(traversalResp.status).toBe(400);

      repo.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
