import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Plus, Trash2, X } from 'lucide-react';
import {
  calculateTemplateTargetTonnage,
  countSlotRounds,
  formatDuration,
  roundTo,
} from '../../shared/metrics.ts';
import type {
  SettingsPublic,
  TemplateId,
  WorkoutTemplate,
  WorkoutTemplateSlot,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';

interface ConfigureWorkoutsModalProps {
  open: boolean;
  templates: WorkoutTemplate[];
  settings: SettingsPublic;
  onClose: () => void;
  onUpdated: (data: { templates?: WorkoutTemplate[]; settings?: SettingsPublic }) => void;
}

export function ConfigureWorkoutsModal({
  open,
  templates,
  settings,
  onClose,
  onUpdated,
}: ConfigureWorkoutsModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const [activeTab, setActiveTab] = useState<TemplateId>('A');
  const [bodyweight, setBodyweight] = useState<number>(settings.userBodyweightLbs);
  const [drafts, setDrafts] = useState<Record<TemplateId, WorkoutTemplate>>(() => ({
    A: templates.find((t) => t.id === 'A')!,
    B: templates.find((t) => t.id === 'B')!,
  }));
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      const tplA = templates.find((t) => t.id === 'A');
      const tplB = templates.find((t) => t.id === 'B');
      if (tplA && tplB) {
        setDrafts({ A: structuredClone(tplA), B: structuredClone(tplB) });
      }
      setBodyweight(settings.userBodyweightLbs);
      setError(null);
      setSavedToast(false);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, templates, settings.userBodyweightLbs]);

  const current = drafts[activeTab];
  const halfBw = useMemo(() => roundTo(bodyweight * 0.5, 1), [bodyweight]);

  const liveTargetTonnage = useMemo(() => {
    if (!current) return 0;
    return calculateTemplateTargetTonnage(current.slots, current.totalRounds);
  }, [current]);

  const updateCurrent = (updater: (tpl: WorkoutTemplate) => WorkoutTemplate) => {
    setSavedToast(false);
    setDrafts((prev) => ({
      ...prev,
      [activeTab]: updater(prev[activeTab]),
    }));
  };

  const updateSlot = (idx: number, patch: Partial<WorkoutTemplateSlot>) => {
    updateCurrent((tpl) => ({
      ...tpl,
      slots: tpl.slots.map((s, i) => (i === idx ? { ...s, ...patch } : s)),
    }));
  };

  const addSlot = (isRest: boolean) => {
    updateCurrent((tpl) => ({
      ...tpl,
      slots: [
        ...tpl.slots,
        {
          slotIndex: tpl.slots.length,
          exerciseName: isRest ? 'Rest' : 'New Movement',
          targetReps: isRest ? 0 : 10,
          repRangeLabel: null,
          weightLbs: isRest ? 0 : 53,
          isRest,
        },
      ],
    }));
  };

  const removeSlot = (idx: number) => {
    updateCurrent((tpl) => {
      if (tpl.slots.length <= 1) return tpl;
      return {
        ...tpl,
        slots: tpl.slots
          .filter((_, i) => i !== idx)
          .map((s, i) => ({ ...s, slotIndex: i })),
      };
    });
  };

  const moveSlot = (idx: number, dir: -1 | 1) => {
    updateCurrent((tpl) => {
      const nextIdx = idx + dir;
      if (nextIdx < 0 || nextIdx >= tpl.slots.length) return tpl;
      const copy = [...tpl.slots];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return {
        ...tpl,
        slots: copy.map((s, i) => ({ ...s, slotIndex: i })),
      };
    });
  };

  const handleSaveAll = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedToast(false);
    try {
      const [updatedSettings, savedA, savedB] = await Promise.all([
        api.updateSettings({ userBodyweightLbs: bodyweight }),
        api.updateTemplate('A', {
          name: drafts.A.name,
          intervalSeconds: drafts.A.intervalSeconds,
          totalRounds: drafts.A.totalRounds,
          slots: drafts.A.slots.map((s) => ({
            exerciseName: s.isRest ? s.exerciseName || 'Rest' : s.exerciseName,
            targetReps: s.isRest ? 0 : s.targetReps,
            repRangeLabel: s.repRangeLabel || null,
            weightLbs: s.isRest ? 0 : s.weightLbs,
            isRest: s.isRest,
          })),
        }),
        api.updateTemplate('B', {
          name: drafts.B.name,
          intervalSeconds: drafts.B.intervalSeconds,
          totalRounds: drafts.B.totalRounds,
          slots: drafts.B.slots.map((s) => ({
            exerciseName: s.isRest ? s.exerciseName || 'Rest' : s.exerciseName,
            targetReps: s.isRest ? 0 : s.targetReps,
            repRangeLabel: s.repRangeLabel || null,
            weightLbs: s.isRest ? 0 : s.weightLbs,
            isRest: s.isRest,
          })),
        }),
      ]);

      onUpdated({
        settings: updatedSettings,
        templates: [savedA, savedB],
      });
      setSavedToast(true);
      setTimeout(() => onClose(), 350);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save templates');
    } finally {
      setSaving(false);
    }
  };

  if (!current) return null;

  return (
    <dialog
      ref={dialogRef}
      closedby="any"
      aria-labelledby="configure-workouts-title"
      onClose={onClose}
      className="m-auto w-[min(920px,95vw)] max-h-[92vh] rounded-2xl border border-zinc-800 bg-zinc-950 text-zinc-100 shadow-2xl open:flex open:flex-col overflow-hidden"
    >
      <form onSubmit={handleSaveAll} className="flex flex-1 flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/60 px-6 py-4">
          <div>
            <h1 id="configure-workouts-title" className="text-lg font-semibold text-zinc-100">
              Configure Fixed Strength Templates
            </h1>
            <p className="text-xs text-zinc-400">
              Locked to Workout A &amp; Workout B so historical <code>lbs / beat</code> trends stay
              apples-to-apples. Edits apply to future sessions only.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close workout configuration"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Bodyweight helper bar */}
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                User Bodyweight Reference
              </div>
              <div className="text-xs text-zinc-400">
                Used by the quick <strong>50% BW ({halfBw} lbs)</strong> effective-load helper for
                bodyweight movements like Pushups.
              </div>
            </div>
            <div className="flex items-center gap-2">
              <label htmlFor="user-bw-input" className="text-xs text-zinc-400">
                Bodyweight:
              </label>
              <input
                id="user-bw-input"
                type="number"
                min={50}
                max={600}
                step="0.5"
                value={bodyweight}
                onChange={(e) => setBodyweight(Math.max(50, parseFloat(e.target.value || '180')))}
                className="w-24 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-sm text-zinc-100"
              />
              <span className="text-xs text-zinc-400">lbs</span>
            </div>
          </div>

          {/* Template Tabs */}
          <div className="flex items-center gap-2 border-b border-zinc-800 pb-3">
            {(['A', 'B'] as TemplateId[]).map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`rounded-xl px-4 py-2 text-sm font-semibold transition ${
                  activeTab === id
                    ? id === 'A'
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/50'
                      : 'bg-sky-500/15 text-sky-300 border border-sky-500/50'
                    : 'border border-zinc-800 bg-zinc-900/50 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Workout {id}
              </button>
            ))}
          </div>

          {/* Template Metadata */}
          <div className="grid gap-4 sm:grid-cols-4">
            <div className="sm:col-span-2">
              <label
                htmlFor="tpl-name"
                className="block text-xs font-semibold uppercase tracking-wider text-zinc-400"
              >
                Template Name
              </label>
              <input
                id="tpl-name"
                type="text"
                required
                value={current.name}
                onChange={(e) => updateCurrent((tpl) => ({ ...tpl, name: e.target.value }))}
                className="mt-1.5 w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2 text-sm text-zinc-100 focus:border-emerald-500 focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="tpl-interval"
                className="block text-xs font-semibold uppercase tracking-wider text-zinc-400"
              >
                EMOM Interval (sec)
              </label>
              <input
                id="tpl-interval"
                type="number"
                min={10}
                max={600}
                required
                value={current.intervalSeconds}
                onChange={(e) =>
                  updateCurrent((tpl) => ({
                    ...tpl,
                    intervalSeconds: Math.max(10, parseInt(e.target.value || '60', 10)),
                  }))
                }
                className="mt-1.5 w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2 font-mono text-sm text-zinc-100"
              />
            </div>
            <div>
              <label
                htmlFor="tpl-rounds"
                className="block text-xs font-semibold uppercase tracking-wider text-zinc-400"
              >
                Total Rounds
              </label>
              <input
                id="tpl-rounds"
                type="number"
                min={1}
                max={120}
                required
                value={current.totalRounds}
                onChange={(e) =>
                  updateCurrent((tpl) => ({
                    ...tpl,
                    totalRounds: Math.max(1, parseInt(e.target.value || '20', 10)),
                  }))
                }
                className="mt-1.5 w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2 font-mono text-sm text-zinc-100"
              />
            </div>
          </div>

          {/* Alternating Rotation Slots */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                  Alternating Rotation Cycle ({current.slots.length} slots repeating across{' '}
                  {current.totalRounds} rounds)
                </h2>
                <p className="text-xs text-zinc-400">
                  One slot executes per EMOM interval in order (Minute 1 → Slot 1, Minute 2 → Slot
                  2, etc.).
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => addSlot(false)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:border-zinc-600"
                >
                  <Plus className="h-3.5 w-3.5" /> Add Movement Slot
                </button>
                <button
                  type="button"
                  onClick={() => addSlot(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs font-medium text-zinc-400 hover:text-zinc-200"
                >
                  <Plus className="h-3.5 w-3.5" /> Add Rest Minute
                </button>
              </div>
            </div>

            <div className="space-y-2.5">
              {current.slots.map((slot, idx) => {
                const setsAssigned = countSlotRounds(idx, current.slots.length, current.totalRounds);
                return (
                  <div
                    key={idx}
                    className="grid items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 sm:grid-cols-12"
                  >
                    <div className="sm:col-span-1 flex items-center gap-1">
                      <span className="font-mono text-xs font-bold text-zinc-400">#{idx + 1}</span>
                      <div className="flex flex-col">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveSlot(idx, -1)}
                          aria-label="Move slot up"
                          className="p-0.5 text-zinc-500 hover:text-zinc-200 disabled:opacity-30"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === current.slots.length - 1}
                          onClick={() => moveSlot(idx, 1)}
                          aria-label="Move slot down"
                          className="p-0.5 text-zinc-500 hover:text-zinc-200 disabled:opacity-30"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {slot.isRest ? (
                      <div className="sm:col-span-10 flex items-center justify-between text-sm text-zinc-400">
                        <span>Rest / Active Recovery Minute (0 lbs)</span>
                        <span className="font-mono text-xs text-zinc-500">{setsAssigned} rounds</span>
                      </div>
                    ) : (
                      <>
                        <div className="sm:col-span-4">
                          <label className="block text-[11px] text-zinc-400">Movement Name</label>
                          <input
                            type="text"
                            required
                            value={slot.exerciseName}
                            onChange={(e) => updateSlot(idx, { exerciseName: e.target.value })}
                            className="mt-0.5 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-sm text-zinc-100"
                          />
                        </div>

                        <div className="sm:col-span-2">
                          <label className="block text-[11px] text-zinc-400">Target Reps</label>
                          <input
                            type="number"
                            min={0}
                            max={500}
                            value={slot.targetReps}
                            onChange={(e) =>
                              updateSlot(idx, {
                                targetReps: Math.max(0, parseInt(e.target.value || '0', 10)),
                              })
                            }
                            className="mt-0.5 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-sm text-zinc-100"
                          />
                        </div>

                        <div className="sm:col-span-3">
                          <div className="flex items-center justify-between">
                            <label className="text-[11px] text-zinc-400">Total Load (lbs)</label>
                            <button
                              type="button"
                              onClick={() => updateSlot(idx, { weightLbs: halfBw })}
                              className="text-[10px] font-semibold text-emerald-400 hover:text-emerald-300"
                              title="Set load to 50% of User Bodyweight"
                            >
                              Use 50% BW ({halfBw})
                            </button>
                          </div>
                          <input
                            type="number"
                            min={0}
                            step="0.5"
                            value={slot.weightLbs}
                            onChange={(e) =>
                              updateSlot(idx, {
                                weightLbs: Math.max(0, parseFloat(e.target.value || '0')),
                              })
                            }
                            className="mt-0.5 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-sm text-zinc-100"
                          />
                        </div>

                        <div className="sm:col-span-1 text-right">
                          <div className="text-[11px] text-zinc-500">Sets</div>
                          <div className="font-mono text-xs font-semibold text-zinc-300">
                            {setsAssigned}×
                          </div>
                        </div>
                      </>
                    )}

                    <div className="sm:col-span-1 flex justify-end">
                      <button
                        type="button"
                        disabled={current.slots.length <= 1}
                        onClick={() => removeSlot(idx)}
                        aria-label="Remove slot"
                        className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 disabled:opacity-30"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {error && (
            <p className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
              {error}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-zinc-800 bg-zinc-900/60 px-6 py-4">
          <div className="flex items-center gap-5 text-xs text-zinc-400">
            <div>
              Target Tonnage (Workout {activeTab}):{' '}
              <span className="font-mono text-sm font-bold text-emerald-400">
                {Math.round(liveTargetTonnage).toLocaleString()} lbs
              </span>
            </div>
            <div>
              Duration:{' '}
              <span className="font-mono text-sm font-semibold text-zinc-200">
                {formatDuration(current.totalRounds * current.intervalSeconds)}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-300 hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-bold uppercase tracking-wide text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              <Check className="h-4 w-4" />
              {saving ? 'Saving...' : savedToast ? 'Saved!' : 'Save Both Templates'}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
