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
import type { RecoveredJournalSession } from '../../shared/journal.ts';
import type {
  CardioSessionSummary,
  MindSessionDetail,
  MindSessionSummary,
  SettingsPublic,
  StrengthSessionDetail,
  StrengthSessionSummary,
  TemplateId,
  WorkoutTemplate,
} from '../../shared/types.ts';

export type { BootstrapPayload };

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

export const httpDataClient: ErgonDataClient = {
  bootstrap: () => requestJson<BootstrapPayload>('/api/bootstrap'),

  updateSettings: (payload: UpdateSettingsInput) =>
    requestJson<SettingsPublic>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  updateTemplate: (id: TemplateId, payload: UpdateTemplateInput) =>
    requestJson<WorkoutTemplate>(`/api/templates/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  createStrengthSession: (payload: CreateStrengthSessionInput) =>
    requestJson<StrengthSessionDetail>('/api/strength/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getStrengthSessionDetail: (id: string) =>
    requestJson<StrengthSessionDetail>(`/api/strength/sessions/${encodeURIComponent(id)}`),

  updateStrengthNotes: (id: string, notes: string) =>
    requestJson<StrengthSessionSummary>(`/api/strength/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes }),
    }),

  deleteStrengthSession: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/strength/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  updateCardioNotes: (id: string, notes: string) =>
    requestJson<CardioSessionSummary>(`/api/cardio/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes }),
    }),

  deleteCardioSession: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/cardio/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  createMindSession: (payload: CreateMindSessionInput) =>
    requestJson<MindSessionDetail>('/api/mind/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getMindSessionDetail: (id: string) =>
    requestJson<MindSessionDetail>(`/api/mind/sessions/${encodeURIComponent(id)}`),

  updateMindNotes: (id: string, notes: string) =>
    requestJson<MindSessionSummary>(`/api/mind/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes }),
    }),

  deleteMindSession: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/mind/sessions/${encodeURIComponent(id)}`, {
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
    requestJson<Concept2SyncResult>(`/api/concept2/sync${full ? '?full=1' : ''}`, {
      method: 'POST',
    }),

  importConcept2Csv: (csvText: string) =>
    requestJson<Concept2CsvImportResult>('/api/concept2/import-csv', {
      method: 'POST',
      body: JSON.stringify({ csvText }),
    }),
};

/**
 * Active data client singleton. Swapped from legacy HTTP to Firebase Firestore + Cloud Functions
 * once Firebase Auth & Firestore cutover is active.
 */
let activeClient: ErgonDataClient = httpDataClient;

export function setDataClient(client: ErgonDataClient): void {
  activeClient = client;
}

export const api: ErgonDataClient = new Proxy({} as ErgonDataClient, {
  get(_target, prop: keyof ErgonDataClient) {
    return (...args: unknown[]) =>
      (activeClient[prop] as (...inner: unknown[]) => unknown)(...args);
  },
});
