import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { parseConcept2Csv } from '../../shared/concept2.ts';
import type {
  BootstrapPayload,
  Concept2CsvImportResult,
  Concept2SyncResult,
  CreateMindSessionInput,
  CreateStrengthSessionInput,
  ErgonDataClient,
  UpdateSettingsInput,
  UpdateTemplateInput,
} from '../../shared/dataClient.ts';
import { analyzeMindSession } from '../../shared/hrv.ts';
import { parseNdjsonEvents, reconstructJournalSession } from '../../shared/journal.ts';
import type { RecoveredJournalSession } from '../../shared/journal.ts';
import {
  calculateStrengthYield,
  calculateTemplateTargetTonnage,
  integrateHeartRateSamples,
  roundTo,
} from '../../shared/metrics.ts';
import type {
  BreathProtocol,
  CardioCategory,
  CardioSessionSummary,
  ChallengeLevel,
  MindSessionDetail,
  MindSessionMode,
  MindSessionSummary,
  MindTimerType,
  MindTimelinePoint,
  SettingsPublic,
  StrengthHrSample,
  StrengthSessionDetail,
  StrengthSessionRound,
  StrengthSessionSummary,
  TemplateId,
  WorkoutTemplate,
  WorkoutTemplateSlot,
} from '../../shared/types.ts';
import { firestoreDb, getAuthIdToken } from './firebase.ts';

interface FirestoreUserProfileDoc {
  userBodyweightLbs: number;
  maxZone2Hr: number;
  concept2Connected: boolean;
  concept2Environment: 'production' | 'development';
  concept2LastSyncedAt: string | null;
  showSimulated: boolean;
  defaultBreathProtocol: BreathProtocol;
  defaultBreathBpm: number;
  defaultChallengeLevel: ChallengeLevel;
  defaultMindDurationMin: number;
  breathAudioEnabled: boolean;
  coherenceChimesEnabled: boolean;
  email: string | null;
  displayName: string | null;
  createdAt: string;
  updatedAt: string;
}

