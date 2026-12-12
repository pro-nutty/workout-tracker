import { describe, expect, it } from 'vitest';
import { parseHeartRateMeasurement } from '../shared/bleHeartRate.ts';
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
      id: 1,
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
      baseSession({ id: 1, templateId: 'A', startedAt: '2026-12-01T15:00:00Z', yieldLbsPerBeat: 4.5 }),
      // Template B full baseline session (2.0)
      baseSession({ id: 2, templateId: 'B', startedAt: '2026-12-03T15:00:00Z', yieldLbsPerBeat: 2.0 }),
      // Template B PARTIAL session (3.2) — must be excluded from 30d baseline
      baseSession({
        id: 3,
        templateId: 'B',
        startedAt: '2026-12-05T15:00:00Z',
        yieldLbsPerBeat: 3.2,
        isPartial: true,
      }),
      // Template B SIMULATED session (3.5) — must be excluded from 30d baseline
      baseSession({
        id: 4,
        templateId: 'B',
        startedAt: '2026-12-07T15:00:00Z',
        yieldLbsPerBeat: 3.5,
        isSimulated: true,
      }),
      // Latest session: Template B at 2.2 lbs/beat (+10% vs 2.0 baseline!)
      baseSession({ id: 5, templateId: 'B', startedAt: '2026-12-10T15:00:00Z', yieldLbsPerBeat: 2.2 }),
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
      id: 1,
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
      id: 2,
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
});
