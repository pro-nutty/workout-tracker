import type { RecoveredJournalSession } from '../../shared/journal.ts';
import type {
  BreathProtocol,
  CardioSessionSummary,
  ChallengeLevel,
  MindSessionDetail,
  MindSessionMode,
  MindSessionSummary,
  MindTimerType,
  RawRrBeat,
  SettingsPublic,
  StrengthSessionDetail,
  StrengthSessionSummary,
  TemplateId,
  WorkoutTemplate,
} from '../../shared/types.ts';

export interface BootstrapPayload {
  settings: SettingsPublic;
  templates: WorkoutTemplate[];
  strengthSessions: StrengthSessionSummary[];
  cardioSessions: CardioSessionSummary[];
  mindSessions: MindSessionSummary[];
  pendingJournals: RecoveredJournalSession[];
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const errMsg = (data as { error?: string }).error || `Request failed (${resp.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export const api = {
  bootstrap: () => requestJson<BootstrapPayload>('/api/bootstrap'),

  updateSettings: (payload: Partial<{
    userBodyweightLbs: number;
    maxZone2Hr: number;
    concept2ClientId: string;
    concept2ClientSecret: string;
    concept2Environment: 'production' | 'development';
    showSimulated: boolean;
    defaultBreathProtocol: BreathProtocol;
    defaultBreathBpm: number;
    defaultChallengeLevel: ChallengeLevel;
    defaultMindDurationMin: number;
    breathAudioEnabled: boolean;
    coherenceChimesEnabled: boolean;
  }>) =>
    requestJson<SettingsPublic>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  updateTemplate: (
    id: TemplateId,
    payload: {
      name: string;
      intervalSeconds: number;
      totalRounds: number;
      slots: Array<{
        exerciseName: string;
        targetReps: number;
        repRangeLabel?: string | null;
        weightLbs: number;
        isRest: boolean;
      }>;
    },
  ) =>
    requestJson<WorkoutTemplate>(`/api/templates/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  createStrengthSession: (payload: {
    templateId: TemplateId;
    templateNameSnapshot: string;
    startedAt: string;
    endedAt: string;
    wallDurationSeconds: number;
    plannedRounds: number;
    completedRounds: number;
    isPartial: boolean;
    isSimulated: boolean;
    notes: string;
    journalId?: string;
    rounds: Array<{
      roundNumber: number;
      exerciseName: string;
      plannedReps: number;
      completedReps: number;
      weightLbs: number;
      isRest: boolean;
    }>;
    rawHrReadings: Array<{
      elapsedSecond: number;
      bpm: number;
      rrIntervalsMs?: number[];
    }>;
  }) =>
    requestJson<StrengthSessionDetail>('/api/strength/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getStrengthSessionDetail: (id: number) =>
    requestJson<StrengthSessionDetail>(`/api/strength/sessions/${id}`),

  updateStrengthNotes: (id: number, notes: string) =>
    requestJson<StrengthSessionSummary>(`/api/strength/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes }),
    }),

  deleteStrengthSession: (id: number) =>
    requestJson<{ deleted: boolean }>(`/api/strength/sessions/${id}`, {
      method: 'DELETE',
    }),

  updateCardioNotes: (id: number, notes: string) =>
    requestJson<CardioSessionSummary>(`/api/cardio/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes }),
    }),

  deleteCardioSession: (id: number) =>
    requestJson<{ deleted: boolean }>(`/api/cardio/sessions/${id}`, {
      method: 'DELETE',
    }),

  createMindSession: (payload: {
    mode: MindSessionMode;
    protocol: BreathProtocol;
    targetBreathBpm: number | null;
    challengeLevel: ChallengeLevel;
    timerType: MindTimerType;
    plannedDurationSeconds: number | null;
    actualDurationSeconds: number;
    startedAt: string;
    endedAt: string;
    isPartial: boolean;
    isSimulated: boolean;
    notes: string;
    journalId?: string;
    rawRrBeats: RawRrBeat[];
  }) =>
    requestJson<MindSessionDetail>('/api/mind/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getMindSessionDetail: (id: number) =>
    requestJson<MindSessionDetail>(`/api/mind/sessions/${id}`),

  updateMindNotes: (id: number, notes: string) =>
    requestJson<MindSessionSummary>(`/api/mind/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes }),
    }),

  deleteMindSession: (id: number) =>
    requestJson<{ deleted: boolean }>(`/api/mind/sessions/${id}`, {
      method: 'DELETE',
    }),

  listPendingJournals: () => requestJson<RecoveredJournalSession[]>('/api/journals'),

  deleteJournal: (journalId: string) =>
    requestJson<{ deleted: boolean }>(`/api/journals/${encodeURIComponent(journalId)}`, {
      method: 'DELETE',
    }),

  getConcept2AuthUrl: () =>
    requestJson<{ authorizeUrl: string; redirectUri: string }>(
      `/api/concept2/auth-url?origin=${encodeURIComponent(window.location.origin)}`,
    ),

  disconnectConcept2: () =>
    requestJson<SettingsPublic>('/api/concept2/disconnect', { method: 'POST' }),

  syncConcept2: (full = false) =>
    requestJson<{
      fetchedTotal: number;
      importedOrUpdated: number;
      skippedMissingHr: number;
      syncedAt: string;
      settings: SettingsPublic;
      cardioSessions: CardioSessionSummary[];
    }>(`/api/concept2/sync${full ? '?full=1' : ''}`, { method: 'POST' }),

  importConcept2Csv: (csvText: string) =>
    requestJson<{
      parsedTotal: number;
      importedOrUpdated: number;
      skippedMissingHr: number;
      settings: SettingsPublic;
      cardioSessions: CardioSessionSummary[];
    }>('/api/concept2/import-csv', {
      method: 'POST',
      body: JSON.stringify({ csvText }),
    }),
};
