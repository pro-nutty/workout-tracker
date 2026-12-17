import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { calculateTemplateTargetTonnage } from '../src/shared/metrics.ts';
import type {
  BreathProtocol,
  CardioCategory,
  ChallengeLevel,
  CoherenceZone,
  MindSessionMode,
  MindTimerType,
  TemplateId,
  WorkoutTemplateSlot,
} from '../src/shared/types.ts';

// Resolve firebase-admin from functions/node_modules so root stays lightweight
const requireFromFunctions = createRequire(
  path.resolve(process.cwd(), 'functions', 'package.json'),
);
const { initializeApp, applicationDefault, getApps } = requireFromFunctions(
  'firebase-admin/app',
) as typeof import('firebase-admin/app');
const { getAuth } = requireFromFunctions(
  'firebase-admin/auth',
) as typeof import('firebase-admin/auth');
const { getFirestore } = requireFromFunctions(
  'firebase-admin/firestore',
) as typeof import('firebase-admin/firestore');

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

const hasFlag = (flag: string) => process.argv.includes(flag);

const DEFAULT_PROD_DB = path.join(os.homedir(), 'Library', 'Application Support', 'Ergon', 'ergon.db');
const dbPath = path.resolve(parseArg('--db') || DEFAULT_PROD_DB);
const projectId = parseArg('--project') || 'ergon-fitness';
const firestoreDbId = parseArg('--database') || 'ergon-db';
const targetEmail = parseArg('--email') || 'pro.nutty@gmail.com';
const explicitUid = parseArg('--uid');
const dryRun = hasFlag('--dry-run');

if (!fs.existsSync(dbPath)) {
  console.error(`SQLite database not found at: ${dbPath}`);
  process.exit(1);
}

const sqlite = new DatabaseSync(dbPath, { readOnly: true });

function tableExists(name: string): boolean {
  const row = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
    .get(name);
  return Boolean(row);
}

