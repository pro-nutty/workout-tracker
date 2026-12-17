import { z } from 'zod';

export type TemplateId = 'A' | 'B';
export type StrengthFilterTemplate = 'ALL' | 'A' | 'B';
export type DateRangeFilter = '30D' | '90D' | '6M' | 'ALL';

export type CardioCategory = 'steady_state' | 'intervals';
export type CardioCategoryFilter = 'ALL' | CardioCategory;
export type CardioDurationBucket = 'ALL' | 'UNDER_20M' | '20M_TO_45M' | 'OVER_45M';

export type MindSessionMode = 'breath' | 'meditation';
export type BreathProtocol =
  | 'resonance_equal'
  | 'extended_exhale'
  | 'box'
  | 'free'
  | 'open_meditation';
export type ChallengeLevel = 'standard' | 'high' | 'master';
export type MindTimerType = 'countdown' | 'stopwatch';
export type CoherenceZone = 'warmup' | 'low' | 'medium' | 'high';
export type MindMetricToggle = 'coherence' | 'rmssd';

export interface RawRrBeat {
  elapsedMs: number;
  rrMs: number;
}

export interface MindTimelinePoint {
  elapsedSecond: number;
  instantHr: number;
  coherenceScore: number;
  coherenceZone: CoherenceZone;
  rmssdWindowMs: number;
}

export interface MindSessionSummary {
  id: string;
  mode: MindSessionMode;
  protocol: BreathProtocol;
  targetBreathBpm: number | null;
  challengeLevel: ChallengeLevel;
  timerType: MindTimerType;
  plannedDurationSeconds: number | null;
  actualDurationSeconds: number;
  startedAt: string;
  endedAt: string;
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
  isPartial: boolean;
  isSimulated: boolean;
  notes: string;
}

export interface MindSessionDetail extends MindSessionSummary {
  timeline: MindTimelinePoint[];
  rrCount: number;
}

export interface WorkoutTemplateSlot {
  slotIndex: number;
  exerciseName: string;
  targetReps: number;
  repRangeLabel: string | null;
  weightLbs: number;
  isRest: boolean;
}

export interface WorkoutTemplate {
  id: TemplateId;
  name: string;
  intervalSeconds: number;
  totalRounds: number;
  updatedAt: string;
  slots: WorkoutTemplateSlot[];
  targetTonnageLbs: number;
}

export interface StrengthSessionRound {
  roundNumber: number; // 1-indexed (1..N)
  exerciseName: string;
  plannedReps: number;
  completedReps: number;
  weightLbs: number;
  tonnageLbs: number;
  isRest: boolean;
}

export interface StrengthHrSample {
  elapsedSecond: number;
  bpm: number;
  isInterpolated: boolean;
  rrIntervalsMs?: number[];
}

export interface StrengthSessionSummary {
  id: string;
  templateId: TemplateId;
  templateNameSnapshot: string;
  startedAt: string;
  endedAt: string;
  wallDurationSeconds: number;
  plannedRounds: number;
  completedRounds: number;
  totalTonnageLbs: number;
  avgHr: number;
  totalHeartbeats: number;
  yieldLbsPerBeat: number;
  isPartial: boolean;
  isSimulated: boolean;
  bleDropoutSeconds: number;
  notes: string;
}

export interface StrengthSessionDetail extends StrengthSessionSummary {
  rounds: StrengthSessionRound[];
  hrSamples: StrengthHrSample[];
}

export interface CardioSessionSummary {
  id: string;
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
}

export interface SettingsPublic {
  userBodyweightLbs: number;
  maxZone2Hr: number;
  concept2ClientId: string;
  hasConcept2ClientSecret: boolean;
  concept2Connected: boolean;
  concept2Environment: 'production' | 'development';
  concept2LastSyncedAt: string | null;
  showSimulated: boolean;
  skippedNoHrCount: number;
  defaultBreathProtocol: BreathProtocol;
  defaultBreathBpm: number;
  defaultChallengeLevel: ChallengeLevel;
  defaultMindDurationMin: number;
  breathAudioEnabled: boolean;
  coherenceChimesEnabled: boolean;
}

export interface KpiSummary {
  latestYield: number | null;
  latestLabel: string | null;
  rolling30dAvg: number | null;
  deltaAbs: number | null;
  deltaPct: number | null;
  baselineCount: number;
  primaryStatLabel: string;
  primaryStatValue: string;
  avgHr: number | null;
  durationSeconds: number | null;
}

