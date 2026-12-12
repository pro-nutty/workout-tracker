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
  const heroSurface =
    accent === 'emerald'
      ? 'border-emerald-500/25 bg-gradient-to-br from-emerald-500/[0.09] via-emerald-500/[0.03] to-zinc-950/60'
      : 'border-cyan-500/25 bg-gradient-to-br from-cyan-500/[0.09] via-cyan-500/[0.03] to-zinc-950/60';

  return (
    <div className="space-y-3">
      {/* Row 1: Hero North-Star Yield Card */}
      <div
        className={`flex flex-wrap items-center justify-between gap-4 rounded-2xl border px-5 py-4 ${heroSurface}`}
      >
        <div>
          <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Latest Yield {kpi.latestLabel ? `· ${kpi.latestLabel}` : ''}
          </div>
          <div className="mt-1 flex items-baseline gap-2.5">
            <span className={`font-mono text-4xl font-extrabold tabular-nums tracking-tight ${accentText}`}>
              {hasLatest ? kpi.latestYield!.toFixed(3) : '—'}
            </span>
            <span className="text-sm font-medium text-zinc-400">{unit}</span>
          </div>
        </div>

        <div className="flex flex-col items-start sm:items-end gap-1.5">
          {hasLatest && (
            <>
              {hasDelta ? (
                <span
                  title={`30d rolling avg: ${kpi.rolling30dAvg?.toFixed(3)} (${kpi.baselineCount} prior session${kpi.baselineCount === 1 ? '' : 's'})`}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-mono text-xs font-bold ${
                    isNeutral
                      ? 'bg-zinc-800 text-zinc-200'
                      : isPositive
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                        : 'bg-rose-500/20 text-rose-300 border border-rose-500/35'
                  }`}
                >
                  {isNeutral ? (
                    <Minus className="h-3.5 w-3.5" />
                  ) : isPositive ? (
                    <TrendingUp className="h-3.5 w-3.5" />
                  ) : (
                    <TrendingDown className="h-3.5 w-3.5" />
                  )}
                  {isPositive ? '+' : ''}
                  {kpi.deltaPct?.toFixed(1)}% vs 30d
                </span>
              ) : (
                <span className="rounded-full border border-zinc-700/80 bg-zinc-900/90 px-3 py-1 text-xs font-medium text-zinc-300">
                  30d baseline
                </span>
              )}
            </>
          )}
          <div className="text-xs text-zinc-400">
            {hasDelta
              ? `30d avg ${kpi.rolling30dAvg?.toFixed(3)} (${kpi.baselineCount} ${baselineContextNote})`
              : hasLatest
                ? `First ${baselineContextNote} in 30d window`
                : 'No matching sessions yet'}
          </div>
        </div>
      </div>

      {/* Row 2: Spacious 3-Column Raw Stat Tiles */}
      <div className="grid grid-cols-3 gap-3">
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
          <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">
            {kpi.primaryStatLabel}
          </div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-zinc-100 truncate">
            {kpi.primaryStatValue}
          </div>
        </div>

        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
          <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">Avg HR</div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-zinc-100">
            {kpi.avgHr !== null ? (
              <>
                {kpi.avgHr.toFixed(0)}{' '}
                <span className="text-sm font-normal text-zinc-400">bpm</span>
              </>
            ) : (
              '—'
            )}
          </div>
        </div>

        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
          <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">Duration</div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-zinc-100">
            {kpi.durationSeconds !== null ? formatDuration(kpi.durationSeconds) : '—'}
          </div>
        </div>
      </div>
    </div>
  );
}