async function main() {
  console.log(`\n[Ergon Migration] Reading SQLite DB: ${dbPath}`);
  console.log(`[Ergon Migration] Target Firebase project=${projectId} database=${firestoreDbId}`);
  console.log(`[Ergon Migration] Mode: ${dryRun ? 'DRY RUN (no writes)' : 'LIVE WRITE'}\n`);

  const settingsRow = tableExists('settings')
    ? (sqlite.prepare('SELECT * FROM settings WHERE id = 1').get() as Record<string, unknown> | undefined)
    : undefined;

  const templateRows = tableExists('workout_templates')
    ? (sqlite.prepare('SELECT * FROM workout_templates ORDER BY id ASC').all() as Array<Record<string, unknown>>)
    : [];
  const slotRows = tableExists('workout_template_slots')
    ? (sqlite
        .prepare('SELECT * FROM workout_template_slots ORDER BY template_id ASC, slot_index ASC')
        .all() as Array<Record<string, unknown>>)
    : [];

  const strengthRows = tableExists('strength_sessions')
    ? (sqlite.prepare('SELECT * FROM strength_sessions ORDER BY id ASC').all() as Array<Record<string, unknown>>)
    : [];
  const cardioRows = tableExists('cardio_sessions')
    ? (sqlite.prepare('SELECT * FROM cardio_sessions ORDER BY id ASC').all() as Array<Record<string, unknown>>)
    : [];
  const mindRows = tableExists('mind_sessions')
    ? (sqlite.prepare('SELECT * FROM mind_sessions ORDER BY id ASC').all() as Array<Record<string, unknown>>)
    : [];

  console.log('SQLite summary:');
  console.log(`  settings:          ${settingsRow ? 1 : 0}`);
  console.log(`  workout_templates: ${templateRows.length} (${slotRows.length} slots)`);
  console.log(`  strength_sessions: ${strengthRows.length}`);
  console.log(`  cardio_sessions:   ${cardioRows.length}`);
  console.log(`  mind_sessions:     ${mindRows.length}`);

  if (dryRun) {
    console.log('\n[DRY RUN] Completed inspection with zero writes.');
    sqlite.close();
    return;
  }

  if (getApps().length === 0) {
    initializeApp({
      credential: applicationDefault(),
      projectId,
    });
  }

  const adminAuth = getAuth();
  const firestore = getFirestore(firestoreDbId);

  let uid = explicitUid;
  let userEmail: string | null = targetEmail;
  let displayName: string | null = null;

  if (!uid) {
    try {
      const userRecord = await adminAuth.getUserByEmail(targetEmail);
      uid = userRecord.uid;
      userEmail = userRecord.email ?? targetEmail;
      displayName = userRecord.displayName ?? null;
      console.log(`\nResolved Firebase Auth user: ${userEmail} -> uid=${uid}`);
    } catch (err) {
      console.error(
        `\nCould not find Firebase Auth user for "${targetEmail}". Sign in to Ergon once with Google/Apple first (or pass --uid <uid>).`,
      );
      throw err;
    }
  } else {
    console.log(`\nUsing explicit uid=${uid}`);
  }

  const nowIso = new Date().toISOString();

  // 1. Migrate settings + optional Concept2 private tokens
  if (settingsRow) {
    const hasC2Tokens = Boolean(
      settingsRow.concept2_access_token || settingsRow.concept2_refresh_token,
    );
    const c2Env =
      settingsRow.concept2_environment === 'development' ? 'development' : 'production';

    await firestore.doc(`users/${uid}`).set(
      {
        userBodyweightLbs: Number(settingsRow.user_bodyweight_lbs ?? 180),
        maxZone2Hr: Number(settingsRow.max_zone2_hr ?? 145),
        concept2Connected: hasC2Tokens,
        concept2Environment: c2Env,
        concept2LastSyncedAt: settingsRow.concept2_last_synced_at
          ? String(settingsRow.concept2_last_synced_at)
          : null,
        showSimulated: Boolean(settingsRow.show_simulated),
        defaultBreathProtocol: (settingsRow.default_breath_protocol ||
          'resonance_equal') as BreathProtocol,
        defaultBreathBpm: Number(settingsRow.default_breath_bpm ?? 5.5),
        defaultChallengeLevel: (settingsRow.default_challenge_level || 'standard') as ChallengeLevel,
        defaultMindDurationMin: Number(settingsRow.default_mind_duration_min ?? 10),
        breathAudioEnabled: Boolean(settingsRow.breath_audio_enabled ?? 1),
        coherenceChimesEnabled: Boolean(settingsRow.coherence_chimes_enabled ?? 1),
        email: userEmail,
        displayName,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      { merge: true },
    );

    if (hasC2Tokens) {
      await firestore.doc(`users/${uid}/private/concept2`).set({
        accessToken: String(settingsRow.concept2_access_token ?? ''),
        refreshToken: String(settingsRow.concept2_refresh_token ?? ''),
        expiresAtIso: settingsRow.concept2_token_expires_at
          ? String(settingsRow.concept2_token_expires_at)
          : nowIso,
        environment: c2Env,
        updatedAt: nowIso,
      });
    }
    console.log('  ✓ Migrated user settings' + (hasC2Tokens ? ' + Concept2 private tokens' : ''));
  }

  // 2. Migrate Workout A & B templates
  for (const t of templateRows) {
    const templateId = String(t.id) as TemplateId;
    if (templateId !== 'A' && templateId !== 'B') continue;

    const slots: WorkoutTemplateSlot[] = slotRows
      .filter((s) => String(s.template_id) === templateId)
      .map((s) => ({
        slotIndex: Number(s.slot_index),
        exerciseName: String(s.exercise_name),
        targetReps: Number(s.target_reps),
        repRangeLabel: s.rep_range_label !== null && s.rep_range_label !== undefined
          ? String(s.rep_range_label)
          : null,
        weightLbs: Number(s.weight_lbs),
        isRest: Boolean(s.is_rest),
      }));

    const totalRounds = Number(t.total_rounds);
    await firestore.doc(`users/${uid}/templates/${templateId}`).set({
      id: templateId,
      name: String(t.name),
      intervalSeconds: Number(t.interval_seconds),
      totalRounds,
      updatedAt: String(t.updated_at || nowIso),
      slots,
      targetTonnageLbs: calculateTemplateTargetTonnage(slots, totalRounds),
    });
  }
  console.log(`  ✓ Migrated ${templateRows.length} workout templates`);

  // 3. Migrate Strength Sessions + Rounds + 1Hz HR Telemetry
  for (const r of strengthRows) {
    const legacyId = Number(r.id);
    const docId = `legacy-strength-${legacyId}`;

    const roundRows = sqlite
      .prepare('SELECT * FROM strength_session_rounds WHERE session_id = ? ORDER BY round_number ASC')
      .all(legacyId) as Array<Record<string, unknown>>;

    const hrRows = sqlite
      .prepare('SELECT * FROM strength_hr_samples WHERE session_id = ? ORDER BY elapsed_second ASC')
      .all(legacyId) as Array<Record<string, unknown>>;

    const rounds = roundRows.map((rr) => ({
      roundNumber: Number(rr.round_number),
      exerciseName: String(rr.exercise_name),
      plannedReps: Number(rr.planned_reps),
      completedReps: Number(rr.completed_reps),
      weightLbs: Number(rr.weight_lbs),
      tonnageLbs: Number(rr.tonnage_lbs),
      isRest: Boolean(rr.is_rest),
    }));

    const samples = hrRows.map((hr) => ({
      elapsedSecond: Number(hr.elapsed_second),
      bpm: Number(hr.bpm),
      isInterpolated: Boolean(hr.is_interpolated),
      ...(hr.rr_intervals_json ? { rrIntervalsMs: JSON.parse(String(hr.rr_intervals_json)) } : {}),
    }));

    await firestore.doc(`users/${uid}/strengthSessions/${docId}`).set({
      templateId: String(r.template_id) as TemplateId,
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
      rounds,
    });

    await firestore.doc(`users/${uid}/strengthSessions/${docId}/telemetry/hr`).set({
      samples,
    });
  }
  console.log(`  ✓ Migrated ${strengthRows.length} strength sessions with rounds & HR telemetry`);

  // 4. Migrate Cardio Sessions (keyed by concept2_result_id for idempotency)
  for (const r of cardioRows) {
    const c2Id = String(r.concept2_result_id);
    await firestore.doc(`users/${uid}/cardioSessions/${c2Id}`).set({
      concept2ResultId: c2Id,
      performedAt: String(r.performed_at),
      workoutType: String(r.workout_type),
      category: String(r.category) as CardioCategory,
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
      source: (r.source === 'csv' ? 'csv' : 'api') as 'api' | 'csv',
      notes: String(r.notes ?? ''),
    });
  }
  console.log(`  ✓ Migrated ${cardioRows.length} cardio sessions`);

  // 5. Migrate Mind & Breath Sessions + Timeline + Chunked RR intervals
  for (const r of mindRows) {
    const legacyId = Number(r.id);
    const docId = `legacy-mind-${legacyId}`;

    const timelineRows = sqlite
      .prepare('SELECT * FROM mind_timeline_points WHERE session_id = ? ORDER BY elapsed_second ASC')
      .all(legacyId) as Array<Record<string, unknown>>;

    const rrRows = sqlite
      .prepare('SELECT * FROM mind_rr_intervals WHERE session_id = ? ORDER BY beat_index ASC')
      .all(legacyId) as Array<Record<string, unknown>>;

    await firestore.doc(`users/${uid}/mindSessions/${docId}`).set({
      mode: String(r.mode) as MindSessionMode,
      protocol: String(r.protocol) as BreathProtocol,
      targetBreathBpm:
        r.target_breath_bpm !== null && r.target_breath_bpm !== undefined
          ? Number(r.target_breath_bpm)
          : null,
      challengeLevel: String(r.challenge_level) as ChallengeLevel,
      timerType: String(r.timer_type) as MindTimerType,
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
      rrCount: rrRows.length,
      isPartial: Boolean(r.is_partial),
      isSimulated: Boolean(r.is_simulated),
      notes: String(r.notes ?? ''),
    });

    await firestore.doc(`users/${uid}/mindSessions/${docId}/telemetry/timeline`).set({
      timeline: timelineRows.map((p) => ({
        elapsedSecond: Number(p.elapsed_second),
        instantHr: Number(p.instant_hr),
        coherenceScore: Number(p.coherence_score),
        coherenceZone: String(p.coherence_zone) as CoherenceZone,
        rmssdWindowMs: Number(p.rmssd_window_ms),
      })),
    });

    const RR_CHUNK_SIZE = 5000;
    for (let i = 0; i < rrRows.length; i += RR_CHUNK_SIZE) {
      const chunkIdx = Math.floor(i / RR_CHUNK_SIZE);
      const chunk = rrRows.slice(i, i + RR_CHUNK_SIZE).map((b) => ({
        beatIndex: Number(b.beat_index),
        elapsedMs: Number(b.elapsed_ms),
        rrMs: Number(b.rr_ms),
        isArtifact: Boolean(b.is_artifact),
      }));
      await firestore
        .doc(`users/${uid}/mindSessions/${docId}/telemetry/rr_${chunkIdx}`)
        .set({ rrIntervals: chunk });
    }
  }
  console.log(`  ✓ Migrated ${mindRows.length} mind sessions with timeline & RR telemetry`);

  // Verification count check
  const [strSnap, carSnap, mindSnap] = await Promise.all([
    firestore.collection(`users/${uid}/strengthSessions`).get(),
    firestore.collection(`users/${uid}/cardioSessions`).get(),
    firestore.collection(`users/${uid}/mindSessions`).get(),
  ]);
  console.log('\nFirestore verification counts:');
  console.log(`  strengthSessions: ${strSnap.size}`);
  console.log(`  cardioSessions:   ${carSnap.size}`);
  console.log(`  mindSessions:     ${mindSnap.size}`);
  console.log('\n[Ergon Migration] Complete!');

  sqlite.close();
}

main().catch((err) => {
  console.error('[Ergon Migration] Failed:', err);
  sqlite.close();
  process.exit(1);
});
