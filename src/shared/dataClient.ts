import type { RecoveredJournalSession } from './journal.ts';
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
} from './types.ts';

export interface BootstrapPayload {
  settings: SettingsPublic;
  templates: WorkoutTemplate[];
  strengthSessions: StrengthSessionSummary[];
  cardioSessions: CardioSessionSummary[];
  mindSessions: MindSessionSummary[];
  pendingJournals: RecoveredJournalSession[];
}

export type UpdateSettingsInput = Partial<{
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
}>;

export interface UpdateTemplateInput {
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
}

export interface CreateStrengthSessionInput {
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
}

export interface CreateMindSessionInput {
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
}

export interface Concept2SyncResult {
  fetchedTotal: number;
  importedOrUpdated: number;
  skippedMissingHr: number;
  syncedAt: string;
  settings: SettingsPublic;
  cardioSessions: CardioSessionSummary[];
}

export interface Concept2CsvImportResult {
  parsedTotal: number;
  importedOrUpdated: number;
  skippedMissingHr: number;
  settings: SettingsPublic;
  cardioSessions: CardioSessionSummary[];
}

/**
 * Platform-agnostic persistence and sync contract implemented by:
 *  - Local HTTP adapter (legacy SQLite/Hono during cutover)
 *  - Firebase Firestore + Cloud Functions adapter (Web & React Native Expo)
 */
export interface ErgonDataClient {
  bootstrap(): Promise<BootstrapPayload>;
  updateSettings(payload: UpdateSettingsInput): Promise<SettingsPublic>;
  updateTemplate(id: TemplateId, payload: UpdateTemplateInput): Promise<WorkoutTemplate>;

  createStrengthSession(payload: CreateStrengthSessionInput): Promise<StrengthSessionDetail>;
  getStrengthSessionDetail(id: string): Promise<StrengthSessionDetail>;
  updateStrengthNotes(id: string, notes: string): Promise<StrengthSessionSummary>;
  deleteStrengthSession(id: string): Promise<{ deleted: boolean }>;

  updateCardioNotes(id: string, notes: string): Promise<CardioSessionSummary>;
  deleteCardioSession(id: string): Promise<{ deleted: boolean }>;

  createMindSession(payload: CreateMindSessionInput): Promise<MindSessionDetail>;
  getMindSessionDetail(id: string): Promise<MindSessionDetail>;
  updateMindNotes(id: string, notes: string): Promise<MindSessionSummary>;
  deleteMindSession(id: string): Promise<{ deleted: boolean }>;

  listPendingJournals(): Promise<RecoveredJournalSession[]>;
  deleteJournal(journalId: string): Promise<{ deleted: boolean }>;

  getConcept2AuthUrl(): Promise<{ authorizeUrl: string; redirectUri: string }>;
  disconnectConcept2(): Promise<SettingsPublic>;
  syncConcept2(full?: boolean): Promise<Concept2SyncResult>;
  importConcept2Csv(csvText: string): Promise<Concept2CsvImportResult>;
}
