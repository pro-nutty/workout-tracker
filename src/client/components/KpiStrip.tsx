import React from 'react';
import { Minus, TrendingDown, TrendingUp } from 'lucide-react';
import { formatDuration } from '../../shared/metrics.ts';
import type { KpiSummary } from '../../shared/types.ts';

interface KpiStripProps {
  kpi: KpiSummary;
  unit: 'lbs / beat' | 'm / beat';
  accent: 'emerald' | 'cyan';
  baselineContextNote: string;
}

export function KpiStrip({ kpi, unit, accent, baselineContextNote }: KpiStripProps) {
  const hasLatest = kpi.latestYield !== null;
  const hasDelta = kpi.deltaPct !== null && kpi.deltaAbs !== null;
  const isPositive = (kpi.deltaAbs ?? 0) > 0;
  const isNeutral = kpi.deltaAbs === 0;

  const accentText = accent === 'emerald' ? 'text-emerald-400' : 'text-cyan-400';
  const accentBorder =
    accent === 'emerald'
      ? 'border-emerald-500/25 bg-emerald-500/[0.06]'
      : 'border-cyan-500/25 bg-cyan-500/[0.06]';

  return (
    <div className="grid grid-cols-12 gap-3">
      {/* Primary North-Star Yield + 30d Rolling Delta */}
      <div className={`col-span-12 xl:col-span-6 rounded-xl border p-3.5 ${accentBorder}`}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Latest Yield {kpi.latestLabel ? `(${kpi.latestLabel})` : ''}
          </span>
          {hasLatest && (
            <>
              {hasDelta ? (
                <span
                  title={`30d rolling avg: ${kpi.rolling30dAvg?.toFixed(3)} (${kpi.baselineCount} prior session${kpi.baselineCount === 1 ? '' : 's'})`}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-bold ${
                    isNeutral
                      ? 'bg-zinc-800 text-zinc-300'
                      : isPositive
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                        : 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                  }`}
                >
                  {isNeutral ? (
                    <Minus className="h-3 w-3" />
                  ) : isPositive ? (
                    <TrendingUp className="h-3 w-3" />
                  ) : (
                    <TrendingDown className="h-3 w-3" />
                  )}
                  {isPositive ? '+' : ''}
                  {kpi.deltaPct?.toFixed(1)}% vs 30d
                </span>
              ) : (
                <span className="rounded-full border border-zinc-800 bg-zinc-900/80 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
                  30d baseline
                </span>
              )}
            </>
          )}
        </div>

        <div className="mt-1.5 flex items-baseline gap-2">
          <span className={`font-mono text-3xl font-extrabold tabular-nums ${accentText}`}>
            {hasLatest ? kpi.latestYield!.toFixed(3) : '—'}
          </span>
          <span className="text-xs font-medium text-zinc-400">{unit}</span>
        </div>

        <div className="mt-1 text-[11px] text-zinc-400 truncate">
          {hasDelta
            ? `30d avg: ${kpi.rolling30dAvg?.toFixed(3)} (${kpi.baselineCount} ${baselineContextNote})`
            : hasLatest
              ? `First ${baselineContextNote} in trailing 30d window`
              : 'No matching sessions yet'}
        </div>
      </div>

      {/* Latest Raw Stats */}
      <div className="col-span-4 xl:col-span-2 rounded-xl border border-zinc-800/90 bg-zinc-900/40 p-3 flex flex-col justify-between">
        <div className="text-[11px] uppercase tracking-wider text-zinc-400">
          {kpi.primaryStatLabel}
        </div>
        <div className="mt-1 font-mono text-base font-bold tabular-nums text-zinc-100 truncate">
          {kpi.primaryStatValue}
        </div>
      </div>

      <div className="col-span-4 xl:col-span-2 rounded-xl border border-zinc-800/90 bg-zinc-900/40 p-3 flex flex-col justify-between">
        <div className="text-[11px] uppercase tracking-wider text-zinc-400">Avg HR</div>
        <div className="mt-1 font-mono text-base font-bold tabular-nums text-zinc-100">
          {kpi.avgHr !== null ? (
            <>
              {kpi.avgHr.toFixed(0)} <span className="text-xs font-normal text-zinc-400">bpm</span>
            </>
          ) : (
            '—'
          )}
        </div>
      </div>

      <div className="col-span-4 xl:col-span-2 rounded-xl border border-zinc-800/90 bg-zinc-900/40 p-3 flex flex-col justify-between">
        <div className="text-[11px] uppercase tracking-wider text-zinc-400">Duration</div>
        <div className="mt-1 font-mono text-base font-bold tabular-nums text-zinc-100">
          {kpi.durationSeconds !== null ? formatDuration(kpi.durationSeconds) : '—'}
        </div>
      </div>
    </div>
  );
}
