import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { analyzeMindSession } from '../shared/hrv.ts';
import {
  calculateStrengthYield,
  calculateTemplateTargetTonnage,
  integrateHeartRateSamples,
  roundTo,
} from '../shared/metrics.ts';
import type {
  BreathProtocol,
  CardioCategory,
  CardioSessionSummary,
  ChallengeLevel,
  CoherenceZone,
  MindSessionDetail,
  MindSessionMode,
  MindSessionSummary,
  MindTimerType,
  SettingsPublic,
  StrengthSessionDetail,
  StrengthSessionSummary,
  TemplateId,
  WorkoutTemplate,
  WorkoutTemplateSlot,
} from '../shared/types.ts';
import type { z } from 'zod';
import type {
  CreateMindSessionSchema,
  CreateStrengthSessionSchema,
  UpdateSettingsSchema,
  UpdateWorkoutTemplateSchema,
} from '../shared/types.ts';

export interface InternalSettingsRow {
  user_bodyweight_lbs: number;
  max_zone2_hr: number;
  concept2_client_id: string;
  concept2_client_secret: string;
  concept2_environment: 'production' | 'development';
  concept2_access_token: string | null;
  concept2_refresh_token: string | null;
  concept2_token_expires_at: string | null;
  concept2_last_synced_at: string | null;
  show_simulated: number;
  default_breath_protocol: BreathProtocol;
  default_breath_bpm: number;
  default_challenge_level: ChallengeLevel;
  default_mind_duration_min: number;
  breath_audio_enabled: number;
  coherence_chimes_enabled: number;
}

import type { UpsertCardioSessionInput } from '../shared/concept2.ts';
export type { UpsertCardioSessionInput };

