import React, { useMemo, useRef, useState } from 'react';
import { Dumbbell, Waves, Wind } from 'lucide-react';
import {
  buildFourWeekActivityGrid,
  type ActivityDayCell,
  type ActivityRowKind,
} from '../../shared/activityRibbon.ts';
import { formatShortMindDesc } from '../../shared/hrv.ts';
import {
  formatShortCardioDesc,
  formatShortStrengthDesc,
} from '../../shared/metrics.ts';
import type {
  CardioSessionSummary,
  MindSessionSummary,
  StrengthSessionSummary,
} from '../../shared/types.ts';
import type { SelectedSessionTarget } from './SessionDetailDrawer.tsx';

interface ActivityRibbonProps {
  strengthSessions: StrengthSessionSummary[];
  cardioSessions: CardioSessionSummary[];
  mindSessions: MindSessionSummary[];
  showSimulated: boolean;
  onSelectSession: (target: NonNullable<SelectedSessionTarget>) => void;
}

interface HoveredCellState {
  row: ActivityRowKind;
  day: ActivityDayCell;
  anchorX: number; // px relative to ribbon container
  anchorTop: number; // px relative to ribbon container
}

function formatTotalTime(minutes: number): string {
  if (minutes <= 0) return '0m';
  if (minutes < 60) return `${minutes}m`;
  const hrs = minutes / 60;
  return `${hrs.toFixed(1)}h`;
}

function formatWeeklyRate(count: number): string {
  const rate = count / 4;
  return Number.isInteger(rate) ? `${rate}/wk` : `${rate.toFixed(1)}/wk`;
}

