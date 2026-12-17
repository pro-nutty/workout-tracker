import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bluetooth,
  Check,
  Cpu,
  Heart,
  Pause,
  Play,
  ShieldCheck,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from 'recharts';
import { generateJournalId } from '../../shared/journal.ts';
import type { RecoveredStrengthSession } from '../../shared/journal.ts';
import {
  BLE_DROPOUT_WARNING_SECONDS,
  calculateStrengthYield,
  formatDuration,
  integrateHeartRateSamples,
  roundTo,
} from '../../shared/metrics.ts';
import type { RawHrReading } from '../../shared/metrics.ts';
import type {
  StrengthSessionDetail,
  StrengthSessionRound,
  TemplateId,
  WorkoutTemplate,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { emomAudio } from '../lib/audio.ts';
import {
  HeartRateController,
  isWebBluetoothSupported,
} from '../lib/heartRateMonitor.ts';
import type { HrConnectionStatus } from '../lib/heartRateMonitor.ts';
import { ScreenWakeLockManager } from '../lib/wakeLock.ts';
import { deleteLocalJournal, WorkoutJournalWriter } from '../lib/workoutJournal.ts';
import type { JournalSyncStatus } from '../lib/workoutJournal.ts';

interface LiveEmomModalProps {
  open: boolean;
  templates: WorkoutTemplate[];
  initialTemplateId?: TemplateId;
  recoveredSession?: RecoveredStrengthSession | null;
  onClose: () => void;
  onSessionSaved: (session: StrengthSessionDetail) => void;
  onJournalChanged?: () => void;
}

type RunnerPhase = 'setup' | 'active' | 'summary';

export function LiveEmomModal({
  open,
  templates,
  initialTemplateId = 'A',
  recoveredSession = null,
  onClose,
  onSessionSaved,
  onJournalChanged,
}: LiveEmomModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const hrControllerRef = useRef<HeartRateController | null>(null);
  const wakeLockRef = useRef<ScreenWakeLockManager | null>(null);
  const journalWriterRef = useRef<WorkoutJournalWriter | null>(null);

  const [phase, setPhase] = useState<RunnerPhase>('setup');
  const [selectedTemplateId, setSelectedTemplateId] = useState<TemplateId>(initialTemplateId);
  const [hrStatus, setHrStatus] = useState<HrConnectionStatus>('disconnected');
  const [deviceName, setDeviceName] = useState<string | null>(null);
  const [bleError, setBleError] = useState<string | null>(null);
  const [liveBpm, setLiveBpm] = useState<number | null>(null);
  const [workoutHrTrend, setWorkoutHrTrend] = useState<Array<{ elapsedSecond: number; bpm: number }>>([]);
  const [audioMuted, setAudioMuted] = useState(false);

  // Active session runtime state
  const [rounds, setRounds] = useState<StrengthSessionRound[]>([]);
  const [isPaused, setIsPaused] = useState(false);
  const [confirmEndEarly, setConfirmEndEarly] = useState(false);
  const [wallSeconds, setWallSeconds] = useState(0);
  const [emomElapsedMs, setEmomElapsedMs] = useState(0);
  const [adjustingPrevRound, setAdjustingPrevRound] = useState(false);

  // Summary & journal state
  const [startedAtIso, setStartedAtIso] = useState('');
  const [endedAtIso, setEndedAtIso] = useState('');
  const [finalWallSeconds, setFinalWallSeconds] = useState(1);
  const [sessionTemplateName, setSessionTemplateName] = useState('');
  const [sessionPlannedRounds, setSessionPlannedRounds] = useState(20);
  const [sessionIsSimulated, setSessionIsSimulated] = useState(false);
  const [completedRoundCount, setCompletedRoundCount] = useState(0);
  const [isPartialSession, setIsPartialSession] = useState(false);
  const [rawReadingsSnapshot, setRawReadingsSnapshot] = useState<RawHrReading[]>([]);
  const [activeJournalId, setActiveJournalId] = useState<string | null>(null);
  const [journalStatus, setJournalStatus] = useState<JournalSyncStatus>('synced');
  const [isRecoveredMode, setIsRecoveredMode] = useState(false);
  const [recoveredWasInterrupted, setRecoveredWasInterrupted] = useState(false);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // High-precision mutable refs for drift-free wall-clock & EMOM timers
  const phaseRef = useRef<RunnerPhase>('setup');
  const isPausedRef = useRef(false);
  const roundsRef = useRef<StrengthSessionRound[]>([]);
  const wallStartPerfRef = useRef(0);
  const emomAccumBeforePauseMsRef = useRef(0);
  const emomResumePerfRef = useRef(0);
  const rawReadingsRef = useRef<RawHrReading[]>([]);
  const liveBpmRef = useRef<number | null>(null);
  const lastAudioCueKeyRef = useRef<string>('');
  const lastAnnouncedRoundRef = useRef<number>(0);

  phaseRef.current = phase;
  isPausedRef.current = isPaused;
  roundsRef.current = rounds;
  liveBpmRef.current = liveBpm;

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) ?? templates[0],
    [templates, selectedTemplateId],
  );

  // Open / close native <dialog> (supports fresh setup OR direct recovery to summary)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      journalWriterRef.current?.stop();
      journalWriterRef.current = null;
      setBleError(null);
      setSaveError(null);
      setConfirmEndEarly(false);

      if (recoveredSession) {
        setSelectedTemplateId(recoveredSession.templateId);
        setSessionTemplateName(recoveredSession.templateNameSnapshot);
        setSessionPlannedRounds(recoveredSession.plannedRounds);
        setSessionIsSimulated(recoveredSession.isSimulated);
        setStartedAtIso(recoveredSession.startedAt);
        setEndedAtIso(recoveredSession.endedAt);
        setFinalWallSeconds(Math.max(1, recoveredSession.wallDurationSeconds));
        setCompletedRoundCount(recoveredSession.completedRounds);
        setIsPartialSession(recoveredSession.isPartial);
        setRounds(recoveredSession.rounds);
        roundsRef.current = recoveredSession.rounds;
        setRawReadingsSnapshot(
          recoveredSession.rawHrReadings.length > 0
            ? recoveredSession.rawHrReadings
            : [{ elapsedSecond: 0, bpm: 110 }],
        );
        setNotes(recoveredSession.notes);
        setActiveJournalId(recoveredSession.journalId);
        setJournalStatus('synced');
        setIsRecoveredMode(true);
        setRecoveredWasInterrupted(recoveredSession.wasInterrupted);
        setSaveError(
          recoveredSession.lastSaveError
            ? `Previous save failed: ${recoveredSession.lastSaveError}`
            : null,
        );
        journalWriterRef.current = new WorkoutJournalWriter(recoveredSession.journalId, {
          onStatusChange: setJournalStatus,
        });
        setPhase('summary');
      } else {
        setSelectedTemplateId(initialTemplateId);
        setSessionTemplateName('');
        setSessionPlannedRounds(20);
        setSessionIsSimulated(false);
        setActiveJournalId(null);
        setJournalStatus('synced');
        setIsRecoveredMode(false);
        setRecoveredWasInterrupted(false);
        setNotes('');
        setPhase('setup');
      }
      dialog.showModal();
    } else if (!open && dialog.open) {
      journalWriterRef.current?.stop();
      journalWriterRef.current = null;
      dialog.close();
    }
  }, [open, initialTemplateId, recoveredSession]);

  // Guard against accidental tab close/reload and flush buffered journal events via sendBeacon
  useEffect(() => {
    if (!open || phase === 'setup') return;
    const handlePageHide = () => {
      journalWriterRef.current?.flushOnPageHide();
    };
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      journalWriterRef.current?.flushOnPageHide();
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [open, phase]);

  // Initialize BLE/Simulator controller while modal is open
  useEffect(() => {
    if (!open) return;

    const wakeLock = new ScreenWakeLockManager();
    wakeLockRef.current = wakeLock;

    const controller = new HeartRateController({
      onStatusChange: (status, name, err) => {
        setHrStatus(status);
        setDeviceName(name);
        if (err) setBleError(err);
      },
      onSample: (sample) => {
        setLiveBpm(sample.bpm);

        if (phaseRef.current === 'active') {
          const wallSec = Math.max(
            0,
            Math.floor((performance.now() - wallStartPerfRef.current) / 1000),
          );
          rawReadingsRef.current.push({
            elapsedSecond: wallSec,
            bpm: sample.bpm,
            rrIntervalsMs: sample.rrIntervalsMs,
          });
          journalWriterRef.current?.record({
            type: 'hr_sample',
            ts: new Date().toISOString(),
            elapsedSecond: wallSec,
            bpm: sample.bpm,
            ...(sample.rrIntervalsMs.length > 0 ? { rrIntervalsMs: sample.rrIntervalsMs } : {}),
            sensorContactDetected: sample.sensorContactDetected,
          });
          setWorkoutHrTrend((prev) => {
            if (prev.length > 0 && prev[prev.length - 1].elapsedSecond === wallSec) {
              const copy = prev.slice();
              copy[copy.length - 1] = { elapsedSecond: wallSec, bpm: sample.bpm };
              return copy;
            }
            return [...prev, { elapsedSecond: wallSec, bpm: sample.bpm }];
          });
        }
      },
    });

    hrControllerRef.current = controller;

    return () => {
      controller.disconnect();
      hrControllerRef.current = null;
      void wakeLock.release();
      wakeLockRef.current = null;
      setHrStatus('disconnected');
      setLiveBpm(null);
      setWorkoutHrTrend([]);
    };
  }, [open]);

  const buildInitialRounds = (tpl: WorkoutTemplate): StrengthSessionRound[] => {
    const list: StrengthSessionRound[] = [];
    for (let r = 0; r < tpl.totalRounds; r++) {
      const slot = tpl.slots[r % tpl.slots.length];
      const plannedReps = slot.isRest ? 0 : slot.targetReps;
      const weightLbs = slot.isRest ? 0 : slot.weightLbs;
      list.push({
        roundNumber: r + 1,
        exerciseName: slot.isRest ? slot.exerciseName || 'Rest' : slot.exerciseName,
        plannedReps,
        completedReps: plannedReps,
        weightLbs,
        tonnageLbs: roundTo(plannedReps * weightLbs, 2),
        isRest: slot.isRest,
      });
    }
    return list;
  };

  const finishToSummary = (partial: boolean, currentEmomMs: number) => {
    const nowIso = new Date().toISOString();
    const wallSec = Math.max(
      1,
      Math.round((performance.now() - wallStartPerfRef.current) / 1000),
    );

    hrControllerRef.current?.setWorkoutActive(false);
    void wakeLockRef.current?.release();

    const intervalMs = (selectedTemplate?.intervalSeconds ?? 60) * 1000;
    const totalRounds = selectedTemplate?.totalRounds ?? 20;
    const reachedRounds = partial
      ? Math.min(totalRounds, Math.floor(currentEmomMs / intervalMs) + 1)
      : totalRounds;

    // Zero out future unreached rounds if ended early
    const finalRounds = roundsRef.current.map((r) => {
      if (partial && r.roundNumber > reachedRounds) {
        return { ...r, completedReps: 0, tonnageLbs: 0 };
      }
      return r;
    });
    roundsRef.current = finalRounds;
    setRounds(finalRounds);

    // Ensure at least 1 HR reading exists
    const readings =
      rawReadingsRef.current.length > 0
        ? [...rawReadingsRef.current]
        : [{ elapsedSecond: 0, bpm: liveBpmRef.current ?? 110 }];

    journalWriterRef.current?.record(
      {
        type: 'session_finish',
        ts: nowIso,
        kind: 'strength',
        endedAt: nowIso,
        wallDurationSeconds: wallSec,
        completedRounds: reachedRounds,
        isPartial: partial,
        rounds: finalRounds,
      },
      { immediate: true },
    );

    setEndedAtIso(nowIso);
    setFinalWallSeconds(wallSec);
    setCompletedRoundCount(reachedRounds);
    setIsPartialSession(partial);
    setRawReadingsSnapshot(readings);
    setIsPaused(false);
    setConfirmEndEarly(false);
    setPhase('summary');
    onJournalChanged?.();
  };

  // Drift-free 100ms animation/timer loop while active
  useEffect(() => {
    if (phase !== 'active' || !selectedTemplate) return;

    const totalEmomMs = selectedTemplate.totalRounds * selectedTemplate.intervalSeconds * 1000;
    const intervalMs = selectedTemplate.intervalSeconds * 1000;

    const tick = () => {
      const nowPerf = performance.now();
      const wallSec = Math.max(0, Math.floor((nowPerf - wallStartPerfRef.current) / 1000));
      setWallSeconds(wallSec);

      const currentEmomMs = isPausedRef.current
        ? emomAccumBeforePauseMsRef.current
        : emomAccumBeforePauseMsRef.current + (nowPerf - emomResumePerfRef.current);

      if (currentEmomMs >= totalEmomMs) {
        setEmomElapsedMs(totalEmomMs);
        emomAudio.playSessionComplete();
        finishToSummary(false, totalEmomMs);
        return;
      }

      setEmomElapsedMs(currentEmomMs);

      if (!isPausedRef.current) {
        const roundIdx = Math.floor(currentEmomMs / intervalMs);
        const msIntoRound = currentEmomMs % intervalMs;
        const secRemaining = Math.ceil((intervalMs - msIntoRound) / 1000);

        if (roundIdx > lastAnnouncedRoundRef.current) {
          lastAnnouncedRoundRef.current = roundIdx;
          setAdjustingPrevRound(false);
          emomAudio.playRoundTurnover();
          journalWriterRef.current?.record(
            {
              type: 'round_start',
              ts: new Date().toISOString(),
              roundNumber: roundIdx + 1,
              elapsedSecond: wallSec,
              emomElapsedMs: Math.round(currentEmomMs),
            },
            { immediate: true },
          );
        } else if (secRemaining === 3 || secRemaining === 2 || secRemaining === 1) {
          const cueKey = `${roundIdx}:${secRemaining}`;
          if (lastAudioCueKeyRef.current !== cueKey) {
            lastAudioCueKeyRef.current = cueKey;
            emomAudio.playCountdownTick();
          }
        }
      }
    };

    const id = window.setInterval(tick, 100);
    return () => window.clearInterval(id);
  }, [phase, selectedTemplate]);

  const handleStartSession = () => {
    if (!selectedTemplate || !liveBpm || liveBpm <= 0) return;

    emomAudio.unlock();
    emomAudio.muted = audioMuted;
    emomAudio.playRoundTurnover();

    const nowPerf = performance.now();
    const startIso = new Date().toISOString();
    const initialRounds = buildInitialRounds(selectedTemplate);
    const simulatedNow = hrStatus === 'simulated';
    const newJournalId = generateJournalId('strength');

    journalWriterRef.current?.stop();
    const writer = new WorkoutJournalWriter(newJournalId, {
      onStatusChange: setJournalStatus,
    });
    journalWriterRef.current = writer;
    setActiveJournalId(newJournalId);
    setJournalStatus('buffering');
    setIsRecoveredMode(false);
    setRecoveredWasInterrupted(false);

    writer.record(
      {
        type: 'session_start',
        ts: startIso,
        journalId: newJournalId,
        kind: 'strength',
        startedAt: startIso,
        isSimulated: simulatedNow,
        templateId: selectedTemplate.id,
        templateNameSnapshot: selectedTemplate.name,
        intervalSeconds: selectedTemplate.intervalSeconds,
        plannedRounds: selectedTemplate.totalRounds,
        initialRounds,
      },
      { immediate: true },
    );
    writer.record({
      type: 'hr_sample',
      ts: startIso,
      elapsedSecond: 0,
      bpm: liveBpm,
    });
    writer.record(
      {
        type: 'round_start',
        ts: startIso,
        roundNumber: 1,
        elapsedSecond: 0,
        emomElapsedMs: 0,
      },
      { immediate: true },
    );

    wallStartPerfRef.current = nowPerf;
    emomAccumBeforePauseMsRef.current = 0;
    emomResumePerfRef.current = nowPerf;
    lastAudioCueKeyRef.current = '';
    lastAnnouncedRoundRef.current = 0;

    rawReadingsRef.current = [{ elapsedSecond: 0, bpm: liveBpm }];
    setWorkoutHrTrend([{ elapsedSecond: 0, bpm: liveBpm }]);
    roundsRef.current = initialRounds;
    setRounds(initialRounds);
    setSessionTemplateName(selectedTemplate.name);
    setSessionPlannedRounds(selectedTemplate.totalRounds);
    setSessionIsSimulated(simulatedNow);
    setStartedAtIso(startIso);
    setWallSeconds(0);
    setEmomElapsedMs(0);
    setIsPaused(false);
    setAdjustingPrevRound(false);
    setConfirmEndEarly(false);

    hrControllerRef.current?.setWorkoutActive(true);
    void wakeLockRef.current?.acquire();
    setPhase('active');
    onJournalChanged?.();
  };

  const handleTogglePause = () => {
    const nowPerf = performance.now();
    const wallSec = Math.max(0, Math.floor((nowPerf - wallStartPerfRef.current) / 1000));
    if (!isPaused) {
      emomAccumBeforePauseMsRef.current += nowPerf - emomResumePerfRef.current;
      setIsPaused(true);
      journalWriterRef.current?.record(
        {
          type: 'pause',
          ts: new Date().toISOString(),
          elapsedSecond: wallSec,
          emomElapsedMs: Math.round(emomAccumBeforePauseMsRef.current),
        },
        { immediate: true },
      );
    } else {
      emomResumePerfRef.current = nowPerf;
      setIsPaused(false);
      journalWriterRef.current?.record(
        {
          type: 'resume',
          ts: new Date().toISOString(),
          elapsedSecond: wallSec,
          emomElapsedMs: Math.round(emomAccumBeforePauseMsRef.current),
        },
        { immediate: true },
      );
    }
  };

  const toggleMute = () => {
    const next = !audioMuted;
    setAudioMuted(next);
    emomAudio.muted = next;
  };

  // Active HUD derived metrics
  const intervalMs = (selectedTemplate?.intervalSeconds ?? 60) * 1000;
  const currentRoundIndex = selectedTemplate
    ? Math.min(selectedTemplate.totalRounds - 1, Math.floor(emomElapsedMs / intervalMs))
    : 0;
  const msIntoRound = emomElapsedMs % intervalMs;
  const secondsRemainingInRound = selectedTemplate
    ? Math.max(0, Math.ceil((intervalMs - msIntoRound) / 1000))
    : 60;
  const ringProgress = selectedTemplate ? 1 - msIntoRound / intervalMs : 1;

  const targetAdjustIndex =
    adjustingPrevRound && currentRoundIndex > 0 ? currentRoundIndex - 1 : currentRoundIndex;
  const activeRound = rounds[currentRoundIndex];
  const nextRound = rounds[currentRoundIndex + 1] ?? null;
  const editableRound = rounds[targetAdjustIndex];

  // Live cardiac metrics during active workout
  const liveTelemetry = useMemo(() => {
    if (phase !== 'active') {
      return { avgHr: liveBpm ?? 0, cumulativeBeats: 0, runningYield: 0 };
    }
    const readings = rawReadingsRef.current;
    if (readings.length === 0) {
      return { avgHr: liveBpm ?? 0, cumulativeBeats: 0, runningYield: 0 };
    }
    const integrated = integrateHeartRateSamples(readings, Math.max(1, wallSeconds + 1));
    const creditedTonnage = rounds
      .slice(0, currentRoundIndex + 1)
      .reduce((acc, r) => acc + r.tonnageLbs, 0);
    return {
      avgHr: integrated.avgHr,
      cumulativeBeats: integrated.totalHeartbeats,
      runningYield: calculateStrengthYield(creditedTonnage, integrated.totalHeartbeats),
    };
  }, [phase, wallSeconds, liveBpm, rounds, currentRoundIndex]);

  const adjustRoundReps = (roundIdx: number, delta: number) => {
    const nextRounds = roundsRef.current.map((r, idx) => {
      if (idx !== roundIdx || r.isRest) return r;
      const completedReps = Math.max(0, r.completedReps + delta);
      return {
        ...r,
        completedReps,
        tonnageLbs: roundTo(completedReps * r.weightLbs, 2),
      };
    });
    roundsRef.current = nextRounds;
    setRounds(nextRounds);
    const updated = nextRounds[roundIdx];
    if (updated && !updated.isRest) {
      const wallSec = Math.max(0, Math.floor((performance.now() - wallStartPerfRef.current) / 1000));
      journalWriterRef.current?.record(
        {
          type: 'round_adjust',
          ts: new Date().toISOString(),
          roundNumber: updated.roundNumber,
          completedReps: updated.completedReps,
          weightLbs: updated.weightLbs,
          elapsedSecond: wallSec,
        },
        { immediate: true },
      );
    }
  };

  // Post-session summary live preview
  const summaryStats = useMemo(() => {
    if (phase !== 'summary' || rawReadingsSnapshot.length === 0) return null;
    const integrated = integrateHeartRateSamples(rawReadingsSnapshot, finalWallSeconds);
    const totalTonnage = roundTo(
      rounds.reduce((acc, r) => acc + r.tonnageLbs, 0),
      2,
    );
    const yieldVal = calculateStrengthYield(totalTonnage, integrated.totalHeartbeats);
    return {
      ...integrated,
      totalTonnage,
      yieldLbsPerBeat: yieldVal,
    };
  }, [phase, rawReadingsSnapshot, finalWallSeconds, rounds]);

  const isSimulated = phase === 'setup' ? hrStatus === 'simulated' : sessionIsSimulated;

  const handleSaveSession = async () => {
    if (!summaryStats) return;
    const tplName = sessionTemplateName || selectedTemplate?.name || `Workout ${selectedTemplateId}`;
    const plannedCount = sessionPlannedRounds || selectedTemplate?.totalRounds || rounds.length;
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await api.createStrengthSession({
        templateId: selectedTemplateId,
        templateNameSnapshot: tplName,
        startedAt: startedAtIso,
        endedAt: endedAtIso,
        wallDurationSeconds: finalWallSeconds,
        plannedRounds: plannedCount,
        completedRounds: completedRoundCount,
        isPartial: isPartialSession,
        isSimulated,
        notes: notes.trim(),
        ...(activeJournalId ? { journalId: activeJournalId } : {}),
        rounds: rounds.map((r) => ({
          roundNumber: r.roundNumber,
          exerciseName: r.exerciseName,
          plannedReps: r.plannedReps,
          completedReps: r.completedReps,
          weightLbs: r.weightLbs,
          isRest: r.isRest,
        })),
        rawHrReadings: rawReadingsSnapshot,
      });
      // Only clean up local raw journal AFTER DB persistence succeeded with a confirmed session ID
      if (saved && saved.id.length > 0) {
        journalWriterRef.current?.markSavedAndCleanupLocal();
        if (activeJournalId) deleteLocalJournal(activeJournalId);
        journalWriterRef.current = null;
        onJournalChanged?.();
      }
      onSessionSaved(saved);
      onClose();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Failed to save strength session';
      journalWriterRef.current?.record(
        {
          type: 'save_attempt_failed',
          ts: new Date().toISOString(),
          error: errMsg,
        },
        { immediate: true },
      );
      setSaveError(errMsg);
    } finally {
      setSaving(false);
    }
  };

  const handleDiscardSession = async () => {
    if (journalWriterRef.current) {
      await journalWriterRef.current.discardAndCleanupEverywhere();
      journalWriterRef.current = null;
    } else if (activeJournalId) {
      deleteLocalJournal(activeJournalId);
      await api.deleteJournal(activeJournalId).catch(() => undefined);
    }
    onJournalChanged?.();
    onClose();
  };

  const handleDialogCancel = (e: React.SyntheticEvent<HTMLDialogElement, Event>) => {
    if (phase !== 'setup') {
      e.preventDefault();
      return;
    }
    onClose();
  };

  const ringRadius = 112;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashoffset = ringCircumference * (1 - Math.max(0, Math.min(1, ringProgress)));

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="emom-dialog-title"
      onCancel={handleDialogCancel}
      className={`m-auto rounded-2xl border border-zinc-800 bg-zinc-950 text-zinc-100 shadow-2xl open:flex open:flex-col overflow-hidden ${
        phase === 'active'
          ? 'w-[98vw] max-w-[1720px] h-[95vh] max-h-[95vh]'
          : 'w-[min(1140px,96vw)] max-h-[94vh]'
      }`}
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/60 px-6 py-4">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.8)]" />
          <h1 id="emom-dialog-title" className="text-lg font-semibold tracking-tight text-zinc-100">
            {phase === 'setup' && 'Start Strength EMOM Session'}
            {phase === 'active' && `${selectedTemplate?.name ?? 'Live EMOM'}`}
            {phase === 'summary' && 'Post-Session Summary & Save'}
          </h1>
          {isSimulated && (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-300">
              SIMULATOR MODE
            </span>
          )}
          {phase !== 'setup' && activeJournalId && (
            <span
              title={`Raw event log active (${activeJournalId}) — kept on disk until DB save succeeds`}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                journalStatus === 'local_only'
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {journalStatus === 'local_only' ? 'Local Backup Active' : 'Raw Log Synced'}
            </span>
          )}
          {phase === 'active' && isPaused && (
            <span className="rounded-full border border-amber-400/50 bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-300">
              TIMER PAUSED • HEARTBEATS COUNTING
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {phase === 'active' && (
            <button
              type="button"
              onClick={toggleMute}
              aria-label={audioMuted ? 'Unmute countdown beeps' : 'Mute countdown beeps'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-700 hover:text-white"
            >
              {audioMuted ? <VolumeX className="h-4 w-4 text-zinc-500" /> : <Volume2 className="h-4 w-4 text-emerald-400" />}
              {audioMuted ? 'Muted' : 'Audio On'}
            </button>
          )}
          {phase === 'setup' && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close EMOM runner"
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div
        className={`flex-1 ${
          phase === 'active' ? 'overflow-hidden p-5 xl:p-7 flex flex-col' : 'overflow-y-auto p-6'
        }`}
      >
        {phase === 'setup' && selectedTemplate && (
          <div className="grid gap-6 lg:grid-cols-2">
            {/* Template selector */}
            <div className="space-y-4">
              <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                1. Choose Fixed Template
              </div>
              <div className="grid gap-3">
                {templates.map((tpl) => {
                  const active = tpl.id === selectedTemplateId;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setSelectedTemplateId(tpl.id)}
                      className={`w-full rounded-xl border p-4 text-left transition ${
                        active
                          ? 'border-emerald-500/70 bg-emerald-500/10 shadow-[0_0_0_1px_rgba(16,185,129,0.25)]'
                          : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-base font-semibold text-zinc-100">{tpl.name}</span>
                        <span className="rounded-md bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-300">
                          {tpl.totalRounds} × {tpl.intervalSeconds}s
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {tpl.slots.map((s) => (
                          <span
                            key={s.slotIndex}
                            className="rounded bg-zinc-900/90 px-2 py-0.5 text-xs text-zinc-300 border border-zinc-800"
                          >
                            {s.isRest
                              ? 'Rest'
                              : `${s.exerciseName} (${s.targetReps} × ${s.weightLbs} lbs)`}
                          </span>
                        ))}
                      </div>
                      <div className="mt-3 text-xs text-zinc-400">
                        Target Tonnage:{' '}
                        <span className="font-mono font-semibold text-emerald-300">
                          {Math.round(tpl.targetTonnageLbs).toLocaleString()} lbs
                        </span>{' '}
                        • Total Duration:{' '}
                        <span className="font-mono text-zinc-200">
                          {formatDuration(tpl.totalRounds * tpl.intervalSeconds)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Hardware connection */}
            <div className="flex flex-col justify-between rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
              <div className="space-y-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  2. Connect Heart Rate Telemetry
                </div>

                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() => hrControllerRef.current?.connectPolarBle()}
                    disabled={hrStatus === 'connecting'}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-sky-500 px-4 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-sky-400 disabled:opacity-50"
                  >
                    <Bluetooth className="h-4 w-4" />
                    {hrStatus === 'connecting'
                      ? 'Pairing Polar Strap...'
                      : hrStatus === 'connected'
                        ? 'Reconnect Polar HR'
                        : 'Connect Polar HR'}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (hrStatus === 'simulated') {
                        hrControllerRef.current?.disconnect();
                      } else {
                        setBleError(null);
                        hrControllerRef.current?.startSimulator();
                      }
                    }}
                    className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-medium transition ${
                      hrStatus === 'simulated'
                        ? 'border-amber-500/60 bg-amber-500/15 text-amber-200'
                        : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-600'
                    }`}
                  >
                    <Cpu className="h-4 w-4" />
                    {hrStatus === 'simulated' ? 'Simulator On' : 'Simulator Mode'}
                  </button>
                </div>

                {!isWebBluetoothSupported() && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    Web Bluetooth API not detected in this browser. Use desktop Chrome or Edge on{' '}
                    <code>http://localhost</code> for Polar BLE pairing, or test with Simulator Mode.
                  </p>
                )}

                {bleError && (
                  <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                    {bleError}
                  </p>
                )}

                {/* Live BPM readout card */}
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-5">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">
                        Live Strap Readout
                      </div>
                      <div className="mt-1 text-xs text-zinc-500">
                        {deviceName ? deviceName : 'Waiting for BLE or Simulator signal...'}
                      </div>
                    </div>
                    <Heart
                      className={`h-7 w-7 ${
                        liveBpm
                          ? 'animate-pulse text-rose-500 fill-rose-500/25'
                          : 'text-zinc-700'
                      }`}
                    />
                  </div>
                  <div className="mt-4 flex items-baseline gap-2">
                    <span className="font-mono text-5xl font-bold tabular-nums text-zinc-100">
                      {liveBpm ?? '—'}
                    </span>
                    <span className="text-sm font-medium text-zinc-400">BPM</span>
                  </div>
                </div>
              </div>

              <div className="mt-6 pt-4 border-t border-zinc-800/80 flex items-center justify-between gap-4">
                <div className="text-xs text-zinc-400">
                  Web Audio <code>3-2-1</code> cues &amp; Screen Wake Lock activate on start.
                </div>
                <button
                  type="button"
                  disabled={!liveBpm || liveBpm <= 0}
                  onClick={handleStartSession}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-6 py-3.5 text-sm font-bold uppercase tracking-wide text-zinc-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500 disabled:shadow-none"
                >
                  <Play className="h-4 w-4 fill-current" />
                  Start Session
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ACTIVE TV-SCALE WORKOUT HUD */}
        {phase === 'active' && selectedTemplate && activeRound && (
          <div className="grid flex-1 min-h-0 gap-6 lg:grid-cols-12">
            {/* Left 7 cols: Giant Countdown Ring + Active Movement + TV-Readable Up Next + Compact Footer */}
            <div className="lg:col-span-7 flex flex-col justify-between gap-5 rounded-3xl border border-zinc-800/90 bg-gradient-to-b from-zinc-900/60 to-zinc-950 p-6 xl:p-8 min-h-0">
              {/* Top Hero: Giant Ring + Giant Active Movement */}
              <div className="flex flex-1 flex-col items-center justify-center gap-8 xl:flex-row xl:items-center">
                {/* Giant Countdown Ring */}
                <div className="relative flex h-64 w-64 xl:h-80 xl:w-80 shrink-0 items-center justify-center">
                  <svg className="h-full w-full -rotate-90" viewBox="0 0 260 260">
                    <circle
                      cx="130"
                      cy="130"
                      r={ringRadius}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="14"
                      className="text-zinc-800"
                    />
                    <circle
                      cx="130"
                      cy="130"
                      r={ringRadius}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="14"
                      strokeLinecap="round"
                      strokeDasharray={ringCircumference}
                      strokeDashoffset={ringDashoffset}
                      className={
                        secondsRemainingInRound <= 5
                          ? 'text-amber-400 transition-colors'
                          : 'text-emerald-400 transition-colors'
                      }
                    />
                  </svg>
                  <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                    <span className="text-sm xl:text-base font-bold uppercase tracking-[0.2em] text-zinc-400">
                      Round {currentRoundIndex + 1} / {selectedTemplate.totalRounds}
                    </span>
                    <span className="mt-1 font-mono text-7xl xl:text-[5.25rem] font-black tabular-nums leading-none tracking-tight text-white">
                      {formatDuration(secondsRemainingInRound)}
                    </span>
                    <span className="mt-2 font-mono text-sm font-semibold text-zinc-400">
                      Wall {formatDuration(wallSeconds)}
                    </span>
                  </div>
                </div>

                {/* Giant Active Movement */}
                <div className="flex-1 space-y-5 text-center xl:text-left min-w-0">
                  <div>
                    <div className="text-sm font-bold uppercase tracking-[0.22em] text-emerald-400">
                      Current Exercise
                    </div>
                    <div className="mt-1.5 text-5xl xl:text-6xl font-black tracking-tight text-white leading-[1.05] break-words">
                      {activeRound.exerciseName}
                    </div>
                  </div>

                  {!activeRound.isRest ? (
                    <div className="flex flex-wrap justify-center gap-4 xl:justify-start">
                      <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/10 px-6 py-3.5">
                        <div className="text-xs font-bold uppercase tracking-widest text-emerald-300/90">
                          Reps
                        </div>
                        <div className="mt-0.5 font-mono text-4xl xl:text-5xl font-black tabular-nums text-emerald-300">
                          {activeRound.completedReps}
                        </div>
                      </div>
                      <div className="rounded-2xl border border-zinc-800 bg-zinc-950/90 px-6 py-3.5">
                        <div className="text-xs font-bold uppercase tracking-widest text-zinc-400">
                          Load
                        </div>
                        <div className="mt-0.5 flex items-baseline gap-1.5 font-mono text-4xl xl:text-5xl font-black tabular-nums text-white">
                          {activeRound.weightLbs}
                          <span className="text-lg font-semibold text-zinc-400">lbs</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-2xl border border-zinc-800 bg-zinc-950 px-6 py-4 text-xl font-semibold text-zinc-300">
                      Active Recovery Minute — Breathe &amp; reset
                    </div>
                  )}
                </div>
              </div>

              {/* Giant TV-Readable UP NEXT Banner */}
              {nextRound ? (
                <div className="rounded-2xl border border-amber-400/35 bg-gradient-to-r from-amber-500/[0.12] via-zinc-900/80 to-zinc-950 px-6 py-5">
                  <div className="text-sm font-bold uppercase tracking-[0.2em] text-amber-300">
                    Up Next · Round {nextRound.roundNumber}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
                    <span className="text-3xl xl:text-4xl font-extrabold tracking-tight text-white">
                      {nextRound.isRest ? 'Rest Minute' : nextRound.exerciseName}
                    </span>
                    {!nextRound.isRest && (
                      <span className="font-mono text-2xl xl:text-3xl font-bold tabular-nums text-amber-200">
                        {nextRound.completedReps} reps · {nextRound.weightLbs} lbs
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-6 py-5 text-center xl:text-left">
                  <div className="text-sm font-bold uppercase tracking-[0.2em] text-emerald-300">
                    Final Round
                  </div>
                  <div className="mt-1 text-3xl font-extrabold text-white">
                    Finish strong — session completes at 00:00
                  </div>
                </div>
              )}

              {/* Compact Bottom Controls + Lightweight Reps-Only Adjuster */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 pt-4">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleTogglePause}
                    className={`inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-semibold transition ${
                      isPaused
                        ? 'border-emerald-500/70 bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
                        : 'border-zinc-700 bg-zinc-900 text-zinc-100 hover:border-zinc-600'
                    }`}
                  >
                    {isPaused ? (
                      <>
                        <Play className="h-4 w-4 fill-current" /> Resume
                      </>
                    ) : (
                      <>
                        <Pause className="h-4 w-4" /> Pause
                      </>
                    )}
                  </button>

                  {!confirmEndEarly ? (
                    <button
                      type="button"
                      onClick={() => setConfirmEndEarly(true)}
                      className="inline-flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm font-semibold text-rose-300 hover:bg-rose-500/20"
                    >
                      <Square className="h-3.5 w-3.5 fill-current" /> End Early
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 rounded-xl border border-rose-500/50 bg-rose-950/60 px-3 py-1.5">
                      <span className="text-xs font-medium text-rose-200">End as Partial?</span>
                      <button
                        type="button"
                        onClick={() => setConfirmEndEarly(false)}
                        className="rounded-lg bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => finishToSummary(true, emomElapsedMs)}
                        className="rounded-lg bg-rose-500 px-2.5 py-1 text-xs font-bold text-zinc-950 hover:bg-rose-400"
                      >
                        End
                      </button>
                    </div>
                  )}
                </div>

                {/* Compact Reps-Only Adjuster */}
                {editableRound && !editableRound.isRest && (
                  <div className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/70 px-3 py-1.5 text-xs">
                    <span className="font-medium text-zinc-400">
                      R{editableRound.roundNumber} Reps:
                    </span>
                    <button
                      type="button"
                      onClick={() => adjustRoundReps(targetAdjustIndex, -1)}
                      aria-label="Decrease round reps"
                      className="h-7 w-7 rounded-md border border-zinc-700 bg-zinc-950 font-mono text-sm font-bold text-zinc-200 hover:bg-zinc-800"
                    >
                      -1
                    </button>
                    <span className="min-w-[1.75rem] text-center font-mono text-sm font-bold tabular-nums text-white">
                      {editableRound.completedReps}
                    </span>
                    <button
                      type="button"
                      onClick={() => adjustRoundReps(targetAdjustIndex, 1)}
                      aria-label="Increase round reps"
                      className="h-7 w-7 rounded-md border border-zinc-700 bg-zinc-950 font-mono text-sm font-bold text-zinc-200 hover:bg-zinc-800"
                    >
                      +1
                    </button>
                    {currentRoundIndex > 0 && (
                      <button
                        type="button"
                        onClick={() => setAdjustingPrevRound((v) => !v)}
                        className={`ml-1 rounded-md px-2 py-1 text-[11px] font-semibold transition ${
                          adjustingPrevRound
                            ? 'bg-zinc-700 text-white'
                            : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {adjustingPrevRound ? `R${currentRoundIndex + 1}` : `Prev R${currentRoundIndex}`}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Right 5 cols: TV-Scale Live Heart Rate + Full-Session HR Trend */}
            <div className="lg:col-span-5 flex flex-col justify-between gap-5 rounded-3xl border border-zinc-800/90 bg-gradient-to-b from-zinc-900/60 to-zinc-950 p-6 xl:p-8 min-h-0">
              <div>
                <div className="flex items-center justify-between">
                  <span className="text-sm font-bold uppercase tracking-[0.18em] text-zinc-400">
                    Cardiac Telemetry
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
                      hrStatus === 'reconnecting'
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    }`}
                  >
                    <Activity className="h-3.5 w-3.5" />
                    {hrStatus === 'reconnecting'
                      ? 'BLE Reconnecting'
                      : hrStatus === 'simulated'
                        ? 'Simulated 1Hz'
                        : 'Polar BLE Live'}
                  </span>
                </div>

                {/* Giant Live BPM */}
                <div className="mt-4 flex items-center justify-between rounded-2xl border border-zinc-800 bg-zinc-950/90 px-6 py-5">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-widest text-zinc-400">
                      Live Heart Rate
                    </div>
                    <div className="mt-1 flex items-baseline gap-2.5">
                      <span className="font-mono text-7xl xl:text-8xl font-black tabular-nums leading-none text-rose-400">
                        {liveBpm ?? '—'}
                      </span>
                      <span className="text-lg font-bold text-zinc-400">BPM</span>
                    </div>
                  </div>
                  <Heart className="h-12 w-12 animate-pulse text-rose-500 fill-rose-500/25" />
                </div>

                {/* Large Telemetry Tiles */}
                <div className="mt-4 grid grid-cols-3 gap-3">
                  <div className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3.5">
                    <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Avg HR
                    </div>
                    <div className="mt-1 font-mono text-2xl xl:text-3xl font-extrabold tabular-nums text-zinc-100">
                      {liveTelemetry.avgHr.toFixed(0)}
                    </div>
                  </div>
                  <div className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3.5">
                    <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Beats
                    </div>
                    <div className="mt-1 font-mono text-2xl xl:text-3xl font-extrabold tabular-nums text-zinc-100">
                      {Math.round(liveTelemetry.cumulativeBeats).toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3.5">
                    <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      lbs / beat
                    </div>
                    <div className="mt-1 font-mono text-2xl xl:text-3xl font-extrabold tabular-nums text-emerald-400">
                      {liveTelemetry.runningYield.toFixed(2)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Full-Session Heart Rate Trend (from 00:00) */}
              <div className="flex flex-1 min-h-[200px] flex-col rounded-2xl border border-zinc-800 bg-zinc-950/90 p-4">
                <div className="mb-2 flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  <span>Full Session Heart Rate Trend</span>
                  <span className="font-mono text-zinc-500">
                    00:00 – {formatDuration(wallSeconds)}
                  </span>
                </div>
                <div className="flex-1 min-h-0 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart
                      data={workoutHrTrend}
                      margin={{ top: 8, right: 8, bottom: 2, left: 0 }}
                    >
                      <defs>
                        <linearGradient id="liveEmomHrGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#fb7185" stopOpacity={0.35} />
                          <stop offset="95%" stopColor="#fb7185" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid stroke="#27272a" strokeOpacity={0.5} strokeDasharray="3 3" vertical={false} />
                      <XAxis
                        dataKey="elapsedSecond"
                        type="number"
                        domain={[0, Math.max(10, wallSeconds)]}
                        tickFormatter={(s) => formatDuration(Number(s))}
                        stroke="#71717a"
                        fontSize={12}
                        minTickGap={35}
                      />
                      <YAxis
                        domain={['dataMin - 6', 'dataMax + 6']}
                        stroke="#71717a"
                        fontSize={12}
                        width={40}
                      />
                      <Area
                        type="monotone"
                        dataKey="bpm"
                        stroke="#fb7185"
                        strokeWidth={3}
                        fill="url(#liveEmomHrGrad)"
                        isAnimationActive={false}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* POST-SESSION SUMMARY & SAVE */}
        {phase === 'summary' && summaryStats && (
          <div className="space-y-6">
            {isRecoveredMode && (
              <div className="flex items-start gap-3 rounded-xl border border-sky-500/45 bg-sky-500/10 p-4 text-sm text-sky-100">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
                <div>
                  <div className="font-semibold">
                    Recovered Unsaved Session ({sessionTemplateName || `Workout ${selectedTemplateId}`})
                  </div>
                  <div className="mt-0.5 text-xs text-sky-200/80">
                    {recoveredWasInterrupted
                      ? 'This workout was interrupted before finishing. All recorded HR telemetry, timestamps, and round progress were restored from the raw event log.'
                      : 'This completed workout had not been saved to the database yet. Review any edits below and click Save Session.'}
                  </div>
                </div>
              </div>
            )}
            {summaryStats.exceededDropoutWarning && (
              <div className="flex items-start gap-3 rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 text-sm text-amber-200">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
                <div>
                  <div className="font-semibold">
                    BLE Signal Dropout Warning ({summaryStats.bleDropoutSeconds}s missing)
                  </div>
                  <div className="mt-0.5 text-xs text-amber-200/80">
                    Bluetooth heart rate dropped for more than {BLE_DROPOUT_WARNING_SECONDS} seconds.
                    Missing seconds were linearly interpolated so total heartbeats were not undercounted.
                  </div>
                </div>
              </div>
            )}

            {isSimulated && (
              <div className="flex items-center justify-between rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
                <span>
                  <strong>Simulator Mode Session:</strong> Recommended action is to discard test runs.
                  If saved, it is tagged <code>Simulated</code> and excluded from real trends and 30-day baselines.
                </span>
              </div>
            )}

            {/* KPI Summary Cards */}
            <div className="grid gap-4 sm:grid-cols-5">
              <div className="sm:col-span-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-emerald-300">
                    Session Yield
                  </span>
                  {isPartialSession && (
                    <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
                      PARTIAL ({completedRoundCount}/{sessionPlannedRounds || rounds.length})
                    </span>
                  )}
                </div>
                <div className="mt-2 flex items-baseline gap-2">
                  <span className="font-mono text-4xl font-extrabold tabular-nums text-emerald-300">
                    {summaryStats.yieldLbsPerBeat.toFixed(3)}
                  </span>
                  <span className="text-sm font-medium text-emerald-200/80">lbs / beat</span>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                <div className="text-xs uppercase tracking-wider text-zinc-400">Tonnage</div>
                <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-zinc-100">
                  {Math.round(summaryStats.totalTonnage).toLocaleString()}{' '}
                  <span className="text-xs font-normal text-zinc-400">lbs</span>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                <div className="text-xs uppercase tracking-wider text-zinc-400">Total Beats</div>
                <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-zinc-100">
                  {Math.round(summaryStats.totalHeartbeats).toLocaleString()}
                </div>
                <div className="mt-0.5 text-xs text-zinc-400">
                  Avg {summaryStats.avgHr.toFixed(1)} BPM
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
                <div className="text-xs uppercase tracking-wider text-zinc-400">Wall Time</div>
                <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-zinc-100">
                  {formatDuration(finalWallSeconds)}
                </div>
              </div>
            </div>

            {/* Editable Round Breakdown + Notes */}
            <div className="grid gap-6 lg:grid-cols-12">
              <div className="lg:col-span-8 rounded-xl border border-zinc-800 bg-zinc-900/40 overflow-hidden">
                <div className="border-b border-zinc-800 px-4 py-3 text-xs font-semibold uppercase tracking-wider text-zinc-300">
                  Completed Rounds Breakdown (Editable before save)
                </div>
                <div className="max-h-72 overflow-y-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="sticky top-0 bg-zinc-900 text-xs text-zinc-400">
                      <tr>
                        <th className="px-4 py-2">Rnd</th>
                        <th className="px-4 py-2">Movement</th>
                        <th className="px-4 py-2">Completed Reps</th>
                        <th className="px-4 py-2">Load (lbs)</th>
                        <th className="px-4 py-2 text-right">Tonnage</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70">
                      {rounds.map((r, idx) => (
                        <tr key={r.roundNumber} className="hover:bg-zinc-900/40">
                          <td className="px-4 py-2 font-mono text-xs text-zinc-400">
                            #{r.roundNumber}
                          </td>
                          <td className="px-4 py-2 font-medium text-zinc-200">{r.exerciseName}</td>
                          <td className="px-4 py-2">
                            {r.isRest ? (
                              <span className="text-xs text-zinc-500">—</span>
                            ) : (
                              <input
                                type="number"
                                min={0}
                                max={500}
                                aria-label={`Round ${r.roundNumber} reps`}
                                value={r.completedReps}
                                onChange={(e) => {
                                  const val = Math.max(0, parseInt(e.target.value || '0', 10));
                                  const next = roundsRef.current.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          completedReps: val,
                                          tonnageLbs: roundTo(val * item.weightLbs, 2),
                                        }
                                      : item,
                                  );
                                  roundsRef.current = next;
                                  setRounds(next);
                                  journalWriterRef.current?.record({
                                    type: 'summary_edit',
                                    ts: new Date().toISOString(),
                                    rounds: next,
                                  });
                                }}
                                className="w-20 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-sm text-zinc-100"
                              />
                            )}
                          </td>
                          <td className="px-4 py-2">
                            {r.isRest ? (
                              <span className="text-xs text-zinc-500">—</span>
                            ) : (
                              <input
                                type="number"
                                min={0}
                                step="0.5"
                                aria-label={`Round ${r.roundNumber} load in lbs`}
                                value={r.weightLbs}
                                onChange={(e) => {
                                  const val = Math.max(0, parseFloat(e.target.value || '0'));
                                  const next = roundsRef.current.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          weightLbs: val,
                                          tonnageLbs: roundTo(item.completedReps * val, 2),
                                        }
                                      : item,
                                  );
                                  roundsRef.current = next;
                                  setRounds(next);
                                  journalWriterRef.current?.record({
                                    type: 'summary_edit',
                                    ts: new Date().toISOString(),
                                    rounds: next,
                                  });
                                }}
                                className="w-24 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-sm text-zinc-100"
                              />
                            )}
                          </td>
                          <td className="px-4 py-2 text-right font-mono text-zinc-200">
                            {Math.round(r.tonnageLbs).toLocaleString()} lbs
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="lg:col-span-4 flex flex-col justify-between space-y-4">
                <div>
                  <label
                    htmlFor="session-notes"
                    className="block text-xs font-semibold uppercase tracking-wider text-zinc-400"
                  >
                    Session Notes (Optional)
                  </label>
                  <textarea
                    id="session-notes"
                    rows={5}
                    value={notes}
                    onChange={(e) => {
                      const nextNotes = e.target.value;
                      setNotes(nextNotes);
                      journalWriterRef.current?.record({
                        type: 'summary_edit',
                        ts: new Date().toISOString(),
                        notes: nextNotes,
                      });
                    }}
                    placeholder="e.g., Strong snap on swings, nasal breathing held through round 14..."
                    className="mt-2 w-full resize-y rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
                  />
                </div>

                {saveError && (
                  <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                    {saveError}
                  </p>
                )}

                <div className="flex flex-col gap-2.5 pt-2">
                  {isSimulated ? (
                    <>
                      <button
                        type="button"
                        autoFocus
                        onClick={() => void handleDiscardSession()}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 py-3 text-sm font-bold text-zinc-950 hover:bg-emerald-400"
                      >
                        Discard Simulated Test (Recommended)
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleSaveSession}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-5 py-2.5 text-xs font-semibold text-zinc-300 hover:border-zinc-600 disabled:opacity-50"
                      >
                        <Check className="h-4 w-4" />
                        {saving ? 'Saving...' : 'Save as Simulated Session'}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        autoFocus
                        disabled={saving}
                        onClick={handleSaveSession}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 py-3.5 text-sm font-bold uppercase tracking-wide text-zinc-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-400 disabled:opacity-50"
                      >
                        <Check className="h-4 w-4" />
                        {saving ? 'Saving Session...' : 'Save Session'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDiscardSession()}
                        className="inline-flex w-full items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200"
                      >
                        Discard Without Saving
                      </button>
                      {isRecoveredMode && (
                        <button
                          type="button"
                          onClick={onClose}
                          className="inline-flex w-full items-center justify-center rounded-xl border border-zinc-800/70 bg-transparent px-4 py-1.5 text-[11px] font-medium text-zinc-500 hover:text-zinc-300"
                        >
                          Close (Keep Raw Log for Later)
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