// Zod validation schemas for API payloads
export const WorkoutTemplateSlotInputSchema = z.object({
  exerciseName: z.string().trim().min(1, 'Exercise name is required').max(80),
  targetReps: z.number().int().min(0).max(500),
  repRangeLabel: z.string().trim().max(32).nullable().optional(),
  weightLbs: z.number().min(0).max(2000),
  isRest: z.boolean().default(false),
});

export const UpdateWorkoutTemplateSchema = z.object({
  name: z.string().trim().min(1, 'Template name is required').max(80),
  intervalSeconds: z.number().int().min(10).max(600),
  totalRounds: z.number().int().min(1).max(120),
  slots: z.array(WorkoutTemplateSlotInputSchema).min(1, 'At least 1 slot is required').max(20),
});

export const RawHrReadingInputSchema = z.object({
  elapsedSecond: z.number().int().min(0),
  bpm: z.number().min(1).max(300),
  // Polar BLE 0x2A37 transmits uint16 RR intervals in 1/1024s units (~0.98ms..63999ms).
  // Brief sensor contact loss can legitimately emit >3000ms artifact intervals; accept the full
  // uint16 BLE range here so downstream artifact handling works without blocking session saves.
  rrIntervalsMs: z.array(z.number().positive().max(65000)).optional(),
});

export const CreateStrengthSessionSchema = z.object({
  templateId: z.enum(['A', 'B']),
  templateNameSnapshot: z.string().trim().min(1).max(100),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime(),
  wallDurationSeconds: z.number().int().min(1),
  plannedRounds: z.number().int().min(1),
  completedRounds: z.number().int().min(0),
  isPartial: z.boolean(),
  isSimulated: z.boolean(),
  notes: z.string().max(2000).default(''),
  journalId: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/).optional(),
  rounds: z
    .array(
      z.object({
        roundNumber: z.number().int().min(1),
        exerciseName: z.string().trim().min(1),
        plannedReps: z.number().int().min(0),
        completedReps: z.number().int().min(0),
        weightLbs: z.number().min(0),
        isRest: z.boolean().default(false),
      }),
    )
    .min(1),
  rawHrReadings: z.array(RawHrReadingInputSchema).min(1),
});

export const UpdateSessionNotesSchema = z.object({
  notes: z.string().max(2000),
});

export const UpdateSettingsSchema = z.object({
  userBodyweightLbs: z.number().min(50).max(600).optional(),
  maxZone2Hr: z.number().int().min(80).max(220).optional(),
  concept2ClientId: z.string().trim().max(200).optional(),
  concept2ClientSecret: z.string().trim().max(200).optional(),
  concept2Environment: z.enum(['production', 'development']).optional(),
  showSimulated: z.boolean().optional(),
  defaultBreathProtocol: z
    .enum(['resonance_equal', 'extended_exhale', 'box', 'free', 'open_meditation'])
    .optional(),
  defaultBreathBpm: z.number().min(4.5).max(7.0).optional(),
  defaultChallengeLevel: z.enum(['standard', 'high', 'master']).optional(),
  defaultMindDurationMin: z.number().int().min(1).max(120).optional(),
  breathAudioEnabled: z.boolean().optional(),
  coherenceChimesEnabled: z.boolean().optional(),
});

export const CreateMindSessionSchema = z.object({
  mode: z.enum(['breath', 'meditation']),
  protocol: z.enum(['resonance_equal', 'extended_exhale', 'box', 'free', 'open_meditation']),
  targetBreathBpm: z.number().min(3).max(15).nullable().optional(),
  challengeLevel: z.enum(['standard', 'high', 'master']).default('standard'),
  timerType: z.enum(['countdown', 'stopwatch']).default('countdown'),
  plannedDurationSeconds: z.number().int().min(60).nullable().optional(),
  actualDurationSeconds: z.number().int().min(60),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime(),
  isPartial: z.boolean().default(false),
  isSimulated: z.boolean().default(false),
  notes: z.string().max(2000).default(''),
  journalId: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/).optional(),
  rawRrBeats: z
    .array(
      z.object({
        elapsedMs: z.number().min(0),
        rrMs: z.number().positive().max(65000),
      }),
    )
    .min(20, 'At least 60 seconds of RR intervals are required to score HRV coherence.'),
});
