import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  calculateStrengthYield,
  calculateTemplateTargetTonnage,
  integrateHeartRateSamples,
  roundTo,
} from '../shared/metrics.ts';
import type {
  CardioCategory,
  CardioSessionSummary,
  SettingsPublic,
  StrengthSessionDetail,
  StrengthSessionSummary,
  TemplateId,
  WorkoutTemplate,
  WorkoutTemplateSlot,
} from '../shared/types.ts';
import type { z } from 'zod';
import type {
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

export class ErgonRepository {
  readonly db: DatabaseSync;

  constructor(
    dbPath: string = process.env.ERGON_DB_PATH || path.resolve(process.cwd(), 'data', 'ergon.db'),
  ) {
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
    `);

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

    this.db
      .prepare(
        `UPDATE settings
         SET user_bodyweight_lbs = ?,
             max_zone2_hr = ?,
             concept2_client_id = ?,
             concept2_client_secret = ?,
             concept2_environment = ?,
             show_simulated = ?
         WHERE id = 1`,
      )
      .run(nextBw, nextZone2, nextClientId, nextClientSecret, nextEnv, nextShowSim);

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

  getStrengthSessionDetail(id: number): StrengthSessionDetail | null {
    const row = this.db
      .prepare('SELECT * FROM strength_sessions WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;

    const summary = this.mapStrengthSummaryRow(row);
    const roundRows = this.db
      .prepare(
        'SELECT * FROM strength_session_rounds WHERE session_id = ? ORDER BY round_number ASC',
      )
      .all(id) as Array<{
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
      .all(id) as Array<{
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

  updateStrengthSessionNotes(id: number, notes: string): StrengthSessionSummary | null {
    const res = this.db
      .prepare('UPDATE strength_sessions SET notes = ? WHERE id = ?')
      .run(notes, id);
    if (res.changes === 0) return null;
    const row = this.db
      .prepare('SELECT * FROM strength_sessions WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapStrengthSummaryRow(row);
  }

  deleteStrengthSession(id: number): boolean {
    const res = this.db.prepare('DELETE FROM strength_sessions WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  listCardioSessions(): CardioSessionSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM cardio_sessions ORDER BY performed_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCardioSummaryRow(r));
  }

  getCardioSession(id: number): CardioSessionSummary | null {
    const row = this.db
      .prepare('SELECT * FROM cardio_sessions WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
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

  updateCardioSessionNotes(id: number, notes: string): CardioSessionSummary | null {
    const res = this.db
      .prepare('UPDATE cardio_sessions SET notes = ? WHERE id = ?')
      .run(notes, id);
    if (res.changes === 0) return null;
    return this.getCardioSession(id);
  }

  deleteCardioSession(id: number): boolean {
    const res = this.db.prepare('DELETE FROM cardio_sessions WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapStrengthSummaryRow(r: Record<string, unknown>): StrengthSessionSummary {
    return {
      id: Number(r.id),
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
      id: Number(r.id),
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
