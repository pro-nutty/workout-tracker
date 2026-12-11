import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Trash2, X } from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatDuration } from '../../shared/metrics.ts';
import type {
  CardioSessionSummary,
  StrengthSessionDetail,
  StrengthSessionSummary,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';

export type SelectedSessionTarget =
  | { kind: 'strength'; summary: StrengthSessionSummary }
  | { kind: 'cardio'; summary: CardioSessionSummary }
  | null;

interface SessionDetailDrawerProps {
  target: SelectedSessionTarget;
  onClose: () => void;
  onStrengthUpdated: (updated: StrengthSessionSummary) => void;
  onStrengthDeleted: (id: number) => void;
  onCardioUpdated: (updated: CardioSessionSummary) => void;
  onCardioDeleted: (id: number) => void;
}

export function formatSplitPace500m(distanceM: number, timeTenths: number): string {
  if (distanceM <= 0 || timeTenths <= 0) return '—';
  const secPer500 = (timeTenths / 10 / distanceM) * 500;
  const mins = Math.floor(secPer500 / 60);
  const secs = (secPer500 % 60).toFixed(1);
  return `${mins}:${ secs.padStart(4, '0') } /500m`;
}

export function SessionDetailDrawer({
  target,
  onClose,
  onStrengthUpdated,
  onStrengthDeleted,
  onCardioUpdated,
  onCardioDeleted,
}: SessionDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);

  const [strengthDetail, setStrengthDetail] = useState<StrengthSessionDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [notes, setNotes] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);
  const [savedNotesToast, setSavedNotesToast] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (target) {
      setNotes(target.summary.notes ?? '');
      setConfirmDelete(false);
      setSavedNotesToast(false);
      if (!dialog.open) {
        dialog.showModal();
      }
      if (target.kind === 'strength') {
        setLoadingDetail(true);
        setStrengthDetail(null);
        api
          .getStrengthSessionDetail(target.summary.id)
          .then((detail) => setStrengthDetail(detail))
          .catch(() => setStrengthDetail(null))
          .finally(() => setLoadingDetail(false));
      } else {
        setStrengthDetail(null);
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [target]);

  const movementAggregates = useMemo(() => {
    if (!strengthDetail) return [];
    const map = new Map<
      string,
      { exerciseName: string; sets: number; totalReps: number; totalTonnage: number }
    >();
    for (const r of strengthDetail.rounds) {
      if (r.isRest) continue;
      const cur = map.get(r.exerciseName) ?? {
        exerciseName: r.exerciseName,
        sets: 0,
        totalReps: 0,
        totalTonnage: 0,
      };
      if (r.completedReps > 0) cur.sets += 1;
      cur.totalReps += r.completedReps;
      cur.totalTonnage += r.tonnageLbs;
      map.set(r.exerciseName, cur);
    }
    return Array.from(map.values());
  }, [strengthDetail]);

  const handleBackdropClick = (e: React.MouseEvent<HTMLDialogElement>) => {
    if (sheetRef.current && !sheetRef.current.contains(e.target as Node)) {
      onClose();
    }
  };

  const handleSaveNotes = async () => {
    if (!target) return;
    setSavingNotes(true);
    setSavedNotesToast(false);
    try {
      if (target.kind === 'strength') {
        const updated = await api.updateStrengthNotes(target.summary.id, notes);
        onStrengthUpdated(updated);
      } else {
        const updated = await api.updateCardioNotes(target.summary.id, notes);
        onCardioUpdated(updated);
      }
      setSavedNotesToast(true);
      setTimeout(() => setSavedNotesToast(false), 1800);
    } finally {
      setSavingNotes(false);
    }
  };

  const handleDelete = async () => {
    if (!target) return;
    setDeleting(true);
    try {
      if (target.kind === 'strength') {
        await api.deleteStrengthSession(target.summary.id);
        onStrengthDeleted(target.summary.id);
      } else {
        await api.deleteCardioSession(target.summary.id);
        onCardioDeleted(target.summary.id);
      }
      onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="session-drawer-title"
      onClose={onClose}
      onClick={handleBackdropClick}
      className="fixed inset-0 m-0 h-dvh w-dvw max-h-none max-w-none bg-transparent p-0 text-zinc-100 open:flex open:justify-end"
    >
      {target && (
        <div
          ref={sheetRef}
          className="flex h-full w-[min(560px,94vw)] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
        >
          {/* Header */}
          <div className="flex items-start justify-between border-b border-zinc-800 bg-zinc-900/60 px-6 py-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded-md px-2 py-0.5 text-xs font-bold uppercase ${
                    target.kind === 'strength'
                      ? target.summary.templateId === 'A'
                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'
                        : 'bg-sky-500/15 text-sky-300 border border-sky-500/40'
                      : 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/40'
                  }`}
                >
                  {target.kind === 'strength'
                    ? `Workout ${target.summary.templateId}`
                    : target.summary.category === 'intervals'
                      ? 'Concept2 Intervals'
                      : 'Concept2 Steady State'}
                </span>
                {target.kind === 'strength' && target.summary.isPartial && (
                  <span className="rounded bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-300">
                    PARTIAL
                  </span>
                )}
                {target.kind === 'strength' && target.summary.isSimulated && (
                  <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs font-semibold text-zinc-300">
                    SIMULATED
                  </span>
                )}
              </div>
              <h1 id="session-drawer-title" className="mt-1.5 text-base font-semibold text-white">
                {target.kind === 'strength'
                  ? target.summary.templateNameSnapshot
                  : `${target.summary.workDistanceM.toLocaleString()}m Row (${target.summary.workoutType})`}
              </h1>
              <div className="mt-0.5 text-xs text-zinc-400">
                {new Date(
                  target.kind === 'strength'
                    ? target.summary.startedAt
                    : target.summary.performedAt,
                ).toLocaleString(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })}
              </div>
            </div>
            <button
              type="button"
              autoFocus
              onClick={onClose}
              aria-label="Close session details"
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 overflow-y-auto p-6 space-y-6">
            {target.kind === 'strength' ? (
              <>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="col-span-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                      Strength Efficiency
                    </div>
                    <div className="mt-1 font-mono text-3xl font-extrabold tabular-nums text-emerald-300">
                      {target.summary.yieldLbsPerBeat.toFixed(3)}{' '}
                      <span className="text-xs font-normal">lbs/beat</span>
                    </div>
                  </div>
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                    <div className="text-[11px] uppercase text-zinc-400">Tonnage</div>
                    <div className="mt-1 font-mono text-lg font-bold text-zinc-100">
                      {Math.round(target.summary.totalTonnageLbs).toLocaleString()} lb
                    </div>
                  </div>
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                    <div className="text-[11px] uppercase text-zinc-400">Avg HR / Beats</div>
                    <div className="mt-1 font-mono text-lg font-bold text-zinc-100">
                      {target.summary.avgHr.toFixed(1)}{' '}
                      <span className="text-xs font-normal text-zinc-400">bpm</span>
                    </div>
                    <div className="font-mono text-[11px] text-zinc-400">
                      {Math.round(target.summary.totalHeartbeats).toLocaleString()} beats •{' '}
                      {formatDuration(target.summary.wallDurationSeconds)}
                    </div>
                  </div>
                </div>

                {target.summary.bleDropoutSeconds > 0 && (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                    <span>
                      {target.summary.bleDropoutSeconds}s of BLE signal dropout was linearly
                      interpolated during this session.
                    </span>
                  </div>
                )}

                {/* Saved 1Hz HR Curve */}
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                  <div className="mb-2 flex items-center justify-between text-xs text-zinc-400">
                    <span className="font-semibold uppercase tracking-wider text-zinc-300">
                      1Hz Heart Rate Trace
                    </span>
                    {strengthDetail && (
                      <span className="font-mono">{strengthDetail.hrSamples.length} samples</span>
                    )}
                  </div>
                  {loadingDetail ? (
                    <div className="flex h-44 items-center justify-center text-xs text-zinc-500">
                      Loading 1Hz telemetry...
                    </div>
                  ) : strengthDetail && strengthDetail.hrSamples.length > 0 ? (
                    <div className="h-44 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={strengthDetail.hrSamples}>
                          <defs>
                            <linearGradient id="hrAreaGrad" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="5%" stopColor="#fb7185" stopOpacity={0.35} />
                              <stop offset="95%" stopColor="#fb7185" stopOpacity={0} />
                            </linearGradient>
                          </defs>
                          <CartesianGrid stroke="#27272a" strokeDasharray="3 3" vertical={false} />
                          <XAxis
                            dataKey="elapsedSecond"
                            tickFormatter={(s) => formatDuration(Number(s))}
                            stroke="#71717a"
                            fontSize={11}
                            minTickGap={35}
                          />
                          <YAxis
                            domain={['dataMin - 5', 'dataMax + 5']}
                            stroke="#71717a"
                            fontSize={11}
                            width={36}
                          />
                          <Tooltip
                            contentStyle={{
                              backgroundColor: '#09090b',
                              borderColor: '#27272a',
                              borderRadius: '0.75rem',
                              fontSize: '12px',
                            }}
                            labelFormatter={(sec) => `Elapsed ${formatDuration(Number(sec))}`}
                            formatter={(val: number) => [`${val} BPM`, 'Heart Rate']}
                          />
                          <Area
                            type="monotone"
                            dataKey="bpm"
                            stroke="#fb7185"
                            strokeWidth={2}
                            fill="url(#hrAreaGrad)"
                            isAnimationActive={false}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  ) : (
                    <div className="text-xs text-zinc-500">No HR samples recorded.</div>
                  )}
                </div>

                {/* Movement Summary */}
                {movementAggregates.length > 0 && (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 overflow-hidden">
                    <div className="border-b border-zinc-800 px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-zinc-300">
                      Movement Volume Summary
                    </div>
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-900/80 text-zinc-400">
                        <tr>
                          <th className="px-4 py-2">Movement</th>
                          <th className="px-4 py-2">Sets</th>
                          <th className="px-4 py-2">Total Reps</th>
                          <th className="px-4 py-2 text-right">Tonnage</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/70">
                        {movementAggregates.map((m) => (
                          <tr key={m.exerciseName}>
                            <td className="px-4 py-2 font-medium text-zinc-200">
                              {m.exerciseName}
                            </td>
                            <td className="px-4 py-2 font-mono text-zinc-300">{m.sets}</td>
                            <td className="px-4 py-2 font-mono text-zinc-300">{m.totalReps}</td>
                            <td className="px-4 py-2 text-right font-mono text-emerald-300">
                              {Math.round(m.totalTonnage).toLocaleString()} lbs
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            ) : (
              /* Cardio Session Detail */
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2 rounded-xl border border-cyan-500/30 bg-cyan-500/10 p-4">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                    Cardio Efficiency
                  </div>
                  <div className="mt-1 font-mono text-3xl font-extrabold tabular-nums text-cyan-300">
                    {target.summary.yieldMPerBeat?.toFixed(3) ?? '—'}{' '}
                    <span className="text-xs font-normal">m / beat</span>
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                  <div className="text-[11px] uppercase text-zinc-400">Work Distance</div>
                  <div className="mt-1 font-mono text-xl font-bold text-zinc-100">
                    {target.summary.workDistanceM.toLocaleString()} m
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-cyan-300">
                    {formatSplitPace500m(
                      target.summary.workDistanceM,
                      target.summary.workTimeTenths,
                    )}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                  <div className="text-[11px] uppercase text-zinc-400">Work Duration</div>
                  <div className="mt-1 font-mono text-xl font-bold text-zinc-100">
                    {formatDuration(Math.round(target.summary.workTimeTenths / 10))}
                  </div>
                  {target.summary.restTimeTenths > 0 && (
                    <div className="mt-0.5 font-mono text-xs text-zinc-400">
                      Rest: {formatDuration(Math.round(target.summary.restTimeTenths / 10))}
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                  <div className="text-[11px] uppercase text-zinc-400">Average HR</div>
                  <div className="mt-1 font-mono text-xl font-bold text-zinc-100">
                    {target.summary.avgHr ?? '—'} BPM
                  </div>
                  {target.summary.maxHr && (
                    <div className="mt-0.5 font-mono text-xs text-zinc-400">
                      Max {target.summary.maxHr} BPM
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                  <div className="text-[11px] uppercase text-zinc-400">Total Heartbeats</div>
                  <div className="mt-1 font-mono text-xl font-bold text-zinc-100">
                    {target.summary.totalHeartbeats
                      ? Math.round(target.summary.totalHeartbeats).toLocaleString()
                      : '—'}
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-500 uppercase">
                    Source: {target.summary.source}
                  </div>
                </div>
              </div>
            )}

            {/* Editable Notes */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="drawer-notes"
                  className="text-xs font-semibold uppercase tracking-wider text-zinc-400"
                >
                  Session Notes
                </label>
                <button
                  type="button"
                  disabled={savingNotes}
                  onClick={handleSaveNotes}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-semibold text-zinc-200 hover:border-zinc-600"
                >
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                  {savingNotes ? 'Saving...' : savedNotesToast ? 'Saved!' : 'Save Notes'}
                </button>
              </div>
              <textarea
                id="drawer-notes"
                rows={4}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Add notes about this session..."
                className="w-full resize-y rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Footer: Destructive Delete */}
          <div className="border-t border-zinc-800 bg-zinc-900/60 px-6 py-4">
            {!confirmDelete ? (
              <div className="flex items-center justify-between">
                <span className="text-xs text-zinc-500">
                  ID #{target.summary.id}
                </span>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/20"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete Session
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-rose-200">
                  Permanently delete this session?
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    autoFocus
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-700"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={handleDelete}
                    className="rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-bold text-zinc-950 hover:bg-rose-400 disabled:opacity-50"
                  >
                    {deleting ? 'Deleting...' : 'Confirm Delete'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