function buildDefaultUserProfile(user: User, nowIso: string): FirestoreUserProfileDoc {
  return {
    userBodyweightLbs: 180,
    maxZone2Hr: 145,
    concept2Connected: false,
    concept2Environment: 'production',
    concept2LastSyncedAt: null,
    showSimulated: false,
    defaultBreathProtocol: 'resonance_equal',
    defaultBreathBpm: 5.5,
    defaultChallengeLevel: 'standard',
    defaultMindDurationMin: 10,
    breathAudioEnabled: true,
    coherenceChimesEnabled: true,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function buildDefaultTemplates(nowIso: string): Record<TemplateId, WorkoutTemplate> {
  const slotsA: WorkoutTemplateSlot[] = [
    { slotIndex: 0, exerciseName: 'KB Swing', targetReps: 10, repRangeLabel: null, weightLbs: 53, isRest: false },
    { slotIndex: 1, exerciseName: 'Pushups', targetReps: 8, repRangeLabel: '5–10', weightLbs: 90, isRest: false },
    { slotIndex: 2, exerciseName: 'KB Swing', targetReps: 10, repRangeLabel: null, weightLbs: 53, isRest: false },
    { slotIndex: 3, exerciseName: 'Overhead Press', targetReps: 8, repRangeLabel: '5–10', weightLbs: 35, isRest: false },
  ];
  const slotsB: WorkoutTemplateSlot[] = [
    {
      slotIndex: 0,
      exerciseName: 'RFE Split Squat (5L + 5R)',
      targetReps: 10,
      repRangeLabel: '5L + 5R',
      weightLbs: 125,
      isRest: false,
    },
    {
      slotIndex: 1,
      exerciseName: '1-Arm Row (5L + 5R)',
      targetReps: 10,
      repRangeLabel: '5L + 5R',
      weightLbs: 53,
      isRest: false,
    },
  ];
  return {
    A: {
      id: 'A',
      name: 'Workout A — Swings, Pushups & Press',
      intervalSeconds: 60,
      totalRounds: 20,
      updatedAt: nowIso,
      slots: slotsA,
      targetTonnageLbs: calculateTemplateTargetTonnage(slotsA, 20),
    },
    B: {
      id: 'B',
      name: 'Workout B — Split Squat & 1-Arm Row',
      intervalSeconds: 60,
      totalRounds: 20,
      updatedAt: nowIso,
      slots: slotsB,
      targetTonnageLbs: calculateTemplateTargetTonnage(slotsB, 20),
    },
  };
}

function toSettingsPublic(
  profile: FirestoreUserProfileDoc,
  skippedNoHrCount: number,
): SettingsPublic {
  return {
    userBodyweightLbs: Number(profile.userBodyweightLbs ?? 180),
    maxZone2Hr: Number(profile.maxZone2Hr ?? 145),
    concept2ClientId: '',
    hasConcept2ClientSecret: true, // Managed centrally via Firebase Secret Manager
    concept2Connected: Boolean(profile.concept2Connected),
    concept2Environment: profile.concept2Environment ?? 'production',
    concept2LastSyncedAt: profile.concept2LastSyncedAt ?? null,
    showSimulated: Boolean(profile.showSimulated),
    skippedNoHrCount,
    defaultBreathProtocol: profile.defaultBreathProtocol || 'resonance_equal',
    defaultBreathBpm: Number(profile.defaultBreathBpm ?? 5.5),
    defaultChallengeLevel: profile.defaultChallengeLevel || 'standard',
    defaultMindDurationMin: Number(profile.defaultMindDurationMin ?? 10),
    breathAudioEnabled: Boolean(profile.breathAudioEnabled ?? true),
    coherenceChimesEnabled: Boolean(profile.coherenceChimesEnabled ?? true),
  };
}

function mapStrengthDoc(id: string, d: Record<string, unknown>): StrengthSessionSummary {
  return {
    id,
    templateId: (d.templateId as TemplateId) || 'A',
    templateNameSnapshot: String(d.templateNameSnapshot ?? ''),
    startedAt: String(d.startedAt ?? ''),
    endedAt: String(d.endedAt ?? ''),
    wallDurationSeconds: Number(d.wallDurationSeconds ?? 0),
    plannedRounds: Number(d.plannedRounds ?? 0),
    completedRounds: Number(d.completedRounds ?? 0),
    totalTonnageLbs: Number(d.totalTonnageLbs ?? 0),
    avgHr: Number(d.avgHr ?? 0),
    totalHeartbeats: Number(d.totalHeartbeats ?? 0),
    yieldLbsPerBeat: Number(d.yieldLbsPerBeat ?? 0),
    isPartial: Boolean(d.isPartial),
    isSimulated: Boolean(d.isSimulated),
    bleDropoutSeconds: Number(d.bleDropoutSeconds ?? 0),
    notes: String(d.notes ?? ''),
  };
}

function mapCardioDoc(id: string, d: Record<string, unknown>): CardioSessionSummary {
  return {
    id,
    concept2ResultId: String(d.concept2ResultId ?? id),
    performedAt: String(d.performedAt ?? ''),
    workoutType: String(d.workoutType ?? 'unknown'),
    category: (d.category as CardioCategory) || 'steady_state',
    workDistanceM: Number(d.workDistanceM ?? 0),
    workTimeTenths: Number(d.workTimeTenths ?? 0),
    restTimeTenths: Number(d.restTimeTenths ?? 0),
    avgHr: d.avgHr !== null && d.avgHr !== undefined ? Number(d.avgHr) : null,
    maxHr: d.maxHr !== null && d.maxHr !== undefined ? Number(d.maxHr) : null,
    totalHeartbeats:
      d.totalHeartbeats !== null && d.totalHeartbeats !== undefined
        ? Number(d.totalHeartbeats)
        : null,
    yieldMPerBeat:
      d.yieldMPerBeat !== null && d.yieldMPerBeat !== undefined ? Number(d.yieldMPerBeat) : null,
    missingHr: Boolean(d.missingHr),
    source: d.source === 'csv' ? 'csv' : 'api',
    notes: String(d.notes ?? ''),
  };
}

function mapMindDoc(id: string, d: Record<string, unknown>): MindSessionSummary {
  return {
    id,
    mode: (d.mode as MindSessionMode) || 'breath',
    protocol: (d.protocol as BreathProtocol) || 'resonance_equal',
    targetBreathBpm:
      d.targetBreathBpm !== null && d.targetBreathBpm !== undefined
        ? Number(d.targetBreathBpm)
        : null,
    challengeLevel: (d.challengeLevel as ChallengeLevel) || 'standard',
    timerType: (d.timerType as MindTimerType) || 'countdown',
    plannedDurationSeconds:
      d.plannedDurationSeconds !== null && d.plannedDurationSeconds !== undefined
        ? Number(d.plannedDurationSeconds)
        : null,
    actualDurationSeconds: Number(d.actualDurationSeconds ?? 0),
    startedAt: String(d.startedAt ?? ''),
    endedAt: String(d.endedAt ?? ''),
    coherenceScore: Number(d.coherenceScore ?? 0),
    peakCoherence: Number(d.peakCoherence ?? 0),
    pctLow: Number(d.pctLow ?? 0),
    pctMedium: Number(d.pctMedium ?? 0),
    pctHigh: Number(d.pctHigh ?? 0),
    rmssdMs: Number(d.rmssdMs ?? 0),
    avgHr: Number(d.avgHr ?? 0),
    hrDropBpm: Number(d.hrDropBpm ?? 0),
    rsaSwingBpm: Number(d.rsaSwingBpm ?? 0),
    artifactCount: Number(d.artifactCount ?? 0),
    isPartial: Boolean(d.isPartial),
    isSimulated: Boolean(d.isSimulated),
    notes: String(d.notes ?? ''),
  };
}

async function authedApiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAuthIdToken();
  const method = init?.method || 'GET';
  const resp = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  const rawText = await resp.text();
  let data: Record<string, unknown> = {};
  try {
    data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!resp.ok) {
    const jsonErr = typeof data.error === 'string' ? data.error : null;
    const snippet = rawText
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    const detail = jsonErr || (snippet ? `HTTP ${resp.status}: ${snippet}` : `HTTP ${resp.status}`);
    throw new Error(`[${method} ${path}] ${detail}`);
  }
  return data as T;
}

export async function deleteAccountCompletely(): Promise<void> {
  await authedApiRequest<{ deleted: boolean }>('/api/account/delete', {
    method: 'POST',
  });
}

export function createFirebaseDataClient(user: User): ErgonDataClient {
  const uid = user.uid;
  const userDocRef = () => doc(firestoreDb, 'users', uid);
  const templatesCol = () => collection(firestoreDb, 'users', uid, 'templates');
  const strengthCol = () => collection(firestoreDb, 'users', uid, 'strengthSessions');
  const cardioCol = () => collection(firestoreDb, 'users', uid, 'cardioSessions');
  const mindCol = () => collection(firestoreDb, 'users', uid, 'mindSessions');
  const journalsCol = () => collection(firestoreDb, 'users', uid, 'pendingJournals');

  async function ensureProvisioned(): Promise<{
    profile: FirestoreUserProfileDoc;
    templates: WorkoutTemplate[];
  }> {
    const nowIso = new Date().toISOString();
    const [profileSnap, tplASnap, tplBSnap] = await Promise.all([
      getDoc(userDocRef()),
      getDoc(doc(templatesCol(), 'A')),
      getDoc(doc(templatesCol(), 'B')),
    ]);

    const defaults = buildDefaultTemplates(nowIso);
    let profile: FirestoreUserProfileDoc;
    const writes: Array<Promise<void>> = [];

    if (!profileSnap.exists()) {
      profile = buildDefaultUserProfile(user, nowIso);
      writes.push(setDoc(userDocRef(), profile));
    } else {
      profile = {
        ...buildDefaultUserProfile(user, nowIso),
        ...(profileSnap.data() as Partial<FirestoreUserProfileDoc>),
      };
    }

    let tplA: WorkoutTemplate;
    if (!tplASnap.exists()) {
      tplA = defaults.A;
      writes.push(setDoc(doc(templatesCol(), 'A'), tplA));
    } else {
      tplA = tplASnap.data() as WorkoutTemplate;
    }

    let tplB: WorkoutTemplate;
    if (!tplBSnap.exists()) {
      tplB = defaults.B;
      writes.push(setDoc(doc(templatesCol(), 'B'), tplB));
    } else {
      tplB = tplBSnap.data() as WorkoutTemplate;
    }

    if (writes.length > 0) {
      await Promise.all(writes);
    }

    return { profile, templates: [tplA, tplB] };
  }

  async function listCardioSessions(): Promise<CardioSessionSummary[]> {
    const snap = await getDocs(query(cardioCol(), orderBy('performedAt', 'asc')));
    return snap.docs.map((d) => mapCardioDoc(d.id, d.data()));
  }

  async function fetchPublicSettings(): Promise<SettingsPublic> {
    const [profileSnap, cardioSessions] = await Promise.all([
      getDoc(userDocRef()),
      listCardioSessions(),
    ]);
    const nowIso = new Date().toISOString();
    const profile: FirestoreUserProfileDoc = profileSnap.exists()
      ? {
          ...buildDefaultUserProfile(user, nowIso),
          ...(profileSnap.data() as Partial<FirestoreUserProfileDoc>),
        }
      : buildDefaultUserProfile(user, nowIso);
    const skippedNoHrCount = cardioSessions.filter((c) => c.missingHr).length;
    return toSettingsPublic(profile, skippedNoHrCount);
  }

  async function listPendingJournals(): Promise<RecoveredJournalSession[]> {
    const snap = await getDocs(journalsCol());
    const recovered: RecoveredJournalSession[] = [];
    for (const d of snap.docs) {
      const data = d.data() as { eventsNdjson?: string };
      if (!data.eventsNdjson) continue;
      const events = parseNdjsonEvents(data.eventsNdjson);
      const session = reconstructJournalSession(d.id, events);
      if (session) {
        recovered.push(session);
      }
    }
    return recovered.sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    );
  }

  return {
    async bootstrap(): Promise<BootstrapPayload> {
      const [{ profile, templates }, strengthSnap, cardioSessions, mindSnap, pendingJournals] =
        await Promise.all([
          ensureProvisioned(),
          getDocs(query(strengthCol(), orderBy('startedAt', 'asc'))),
          listCardioSessions(),
          getDocs(query(mindCol(), orderBy('startedAt', 'asc'))),
          listPendingJournals().catch(() => [] as RecoveredJournalSession[]),
        ]);

      const strengthSessions = strengthSnap.docs.map((d) => mapStrengthDoc(d.id, d.data()));
      const mindSessions = mindSnap.docs.map((d) => mapMindDoc(d.id, d.data()));
      const skippedNoHrCount = cardioSessions.filter((c) => c.missingHr).length;

      return {
        settings: toSettingsPublic(profile, skippedNoHrCount),
        templates,
        strengthSessions,
        cardioSessions,
        mindSessions,
        pendingJournals,
      };
    },

    async updateSettings(payload: UpdateSettingsInput): Promise<SettingsPublic> {
      const patch: Record<string, unknown> = {
        updatedAt: new Date().toISOString(),
      };
      if (payload.userBodyweightLbs !== undefined) {
        patch.userBodyweightLbs = payload.userBodyweightLbs;
      }
      if (payload.maxZone2Hr !== undefined) {
        patch.maxZone2Hr = payload.maxZone2Hr;
      }
      if (payload.concept2Environment !== undefined) {
        patch.concept2Environment = payload.concept2Environment;
      }
      if (payload.showSimulated !== undefined) {
        patch.showSimulated = payload.showSimulated;
      }
      if (payload.defaultBreathProtocol !== undefined) {
        patch.defaultBreathProtocol = payload.defaultBreathProtocol;
      }
      if (payload.defaultBreathBpm !== undefined) {
        patch.defaultBreathBpm = payload.defaultBreathBpm;
      }
      if (payload.defaultChallengeLevel !== undefined) {
        patch.defaultChallengeLevel = payload.defaultChallengeLevel;
      }
      if (payload.defaultMindDurationMin !== undefined) {
        patch.defaultMindDurationMin = payload.defaultMindDurationMin;
      }
      if (payload.breathAudioEnabled !== undefined) {
        patch.breathAudioEnabled = payload.breathAudioEnabled;
      }
      if (payload.coherenceChimesEnabled !== undefined) {
        patch.coherenceChimesEnabled = payload.coherenceChimesEnabled;
      }

      await updateDoc(userDocRef(), patch);
      return fetchPublicSettings();
    },

    async updateTemplate(id: TemplateId, payload: UpdateTemplateInput): Promise<WorkoutTemplate> {
      const nowIso = new Date().toISOString();
      const slots: WorkoutTemplateSlot[] = payload.slots.map((slot, idx) => ({
        slotIndex: idx,
        exerciseName: slot.isRest ? slot.exerciseName || 'Rest' : slot.exerciseName,
        targetReps: slot.isRest ? 0 : slot.targetReps,
        repRangeLabel: slot.isRest ? null : (slot.repRangeLabel ?? null),
        weightLbs: slot.isRest ? 0 : slot.weightLbs,
        isRest: slot.isRest,
      }));

      const updated: WorkoutTemplate = {
        id,
        name: payload.name,
        intervalSeconds: payload.intervalSeconds,
        totalRounds: payload.totalRounds,
        updatedAt: nowIso,
        slots,
        targetTonnageLbs: calculateTemplateTargetTonnage(slots, payload.totalRounds),
      };

      await setDoc(doc(templatesCol(), id), updated);
      return updated;
    },

    async createStrengthSession(
      payload: CreateStrengthSessionInput,
    ): Promise<StrengthSessionDetail> {
      const hrIntegrated = integrateHeartRateSamples(
        payload.rawHrReadings,
        payload.wallDurationSeconds,
      );

      const normalizedRounds: StrengthSessionRound[] = payload.rounds.map((r) => ({
        roundNumber: r.roundNumber,
        exerciseName: r.exerciseName,
        plannedReps: r.plannedReps,
        completedReps: r.completedReps,
        weightLbs: r.weightLbs,
        tonnageLbs: r.isRest ? 0 : roundTo(r.completedReps * r.weightLbs, 2),
        isRest: r.isRest,
      }));

      const totalTonnageLbs = roundTo(
        normalizedRounds.reduce((acc, r) => acc + r.tonnageLbs, 0),
        2,
      );
      const yieldLbsPerBeat = calculateStrengthYield(totalTonnageLbs, hrIntegrated.totalHeartbeats);

      const sessionRef = doc(strengthCol());
      const telemetryRef = doc(firestoreDb, 'users', uid, 'strengthSessions', sessionRef.id, 'telemetry', 'hr');

      const docData = {
        templateId: payload.templateId,
        templateNameSnapshot: payload.templateNameSnapshot,
        startedAt: payload.startedAt,
        endedAt: payload.endedAt,
        wallDurationSeconds: payload.wallDurationSeconds,
        plannedRounds: payload.plannedRounds,
        completedRounds: payload.completedRounds,
        totalTonnageLbs,
        avgHr: hrIntegrated.avgHr,
        totalHeartbeats: hrIntegrated.totalHeartbeats,
        yieldLbsPerBeat,
        isPartial: payload.isPartial,
        isSimulated: payload.isSimulated,
        bleDropoutSeconds: hrIntegrated.bleDropoutSeconds,
        notes: payload.notes ?? '',
        rounds: normalizedRounds,
      };

      const batch = writeBatch(firestoreDb);
      batch.set(sessionRef, docData);
      batch.set(telemetryRef, { samples: hrIntegrated.samples });
      if (payload.journalId) {
        batch.delete(doc(journalsCol(), payload.journalId));
      }
      await batch.commit();

      return {
        id: sessionRef.id,
        ...docData,
        hrSamples: hrIntegrated.samples,
      };
    },

    async getStrengthSessionDetail(id: string): Promise<StrengthSessionDetail> {
      const [sessionSnap, hrSnap] = await Promise.all([
        getDoc(doc(strengthCol(), id)),
        getDoc(doc(firestoreDb, 'users', uid, 'strengthSessions', id, 'telemetry', 'hr')),
      ]);
      if (!sessionSnap.exists()) {
        throw new Error('Strength session not found');
      }
      const data = sessionSnap.data();
      const summary = mapStrengthDoc(sessionSnap.id, data);
      const rounds = (Array.isArray(data.rounds) ? data.rounds : []) as StrengthSessionRound[];
      const hrSamples = (
        hrSnap.exists() && Array.isArray(hrSnap.data().samples) ? hrSnap.data().samples : []
      ) as StrengthHrSample[];

      return { ...summary, rounds, hrSamples };
    },

    async updateStrengthNotes(id: string, notes: string): Promise<StrengthSessionSummary> {
      const ref = doc(strengthCol(), id);
      await updateDoc(ref, { notes });
      const snap = await getDoc(ref);
      if (!snap.exists()) throw new Error('Strength session not found');
      return mapStrengthDoc(snap.id, snap.data());
    },

    async deleteStrengthSession(id: string): Promise<{ deleted: boolean }> {
      const batch = writeBatch(firestoreDb);
      batch.delete(doc(firestoreDb, 'users', uid, 'strengthSessions', id, 'telemetry', 'hr'));
      batch.delete(doc(strengthCol(), id));
      await batch.commit();
      return { deleted: true };
    },

    async updateCardioNotes(id: string, notes: string): Promise<CardioSessionSummary> {
      const ref = doc(cardioCol(), id);
      await updateDoc(ref, { notes });
      const snap = await getDoc(ref);
      if (!snap.exists()) throw new Error('Cardio session not found');
      return mapCardioDoc(snap.id, snap.data());
    },

    async deleteCardioSession(id: string): Promise<{ deleted: boolean }> {
      await deleteDoc(doc(cardioCol(), id));
      return { deleted: true };
    },

    async createMindSession(payload: CreateMindSessionInput): Promise<MindSessionDetail> {
      const analyzed = analyzeMindSession(
        payload.rawRrBeats,
        payload.actualDurationSeconds,
        payload.challengeLevel,
      );

      const sessionRef = doc(mindCol());
      const timelineRef = doc(
        firestoreDb,
        'users',
        uid,
        'mindSessions',
        sessionRef.id,
        'telemetry',
        'timeline',
      );

      const summaryDoc = {
        mode: payload.mode,
        protocol: payload.protocol,
        targetBreathBpm: payload.targetBreathBpm ?? null,
        challengeLevel: payload.challengeLevel,
        timerType: payload.timerType,
        plannedDurationSeconds: payload.plannedDurationSeconds ?? null,
        actualDurationSeconds: payload.actualDurationSeconds,
        startedAt: payload.startedAt,
        endedAt: payload.endedAt,
        coherenceScore: analyzed.coherenceScore,
        peakCoherence: analyzed.peakCoherence,
        pctLow: analyzed.pctLow,
        pctMedium: analyzed.pctMedium,
        pctHigh: analyzed.pctHigh,
        rmssdMs: analyzed.rmssdMs,
        avgHr: analyzed.avgHr,
        hrDropBpm: analyzed.hrDropBpm,
        rsaSwingBpm: analyzed.rsaSwingBpm,
        artifactCount: analyzed.artifactCount,
        rrCount: analyzed.filteredBeats.length,
        isPartial: payload.isPartial,
        isSimulated: payload.isSimulated,
        notes: payload.notes ?? '',
      };

      const batch = writeBatch(firestoreDb);
      batch.set(sessionRef, summaryDoc);
      batch.set(timelineRef, { timeline: analyzed.timeline });

      // Chunk raw RR intervals so even 2+ hour sessions stay well below Firestore's 1 MiB doc limit
      const RR_CHUNK_SIZE = 5000;
      for (let i = 0; i < analyzed.filteredBeats.length; i += RR_CHUNK_SIZE) {
        const chunkIdx = Math.floor(i / RR_CHUNK_SIZE);
        const rrRef = doc(
          firestoreDb,
          'users',
          uid,
          'mindSessions',
          sessionRef.id,
          'telemetry',
          `rr_${chunkIdx}`,
        );
        batch.set(rrRef, {
          rrIntervals: analyzed.filteredBeats.slice(i, i + RR_CHUNK_SIZE),
        });
      }

      if (payload.journalId) {
        batch.delete(doc(journalsCol(), payload.journalId));
      }
      await batch.commit();

      return {
        id: sessionRef.id,
        ...summaryDoc,
        timeline: analyzed.timeline,
        rrCount: analyzed.filteredBeats.length,
      };
    },

    async getMindSessionDetail(id: string): Promise<MindSessionDetail> {
      const [sessionSnap, timelineSnap] = await Promise.all([
        getDoc(doc(mindCol(), id)),
        getDoc(doc(firestoreDb, 'users', uid, 'mindSessions', id, 'telemetry', 'timeline')),
      ]);
      if (!sessionSnap.exists()) {
        throw new Error('Mind session not found');
      }
      const data = sessionSnap.data();
      const summary = mapMindDoc(sessionSnap.id, data);
      const timeline = (
        timelineSnap.exists() && Array.isArray(timelineSnap.data().timeline)
          ? timelineSnap.data().timeline
          : []
      ) as MindTimelinePoint[];

      return {
        ...summary,
        timeline,
        rrCount: Number(data.rrCount ?? 0),
      };
    },

    async updateMindNotes(id: string, notes: string): Promise<MindSessionSummary> {
      const ref = doc(mindCol(), id);
      await updateDoc(ref, { notes });
      const snap = await getDoc(ref);
      if (!snap.exists()) throw new Error('Mind session not found');
      return mapMindDoc(snap.id, snap.data());
    },

    async deleteMindSession(id: string): Promise<{ deleted: boolean }> {
      const telemetrySnap = await getDocs(
        collection(firestoreDb, 'users', uid, 'mindSessions', id, 'telemetry'),
      );
      const batch = writeBatch(firestoreDb);
      for (const tDoc of telemetrySnap.docs) {
        batch.delete(tDoc.ref);
      }
      batch.delete(doc(mindCol(), id));
      await batch.commit();
      return { deleted: true };
    },

    listPendingJournals,

    async deleteJournal(journalId: string): Promise<{ deleted: boolean }> {
      await deleteDoc(doc(journalsCol(), journalId));
      return { deleted: true };
    },

    async getConcept2AuthUrl(): Promise<{ authorizeUrl: string; redirectUri: string }> {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      return authedApiRequest<{ authorizeUrl: string; redirectUri: string }>(
        `/api/concept2/auth-url?origin=${encodeURIComponent(origin)}`,
      );
    },

    async disconnectConcept2(): Promise<SettingsPublic> {
      await authedApiRequest<{ disconnected: boolean }>('/api/concept2/disconnect', {
        method: 'POST',
      });
      return fetchPublicSettings();
    },

    async syncConcept2(full = false): Promise<Concept2SyncResult> {
      const res = await authedApiRequest<{
        fetchedTotal: number;
        importedOrUpdated: number;
        skippedMissingHr: number;
        syncedAt: string;
      }>(`/api/concept2/sync${full ? '?full=1' : ''}`, {
        method: 'POST',
      });
      const [settings, cardioSessions] = await Promise.all([
        fetchPublicSettings(),
        listCardioSessions(),
      ]);
      return {
        ...res,
        settings,
        cardioSessions,
      };
    },

    async importConcept2Csv(csvText: string): Promise<Concept2CsvImportResult> {
      const parsedRows = parseConcept2Csv(csvText);
      let importedOrUpdated = 0;
      let skippedMissingHr = 0;

      const CHUNK_SIZE = 400;
      for (let i = 0; i < parsedRows.length; i += CHUNK_SIZE) {
        const chunk = parsedRows.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(firestoreDb);
        for (const item of chunk) {
          batch.set(
            doc(cardioCol(), item.concept2ResultId),
            {
              concept2ResultId: item.concept2ResultId,
              performedAt: item.performedAt,
              workoutType: item.workoutType,
              category: item.category,
              workDistanceM: item.workDistanceM,
              workTimeTenths: item.workTimeTenths,
              restTimeTenths: item.restTimeTenths,
              avgHr: item.avgHr,
              maxHr: item.maxHr,
              totalHeartbeats: item.totalHeartbeats,
              yieldMPerBeat: item.yieldMPerBeat,
              missingHr: item.missingHr,
              source: item.source,
              notes: item.notes,
            },
            { merge: true },
          );
          if (item.missingHr) {
            skippedMissingHr++;
          } else {
            importedOrUpdated++;
          }
        }
        await batch.commit();
      }

      const [settings, cardioSessions] = await Promise.all([
        fetchPublicSettings(),
        listCardioSessions(),
      ]);

      return {
        parsedTotal: parsedRows.length,
        importedOrUpdated,
        skippedMissingHr,
        settings,
        cardioSessions,
      };
    },
  };
}