export function ActivityRibbon({
  strengthSessions,
  cardioSessions,
  mindSessions,
  showSimulated,
  onSelectSession,
}: ActivityRibbonProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const [hovered, setHovered] = useState<HoveredCellState | null>(null);

  const grid = useMemo(
    () =>
      buildFourWeekActivityGrid({
        strengthSessions,
        cardioSessions,
        mindSessions,
        showSimulated,
      }),
    [strengthSessions, cardioSessions, mindSessions, showSimulated],
  );

  const handleEnterCell = (
    row: ActivityRowKind,
    day: ActivityDayCell,
    el: HTMLElement,
  ) => {
    const root = containerRef.current;
    if (!root) return;
    const rootRect = root.getBoundingClientRect();
    const cellRect = el.getBoundingClientRect();
    const rawCenter = cellRect.left - rootRect.left + cellRect.width / 2;
    // Clamp tooltip horizontally so edge cells stay comfortably inside the card
    const clampedX = Math.max(150, Math.min(rootRect.width - 150, rawCenter));
    const anchorTop = cellRect.top - rootRect.top;
    setHovered({ row, day, anchorX: clampedX, anchorTop });
  };

  const handleFocusCell = (
    row: ActivityRowKind,
    day: ActivityDayCell,
    el: HTMLElement,
  ) => {
    if (el.matches(':focus-visible')) {
      handleEnterCell(row, day, el);
    }
  };

  const handleCellClick = (
    row: ActivityRowKind,
    day: ActivityDayCell,
    el: HTMLButtonElement,
  ) => {
    setHovered(null);
    el.blur();
    if (row === 'strength' && day.strength.length > 0) {
      onSelectSession({ kind: 'strength', summary: day.strength[0] });
    } else if (row === 'cardio' && day.cardio.length > 0) {
      onSelectSession({ kind: 'cardio', summary: day.cardio[0] });
    } else if (row === 'mind' && day.mind.length > 0) {
      onSelectSession({ kind: 'mind', summary: day.mind[0] });
    }
  };

  return (
    <section
      ref={containerRef}
      aria-label="Past 4 weeks activity overview"
      onMouseLeave={() => setHovered(null)}
      className="relative rounded-3xl border border-zinc-800/80 bg-gradient-to-b from-zinc-900/70 via-zinc-950/90 to-zinc-950 px-5 py-4 shadow-[0_16px_40px_-24px_rgba(0,0,0,0.9)]"
    >
      {/* Subtle multi-modality hairline glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-emerald-400/35 via-50% to-transparent"
      />

      {/* Top Metadata Strip */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-[11px] font-bold uppercase tracking-[0.14em] text-zinc-400">
            Last 4 Weeks
          </span>
          <span className="font-mono text-xs text-zinc-500">{grid.dateRangeLabel}</span>

          <span aria-hidden="true" className="hidden text-zinc-800 sm:inline">
            •
          </span>

          {/* Compact inline legend */}
          <div className="hidden items-center gap-3 text-[11px] text-zinc-400 md:flex">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border border-emerald-400/60 bg-emerald-500/25 font-mono text-[9px] font-bold text-emerald-200">
                A
              </span>
              <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border border-sky-400/60 bg-sky-500/25 font-mono text-[9px] font-bold text-sky-200">
                B
              </span>
              <span>Strength</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-3 w-3 rounded-[4px] border border-cyan-400/65 bg-cyan-500/30" />
              <span>Cardio</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-3 w-3 rounded-[4px] border border-teal-400/65 bg-teal-500/30" />
              <span>Breath</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-3 w-3 rounded-[4px] border border-violet-400/65 bg-violet-500/30" />
              <span>Meditation</span>
            </span>
          </div>
        </div>

        {/* Right 4-Week Rollup Pills */}
        <div className="flex items-center gap-3 font-mono text-xs">
          <span className="text-zinc-300">
            <strong className="font-bold text-white">{grid.activeDays}</strong>
            <span className="text-zinc-500"> / 28 active days</span>
          </span>
          <span aria-hidden="true" className="text-zinc-800">
            ·
          </span>
          <span className="text-zinc-300">
            <strong className="font-bold text-white">{grid.totalSessions}</strong>
            <span className="text-zinc-500"> sessions</span>
          </span>
          <span aria-hidden="true" className="text-zinc-800">
            ·
          </span>
          <span className="text-zinc-300">
            <strong className="font-bold text-white">
              {formatTotalTime(grid.totalMinutes)}
            </strong>
          </span>
        </div>
      </div>

      {/* 3 × 28 Matrix (4 × 7-day week blocks) */}
      <div className="overflow-x-auto pb-0.5">
        <div className="min-w-[780px] space-y-1.5">
          {/* Week & Weekday Headers */}
          <div className="grid grid-cols-[126px_minmax(0,1fr)_90px] items-end gap-3">
            <div />
            <div className="grid grid-cols-4 gap-3">
              {grid.weeks.map((week) => (
                <div key={week.weekIndex} className="space-y-1">
                  <div className="flex items-center justify-between px-0.5">
                    <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      {week.label}
                    </span>
                    {week.weekIndex === 3 && (
                      <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-emerald-400/90">
                        Today
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-7 gap-1">
                    {week.days.map((day) => (
                      <div
                        key={day.dateKey}
                        className={`text-center font-mono text-[10px] leading-none ${
                          day.isToday ? 'font-bold text-white' : 'text-zinc-600'
                        }`}
                      >
                        {day.weekdayLetter}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="text-right font-mono text-[10px] uppercase tracking-wider text-zinc-600">
              28d / avg
            </div>
          </div>

          {/* Row 1: Strength */}
          <div className="grid grid-cols-[126px_minmax(0,1fr)_90px] items-center gap-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
                <Dumbbell className="h-3.5 w-3.5" />
              </span>
              <span className="truncate">Strength</span>
            </div>

            <div className="grid grid-cols-4 gap-3">
              {grid.weeks.map((week) => (
                <div key={week.weekIndex} className="grid grid-cols-7 gap-1">
                  {week.days.map((day) => {
                    const filled = day.strength.length > 0;
                    const badge = day.strengthBadge;
                    const tileTone = !filled
                      ? day.isToday
                        ? 'border-zinc-700/90 bg-zinc-900/90 hover:border-zinc-500'
                        : 'border-zinc-800/70 bg-zinc-900/55 hover:border-zinc-700'
                      : badge === 'B'
                        ? 'border-sky-400/65 bg-sky-500/25 text-sky-200 hover:bg-sky-500/35 hover:border-sky-300'
                        : badge === 'AB'
                          ? 'border-emerald-400/70 bg-[linear-gradient(135deg,rgba(16,185,129,0.38)_50%,rgba(56,189,248,0.38)_50%)] text-white hover:border-emerald-300'
                          : 'border-emerald-400/65 bg-emerald-500/25 text-emerald-200 hover:bg-emerald-500/35 hover:border-emerald-300';

                    return (
                      <button
                        key={day.dateKey}
                        type="button"
                        onMouseEnter={(e) => handleEnterCell('strength', day, e.currentTarget)}
                        onFocus={(e) => handleFocusCell('strength', day, e.currentTarget)}
                        onBlur={() => setHovered(null)}
                        onClick={(e) => handleCellClick('strength', day, e.currentTarget)}
                        aria-label={`${day.shortDateLabel}, Strength: ${
                          filled
                            ? day.strength.map(formatShortStrengthDesc).join('; ')
                            : 'Rest'
                        }`}
                        className={`relative flex h-7 w-full items-center justify-center rounded-[6px] border font-mono text-[11px] font-bold transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-emerald-400 ${tileTone} ${
                          filled ? 'cursor-pointer' : 'cursor-default'
                        } ${day.isToday ? 'ring-1 ring-white/25' : ''}`}
                      >
                        {badge === 'AB' ? (
                          <span className="text-[9px] tracking-tighter">AB</span>
                        ) : (
                          badge
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

            <div className="flex items-baseline justify-end gap-1.5 font-mono text-xs tabular-nums">
              <span className="font-bold text-emerald-300">{grid.strengthCount}x</span>
              <span className="text-[11px] text-zinc-500">
                {formatWeeklyRate(grid.strengthCount)}
              </span>
            </div>
          </div>

          {/* Row 2: Cardio */}
          <div className="grid grid-cols-[126px_minmax(0,1fr)_90px] items-center gap-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-cyan-500/30 bg-cyan-500/10 text-cyan-400">
                <Waves className="h-3.5 w-3.5" />
              </span>
              <span className="truncate">Cardio</span>
            </div>

            <div className="grid grid-cols-4 gap-3">
              {grid.weeks.map((week) => (
                <div key={week.weekIndex} className="grid grid-cols-7 gap-1">
                  {week.days.map((day) => {
                    const count = day.cardio.length;
                    const filled = count > 0;
                    const tileTone = !filled
                      ? day.isToday
                        ? 'border-zinc-700/90 bg-zinc-900/90 hover:border-zinc-500'
                        : 'border-zinc-800/70 bg-zinc-900/55 hover:border-zinc-700'
                      : 'border-cyan-400/65 bg-cyan-500/30 text-cyan-100 hover:bg-cyan-500/40 hover:border-cyan-300';

                    return (
                      <button
                        key={day.dateKey}
                        type="button"
                        onMouseEnter={(e) => handleEnterCell('cardio', day, e.currentTarget)}
                        onFocus={(e) => handleFocusCell('cardio', day, e.currentTarget)}
                        onBlur={() => setHovered(null)}
                        onClick={(e) => handleCellClick('cardio', day, e.currentTarget)}
                        aria-label={`${day.shortDateLabel}, Cardio: ${
                          filled
                            ? day.cardio.map(formatShortCardioDesc).join('; ')
                            : 'Rest'
                        }`}
                        className={`relative flex h-7 w-full items-center justify-center rounded-[6px] border font-mono text-[10px] font-bold transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-cyan-400 ${tileTone} ${
                          filled ? 'cursor-pointer' : 'cursor-default'
                        } ${day.isToday ? 'ring-1 ring-white/25' : ''}`}
                      >
                        {count > 1 ? count : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

            <div className="flex items-baseline justify-end gap-1.5 font-mono text-xs tabular-nums">
              <span className="font-bold text-cyan-300">{grid.cardioCount}x</span>
              <span className="text-[11px] text-zinc-500">
                {formatWeeklyRate(grid.cardioCount)}
              </span>
            </div>
          </div>

          {/* Row 3: Mind & Breath (combined Breath Biofeedback + Meditation) */}
          <div className="grid grid-cols-[126px_minmax(0,1fr)_90px] items-center gap-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-teal-500/30 bg-teal-500/10 text-teal-400">
                <Wind className="h-3.5 w-3.5" />
              </span>
              <span className="truncate">Mind &amp; Breath</span>
            </div>

            <div className="grid grid-cols-4 gap-3">
              {grid.weeks.map((week) => (
                <div key={week.weekIndex} className="grid grid-cols-7 gap-1">
                  {week.days.map((day) => {
                    const count = day.mind.length;
                    const filled = count > 0;
                    const kind = day.mindKind;
                    const tileTone = !filled
                      ? day.isToday
                        ? 'border-zinc-700/90 bg-zinc-900/90 hover:border-zinc-500'
                        : 'border-zinc-800/70 bg-zinc-900/55 hover:border-zinc-700'
                      : kind === 'both'
                        ? 'border-teal-400/70 bg-[linear-gradient(135deg,rgba(20,184,166,0.42)_50%,rgba(139,92,246,0.42)_50%)] text-white hover:border-teal-300'
                        : kind === 'meditation'
                          ? 'border-violet-400/65 bg-violet-500/30 text-violet-100 hover:bg-violet-500/40 hover:border-violet-300'
                          : 'border-teal-400/65 bg-teal-500/30 text-teal-100 hover:bg-teal-500/40 hover:border-teal-300';

                    return (
                      <button
                        key={day.dateKey}
                        type="button"
                        onMouseEnter={(e) => handleEnterCell('mind', day, e.currentTarget)}
                        onFocus={(e) => handleFocusCell('mind', day, e.currentTarget)}
                        onBlur={() => setHovered(null)}
                        onClick={(e) => handleCellClick('mind', day, e.currentTarget)}
                        aria-label={`${day.shortDateLabel}, Mind & Breath: ${
                          filled
                            ? day.mind.map(formatShortMindDesc).join('; ')
                            : 'Rest'
                        }`}
                        className={`relative flex h-7 w-full items-center justify-center rounded-[6px] border font-mono text-[10px] font-bold transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-teal-400 ${tileTone} ${
                          filled ? 'cursor-pointer' : 'cursor-default'
                        } ${day.isToday ? 'ring-1 ring-white/25' : ''}`}
                      >
                        {count > 1 ? count : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

            <div className="flex items-baseline justify-end gap-1.5 font-mono text-xs tabular-nums">
              <span className="font-bold text-teal-300">{grid.mindCount}x</span>
              <span className="text-[11px] text-zinc-500">
                {formatWeeklyRate(grid.mindCount)}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Floating Hover Tooltip */}
      {hovered && (
        <div
          role="tooltip"
          style={{
            left: `${hovered.anchorX}px`,
            top: `${Math.max(8, hovered.anchorTop - 10)}px`,
          }}
          className="pointer-events-none absolute z-30 w-72 -translate-x-1/2 -translate-y-full rounded-2xl border border-zinc-700/90 bg-zinc-950/95 px-3.5 py-2.5 text-xs shadow-2xl backdrop-blur-md"
        >
          <div className="flex items-center justify-between gap-2 pb-1">
            <span className="font-semibold text-white">
              {hovered.day.shortDateLabel}
              {hovered.day.isToday && (
                <span className="ml-1.5 rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                  Today
                </span>
              )}
            </span>
            <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              {hovered.row === 'strength'
                ? 'Strength'
                : hovered.row === 'cardio'
                  ? 'Cardio'
                  : 'Mind & Breath'}
            </span>
          </div>

          {hovered.row === 'strength' &&
            (hovered.day.strength.length === 0 ? (
              <div className="text-zinc-500">No Strength session logged</div>
            ) : (
              <div className="space-y-1">
                {hovered.day.strength.map((s) => (
                  <div key={s.id} className="text-emerald-200/95">
                    {formatShortStrengthDesc(s)}
                  </div>
                ))}
                <div className="pt-0.5 text-[10px] text-zinc-500">Click tile to inspect</div>
              </div>
            ))}

          {hovered.row === 'cardio' &&
            (hovered.day.cardio.length === 0 ? (
              <div className="text-zinc-500">No Cardio session logged</div>
            ) : (
              <div className="space-y-1">
                {hovered.day.cardio.map((c) => (
                  <div key={c.id} className="text-cyan-200/95">
                    {formatShortCardioDesc(c)}
                  </div>
                ))}
                <div className="pt-0.5 text-[10px] text-zinc-500">Click tile to inspect</div>
              </div>
            ))}

          {hovered.row === 'mind' &&
            (hovered.day.mind.length === 0 ? (
              <div className="text-zinc-500">No Breath or Meditation logged</div>
            ) : (
              <div className="space-y-1">
                {hovered.day.mind.map((m) => (
                  <div
                    key={m.id}
                    className={
                      m.mode === 'meditation' ? 'text-violet-200/95' : 'text-teal-200/95'
                    }
                  >
                    {m.mode === 'meditation' ? 'Meditation · ' : 'Breath · '}
                    {formatShortMindDesc(m)}
                  </div>
                ))}
                <div className="pt-0.5 text-[10px] text-zinc-500">Click tile to inspect</div>
              </div>
            ))}
        </div>
      )}
    </section>
  );
}
