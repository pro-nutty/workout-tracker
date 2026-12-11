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
  RotateCcw,
  SkipForward,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { Line, LineChart, ResponsiveContainer, YAxis } from 'recharts';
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

interface LiveEmomModalProps {
  open: boolean;
  templates: WorkoutTemplate[];
  initialTemplateId?: TemplateId;
  onClose: () => void;
  onSessionSaved: (session: StrengthSessionDetail) => void;
}

type RunnerPhase = 'setup' | 'active' | 'summary';

export function LiveEmomModal({
  open,
  templates,
  initialTemplateId = 'A',
  onClose,
  onSessionSaved,
}: LiveEmomModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const hrControllerRef = useRef<HeartRateController | null>(null);
  const wakeLockRef = useRef<ScreenWakeLockManager | null>(null);

  const [phase, setPhase] = useState<RunnerPhase>('setup');
  const [selectedTemplateId, setSelectedTemplateId] = useState<TemplateId>(initialTemplateId);
  const [hrStatus, setHrStatus] = useState<HrConnectionStatus>('disconnected');
  const [deviceName, setDeviceName] = useState<string | null>(null);
  const [bleError, setBleError] = useState<string | null>(null);
  const [liveBpm, setLiveBpm] = useState<number | null>(null);
  const [sparkline, setSparkline] = useState<Array<{ idx: number; bpm: number }>>([]);
  const [audioMuted, setAudioMuted] = useState(false);

  // Active session runtime state
  const [rounds, setRounds] = useState<StrengthSessionRound[]>([]);
  const [isPaused, setIsPaused] = useState(false);
  const [confirmEndEarly, setConfirmEndEarly] = useState(false);
  const [wallSeconds, setWallSeconds] = useState(0);
  const [emomElapsedMs, setEmomElapsedMs] = useState(0);
  const [adjustingPrevRound, setAdjustingPrevRound] = useState(false);

  // Summary state
  const [startedAtIso, setStartedAtIso] = useState('');
  const [endedAtIso, setEndedAtIso] = useState('');
  const [finalWallSeconds, setFinalWallSeconds] = useState(1);
  const [completedRoundCount, setCompletedRoundCount] = useState(0);
  const [isPartialSession, setIsPartialSession] = useState(false);
  const [rawReadingsSnapshot, setRawReadingsSnapshot] = useState<RawHrReading[]>([]);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // High-precision mutable refs for drift-free wall-clock & EMOM timers
  const phaseRef = useRef<RunnerPhase>('setup');
  const isPausedRef = useRef(false);
  const wallStartPerfRef = useRef(0);
  const emomAccumBeforePauseMsRef = useRef(0);
  const emomResumePerfRef = useRef(0);
  const rawReadingsRef = useRef<RawHrReading[]>([]);
  const liveBpmRef = useRef<number | null>(null);
  const lastAudioCueKeyRef = useRef<string>('');
  const lastAnnouncedRoundRef = useRef<number>(0);

  phaseRef.current = phase;
  isPausedRef.current = isPaused;
  liveBpmRef.current = liveBpm;

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) ?? templates[0],
    [templates, selectedTemplateId],
  );

  // Open / close native <dialog>
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setSelectedTemplateId(initialTemplateId);
      setPhase('setup');
      setBleError(null);
      setSaveError(null);
      setNotes('');
      setConfirmEndEarly(false);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, initialTemplateId]);

  // Initialize BLE/Simulator controller while modal is open
  useEffect(() => {
    if (!open) return;

    const wakeLock = new ScreenWakeLockManager();
    wakeLockRef.current = wakeLock;

    let sparkCounter = 0;
    const controller = new HeartRateController({
      onStatusChange: (status, name, err) => {
        setHrStatus(status);
        setDeviceName(name);
        if (err) setBleError(err);
      },
      onSample: (sample) => {
        setLiveBpm(sample.bpm);
        sparkCounter += 1;
        setSparkline((prev) => {
          const next = [...prev, { idx: sparkCounter, bpm: sample.bpm }];
          return next.length > 60 ? next.slice(next.length - 60) : next;
        });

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
      setSparkline([]);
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
    setRounds((prev) =>
      prev.map((r) => {
        if (partial && r.roundNumber > reachedRounds) {
          return { ...r, completedReps: 0, tonnageLbs: 0 };
        }
        return r;
      }),
    );

    // Ensure at least 1 HR reading exists
    const readings =
      rawReadingsRef.current.length > 0
        ? [...rawReadingsRef.current]
        : [{ elapsedSecond: 0, bpm: liveBpmRef.current ?? 110 }];

    setEndedAtIso(nowIso);
    setFinalWallSeconds(wallSec);
    setCompletedRoundCount(reachedRounds);
    setIsPartialSession(partial);
    setRawReadingsSnapshot(readings);
    setIsPaused(false);
    setConfirmEndEarly(false);
    setPhase('summary');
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
    wallStartPerfRef.current = nowPerf;
    emomAccumBeforePauseMsRef.current = 0;
    emomResumePerfRef.current = nowPerf;
    lastAudioCueKeyRef.current = '';
    lastAnnouncedRoundRef.current = 0;

    rawReadingsRef.current = [{ elapsedSecond: 0, bpm: liveBpm }];
    setRounds(buildInitialRounds(selectedTemplate));
    setStartedAtIso(new Date().toISOString());
    setWallSeconds(0);
    setEmomElapsedMs(0);
    setIsPaused(false);
    setAdjustingPrevRound(false);
    setConfirmEndEarly(false);

    hrControllerRef.current?.setWorkoutActive(true);
    void wakeLockRef.current?.acquire();
    setPhase('active');
  };

  const handleTogglePause = () => {
    const nowPerf = performance.now();
    if (!isPaused) {
      emomAccumBeforePauseMsRef.current += nowPerf - emomResumePerfRef.current;
      setIsPaused(true);
    } else {
      emomResumePerfRef.current = nowPerf;
      setIsPaused(false);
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
    setRounds((prev) =>
      prev.map((r, idx) => {
        if (idx !== roundIdx || r.isRest) return r;
        const completedReps = Math.max(0, r.completedReps + delta);
        return {
          ...r,
          completedReps,
          tonnageLbs: roundTo(completedReps * r.weightLbs, 2),
        };
      }),
    );
  };

  const toggleSkipRound = (roundIdx: number) => {
    setRounds((prev) =>
      prev.map((r, idx) => {
        if (idx !== roundIdx || r.isRest) return r;
        const completedReps = r.completedReps === 0 ? r.plannedReps : 0;
        return {
          ...r,
          completedReps,
          tonnageLbs: roundTo(completedReps * r.weightLbs, 2),
        };
      }),
    );
  };

  const adjustRoundLoadCarryForward = (roundIdx: number, deltaLbs: number) => {
    setRounds((prev) => {
      const target = prev[roundIdx];
      if (!target || target.isRest) return prev;
      const nextWeight = Math.max(0, roundTo(target.weightLbs + deltaLbs, 1));
      return prev.map((r, idx) => {
        if (idx < roundIdx || r.isRest || r.exerciseName !== target.exerciseName) return r;
        return {
          ...r,
          weightLbs: nextWeight,
          tonnageLbs: roundTo(r.completedReps * nextWeight, 2),
        };
      });
    });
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

  const isSimulated = hrStatus === 'simulated';

  const handleSaveSession = async () => {
    if (!selectedTemplate || !summaryStats) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await api.createStrengthSession({
        templateId: selectedTemplate.id,
        templateNameSnapshot: selectedTemplate.name,
        startedAt: startedAtIso,
        endedAt: endedAtIso,
        wallDurationSeconds: finalWallSeconds,
        plannedRounds: selectedTemplate.totalRounds,
        completedRounds: completedRoundCount,
        isPartial: isPartialSession,
        isSimulated,
        notes: notes.trim(),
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
      onSessionSaved(saved);
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save strength session');
    } finally {
      setSaving(false);
    }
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
      className="m-auto w-[min(1120px,96vw)] max-h-[94vh] rounded-2xl border border-zinc-800 bg-zinc-950 text-zinc-100 shadow-2xl open:flex open:flex-col overflow-hidden"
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
      <div className="flex-1 overflow-y-auto p-6">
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

        {/* ACTIVE HIGH-VISIBILITY DESKTOP HUD */}
        {phase === 'active' && selectedTemplate && activeRound && (
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Left 7 cols: Giant EMOM Ring + Movement Cue + Quick Round Adjustments */}
            <div className="lg:col-span-7 flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6">
              <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-center">
                {/* Countdown Ring */}
                <div className="relative flex h-64 w-64 shrink-0 items-center justify-center">
                  <svg className="h-full w-full -rotate-90" viewBox="0 0 260 260">
                    <circle
                      cx="130"
                      cy="130"
                      r={ringRadius}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="12"
                      className="text-zinc-800"
                    />
                    <circle
                      cx="130"
                      cy="130"
                      r={ringRadius}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="12"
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
                    <span className="text-xs font-bold uppercase tracking-widest text-zinc-400">
                      Round {currentRoundIndex + 1} / {selectedTemplate.totalRounds}
                    </span>
                    <span className="mt-1 font-mono text-6xl font-extrabold tabular-nums tracking-tight text-white">
                      {formatDuration(secondsRemainingInRound)}
                    </span>
                    <span className="mt-1 font-mono text-xs text-zinc-400">
                      Wall {formatDuration(wallSeconds)}
                    </span>
                  </div>
                </div>

                {/* Active Movement Banner */}
                <div className="flex-1 space-y-4 text-center sm:text-left">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-widest text-emerald-400">
                      Active Movement
                    </div>
                    <div className="mt-1 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
                      {activeRound.exerciseName}
                    </div>
                  </div>

                  {!activeRound.isRest ? (
                    <div className="flex flex-wrap justify-center gap-3 sm:justify-start">
                      <div className="rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-2.5">
                        <div className="text-[11px] uppercase tracking-wider text-zinc-400">
                          Reps
                        </div>
                        <div className="font-mono text-2xl font-bold tabular-nums text-emerald-300">
                          {activeRound.completedReps}
                        </div>
                      </div>
                      <div className="rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-2.5">
                        <div className="text-[11px] uppercase tracking-wider text-zinc-400">
                          Total Load
                        </div>
                        <div className="font-mono text-2xl font-bold tabular-nums text-zinc-100">
                          {activeRound.weightLbs} <span className="text-sm font-normal text-zinc-400">lbs</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-300">
                      Active Recovery Minute — Breathe &amp; reset
                    </div>
                  )}

                  {nextRound && (
                    <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-3.5 py-2 text-xs text-zinc-400">
                      <span className="font-semibold uppercase tracking-wider text-zinc-300">
                        Up Next (R{nextRound.roundNumber}):
                      </span>{' '}
                      {nextRound.isRest
                        ? 'Rest Minute'
                        : `${nextRound.exerciseName} — ${nextRound.completedReps} reps @ ${nextRound.weightLbs} lbs`}
                    </div>
                  )}
                </div>
              </div>

              {/* Zero-Touch Quick Adjustment Bar */}
              {editableRound && (
                <div className="mt-6 rounded-xl border border-zinc-800 bg-zinc-950/80 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-800/80">
                    <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Quick Adjust — Round {editableRound.roundNumber} ({editableRound.exerciseName})
                    </span>
                    {currentRoundIndex > 0 && (
                      <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
                        <button
                          type="button"
                          onClick={() => setAdjustingPrevRound(false)}
                          className={`rounded-md px-2.5 py-1 font-medium ${
                            !adjustingPrevRound
                              ? 'bg-zinc-800 text-white'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          Current (R{currentRoundIndex + 1})
                        </button>
                        <button
                          type="button"
                          onClick={() => setAdjustingPrevRound(true)}
                          className={`rounded-md px-2.5 py-1 font-medium ${
                            adjustingPrevRound
                              ? 'bg-zinc-800 text-white'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          Prev (R{currentRoundIndex})
                        </button>
                      </div>
                    )}
                  </div>

                  {!editableRound.isRest ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => toggleSkipRound(targetAdjustIndex)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-semibold transition ${
                          editableRound.completedReps === 0
                            ? 'border-amber-500/60 bg-amber-500/15 text-amber-200'
                            : 'border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-zinc-600'
                        }`}
                      >
                        {editableRound.completedReps === 0 ? (
                          <>
                            <RotateCcw className="h-3.5 w-3.5" /> Restore ({editableRound.plannedReps} reps)
                          </>
                        ) : (
                          <>
                            <SkipForward className="h-3.5 w-3.5" /> Skip Round (0 reps)
                          </>
                        )}
                      </button>

                      <div className="flex items-center gap-2">
                        <span className="text-xs text-zinc-400">Reps:</span>
                        <button
                          type="button"
                          onClick={() => adjustRoundReps(targetAdjustIndex, -1)}
                          className="h-9 w-9 rounded-lg border border-zinc-700 bg-zinc-900 font-mono text-base font-bold text-zinc-100 hover:bg-zinc-800"
                        >
                          -1
                        </button>
                        <span className="w-8 text-center font-mono text-sm font-bold tabular-nums">
                          {editableRound.completedReps}
                        </span>
                        <button
                          type="button"
                          onClick={() => adjustRoundReps(targetAdjustIndex, 1)}
                          className="h-9 w-9 rounded-lg border border-zinc-700 bg-zinc-900 font-mono text-base font-bold text-zinc-100 hover:bg-zinc-800"
                        >
                          +1
                        </button>
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="text-xs text-zinc-400">Load:</span>
                        <button
                          type="button"
                          onClick={() => adjustRoundLoadCarryForward(targetAdjustIndex, -5)}
                          className="h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 font-mono text-xs font-bold text-zinc-100 hover:bg-zinc-800"
                        >
                          -5
                        </button>
                        <span className="min-w-[4.5rem] text-center font-mono text-sm font-bold tabular-nums">
                          {editableRound.weightLbs} lb
                        </span>
                        <button
                          type="button"
                          onClick={() => adjustRoundLoadCarryForward(targetAdjustIndex, 5)}
                          className="h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 font-mono text-xs font-bold text-zinc-100 hover:bg-zinc-800"
                        >
                          +5
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="mt-3 text-xs text-zinc-500">Rest round — 0 lbs scheduled.</p>
                  )}
                </div>
              )}

              {/* Session Execution Controls */}
              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={handleTogglePause}
                  className={`inline-flex items-center gap-2 rounded-xl border px-5 py-3 text-sm font-semibold transition ${
                    isPaused
                      ? 'border-emerald-500/70 bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
                      : 'border-zinc-700 bg-zinc-900 text-zinc-100 hover:border-zinc-600'
                  }`}
                >
                  {isPaused ? (
                    <>
                      <Play className="h-4 w-4 fill-current" /> Resume EMOM Clock
                    </>
                  ) : (
                    <>
                      <Pause className="h-4 w-4" /> Pause EMOM Clock
                    </>
                  )}
                </button>

                {!confirmEndEarly ? (
                  <button
                    type="button"
                    onClick={() => setConfirmEndEarly(true)}
                    className="inline-flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm font-semibold text-rose-300 hover:bg-rose-500/20"
                  >
                    <Square className="h-4 w-4 fill-current" /> End Early
                  </button>
                ) : (
                  <div className="flex items-center gap-2 rounded-xl border border-rose-500/50 bg-rose-950/50 px-3 py-2">
                    <span className="text-xs font-medium text-rose-200">
                      End now &amp; badge Partial?
                    </span>
                    <button
                      type="button"
                      onClick={() => setConfirmEndEarly(false)}
                      className="rounded-lg bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                    >
                      Keep Going
                    </button>
                    <button
                      type="button"
                      onClick={() => finishToSummary(true, emomElapsedMs)}
                      className="rounded-lg bg-rose-500 px-2.5 py-1 text-xs font-bold text-zinc-950 hover:bg-rose-400"
                    >
                      End Session
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Right 5 cols: Live Heart Rate Telemetry & 60s Sparkline */}
            <div className="lg:col-span-5 flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6">
              <div>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-widest text-zinc-400">
                    Cardiac Cost Telemetry
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      hrStatus === 'reconnecting'
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    }`}
                  >
                    <Activity className="h-3.5 w-3.5" />
                    {hrStatus === 'reconnecting'
                      ? 'BLE Reconnecting (Interpolating)'
                      : hrStatus === 'simulated'
                        ? 'Simulated 1Hz'
                        : 'Polar BLE Live'}
                  </span>
                </div>

                <div className="mt-5 flex items-baseline justify-between rounded-xl border border-zinc-800 bg-zinc-950 p-5">
                  <div>
                    <div className="text-xs uppercase tracking-wider text-zinc-400">Live HR</div>
                    <div className="mt-1 flex items-baseline gap-2">
                      <span className="font-mono text-6xl font-extrabold tabular-nums text-rose-400">
                        {liveBpm ?? '—'}
                      </span>
                      <span className="text-sm font-semibold text-zinc-400">BPM</span>
                    </div>
                  </div>
                  <Heart className="h-10 w-10 animate-pulse text-rose-500 fill-rose-500/25" />
                </div>

                <div className="mt-4 grid grid-cols-3 gap-3">
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
                    <div className="text-[11px] uppercase tracking-wider text-zinc-400">Avg HR</div>
                    <div className="mt-1 font-mono text-xl font-bold tabular-nums text-zinc-100">
                      {liveTelemetry.avgHr.toFixed(1)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
                    <div className="text-[11px] uppercase tracking-wider text-zinc-400">Beats</div>
                    <div className="mt-1 font-mono text-xl font-bold tabular-nums text-zinc-100">
                      {Math.round(liveTelemetry.cumulativeBeats).toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
                    <div className="text-[11px] uppercase tracking-wider text-zinc-400">
                      lbs / beat
                    </div>
                    <div className="mt-1 font-mono text-xl font-bold tabular-nums text-emerald-400">
                      {liveTelemetry.runningYield.toFixed(2)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Rolling 60s HR Sparkline */}
              <div className="mt-5 rounded-xl border border-zinc-800 bg-zinc-950/90 p-4">
                <div className="mb-2 flex items-center justify-between text-xs text-zinc-400">
                  <span>Rolling 60s Heart Rate</span>
                  <span className="font-mono">1 Hz</span>
                </div>
                <div className="h-36 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={sparkline}>
                      <YAxis domain={['dataMin - 6', 'dataMax + 6']} hide />
                      <Line
                        type="monotone"
                        dataKey="bpm"
                        stroke="#fb7185"
                        strokeWidth={2.5}
                        dot={false}
                        isAnimationActive={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* POST-SESSION SUMMARY & SAVE */}
        {phase === 'summary' && summaryStats && selectedTemplate && (
          <div className="space-y-6">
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
                      PARTIAL ({completedRoundCount}/{selectedTemplate.totalRounds})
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
                                  setRounds((prev) =>
                                    prev.map((item, i) =>
                                      i === idx
                                        ? {
                                            ...item,
                                            completedReps: val,
                                            tonnageLbs: roundTo(val * item.weightLbs, 2),
                                          }
                                        : item,
                                    ),
                                  );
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
                                  setRounds((prev) =>
                                    prev.map((item, i) =>
                                      i === idx
                                        ? {
                                            ...item,
                                            weightLbs: val,
                                            tonnageLbs: roundTo(item.completedReps * val, 2),
                                          }
                                        : item,
                                    ),
                                  );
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
                    onChange={(e) => setNotes(e.target.value)}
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
                        onClick={onClose}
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
                        onClick={onClose}
                        className="inline-flex w-full items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200"
                      >
                        Discard Without Saving
                      </button>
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