export class ErgonRepository {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(
    dbPath: string = process.env.ERGON_DB_PATH || path.resolve(process.cwd(), 'data', 'ergon.db'),
  ) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrateAndSeed();
  }

  close(): void {
    this.db.close();
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  private migrateAndSeed(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        user_bodyweight_lbs REAL NOT NULL DEFAULT 180,
        max_zone2_hr INTEGER NOT NULL DEFAULT 145,
        concept2_client_id TEXT NOT NULL DEFAULT '',
        concept2_client_secret TEXT NOT NULL DEFAULT '',
        concept2_environment TEXT NOT NULL DEFAULT 'production',
        concept2_access_token TEXT,
        concept2_refresh_token TEXT,
        concept2_token_expires_at TEXT,
        concept2_last_synced_at TEXT,
        show_simulated INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS workout_templates (
        id TEXT PRIMARY KEY CHECK (id IN ('A', 'B')),
        name TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL DEFAULT 60,
        total_rounds INTEGER NOT NULL DEFAULT 20,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workout_template_slots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        template_id TEXT NOT NULL REFERENCES workout_templates(id) ON DELETE CASCADE,
        slot_index INTEGER NOT NULL,
        exercise_name TEXT NOT NULL,
        target_reps INTEGER NOT NULL,
        rep_range_label TEXT,
        weight_lbs REAL NOT NULL,
        is_rest INTEGER NOT NULL DEFAULT 0,
        UNIQUE(template_id, slot_index)
      );

      CREATE TABLE IF NOT EXISTS strength_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        template_id TEXT NOT NULL CHECK (template_id IN ('A', 'B')),
        template_name_snapshot TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        wall_duration_seconds INTEGER NOT NULL,
        planned_rounds INTEGER NOT NULL,
        completed_rounds INTEGER NOT NULL,
        total_tonnage_lbs REAL NOT NULL,
        avg_hr REAL NOT NULL,
        total_heartbeats REAL NOT NULL,
        yield_lbs_per_beat REAL NOT NULL,
        is_partial INTEGER NOT NULL DEFAULT 0,
        is_simulated INTEGER NOT NULL DEFAULT 0,
        ble_dropout_seconds INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS strength_session_rounds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES strength_sessions(id) ON DELETE CASCADE,
        round_number INTEGER NOT NULL,
        exercise_name TEXT NOT NULL,
        planned_reps INTEGER NOT NULL,
        completed_reps INTEGER NOT NULL,
        weight_lbs REAL NOT NULL,
        tonnage_lbs REAL NOT NULL,
        is_rest INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS strength_hr_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES strength_sessions(id) ON DELETE CASCADE,
        elapsed_second INTEGER NOT NULL,
        bpm REAL NOT NULL,
        is_interpolated INTEGER NOT NULL DEFAULT 0,
        rr_intervals_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_strength_sessions_started_at ON strength_sessions(started_at);
      CREATE INDEX IF NOT EXISTS idx_strength_hr_samples_session ON strength_hr_samples(session_id, elapsed_second);

      CREATE TABLE IF NOT EXISTS cardio_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        concept2_result_id TEXT NOT NULL UNIQUE,
        performed_at TEXT NOT NULL,
        workout_type TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('steady_state', 'intervals')),
        work_distance_m INTEGER NOT NULL,
        work_time_tenths INTEGER NOT NULL,
        rest_time_tenths INTEGER NOT NULL DEFAULT 0,
        avg_hr REAL,
        max_hr REAL,
        total_heartbeats REAL,
        yield_m_per_beat REAL,
        missing_hr INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL CHECK (source IN ('api', 'csv')),
        notes TEXT NOT NULL DEFAULT '',
        raw_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_cardio_sessions_performed_at ON cardio_sessions(performed_at);

      CREATE TABLE IF NOT EXISTS mind_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mode TEXT NOT NULL CHECK (mode IN ('breath', 'meditation')),
        protocol TEXT NOT NULL,
        target_breath_bpm REAL,
        challenge_level TEXT NOT NULL CHECK (challenge_level IN ('standard', 'high', 'master')),
        timer_type TEXT NOT NULL CHECK (timer_type IN ('countdown', 'stopwatch')),
        planned_duration_seconds INTEGER,
        actual_duration_seconds INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        coherence_score REAL NOT NULL,
        peak_coherence REAL NOT NULL,
        pct_low REAL NOT NULL,
        pct_medium REAL NOT NULL,
        pct_high REAL NOT NULL,
        rmssd_ms REAL NOT NULL,
        avg_hr REAL NOT NULL,
        hr_drop_bpm REAL NOT NULL,
        rsa_swing_bpm REAL NOT NULL,
        artifact_count INTEGER NOT NULL DEFAULT 0,
        is_partial INTEGER NOT NULL DEFAULT 0,
        is_simulated INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS mind_timeline_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES mind_sessions(id) ON DELETE CASCADE,
        elapsed_second INTEGER NOT NULL,
        instant_hr REAL NOT NULL,
        coherence_score REAL NOT NULL,
        coherence_zone TEXT NOT NULL,
        rmssd_window_ms REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mind_rr_intervals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES mind_sessions(id) ON DELETE CASCADE,
        beat_index INTEGER NOT NULL,
        elapsed_ms INTEGER NOT NULL,
        rr_ms REAL NOT NULL,
        is_artifact INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_mind_sessions_started_at ON mind_sessions(started_at);
      CREATE INDEX IF NOT EXISTS idx_mind_timeline_session ON mind_timeline_points(session_id, elapsed_second);
      CREATE INDEX IF NOT EXISTS idx_mind_rr_session ON mind_rr_intervals(session_id, beat_index);
    `);

    // Backwards-compatible additive columns on existing settings table
    const existingSettingCols = new Set(
      (this.db.prepare('PRAGMA table_info(settings)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    const additiveCols: Array<[string, string]> = [
      ['default_breath_protocol', "TEXT NOT NULL DEFAULT 'resonance_equal'"],
      ['default_breath_bpm', 'REAL NOT NULL DEFAULT 5.5'],
      ['default_challenge_level', "TEXT NOT NULL DEFAULT 'standard'"],
      ['default_mind_duration_min', 'INTEGER NOT NULL DEFAULT 10'],
      ['breath_audio_enabled', 'INTEGER NOT NULL DEFAULT 1'],
      ['coherence_chimes_enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ];
    for (const [col, def] of additiveCols) {
      if (!existingSettingCols.has(col)) {
        this.db.exec(`ALTER TABLE settings ADD COLUMN ${col} ${def};`);
      }
    }

    this.runInTransaction(() => {
      const settingsExists = this.db.prepare('SELECT id FROM settings WHERE id = 1').get();
      if (!settingsExists) {
        this.db
          .prepare(
            `INSERT INTO settings (id, user_bodyweight_lbs, max_zone2_hr, concept2_client_id, concept2_client_secret)
             VALUES (1, 180, 145, ?, ?)`,
          )
          .run(process.env.CONCEPT2_CLIENT_ID ?? '', process.env.CONCEPT2_CLIENT_SECRET ?? '');
      }

      const countRow = this.db
        .prepare('SELECT COUNT(*) as cnt FROM workout_templates')
        .get() as { cnt: number };

      if (countRow.cnt === 0) {
        const now = new Date().toISOString();
        const insertTemplate = this.db.prepare(
          `INSERT INTO workout_templates (id, name, interval_seconds, total_rounds, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        const insertSlot = this.db.prepare(
          `INSERT INTO workout_template_slots
           (template_id, slot_index, exercise_name, target_reps, rep_range_label, weight_lbs, is_rest)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );

        // Workout A: 10x KB Swings interleaved with 5x Pushups (5-10) and 5x Presses (5-10) -> 4-min cycle x 5
        insertTemplate.run('A', 'Workout A — Swings, Pushups & Press', 60, 20, now);
        insertSlot.run('A', 0, 'KB Swing', 10, null, 53, 0);
        insertSlot.run('A', 1, 'Pushups', 8, '5–10', 90, 0); // 50% BW @ 180 lbs default
        insertSlot.run('A', 2, 'KB Swing', 10, null, 53, 0);
        insertSlot.run('A', 3, 'Overhead Press', 8, '5–10', 35, 0);

        // Workout B: 10x (5L+5R RFE Split Squat) interleaved with 10x (5L+5R 1-Arm Row) -> 2-min cycle x 10
        insertTemplate.run('B', 'Workout B — Split Squat & 1-Arm Row', 60, 20, now);
        insertSlot.run('B', 0, 'RFE Split Squat (5L + 5R)', 10, '5L + 5R', 125, 0); // 50% BW (90) + 35 lb KB
        insertSlot.run('B', 1, '1-Arm Row (5L + 5R)', 10, '5L + 5R', 53, 0);
      }
    });
  }

  getInternalSettings(): InternalSettingsRow {
    const row = this.db
      .prepare('SELECT * FROM settings WHERE id = 1')
      .get() as unknown as InternalSettingsRow;
    return {
      ...row,
      concept2_client_id: row.concept2_client_id || process.env.CONCEPT2_CLIENT_ID || '',
      concept2_client_secret:
        row.concept2_client_secret || process.env.CONCEPT2_CLIENT_SECRET || '',
    };
  }

  getPublicSettings(): SettingsPublic {
    const row = this.getInternalSettings();
    const skippedRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM cardio_sessions WHERE missing_hr = 1')
      .get() as { cnt: number };

    return {
      userBodyweightLbs: row.user_bodyweight_lbs,
      maxZone2Hr: row.max_zone2_hr,
      concept2ClientId: row.concept2_client_id,
      hasConcept2ClientSecret: Boolean(row.concept2_client_secret),
      concept2Connected: Boolean(row.concept2_access_token || row.concept2_refresh_token),
      concept2Environment: row.concept2_environment,
      concept2LastSyncedAt: row.concept2_last_synced_at,
      showSimulated: Boolean(row.show_simulated),
      skippedNoHrCount: skippedRow.cnt,
      defaultBreathProtocol: row.default_breath_protocol || 'resonance_equal',
      defaultBreathBpm: Number(row.default_breath_bpm ?? 5.5),
      defaultChallengeLevel: row.default_challenge_level || 'standard',
      defaultMindDurationMin: Number(row.default_mind_duration_min ?? 10),
      breathAudioEnabled: Boolean(row.breath_audio_enabled ?? 1),
      coherenceChimesEnabled: Boolean(row.coherence_chimes_enabled ?? 1),
    };
  }

  updateSettings(input: z.infer<typeof UpdateSettingsSchema>): SettingsPublic {
    const current = this.db
      .prepare('SELECT * FROM settings WHERE id = 1')
      .get() as unknown as InternalSettingsRow;

    const nextBw = input.userBodyweightLbs ?? current.user_bodyweight_lbs;
    const nextZone2 = input.maxZone2Hr ?? current.max_zone2_hr;
    const nextClientId =
      input.concept2ClientId !== undefined ? input.concept2ClientId : current.concept2_client_id;
    const nextClientSecret =
      input.concept2ClientSecret !== undefined && input.concept2ClientSecret !== ''
        ? input.concept2ClientSecret
        : current.concept2_client_secret;
    const nextEnv = input.concept2Environment ?? current.concept2_environment;
    const nextShowSim =
      input.showSimulated !== undefined
        ? input.showSimulated
          ? 1
          : 0
        : current.show_simulated;
    const nextBreathProtocol = input.defaultBreathProtocol ?? current.default_breath_protocol;
    const nextBreathBpm = input.defaultBreathBpm ?? current.default_breath_bpm;
    const nextChallenge = input.defaultChallengeLevel ?? current.default_challenge_level;
    const nextMindDur = input.defaultMindDurationMin ?? current.default_mind_duration_min;
    const nextBreathAudio =
      input.breathAudioEnabled !== undefined
        ? input.breathAudioEnabled
          ? 1
          : 0
        : current.breath_audio_enabled;
    const nextCohChimes =
      input.coherenceChimesEnabled !== undefined
        ? input.coherenceChimesEnabled
          ? 1
          : 0
        : current.coherence_chimes_enabled;

    this.db
      .prepare(
        `UPDATE settings
         SET user_bodyweight_lbs = ?,
             max_zone2_hr = ?,
             concept2_client_id = ?,
             concept2_client_secret = ?,
             concept2_environment = ?,
             show_simulated = ?,
             default_breath_protocol = ?,
             default_breath_bpm = ?,
             default_challenge_level = ?,
             default_mind_duration_min = ?,
             breath_audio_enabled = ?,
             coherence_chimes_enabled = ?
         WHERE id = 1`,
      )
      .run(
        nextBw,
        nextZone2,
        nextClientId,
        nextClientSecret,
        nextEnv,
        nextShowSim,
        nextBreathProtocol,
        nextBreathBpm,
        nextChallenge,
        nextMindDur,
        nextBreathAudio,
        nextCohChimes,
      );

    return this.getPublicSettings();
  }

  saveConcept2Tokens(tokens: {
    accessToken: string;
    refreshToken: string;
    expiresAtIso: string;
  }): void {
    this.db
      .prepare(
        `UPDATE settings
         SET concept2_access_token = ?,
             concept2_refresh_token = ?,
             concept2_token_expires_at = ?
         WHERE id = 1`,
      )
      .run(tokens.accessToken, tokens.refreshToken, tokens.expiresAtIso);
  }

  disconnectConcept2(): SettingsPublic {
    this.db
      .prepare(
        `UPDATE settings
         SET concept2_access_token = NULL,
             concept2_refresh_token = NULL,
             concept2_token_expires_at = NULL
         WHERE id = 1`,
      )
      .run();
    return this.getPublicSettings();
  }

  markConcept2Synced(syncedAtIso: string): void {
    this.db
      .prepare('UPDATE settings SET concept2_last_synced_at = ? WHERE id = 1')
      .run(syncedAtIso);
  }

  getTemplates(): WorkoutTemplate[] {
    const templateRows = this.db
      .prepare('SELECT * FROM workout_templates ORDER BY id ASC')
      .all() as Array<{
      id: TemplateId;
      name: string;
      interval_seconds: number;
      total_rounds: number;
      updated_at: string;
    }>;

    const slotRows = this.db
      .prepare('SELECT * FROM workout_template_slots ORDER BY template_id ASC, slot_index ASC')
      .all() as Array<{
      template_id: TemplateId;
      slot_index: number;
      exercise_name: string;
      target_reps: number;
      rep_range_label: string | null;
      weight_lbs: number;
      is_rest: number;
    }>;

    return templateRows.map((t) => {
      const slots: WorkoutTemplateSlot[] = slotRows
        .filter((s) => s.template_id === t.id)
        .map((s) => ({
          slotIndex: s.slot_index,
          exerciseName: s.exercise_name,
          targetReps: s.target_reps,
          repRangeLabel: s.rep_range_label,
          weightLbs: s.weight_lbs,
          isRest: Boolean(s.is_rest),
        }));

      return {
        id: t.id,
        name: t.name,
        intervalSeconds: t.interval_seconds,
        totalRounds: t.total_rounds,
        updatedAt: t.updated_at,
        slots,
        targetTonnageLbs: calculateTemplateTargetTonnage(slots, t.total_rounds),
      };
    });
  }

  updateTemplate(
    id: TemplateId,
    input: z.infer<typeof UpdateWorkoutTemplateSchema>,
  ): WorkoutTemplate {
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE workout_templates
           SET name = ?, interval_seconds = ?, total_rounds = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(input.name, input.intervalSeconds, input.totalRounds, now, id);

      this.db.prepare('DELETE FROM workout_template_slots WHERE template_id = ?').run(id);

      const insertSlot = this.db.prepare(
        `INSERT INTO workout_template_slots
         (template_id, slot_index, exercise_name, target_reps, rep_range_label, weight_lbs, is_rest)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      input.slots.forEach((slot, idx) => {
        const isRest = slot.isRest;
        insertSlot.run(
          id,
          idx,
          isRest ? slot.exerciseName || 'Rest' : slot.exerciseName,
          isRest ? 0 : slot.targetReps,
          isRest ? null : (slot.repRangeLabel ?? null),
          isRest ? 0 : slot.weightLbs,
          isRest ? 1 : 0,
        );
      });
    });

    const updated = this.getTemplates().find((t) => t.id === id);
    if (!updated) {
      throw new Error(`Template ${id} not found after update`);
    }
    return updated;
  }

  listStrengthSessions(): StrengthSessionSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM strength_sessions ORDER BY started_at ASC')
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapStrengthSummaryRow(r));
  }

  getStrengthSessionDetail(id: string | number): StrengthSessionDetail | null {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return null;
    const row = this.db
      .prepare('SELECT * FROM strength_sessions WHERE id = ?')
      .get(numId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const summary = this.mapStrengthSummaryRow(row);
    const roundRows = this.db
      .prepare(
        'SELECT * FROM strength_session_rounds WHERE session_id = ? ORDER BY round_number ASC',
      )
      .all(numId) as Array<{
      round_number: number;
      exercise_name: string;
      planned_reps: number;
      completed_reps: number;
      weight_lbs: number;
      tonnage_lbs: number;
      is_rest: number;
    }>;

    const hrRows = this.db
      .prepare(
        'SELECT * FROM strength_hr_samples WHERE session_id = ? ORDER BY elapsed_second ASC',
      )
      .all(numId) as Array<{
      elapsed_second: number;
      bpm: number;
      is_interpolated: number;
      rr_intervals_json: string | null;
    }>;

    return {
      ...summary,
      rounds: roundRows.map((rr) => ({
        roundNumber: rr.round_number,
        exerciseName: rr.exercise_name,
        plannedReps: rr.planned_reps,
        completedReps: rr.completed_reps,
        weightLbs: rr.weight_lbs,
        tonnageLbs: rr.tonnage_lbs,
        isRest: Boolean(rr.is_rest),
      })),
      hrSamples: hrRows.map((hr) => ({
        elapsedSecond: hr.elapsed_second,
        bpm: hr.bpm,
        isInterpolated: Boolean(hr.is_interpolated),
        ...(hr.rr_intervals_json ? { rrIntervalsMs: JSON.parse(hr.rr_intervals_json) } : {}),
      })),
    };
  }

  createStrengthSession(
    input: z.infer<typeof CreateStrengthSessionSchema>,
  ): StrengthSessionDetail {
    const hrIntegrated = integrateHeartRateSamples(input.rawHrReadings, input.wallDurationSeconds);

    const normalizedRounds = input.rounds.map((r) => {
      const tonnageLbs = r.isRest ? 0 : roundTo(r.completedReps * r.weightLbs, 2);
      return {
        ...r,
        tonnageLbs,
      };
    });

    const totalTonnageLbs = roundTo(
      normalizedRounds.reduce((acc, r) => acc + r.tonnageLbs, 0),
      2,
    );
    const yieldLbsPerBeat = calculateStrengthYield(totalTonnageLbs, hrIntegrated.totalHeartbeats);

    const insertedId = this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO strength_sessions (
            template_id, template_name_snapshot, started_at, ended_at,
            wall_duration_seconds, planned_rounds, completed_rounds,
            total_tonnage_lbs, avg_hr, total_heartbeats, yield_lbs_per_beat,
            is_partial, is_simulated, ble_dropout_seconds, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.templateId,
          input.templateNameSnapshot,
          input.startedAt,
          input.endedAt,
          input.wallDurationSeconds,
          input.plannedRounds,
          input.completedRounds,
          totalTonnageLbs,
          hrIntegrated.avgHr,
          hrIntegrated.totalHeartbeats,
          yieldLbsPerBeat,
          input.isPartial ? 1 : 0,
          input.isSimulated ? 1 : 0,
          hrIntegrated.bleDropoutSeconds,
          input.notes,
        );

      const sessionId = Number(res.lastInsertRowid);

      const insertRound = this.db.prepare(
        `INSERT INTO strength_session_rounds (
          session_id, round_number, exercise_name, planned_reps,
          completed_reps, weight_lbs, tonnage_lbs, is_rest
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of normalizedRounds) {
        insertRound.run(
          sessionId,
          r.roundNumber,
          r.exerciseName,
          r.plannedReps,
          r.completedReps,
          r.weightLbs,
          r.tonnageLbs,
          r.isRest ? 1 : 0,
        );
      }

      const insertSample = this.db.prepare(
        `INSERT INTO strength_hr_samples (
          session_id, elapsed_second, bpm, is_interpolated, rr_intervals_json
        ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const s of hrIntegrated.samples) {
        insertSample.run(
          sessionId,
          s.elapsedSecond,
          s.bpm,
          s.isInterpolated ? 1 : 0,
          s.rrIntervalsMs && s.rrIntervalsMs.length > 0 ? JSON.stringify(s.rrIntervalsMs) : null,
        );
      }

      return sessionId;
    });

    return this.getStrengthSessionDetail(insertedId)!;
  }

  updateStrengthSessionNotes(id: string | number, notes: string): StrengthSessionSummary | null {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return null;
    const res = this.db
      .prepare('UPDATE strength_sessions SET notes = ? WHERE id = ?')
      .run(notes, numId);
    if (res.changes === 0) return null;
    const row = this.db
      .prepare('SELECT * FROM strength_sessions WHERE id = ?')
      .get(numId) as Record<string, unknown>;
    return this.mapStrengthSummaryRow(row);
  }

  deleteStrengthSession(id: string | number): boolean {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return false;
    const res = this.db.prepare('DELETE FROM strength_sessions WHERE id = ?').run(numId);
    return Number(res.changes) > 0;
  }

  listCardioSessions(): CardioSessionSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM cardio_sessions ORDER BY performed_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCardioSummaryRow(r));
  }

  getCardioSession(id: string | number): CardioSessionSummary | null {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return null;
    const row = this.db
      .prepare('SELECT * FROM cardio_sessions WHERE id = ?')
      .get(numId) as Record<string, unknown> | undefined;
    return row ? this.mapCardioSummaryRow(row) : null;
  }

  upsertCardioSessions(items: UpsertCardioSessionInput[]): {
    importedOrUpdated: number;
    skippedMissingHr: number;
  } {
    let importedOrUpdated = 0;
    let skippedMissingHr = 0;

    this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO cardio_sessions (
          concept2_result_id, performed_at, workout_type, category,
          work_distance_m, work_time_tenths, rest_time_tenths,
          avg_hr, max_hr, total_heartbeats, yield_m_per_beat,
          missing_hr, source, notes, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(concept2_result_id) DO UPDATE SET
          performed_at = excluded.performed_at,
          workout_type = excluded.workout_type,
          category = excluded.category,
          work_distance_m = excluded.work_distance_m,
          work_time_tenths = excluded.work_time_tenths,
          rest_time_tenths = excluded.rest_time_tenths,
          avg_hr = excluded.avg_hr,
          max_hr = excluded.max_hr,
          total_heartbeats = excluded.total_heartbeats,
          yield_m_per_beat = excluded.yield_m_per_beat,
          missing_hr = excluded.missing_hr,
          source = excluded.source,
          raw_json = COALESCE(excluded.raw_json, cardio_sessions.raw_json)
      `);

      for (const item of items) {
        stmt.run(
          item.concept2ResultId,
          item.performedAt,
          item.workoutType,
          item.category,
          item.workDistanceM,
          item.workTimeTenths,
          item.restTimeTenths,
          item.avgHr,
          item.maxHr,
          item.totalHeartbeats,
          item.yieldMPerBeat,
          item.missingHr ? 1 : 0,
          item.source,
          item.notes,
          item.rawJson,
        );
        if (item.missingHr) {
          skippedMissingHr++;
        } else {
          importedOrUpdated++;
        }
      }
    });

    return { importedOrUpdated, skippedMissingHr };
  }

  updateCardioSessionNotes(id: string | number, notes: string): CardioSessionSummary | null {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return null;
    const res = this.db
      .prepare('UPDATE cardio_sessions SET notes = ? WHERE id = ?')
      .run(notes, numId);
    if (res.changes === 0) return null;
    return this.getCardioSession(numId);
  }

  deleteCardioSession(id: string | number): boolean {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return false;
    const res = this.db.prepare('DELETE FROM cardio_sessions WHERE id = ?').run(numId);
    return Number(res.changes) > 0;
  }

  listMindSessions(): MindSessionSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM mind_sessions ORDER BY started_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMindSummaryRow(r));
  }

  getMindSessionDetail(id: string | number): MindSessionDetail | null {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return null;
    const row = this.db
      .prepare('SELECT * FROM mind_sessions WHERE id = ?')
      .get(numId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const summary = this.mapMindSummaryRow(row);
    const timelineRows = this.db
      .prepare('SELECT * FROM mind_timeline_points WHERE session_id = ? ORDER BY elapsed_second ASC')
      .all(numId) as Array<{
      elapsed_second: number;
      instant_hr: number;
      coherence_score: number;
      coherence_zone: CoherenceZone;
      rmssd_window_ms: number;
    }>;

    const rrCountRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM mind_rr_intervals WHERE session_id = ?')
      .get(numId) as { cnt: number };

    return {
      ...summary,
      timeline: timelineRows.map((p) => ({
        elapsedSecond: p.elapsed_second,
        instantHr: p.instant_hr,
        coherenceScore: p.coherence_score,
        coherenceZone: p.coherence_zone,
        rmssdWindowMs: p.rmssd_window_ms,
      })),
      rrCount: rrCountRow.cnt,
    };
  }

  createMindSession(input: z.infer<typeof CreateMindSessionSchema>): MindSessionDetail {
    const analyzed = analyzeMindSession(
      input.rawRrBeats,
      input.actualDurationSeconds,
      input.challengeLevel,
    );

    const insertedId = this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO mind_sessions (
            mode, protocol, target_breath_bpm, challenge_level, timer_type,
            planned_duration_seconds, actual_duration_seconds, started_at, ended_at,
            coherence_score, peak_coherence, pct_low, pct_medium, pct_high,
            rmssd_ms, avg_hr, hr_drop_bpm, rsa_swing_bpm, artifact_count,
            is_partial, is_simulated, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.mode,
          input.protocol,
          input.targetBreathBpm ?? null,
          input.challengeLevel,
          input.timerType,
          input.plannedDurationSeconds ?? null,
          input.actualDurationSeconds,
          input.startedAt,
          input.endedAt,
          analyzed.coherenceScore,
          analyzed.peakCoherence,
          analyzed.pctLow,
          analyzed.pctMedium,
          analyzed.pctHigh,
          analyzed.rmssdMs,
          analyzed.avgHr,
          analyzed.hrDropBpm,
          analyzed.rsaSwingBpm,
          analyzed.artifactCount,
          input.isPartial ? 1 : 0,
          input.isSimulated ? 1 : 0,
          input.notes,
        );

      const sessionId = Number(res.lastInsertRowid);

      const insertTimeline = this.db.prepare(
        `INSERT INTO mind_timeline_points (
          session_id, elapsed_second, instant_hr, coherence_score, coherence_zone, rmssd_window_ms
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const p of analyzed.timeline) {
        insertTimeline.run(
          sessionId,
          p.elapsedSecond,
          p.instantHr,
          p.coherenceScore,
          p.coherenceZone,
          p.rmssdWindowMs,
        );
      }

      const insertRr = this.db.prepare(
        `INSERT INTO mind_rr_intervals (
          session_id, beat_index, elapsed_ms, rr_ms, is_artifact
        ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const b of analyzed.filteredBeats) {
        insertRr.run(sessionId, b.beatIndex, b.elapsedMs, b.rrMs, b.isArtifact ? 1 : 0);
      }

      return sessionId;
    });

    return this.getMindSessionDetail(insertedId)!;
  }

  updateMindSessionNotes(id: string | number, notes: string): MindSessionSummary | null {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return null;
    const res = this.db
      .prepare('UPDATE mind_sessions SET notes = ? WHERE id = ?')
      .run(notes, numId);
    if (res.changes === 0) return null;
    const row = this.db
      .prepare('SELECT * FROM mind_sessions WHERE id = ?')
      .get(numId) as Record<string, unknown>;
    return this.mapMindSummaryRow(row);
  }

  deleteMindSession(id: string | number): boolean {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return false;
    const res = this.db.prepare('DELETE FROM mind_sessions WHERE id = ?').run(numId);
    return Number(res.changes) > 0;
  }

  private mapMindSummaryRow(r: Record<string, unknown>): MindSessionSummary {
    return {
      id: String(r.id),
      mode: r.mode as MindSessionMode,
      protocol: r.protocol as BreathProtocol,
      targetBreathBpm:
        r.target_breath_bpm !== null && r.target_breath_bpm !== undefined
          ? Number(r.target_breath_bpm)
          : null,
      challengeLevel: r.challenge_level as ChallengeLevel,
      timerType: r.timer_type as MindTimerType,
      plannedDurationSeconds:
        r.planned_duration_seconds !== null && r.planned_duration_seconds !== undefined
          ? Number(r.planned_duration_seconds)
          : null,
      actualDurationSeconds: Number(r.actual_duration_seconds),
      startedAt: String(r.started_at),
      endedAt: String(r.ended_at),
      coherenceScore: Number(r.coherence_score),
      peakCoherence: Number(r.peak_coherence),
      pctLow: Number(r.pct_low),
      pctMedium: Number(r.pct_medium),
      pctHigh: Number(r.pct_high),
      rmssdMs: Number(r.rmssd_ms),
      avgHr: Number(r.avg_hr),
      hrDropBpm: Number(r.hr_drop_bpm),
      rsaSwingBpm: Number(r.rsa_swing_bpm),
      artifactCount: Number(r.artifact_count),
      isPartial: Boolean(r.is_partial),
      isSimulated: Boolean(r.is_simulated),
      notes: String(r.notes ?? ''),
    };
  }

  private mapStrengthSummaryRow(r: Record<string, unknown>): StrengthSessionSummary {
    return {
      id: String(r.id),
      templateId: r.template_id as TemplateId,
      templateNameSnapshot: String(r.template_name_snapshot),
      startedAt: String(r.started_at),
      endedAt: String(r.ended_at),
      wallDurationSeconds: Number(r.wall_duration_seconds),
      plannedRounds: Number(r.planned_rounds),
      completedRounds: Number(r.completed_rounds),
      totalTonnageLbs: Number(r.total_tonnage_lbs),
      avgHr: Number(r.avg_hr),
      totalHeartbeats: Number(r.total_heartbeats),
      yieldLbsPerBeat: Number(r.yield_lbs_per_beat),
      isPartial: Boolean(r.is_partial),
      isSimulated: Boolean(r.is_simulated),
      bleDropoutSeconds: Number(r.ble_dropout_seconds),
      notes: String(r.notes ?? ''),
    };
  }

  private mapCardioSummaryRow(r: Record<string, unknown>): CardioSessionSummary {
    return {
      id: String(r.id),
      concept2ResultId: String(r.concept2_result_id),
      performedAt: String(r.performed_at),
      workoutType: String(r.workout_type),
      category: r.category as CardioCategory,
      workDistanceM: Number(r.work_distance_m),
      workTimeTenths: Number(r.work_time_tenths),
      restTimeTenths: Number(r.rest_time_tenths),
      avgHr: r.avg_hr !== null && r.avg_hr !== undefined ? Number(r.avg_hr) : null,
      maxHr: r.max_hr !== null && r.max_hr !== undefined ? Number(r.max_hr) : null,
      totalHeartbeats:
        r.total_heartbeats !== null && r.total_heartbeats !== undefined
          ? Number(r.total_heartbeats)
          : null,
      yieldMPerBeat:
        r.yield_m_per_beat !== null && r.yield_m_per_beat !== undefined
          ? Number(r.yield_m_per_beat)
          : null,
      missingHr: Boolean(r.missing_hr),
      source: r.source as 'api' | 'csv',
      notes: String(r.notes ?? ''),
    };
  }
}
