import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  Bluetooth,
  Check,
  Cpu,
  Eye,
  EyeOff,
  Heart,
  Pause,
  Play,
  ShieldCheck,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  Wind,
  X,
} from 'lucide-react';
import { Area, AreaChart, ResponsiveContainer, YAxis } from 'recharts';
import {
  analyzeMindSession,
  CHALLENGE_THRESHOLDS,
  computeRmssd,
  computeWindowCoherence,
  filterRrArtifacts,
  formatProtocolLabel,
  MIN_COHERENCE_DURATION_SECONDS,
} from '../../shared/hrv.ts';
import { generateJournalId } from '../../shared/journal.ts';
import type { RecoveredMindSession } from '../../shared/journal.ts';
import { formatDuration } from '../../shared/metrics.ts';
import type {
  BreathProtocol,
  ChallengeLevel,
  CoherenceZone,
  MindSessionDetail,
  MindSessionMode,
  MindTimerType,
  RawRrBeat,
  SettingsPublic,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import {
  HeartRateController,
  isWebBluetoothSupported,
} from '../lib/heartRateMonitor.ts';
import type { HrConnectionStatus } from '../lib/heartRateMonitor.ts';
import { mindAudio } from '../lib/mindAudio.ts';
import { ScreenWakeLockManager } from '../lib/wakeLock.ts';
import { deleteLocalJournal, WorkoutJournalWriter } from '../lib/workoutJournal.ts';
import type { JournalSyncStatus } from '../lib/workoutJournal.ts';

interface MindBreathModalProps {
  open: boolean;
  initialMode: MindSessionMode;
  settings: SettingsPublic;
  recoveredSession?: RecoveredMindSession | null;
  onClose: () => void;
  onSessionSaved: (session: MindSessionDetail, updatedSettings?: SettingsPublic) => void;
  onJournalChanged?: () => void;
}

type RunnerPhase = 'setup' | 'active' | 'summary';
type BreathStage = 'inhale' | 'hold_in' | 'exhale' | 'hold_out';

const DURATION_PRESETS_MIN = [5, 10, 15, 20, 30];
const BREATH_PACES = [4.5, 5.0, 5.5, 6.0, 6.5, 7.0];

function getBreathCycleSpec(
  protocol: BreathProtocol,
  targetBpm: number,
): { inhaleSec: number; holdInSec: number; exhaleSec: number; holdOutSec: number } | null {
  if (protocol === 'free' || protocol === 'open_meditation') return null;
  if (protocol === 'extended_exhale') {
    return { inhaleSec: 4, holdInSec: 0, exhaleSec: 6, holdOutSec: 0 };
  }
  if (protocol === 'box') {
    return { inhaleSec: 4, holdInSec: 4, exhaleSec: 4, holdOutSec: 4 };
  }
  const half = Number((30 / Math.max(4.5, Math.min(7.0, targetBpm))).toFixed(2));
  return { inhaleSec: half, holdInSec: 0, exhaleSec: half, holdOutSec: 0 };
}

function evaluateBreathPhase(
  elapsedSec: number,
  spec: { inhaleSec: number; holdInSec: number; exhaleSec: number; holdOutSec: number },
): { stage: BreathStage; label: string; orbScale: number; stageRemainingSec: number } {
  const total = spec.inhaleSec + spec.holdInSec + spec.exhaleSec + spec.holdOutSec;
  const pos = elapsedSec % total;
  if (pos < spec.inhaleSec) {
    const p = pos / spec.inhaleSec;
    // Smooth cosine ease-in-out from 0.56 -> 1.0
    const eased = 0.5 - 0.5 * Math.cos(Math.PI * p);
    return {
      stage: 'inhale',
      label: 'Inhale',
      orbScale: 0.56 + 0.44 * eased,
      stageRemainingSec: Math.ceil(spec.inhaleSec - pos),
    };
  }
  if (pos < spec.inhaleSec + spec.holdInSec) {
    return {
      stage: 'hold_in',
      label: 'Hold',
      orbScale: 1.0,
      stageRemainingSec: Math.ceil(spec.inhaleSec + spec.holdInSec - pos),
    };
  }
  const exStart = spec.inhaleSec + spec.holdInSec;
  if (pos < exStart + spec.exhaleSec) {
    const p = (pos - exStart) / spec.exhaleSec;
    const eased = 0.5 - 0.5 * Math.cos(Math.PI * p);
    return {
      stage: 'exhale',
      label: 'Exhale',
      orbScale: 1.0 - 0.44 * eased,
      stageRemainingSec: Math.ceil(exStart + spec.exhaleSec - pos),
    };
  }
  return {
    stage: 'hold_out',
    label: 'Hold',
    orbScale: 0.56,
    stageRemainingSec: Math.ceil(total - pos),
  };
}

export function MindBreathModal({
  open,
  initialMode,
  settings,
  recoveredSession = null,
  onClose,
  onSessionSaved,
  onJournalChanged,
}: MindBreathModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const hrControllerRef = useRef<HeartRateController | null>(null);
  const wakeLockRef = useRef<ScreenWakeLockManager | null>(null);
  const journalWriterRef = useRef<WorkoutJournalWriter | null>(null);

  const [phase, setPhase] = useState<RunnerPhase>('setup');
  const [mode, setMode] = useState<MindSessionMode>(initialMode);
  const [protocol, setProtocol] = useState<BreathProtocol>(
    settings.defaultBreathProtocol === 'open_meditation'
      ? 'resonance_equal'
      : settings.defaultBreathProtocol,
  );
  const [breathBpm, setBreathBpm] = useState<number>(settings.defaultBreathBpm || 5.5);
  const [challengeLevel, setChallengeLevel] = useState<ChallengeLevel>(
    settings.defaultChallengeLevel || 'standard',
  );
  const [timerType, setTimerType] = useState<MindTimerType>('countdown');
  const [durationMin, setDurationMin] = useState<number>(settings.defaultMindDurationMin || 10);
  const [breathAudioOn, setBreathAudioOn] = useState<boolean>(settings.breathAudioEnabled);
  const [coherenceChimesOn, setCoherenceChimesOn] = useState<boolean>(
    settings.coherenceChimesEnabled,
  );
  const [meditationBellOn, setMeditationBellOn] = useState<boolean>(true);

  // BLE / Simulator state
  const [hrStatus, setHrStatus] = useState<HrConnectionStatus>('disconnected');
  const [deviceName, setDeviceName] = useState<string | null>(null);
  const [bleError, setBleError] = useState<string | null>(null);
  const [liveBpm, setLiveBpm] = useState<number | null>(null);
  const [latestRrMs, setLatestRrMs] = useState<number | null>(null);

  // Active session runtime state
  const [isPaused, setIsPaused] = useState(false);
  const [showMeditationStats, setShowMeditationStats] = useState(false);
  const [activeElapsedMs, setActiveElapsedMs] = useState(0);
  const [liveTachogram, setLiveTachogram] = useState<Array<{ idx: number; hr: number }>>([]);
  const [liveCoherenceScore, setLiveCoherenceScore] = useState(0);
  const [liveCoherenceZone, setLiveCoherenceZone] = useState<CoherenceZone>('warmup');
  const [liveRmssd, setLiveRmssd] = useState(0);
  const [liveZoneCounts, setLiveZoneCounts] = useState({ low: 0, medium: 0, high: 0 });
  const [shortSessionWarning, setShortSessionWarning] = useState(false);

  // Summary & journal state
  const [startedAtIso, setStartedAtIso] = useState('');
  const [endedAtIso, setEndedAtIso] = useState('');
  const [finalDurationSec, setFinalDurationSec] = useState(0);
  const [sessionPlannedDurationSec, setSessionPlannedDurationSec] = useState<number | null>(null);
  const [sessionIsSimulated, setSessionIsSimulated] = useState(false);
  const [isPartial, setIsPartial] = useState(false);
  const [rrSnapshot, setRrSnapshot] = useState<RawRrBeat[]>([]);
  const [activeJournalId, setActiveJournalId] = useState<string | null>(null);
  const [journalStatus, setJournalStatus] = useState<JournalSyncStatus>('synced');
  const [isRecoveredMode, setIsRecoveredMode] = useState(false);
  const [recoveredWasInterrupted, setRecoveredWasInterrupted] = useState(false);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Precision mutable refs
  const phaseRef = useRef<RunnerPhase>('setup');
  const isPausedRef = useRef(false);
  const activeAccumMsRef = useRef(0);
  const resumePerfRef = useRef(0);
  const rrBeatsRef = useRef<RawRrBeat[]>([]);
  const lastBeatElapsedMsRef = useRef(0);
  const lastBreathStageRef = useRef<BreathStage | null>(null);
  const lastCoherenceEvalSecRef = useRef(-1);
  const lastCoherenceZoneRef = useRef<CoherenceZone>('warmup');
  const lastGreenSustainSecRef = useRef(-999);
  const breathAudioRef = useRef(breathAudioOn);
  const coherenceChimesRef = useRef(coherenceChimesOn);
  const challengeRef = useRef(challengeLevel);
  const modeRef = useRef(mode);

  phaseRef.current = phase;
  isPausedRef.current = isPaused;
  breathAudioRef.current = breathAudioOn;
  coherenceChimesRef.current = coherenceChimesOn;
  challengeRef.current = challengeLevel;
  modeRef.current = mode;

  const effectiveProtocol: BreathProtocol = mode === 'meditation' ? 'open_meditation' : protocol;
  const effectiveBreathBpm =
    mode === 'breath' && protocol === 'resonance_equal'
      ? breathBpm
      : mode === 'breath' && protocol === 'extended_exhale'
        ? 6.0
        : mode === 'breath' && protocol === 'box'
          ? 3.75
          : null;

  const breathSpec = useMemo(
    () => getBreathCycleSpec(effectiveProtocol, breathBpm),
    [effectiveProtocol, breathBpm],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      journalWriterRef.current?.stop();
      journalWriterRef.current = null;
      setBleError(null);
      setSaveError(null);
      setShowMeditationStats(false);
      setShortSessionWarning(false);

      if (recoveredSession) {
        setMode(recoveredSession.mode);
        setProtocol(
          recoveredSession.protocol === 'open_meditation'
            ? 'resonance_equal'
            : recoveredSession.protocol,
        );
        if (recoveredSession.targetBreathBpm) {
          setBreathBpm(recoveredSession.targetBreathBpm);
        }
        setChallengeLevel(recoveredSession.challengeLevel);
        setTimerType(recoveredSession.timerType);
        setSessionPlannedDurationSec(recoveredSession.plannedDurationSeconds);
        setSessionIsSimulated(recoveredSession.isSimulated);
        setStartedAtIso(recoveredSession.startedAt);
        setEndedAtIso(recoveredSession.endedAt);
        setFinalDurationSec(recoveredSession.actualDurationSeconds);
        setIsPartial(recoveredSession.isPartial);
        setRrSnapshot(recoveredSession.rawRrBeats);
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
        setMode(initialMode);
        setProtocol(
          settings.defaultBreathProtocol === 'open_meditation'
            ? 'resonance_equal'
            : settings.defaultBreathProtocol,
        );
        setBreathBpm(settings.defaultBreathBpm || 5.5);
        setChallengeLevel(settings.defaultChallengeLevel || 'standard');
        setDurationMin(settings.defaultMindDurationMin || 10);
        setBreathAudioOn(settings.breathAudioEnabled);
        setCoherenceChimesOn(settings.coherenceChimesEnabled);
        setSessionPlannedDurationSec(null);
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
  }, [open, initialMode, settings, recoveredSession]);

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

  // Keep HRV simulator synced with chosen mode/pace
  useEffect(() => {
    if (hrStatus === 'simulated') {
      hrControllerRef.current?.updateMindSimulator(mode, effectiveBreathBpm ?? breathBpm);
    }
  }, [hrStatus, mode, effectiveBreathBpm, breathBpm]);

  // Initialize BLE/HRV controller while modal is open
  useEffect(() => {
    if (!open) return;

    const wakeLock = new ScreenWakeLockManager();
    wakeLockRef.current = wakeLock;

    let tachoCounter = 0;
    const controller = new HeartRateController({
      onStatusChange: (status, name, err) => {
        setHrStatus(status);
        setDeviceName(name);
        if (err) setBleError(err);
      },
      onSample: (sample) => {
        setLiveBpm(sample.bpm);
        const rrList =
          sample.rrIntervalsMs.length > 0
            ? sample.rrIntervalsMs
            : [Number((60000 / Math.max(35, sample.bpm)).toFixed(1))];
        setLatestRrMs(Math.round(rrList[rrList.length - 1]));

        const instHr = Number((60000 / rrList[rrList.length - 1]).toFixed(1));
        tachoCounter += 1;
        setLiveTachogram((prev) => {
          const next = [...prev, { idx: tachoCounter, hr: instHr }];
          return next.length > 64 ? next.slice(next.length - 64) : next;
        });

        if (phaseRef.current === 'active' && !isPausedRef.current) {
          const nowActiveMs =
            activeAccumMsRef.current + (performance.now() - resumePerfRef.current);
          const totalPacketRr = rrList.reduce((acc, v) => acc + v, 0);
          let beatStartMs = Math.max(lastBeatElapsedMsRef.current + 20, nowActiveMs - totalPacketRr);
          const batch: RawRrBeat[] = [];
          for (const rr of rrList) {
            beatStartMs += rr;
            const beat = {
              elapsedMs: Math.round(beatStartMs),
              rrMs: rr,
            };
            rrBeatsRef.current.push(beat);
            batch.push(beat);
          }
          lastBeatElapsedMsRef.current = beatStartMs;
          if (batch.length > 0) {
            journalWriterRef.current?.record({
              type: 'rr_batch',
              ts: new Date().toISOString(),
              beats: batch,
            });
          }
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
      setLatestRrMs(null);
      setLiveTachogram([]);
    };
  }, [open]);

  const finishToSummary = (endedEarly: boolean, elapsedMs: number) => {
    const durationSec = Math.round(elapsedMs / 1000);
    if (durationSec < MIN_COHERENCE_DURATION_SECONDS) {
      setShortSessionWarning(true);
      return;
    }

    void wakeLockRef.current?.release();
    if (meditationBellOn) {
      mindAudio.playSingingBowl();
    }

    const nowIso = new Date().toISOString();
    journalWriterRef.current?.record(
      {
        type: 'session_finish',
        ts: nowIso,
        kind: 'mind',
        endedAt: nowIso,
        actualDurationSeconds: durationSec,
        isPartial: endedEarly,
      },
      { immediate: true },
    );

    setEndedAtIso(nowIso);
    setFinalDurationSec(durationSec);
    setIsPartial(endedEarly);
    setRrSnapshot([...rrBeatsRef.current]);
    setIsPaused(false);
    setShortSessionWarning(false);
    setPhase('summary');
    onJournalChanged?.();
  };

  // High-frequency smooth 60ms timer loop for orb animation, breath cues, and 5s coherence scoring
  useEffect(() => {
    if (phase !== 'active') return;

    const plannedMs = timerType === 'countdown' ? durationMin * 60 * 1000 : null;

    const tick = () => {
      if (isPausedRef.current) return;
      const nowPerf = performance.now();
      const elapsedMs = activeAccumMsRef.current + (nowPerf - resumePerfRef.current);

      if (plannedMs !== null && elapsedMs >= plannedMs) {
        setActiveElapsedMs(plannedMs);
        finishToSummary(false, plannedMs);
        return;
      }

      setActiveElapsedMs(elapsedMs);
      const elapsedSec = Math.floor(elapsedMs / 1000);

      // Breath-turn audio cues in Breath Biofeedback mode
      if (modeRef.current === 'breath' && breathSpec) {
        const evalBreath = evaluateBreathPhase(elapsedMs / 1000, breathSpec);
        if (lastBreathStageRef.current !== evalBreath.stage) {
          lastBreathStageRef.current = evalBreath.stage;
          if (breathAudioRef.current) {
            if (evalBreath.stage === 'inhale') mindAudio.playBreathCue('inhale');
            else if (evalBreath.stage === 'exhale') mindAudio.playBreathCue('exhale');
            else mindAudio.playBreathCue('hold');
          }
        }
      }

      // Evaluate sliding 64s FFT coherence & RMSSD every 5 seconds
      if (elapsedSec >= 20 && elapsedSec % 5 === 0 && elapsedSec !== lastCoherenceEvalSecRef.current) {
        lastCoherenceEvalSecRef.current = elapsedSec;
        const filtered = filterRrArtifacts(rrBeatsRef.current);
        const recentBeats = filtered.filter((b) => b.elapsedMs >= elapsedMs - 65_000);
        setLiveRmssd(computeRmssd(recentBeats));

        if (elapsedSec >= MIN_COHERENCE_DURATION_SECONDS) {
          const coh = computeWindowCoherence(filtered, elapsedMs, challengeRef.current, 50_000);
          setLiveCoherenceScore(coh.score);
          setLiveCoherenceZone(coh.zone);

          if (coh.zone !== 'warmup') {
            setLiveZoneCounts((prev) => ({
              low: prev.low + (coh.zone === 'low' ? 1 : 0),
              medium: prev.medium + (coh.zone === 'medium' ? 1 : 0),
              high: prev.high + (coh.zone === 'high' ? 1 : 0),
            }));
          }

          // emWave2 Green-Zone Audio Chimes (Breath Biofeedback mode only)
          if (modeRef.current === 'breath' && coherenceChimesRef.current) {
            if (coh.zone === 'high' && lastCoherenceZoneRef.current !== 'high') {
              mindAudio.playCoherenceEnterGreen();
              lastGreenSustainSecRef.current = elapsedSec;
            } else if (
              coh.zone === 'high' &&
              elapsedSec - lastGreenSustainSecRef.current >= 20
            ) {
              mindAudio.playCoherenceSustainPing();
              lastGreenSustainSecRef.current = elapsedSec;
            }
          }
          lastCoherenceZoneRef.current = coh.zone;
        }
      }
    };

    const id = window.setInterval(tick, 60);
    return () => window.clearInterval(id);
  }, [phase, timerType, durationMin, breathSpec, meditationBellOn]);

  const handleStart = () => {
    if (!liveBpm || liveBpm <= 0) return;

    mindAudio.unlock();
    if (meditationBellOn) {
      mindAudio.playSingingBowl();
    }

    // Persist user's breath defaults quietly in background
    void api
      .updateSettings({
        defaultBreathProtocol: protocol,
        defaultBreathBpm: breathBpm,
        defaultChallengeLevel: challengeLevel,
        defaultMindDurationMin: durationMin,
        breathAudioEnabled: breathAudioOn,
        coherenceChimesEnabled: coherenceChimesOn,
      })
      .catch(() => undefined);

    const nowPerf = performance.now();
    const startIso = new Date().toISOString();
    const simulatedNow = hrStatus === 'simulated';
    const plannedDurSec = timerType === 'countdown' ? durationMin * 60 : null;
    const newJournalId = generateJournalId('mind');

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
        kind: 'mind',
        startedAt: startIso,
        isSimulated: simulatedNow,
        mode,
        protocol: effectiveProtocol,
        targetBreathBpm: effectiveBreathBpm,
        challengeLevel,
        timerType,
        plannedDurationSeconds: plannedDurSec,
      },
      { immediate: true },
    );

    activeAccumMsRef.current = 0;
    resumePerfRef.current = nowPerf;
    rrBeatsRef.current = [];
    lastBeatElapsedMsRef.current = 0;
    lastBreathStageRef.current = null;
    lastCoherenceEvalSecRef.current = -1;
    lastCoherenceZoneRef.current = 'warmup';
    lastGreenSustainSecRef.current = -999;

    setSessionPlannedDurationSec(plannedDurSec);
    setSessionIsSimulated(simulatedNow);
    setStartedAtIso(startIso);
    setActiveElapsedMs(0);
    setLiveCoherenceScore(0);
    setLiveCoherenceZone('warmup');
    setLiveRmssd(0);
    setLiveZoneCounts({ low: 0, medium: 0, high: 0 });
    setIsPaused(false);
    setShortSessionWarning(false);

    void wakeLockRef.current?.acquire();
    setPhase('active');
    onJournalChanged?.();
  };

  const handleTogglePause = () => {
    const nowPerf = performance.now();
    if (!isPaused) {
      activeAccumMsRef.current += nowPerf - resumePerfRef.current;
      setIsPaused(true);
      journalWriterRef.current?.record(
        {
          type: 'pause',
          ts: new Date().toISOString(),
          elapsedSecond: Math.floor(activeAccumMsRef.current / 1000),
        },
        { immediate: true },
      );
    } else {
      resumePerfRef.current = nowPerf;
      setIsPaused(false);
      journalWriterRef.current?.record(
        {
          type: 'resume',
          ts: new Date().toISOString(),
          elapsedSecond: Math.floor(activeAccumMsRef.current / 1000),
        },
        { immediate: true },
      );
    }
  };

  const isSimulated = phase === 'setup' ? hrStatus === 'simulated' : sessionIsSimulated;

  const summaryAnalysis = useMemo(() => {
    if (phase !== 'summary' || rrSnapshot.length === 0) return null;
    return analyzeMindSession(rrSnapshot, finalDurationSec, challengeLevel);
  }, [phase, rrSnapshot, finalDurationSec, challengeLevel]);

  const handleSaveSession = async () => {
    if (!summaryAnalysis) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await api.createMindSession({
        mode,
        protocol: effectiveProtocol,
        targetBreathBpm: effectiveBreathBpm,
        challengeLevel,
        timerType,
        plannedDurationSeconds:
          sessionPlannedDurationSec ?? (timerType === 'countdown' ? durationMin * 60 : null),
        actualDurationSeconds: finalDurationSec,
        startedAt: startedAtIso,
        endedAt: endedAtIso,
        isPartial,
        isSimulated,
        notes: notes.trim(),
        ...(activeJournalId ? { journalId: activeJournalId } : {}),
        rawRrBeats: rrSnapshot,
      });
      if (saved && saved.id.length > 0) {
        journalWriterRef.current?.markSavedAndCleanupLocal();
        if (activeJournalId) deleteLocalJournal(activeJournalId);
        journalWriterRef.current = null;
        onJournalChanged?.();
      }
      const updatedSettings = await api.bootstrap().then((b) => b.settings).catch(() => undefined);
      onSessionSaved(saved, updatedSettings);
      onClose();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Failed to save Mind & Breath session';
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

  const currentBreathVisual = useMemo(() => {
    if (!breathSpec) return null;
    return evaluateBreathPhase(activeElapsedMs / 1000, breathSpec);
  }, [activeElapsedMs, breathSpec]);

  const activeElapsedSec = Math.floor(activeElapsedMs / 1000);
  const timerDisplaySec =
    timerType === 'countdown'
      ? Math.max(0, durationMin * 60 - activeElapsedSec)
      : activeElapsedSec;

  const totalLiveScored = liveZoneCounts.low + liveZoneCounts.medium + liveZoneCounts.high;
  const livePctHigh = totalLiveScored > 0 ? Math.round((liveZoneCounts.high / totalLiveScored) * 100) : 0;
  const livePctMed = totalLiveScored > 0 ? Math.round((liveZoneCounts.medium / totalLiveScored) * 100) : 0;
  const livePctLow = totalLiveScored > 0 ? Math.max(0, 100 - livePctHigh - livePctMed) : 0;

  const zoneHaloStyle: Record<CoherenceZone, { ring: string; glow: string; label: string; badge: string }> = {
    warmup: {
      ring: 'border-zinc-700',
      glow: 'shadow-[0_0_50px_rgba(113,113,122,0.18)]',
      label: `Calibrating HRV (${Math.max(0, 60 - activeElapsedSec)}s)`,
      badge: 'border-zinc-700 bg-zinc-900 text-zinc-300',
    },
    low: {
      ring: 'border-amber-500/80',
      glow: 'shadow-[0_0_60px_rgba(245,158,11,0.3)]',
      label: 'Low Coherence',
      badge: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
    },
    medium: {
      ring: 'border-sky-400/80',
      glow: 'shadow-[0_0_65px_rgba(56,189,248,0.35)]',
      label: 'Medium Coherence',
      badge: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
    },
    high: {
      ring: 'border-emerald-400',
      glow: 'shadow-[0_0_80px_rgba(52,211,153,0.45)]',
      label: 'High Coherence',
      badge: 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300',
    },
  };

  const halo = zoneHaloStyle[liveCoherenceZone];

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="mind-dialog-title"
      onCancel={handleDialogCancel}
      className="m-auto w-[min(1080px,96vw)] max-h-[94vh] rounded-2xl border border-zinc-800 bg-zinc-950 text-zinc-100 shadow-2xl open:flex open:flex-col overflow-hidden"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/60 px-6 py-4">
        <div className="flex items-center gap-3">
          <span
            className={`inline-flex h-2.5 w-2.5 rounded-full ${
              mode === 'meditation'
                ? 'bg-violet-400 shadow-[0_0_10px_rgba(167,139,250,0.8)]'
                : 'bg-teal-400 shadow-[0_0_10px_rgba(45,212,191,0.8)]'
            }`}
          />
          <h1 id="mind-dialog-title" className="text-lg font-bold tracking-tight text-zinc-100">
            {phase === 'setup' && 'Start Mind & Breath Session'}
            {phase === 'active' &&
              (mode === 'breath'
                ? `Breath Biofeedback · ${formatProtocolLabel(effectiveProtocol, effectiveBreathBpm)}`
                : 'Open Meditation')}
            {phase === 'summary' && 'Session Coherence Summary'}
          </h1>
          {isSimulated && (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-300">
              HRV SIMULATOR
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
        </div>

        <div className="flex items-center gap-2">
          {phase === 'active' && mode === 'breath' && (
            <>
              <button
                type="button"
                onClick={() => setBreathAudioOn((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  breathAudioOn
                    ? 'border-teal-500/40 bg-teal-500/10 text-teal-200'
                    : 'border-zinc-800 bg-zinc-900 text-zinc-400'
                }`}
              >
                {breathAudioOn ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
                Pace Audio
              </button>
              <button
                type="button"
                onClick={() => setCoherenceChimesOn((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  coherenceChimesOn
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                    : 'border-zinc-800 bg-zinc-900 text-zinc-400'
                }`}
              >
                <Bell className="h-3.5 w-3.5" />
                Green Chimes
              </button>
            </>
          )}

          {phase === 'active' && mode === 'meditation' && (
            <button
              type="button"
              onClick={() => setShowMeditationStats((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:text-white"
            >
              {showMeditationStats ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {showMeditationStats ? 'Dim Screen' : 'Show Live Stats'}
            </button>
          )}

          {phase === 'setup' && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Mind & Breath runner"
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-6">
        {phase === 'setup' && (
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Left 7 cols: Mode, Protocol, Timer, Challenge */}
            <div className="lg:col-span-7 space-y-5">
              {/* Mode selector */}
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  1. Choose Session Mode
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setMode('breath')}
                    className={`rounded-xl border p-4 text-left transition ${
                      mode === 'breath'
                        ? 'border-teal-400/70 bg-teal-500/10 shadow-[0_0_0_1px_rgba(45,212,191,0.2)]'
                        : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                    }`}
                  >
                    <div className="flex items-center gap-2 text-sm font-bold text-white">
                      <Wind className="h-4 w-4 text-teal-400" />
                      Breath Biofeedback
                    </div>
                    <p className="mt-1 text-xs text-zinc-400">
                      emWave2-style breath pacer, live HRV sine wave, coherence zones &amp; chimes.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setMode('meditation')}
                    className={`rounded-xl border p-4 text-left transition ${
                      mode === 'meditation'
                        ? 'border-violet-400/70 bg-violet-500/10 shadow-[0_0_0_1px_rgba(167,139,250,0.2)]'
                        : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                    }`}
                  >
                    <div className="flex items-center gap-2 text-sm font-bold text-white">
                      <Sparkles className="h-4 w-4 text-violet-400" />
                      Open Meditation
                    </div>
                    <p className="mt-1 text-xs text-zinc-400">
                      Distraction-free dimmed screen with gentle singing bowl, tracking HRV silently.
                    </p>
                  </button>
                </div>
              </div>

              {/* Breath Protocols & Challenge Level */}
              {mode === 'breath' && (
                <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                  <div>
                    <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      2. Breath Protocol
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-2">
                      {(
                        [
                          ['resonance_equal', 'Resonance Equal', `${(30 / breathBpm).toFixed(1)}s in / ${(30 / breathBpm).toFixed(1)}s out`],
                          ['extended_exhale', 'Extended Exhale', '4s in / 6s out (6 bpm)'],
                          ['box', 'Box Breathing', '4s in · 4s hold · 4s out · 4s hold'],
                          ['free', 'Free / No Pacer', 'Live HRV & coherence only'],
                        ] as Array<[BreathProtocol, string, string]>
                      ).map(([id, label, sub]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setProtocol(id)}
                          className={`rounded-xl border px-3 py-2.5 text-left transition ${
                            protocol === id
                              ? 'border-teal-500/60 bg-teal-500/15 text-white'
                              : 'border-zinc-800 bg-zinc-950/60 text-zinc-300 hover:border-zinc-700'
                          }`}
                        >
                          <div className="text-xs font-bold">{label}</div>
                          <div className="mt-0.5 text-[11px] text-zinc-400">{sub}</div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {protocol === 'resonance_equal' && (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 pt-3">
                      <span className="text-xs font-medium text-zinc-300">
                        Resonance Pace (breaths / min):
                      </span>
                      <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
                        {BREATH_PACES.map((pace) => (
                          <button
                            key={pace}
                            type="button"
                            onClick={() => setBreathBpm(pace)}
                            className={`rounded-md px-2.5 py-1 font-mono font-semibold transition ${
                              breathBpm === pace
                                ? 'bg-teal-500 text-zinc-950'
                                : 'text-zinc-400 hover:text-zinc-200'
                            }`}
                          >
                            {pace.toFixed(1)}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Challenge Level & Audio Toggles */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 pt-3">
                    <span className="text-xs font-medium text-zinc-300">
                      emWave2 Challenge Level:
                    </span>
                    <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
                      {(['standard', 'high', 'master'] as ChallengeLevel[]).map((lvl) => (
                        <button
                          key={lvl}
                          type="button"
                          onClick={() => setChallengeLevel(lvl)}
                          className={`rounded-md px-3 py-1 font-semibold capitalize transition ${
                            challengeLevel === lvl
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {lvl} (≥{CHALLENGE_THRESHOLDS[lvl].high})
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-4 border-t border-zinc-800/80 pt-3 text-xs text-zinc-300">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={breathAudioOn}
                        onChange={(e) => setBreathAudioOn(e.target.checked)}
                        className="h-4 w-4 rounded border-zinc-700"
                      />
                      Breath-Turn Audio Cues
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={coherenceChimesOn}
                        onChange={(e) => setCoherenceChimesOn(e.target.checked)}
                        className="h-4 w-4 rounded border-zinc-700"
                      />
                      Green-Zone Coherence Chimes
                    </label>
                  </div>
                </div>
              )}

              {/* Timer Selection */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    {mode === 'breath' ? '3.' : '2.'} Timer
                  </span>
                  <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setTimerType('countdown')}
                      className={`rounded-md px-3 py-1 font-semibold ${
                        timerType === 'countdown' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
                      }`}
                    >
                      Countdown
                    </button>
                    <button
                      type="button"
                      onClick={() => setTimerType('stopwatch')}
                      className={`rounded-md px-3 py-1 font-semibold ${
                        timerType === 'stopwatch' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
                      }`}
                    >
                      Open Stopwatch
                    </button>
                  </div>
                </div>

                {timerType === 'countdown' && (
                  <div className="flex flex-wrap items-center gap-2">
                    {DURATION_PRESETS_MIN.map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setDurationMin(m)}
                        className={`rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold transition ${
                          durationMin === m
                            ? 'border-zinc-200 bg-white text-zinc-950'
                            : 'border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700'
                        }`}
                      >
                        {m}m
                      </button>
                    ))}
                    <div className="inline-flex items-center gap-1.5 ml-1">
                      <input
                        type="number"
                        min={2}
                        max={120}
                        aria-label="Custom duration in minutes"
                        value={durationMin}
                        onChange={(e) =>
                          setDurationMin(Math.max(2, parseInt(e.target.value || '10', 10)))
                        }
                        className="w-16 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100"
                      />
                      <span className="text-xs text-zinc-400">min</span>
                    </div>
                  </div>
                )}

                <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={meditationBellOn}
                    onChange={(e) => setMeditationBellOn(e.target.checked)}
                    className="h-4 w-4 rounded border-zinc-700"
                  />
                  Gentle Singing Bowl at Start &amp; Finish
                </label>
              </div>
            </div>

            {/* Right 5 cols: Polar BLE RR Telemetry */}
            <div className="lg:col-span-5 flex flex-col justify-between rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
              <div className="space-y-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Polar RR-Interval Telemetry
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
                      ? 'Pairing Polar...'
                      : hrStatus === 'connected'
                        ? 'Reconnect Polar'
                        : 'Connect Polar HR'}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (hrStatus === 'simulated') {
                        hrControllerRef.current?.disconnect();
                      } else {
                        setBleError(null);
                        hrControllerRef.current?.startMindSimulator(
                          mode,
                          effectiveBreathBpm ?? breathBpm,
                        );
                      }
                    }}
                    className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-medium transition ${
                      hrStatus === 'simulated'
                        ? 'border-amber-500/60 bg-amber-500/15 text-amber-200'
                        : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-600'
                    }`}
                  >
                    <Cpu className="h-4 w-4" />
                    {hrStatus === 'simulated' ? 'Simulator On' : 'Simulator'}
                  </button>
                </div>

                {!isWebBluetoothSupported() && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    Web Bluetooth requires desktop Chrome or Edge on <code>http://localhost</code>.
                  </p>
                )}

                {bleError && (
                  <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                    {bleError}
                  </p>
                )}

                <div className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-5">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">
                        Live Signal
                      </div>
                      <div className="mt-1 text-xs text-zinc-500">
                        {deviceName ?? 'Connect Polar H9/H10 or enable Simulator'}
                      </div>
                    </div>
                    <Heart
                      className={`h-7 w-7 ${
                        liveBpm ? 'animate-pulse text-rose-400 fill-rose-400/25' : 'text-zinc-700'
                      }`}
                    />
                  </div>
                  <div className="mt-4 flex items-baseline justify-between">
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-5xl font-bold tabular-nums text-white">
                        {liveBpm ?? '—'}
                      </span>
                      <span className="text-sm text-zinc-400">BPM</span>
                    </div>
                    {latestRrMs && (
                      <span className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 font-mono text-xs text-emerald-300">
                        RR {latestRrMs} ms
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="mt-6 border-t border-zinc-800/80 pt-4 flex items-center justify-between gap-3">
                <span className="text-xs text-zinc-400">
                  Requires ≥60s of RR data for spectral coherence.
                </span>
                <button
                  type="button"
                  disabled={!liveBpm || liveBpm <= 0}
                  onClick={handleStart}
                  className="inline-flex items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-bold text-zinc-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
                >
                  <Play className="h-4 w-4 fill-current" />
                  Begin
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ACTIVE BREATH BIOFEEDBACK HUD */}
        {phase === 'active' && mode === 'breath' && (
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Left 6 cols: Breathing Orb + Coherence Halo */}
            <div className="lg:col-span-6 flex flex-col items-center justify-between rounded-2xl border border-zinc-800 bg-zinc-900/35 p-6 min-h-[430px]">
              <div className="flex w-full items-center justify-between">
                <span className={`rounded-full border px-3 py-1 text-xs font-semibold ${halo.badge}`}>
                  {halo.label}
                </span>
                <span className="font-mono text-lg font-bold tabular-nums text-zinc-200">
                  {formatDuration(timerDisplaySec)}
                </span>
              </div>

              {/* Animated Orb + emWave2 Coherence Halo */}
              <div className="relative my-6 flex h-64 w-64 items-center justify-center">
                <div
                  className={`absolute inset-0 rounded-full border-2 transition-all duration-700 ${halo.ring} ${halo.glow}`}
                />
                <div
                  style={{
                    transform: `scale(${currentBreathVisual ? currentBreathVisual.orbScale : 0.78})`,
                  }}
                  className="flex h-52 w-52 items-center justify-center rounded-full bg-gradient-to-br from-teal-400/25 via-emerald-500/20 to-cyan-500/15 border border-teal-400/40 backdrop-blur-sm transition-transform duration-75"
                >
                  <div className="text-center">
                    <div className="text-2xl font-extrabold tracking-tight text-white">
                      {currentBreathVisual ? currentBreathVisual.label : 'Breathe Smoothly'}
                    </div>
                    {currentBreathVisual && (
                      <div className="mt-1 font-mono text-sm text-teal-200 tabular-nums">
                        {currentBreathVisual.stageRemainingSec}s
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {shortSessionWarning && (
                <div className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 text-center">
                  Need at least 60s of RR data to score coherence ({activeElapsedSec}s elapsed). Keep
                  going or{' '}
                  <button
                    type="button"
                    onClick={onClose}
                    className="underline font-semibold text-amber-100"
                  >
                    discard now
                  </button>
                  .
                </div>
              )}

              <div className="flex w-full items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={handleTogglePause}
                  className="inline-flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 px-5 py-2.5 text-sm font-semibold text-zinc-200 hover:bg-zinc-800"
                >
                  {isPaused ? <Play className="h-4 w-4 fill-current" /> : <Pause className="h-4 w-4" />}
                  {isPaused ? 'Resume' : 'Pause'}
                </button>
                <button
                  type="button"
                  onClick={() => finishToSummary(timerType === 'countdown', activeElapsedMs)}
                  className="inline-flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 px-5 py-2.5 text-sm font-semibold text-zinc-100 hover:border-emerald-500/60 hover:text-emerald-300"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  Finish
                </button>
              </div>
            </div>

            {/* Right 6 cols: Live HRV Tachogram + Coherence Metrics */}
            <div className="lg:col-span-6 flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/35 p-6">
              <div className="grid grid-cols-3 gap-3">
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-4">
                  <div className="text-xs uppercase tracking-wider text-zinc-400">Coherence</div>
                  <div className="mt-1 font-mono text-3xl font-extrabold tabular-nums text-emerald-400">
                    {liveCoherenceZone === 'warmup' ? '—' : liveCoherenceScore}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-4">
                  <div className="text-xs uppercase tracking-wider text-zinc-400">RMSSD</div>
                  <div className="mt-1 font-mono text-3xl font-extrabold tabular-nums text-teal-300">
                    {liveRmssd > 0 ? Math.round(liveRmssd) : '—'}
                    <span className="ml-1 text-xs font-normal text-zinc-400">ms</span>
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-4">
                  <div className="text-xs uppercase tracking-wider text-zinc-400">Live HR</div>
                  <div className="mt-1 font-mono text-3xl font-extrabold tabular-nums text-rose-400">
                    {liveBpm ?? '—'}
                    <span className="ml-1 text-xs font-normal text-zinc-400">bpm</span>
                  </div>
                </div>
              </div>

              {/* Zone Distribution Bar */}
              <div className="mt-4 rounded-xl border border-zinc-800 bg-zinc-950/80 p-4">
                <div className="mb-2 flex items-center justify-between text-xs text-zinc-400">
                  <span className="font-semibold uppercase tracking-wider">
                    Coherence Zones ({challengeLevel})
                  </span>
                  <span className="font-mono">
                    <span className="text-amber-300">{livePctLow}%</span> /{' '}
                    <span className="text-sky-300">{livePctMed}%</span> /{' '}
                    <span className="text-emerald-300">{livePctHigh}% High</span>
                  </span>
                </div>
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-zinc-900">
                  <div style={{ width: `${livePctLow}%` }} className="bg-amber-500/80 transition-all" />
                  <div style={{ width: `${livePctMed}%` }} className="bg-sky-400/85 transition-all" />
                  <div style={{ width: `${livePctHigh}%` }} className="bg-emerald-400 transition-all" />
                </div>
              </div>

              {/* Live Beat-to-Beat HRV Tachogram */}
              <div className="mt-4 flex-1 rounded-xl border border-zinc-800 bg-zinc-950/90 p-4 flex flex-col">
                <div className="mb-2 flex items-center justify-between text-xs text-zinc-400">
                  <span className="flex items-center gap-1.5 font-semibold uppercase tracking-wider text-zinc-300">
                    <Activity className="h-3.5 w-3.5 text-teal-400" />
                    Live Beat-to-Beat HRV Wave
                  </span>
                  <span className="font-mono text-zinc-500">Aim for smooth sine wave</span>
                </div>
                <div className="h-44 w-full flex-1">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={liveTachogram}>
                      <defs>
                        <linearGradient id="mindTachoGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#2dd4bf" stopOpacity={0.35} />
                          <stop offset="95%" stopColor="#2dd4bf" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <YAxis domain={['dataMin - 4', 'dataMax + 4']} hide />
                      <Area
                        type="monotone"
                        dataKey="hr"
                        stroke="#2dd4bf"
                        strokeWidth={2.5}
                        fill="url(#mindTachoGrad)"
                        isAnimationActive={false}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ACTIVE OPEN MEDITATION VIEW (DIMMED EYES-CLOSED DEFAULT) */}
        {phase === 'active' && mode === 'meditation' && (
          <div className="flex min-h-[430px] flex-col items-center justify-between rounded-2xl border border-zinc-900 bg-zinc-950 p-8 text-center">
            <div className="text-xs font-medium uppercase tracking-[0.2em] text-zinc-500">
              {isPaused ? 'Paused' : 'Recording Polar HRV Silently'}
            </div>

            <div className="my-6 flex flex-col items-center">
              <div className="relative flex h-44 w-44 items-center justify-center">
                <div className="absolute inset-0 rounded-full bg-violet-500/10 blur-2xl animate-pulse" />
                <div className="relative flex h-40 w-40 items-center justify-center rounded-full border border-violet-500/25 bg-zinc-950/90">
                  <span className="font-mono text-4xl font-light tabular-nums text-zinc-200">
                    {formatDuration(timerDisplaySec)}
                  </span>
                </div>
              </div>

              {showMeditationStats && (
                <div className="mt-6 flex flex-wrap items-center justify-center gap-6 rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-6 py-3 text-sm">
                  <div>
                    <span className="text-zinc-500">HR: </span>
                    <span className="font-mono font-semibold text-zinc-200">{liveBpm ?? '—'} bpm</span>
                  </div>
                  <div>
                    <span className="text-zinc-500">Coherence: </span>
                    <span className="font-mono font-semibold text-violet-300">
                      {liveCoherenceZone === 'warmup' ? 'Warmup' : liveCoherenceScore}
                    </span>
                  </div>
                  <div>
                    <span className="text-zinc-500">RMSSD: </span>
                    <span className="font-mono font-semibold text-emerald-300">
                      {liveRmssd > 0 ? `${Math.round(liveRmssd)} ms` : '—'}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {shortSessionWarning && (
              <div className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                Sit at least 60s to score HRV coherence ({activeElapsedSec}s elapsed), or{' '}
                <button type="button" onClick={onClose} className="underline font-semibold">
                  discard now
                </button>
                .
              </div>
            )}

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleTogglePause}
                className="inline-flex items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900/70 px-5 py-2.5 text-sm font-medium text-zinc-300 hover:text-white"
              >
                {isPaused ? <Play className="h-4 w-4 fill-current" /> : <Pause className="h-4 w-4" />}
                {isPaused ? 'Resume' : 'Pause'}
              </button>
              <button
                type="button"
                onClick={() => finishToSummary(timerType === 'countdown', activeElapsedMs)}
                className="inline-flex items-center gap-2 rounded-full border border-violet-500/40 bg-violet-500/15 px-6 py-2.5 text-sm font-semibold text-violet-200 hover:bg-violet-500/25"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Finish Sit
              </button>
            </div>
          </div>
        )}

        {/* POST-SESSION SUMMARY & SAVE */}
        {phase === 'summary' && summaryAnalysis && (
          <div className="space-y-6">
            {isRecoveredMode && (
              <div className="flex items-start gap-3 rounded-xl border border-sky-500/45 bg-sky-500/10 p-4 text-sm text-sky-100">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
                <div>
                  <div className="font-semibold">Recovered Unsaved Mind &amp; Breath Session</div>
                  <div className="mt-0.5 text-xs text-sky-200/80">
                    {recoveredWasInterrupted
                      ? 'This session was interrupted before completion. All recorded RR-interval telemetry was restored from the raw event log.'
                      : 'This completed session had not been saved to the database yet. Review and click Save Session.'}
                  </div>
                </div>
              </div>
            )}
            {isSimulated && (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
                <strong>HRV Simulator Session:</strong> Recommended action is to discard test runs.
                If saved, it is tagged <code>Simulated</code> and excluded from real 30-day baselines.
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-5">
              <div className="sm:col-span-2 rounded-2xl border border-emerald-500/35 bg-emerald-500/10 p-4">
                <div className="text-xs font-bold uppercase tracking-wider text-emerald-300">
                  Mean Coherence Score
                </div>
                <div className="mt-1.5 flex items-baseline gap-2">
                  <span className="font-mono text-4xl font-extrabold tabular-nums text-emerald-300">
                    {summaryAnalysis.coherenceScore.toFixed(1)}
                  </span>
                  <span className="text-xs text-emerald-200/80">
                    / 100 • {Math.round(summaryAnalysis.pctHigh)}% High
                  </span>
                </div>
              </div>

              <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4">
                <div className="text-xs uppercase tracking-wider text-zinc-400">RMSSD</div>
                <div className="mt-1.5 font-mono text-2xl font-bold text-teal-300">
                  {summaryAnalysis.rmssdMs.toFixed(1)}{' '}
                  <span className="text-xs font-normal text-zinc-400">ms</span>
                </div>
              </div>

              <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4">
                <div className="text-xs uppercase tracking-wider text-zinc-400">Avg HR / Drop</div>
                <div className="mt-1.5 font-mono text-2xl font-bold text-zinc-100">
                  {summaryAnalysis.avgHr.toFixed(0)}{' '}
                  <span className="text-xs font-normal text-zinc-400">bpm</span>
                </div>
                <div className="mt-0.5 font-mono text-xs text-zinc-400">
                  Drop: {summaryAnalysis.hrDropBpm >= 0 ? `-${summaryAnalysis.hrDropBpm}` : `+${Math.abs(summaryAnalysis.hrDropBpm)}`} bpm
                </div>
              </div>

              <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4">
                <div className="text-xs uppercase tracking-wider text-zinc-400">RSA Swing</div>
                <div className="mt-1.5 font-mono text-2xl font-bold text-zinc-100">
                  {summaryAnalysis.rsaSwingBpm.toFixed(1)}{' '}
                  <span className="text-xs font-normal text-zinc-400">bpm</span>
                </div>
                <div className="mt-0.5 font-mono text-xs text-zinc-400">
                  {formatDuration(finalDurationSec)}
                </div>
              </div>
            </div>

            {/* Coherence Zone Breakdown */}
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
              <div className="mb-2 flex items-center justify-between text-xs text-zinc-400">
                <span className="font-semibold uppercase tracking-wider">
                  Time in Coherence Zones ({challengeLevel})
                </span>
                <span className="font-mono">
                  Low {summaryAnalysis.pctLow}% · Med {summaryAnalysis.pctMedium}% · High{' '}
                  {summaryAnalysis.pctHigh}%
                </span>
              </div>
              <div className="flex h-3 w-full overflow-hidden rounded-full bg-zinc-950">
                <div style={{ width: `${summaryAnalysis.pctLow}%` }} className="bg-amber-500/80" />
                <div style={{ width: `${summaryAnalysis.pctMedium}%` }} className="bg-sky-400/85" />
                <div style={{ width: `${summaryAnalysis.pctHigh}%` }} className="bg-emerald-400" />
              </div>
            </div>

            <div className="grid gap-6 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <label
                  htmlFor="mind-session-notes"
                  className="block text-xs font-semibold uppercase tracking-wider text-zinc-400"
                >
                  Session Notes (Optional)
                </label>
                <textarea
                  id="mind-session-notes"
                  rows={4}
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
                  placeholder="e.g., Settled smoothly after minute 3, deep nasal exhales..."
                  className="mt-2 w-full resize-y rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-teal-500 focus:outline-none"
                />
              </div>

              <div className="lg:col-span-5 flex flex-col justify-end gap-2.5">
                {saveError && (
                  <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                    {saveError}
                  </p>
                )}

                {isSimulated ? (
                  <>
                    <button
                      type="button"
                      autoFocus
                      onClick={() => void handleDiscardSession()}
                      className="w-full rounded-xl bg-white px-5 py-3 text-sm font-bold text-zinc-950 hover:bg-emerald-300"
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
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 py-3.5 text-sm font-bold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
                    >
                      <Check className="h-4 w-4" />
                      {saving ? 'Saving Session...' : 'Save Session'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDiscardSession()}
                      className="w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200"
                    >
                      Discard Without Saving
                    </button>
                    {isRecoveredMode && (
                      <button
                        type="button"
                        onClick={onClose}
                        className="w-full rounded-xl border border-zinc-800/70 bg-transparent px-4 py-1.5 text-[11px] font-medium text-zinc-500 hover:text-zinc-300"
                      >
                        Close (Keep Raw Log for Later)
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
