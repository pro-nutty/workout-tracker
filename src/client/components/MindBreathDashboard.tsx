import React, { useMemo, useState } from 'react';
import { Minus, Play, Sparkles, TrendingDown, TrendingUp, Wind } from 'lucide-react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  computeMindKpi,
  formatProtocolLabel,
  formatShortMindDesc,
} from '../../shared/hrv.ts';
import {
  filterByDateRange,
  formatDaysAgo,
  formatDuration,
} from '../../shared/metrics.ts';
import type {
  DateRangeFilter,
  MindMetricToggle,
  MindSessionMode,
  MindSessionSummary,
} from '../../shared/types.ts';

const DATE_RANGES: DateRangeFilter[] = ['30D', '90D', '6M', 'ALL'];

interface MindBreathDashboardProps {
  mindSessions: MindSessionSummary[];
  showSimulated: boolean;
  onStartMode: (mode: MindSessionMode) => void;
  onSelectSession: (session: MindSessionSummary) => void;
}

export function MindBreathDashboard({
  mindSessions,
  showSimulated,
  onStartMode,
  onSelectSession,
}: MindBreathDashboardProps) {
  return (
    <main className="mx-auto grid w-full max-w-[1680px] items-start grid-cols-1 gap-6 px-6 pb-6 pt-5 lg:grid-cols-2">
      <MindPanel
        mode="breath"
        title="Breath Biofeedback"
        subtitle="emWave2-style HRV coherence training"
        accent="teal"
        allSessions={mindSessions}
        showSimulated={showSimulated}
        onStart={() => onStartMode('breath')}
        onSelectSession={onSelectSession}
      />

      <MindPanel
        mode="meditation"
        title="Meditation"
        subtitle="Open sit parasympathetic & coherence trends"
        accent="violet"
        allSessions={mindSessions}
        showSimulated={showSimulated}
        onStart={() => onStartMode('meditation')}
        onSelectSession={onSelectSession}
      />
    </main>
  );
}

interface MindPanelProps {
  mode: MindSessionMode;
  title: string;
  subtitle: string;
  accent: 'teal' | 'violet';
  allSessions: MindSessionSummary[];
  showSimulated: boolean;
  onStart: () => void;
  onSelectSession: (session: MindSessionSummary) => void;
}

function MindPanel({
  mode,
  title,
  subtitle,
  accent,
  allSessions,
  showSimulated,
  onStart,
  onSelectSession,
}: MindPanelProps) {
  const [metric, setMetric] = useState<MindMetricToggle>('coherence');
  const [dateRange, setDateRange] = useState<DateRangeFilter>('90D');

  const visibleAllDates = useMemo(
    () =>
      allSessions
        .filter((s) => s.mode === mode)
        .filter((s) => (showSimulated ? true : !s.isSimulated))
        .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()),
    [allSessions, mode, showSimulated],
  );

  const kpi = useMemo(
    () => computeMindKpi(allSessions, mode, metric, showSimulated),
    [allSessions, mode, metric, showSimulated],
  );

  const latestSession = visibleAllDates.length > 0 ? visibleAllDates[visibleAllDates.length - 1] : null;

  const chartPoints = useMemo(() => {
    const inRange = filterByDateRange(visibleAllDates, (s) => s.startedAt, dateRange);
    return inRange.map((s) => ({
      ts: new Date(s.startedAt).getTime(),
      value: metric === 'coherence' ? s.coherenceScore : s.rmssdMs,
      session: s,
    }));
  }, [visibleAllDates, dateRange, metric]);

  const recentItems = useMemo(
    () =>
      [...visibleAllDates]
        .reverse()
        .slice(0, 3)
        .map((s) => ({
          id: s.id,
          desc: formatShortMindDesc(s),
          daysAgo: formatDaysAgo(s.startedAt),
          session: s,
        })),
    [visibleAllDates],
  );

  const timeDomain: [number, number] | ['dataMin', 'dataMax'] =
    chartPoints.length === 1
      ? [chartPoints[0].ts - 86_400_000, chartPoints[0].ts + 86_400_000]
      : ['dataMin', 'dataMax'];

  const isTeal = accent === 'teal';
  const lineHex = isTeal ? '#2dd4bf' : '#a78bfa';
  const topHairline = isTeal
    ? 'from-transparent via-teal-400/50 to-transparent'
    : 'from-transparent via-violet-400/50 to-transparent';
  const iconBox = isTeal
    ? 'bg-teal-500/15 text-teal-400 border-teal-500/30'
    : 'bg-violet-500/15 text-violet-400 border-violet-500/30';
  const heroSurface = isTeal
    ? 'border-teal-500/25 bg-gradient-to-br from-teal-500/[0.09] via-teal-500/[0.03] to-zinc-950/60'
    : 'border-violet-500/25 bg-gradient-to-br from-violet-500/[0.09] via-violet-500/[0.03] to-zinc-950/60';
  const heroText = isTeal ? 'text-teal-300' : 'text-violet-300';
  const activeTabText = isTeal ? 'text-teal-300' : 'text-violet-300';
  const dotBg = isTeal ? 'bg-teal-400' : 'bg-violet-400';

  const hasLatest = kpi.latestYield !== null;
  const hasDelta = kpi.deltaPct !== null && kpi.deltaAbs !== null;
  const isPositive = (kpi.deltaAbs ?? 0) > 0;
  const isNeutral = kpi.deltaAbs === 0;

  return (
    <section className="relative overflow-hidden flex flex-col rounded-3xl border border-zinc-800/80 bg-gradient-to-b from-zinc-900/70 via-zinc-950/90 to-zinc-950 p-6 shadow-[0_20px_50px_-24px_rgba(0,0,0,0.9)]">
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r ${topHairline}`}
      />

      {/* Panel Header & Filters */}
      <div className="space-y-4 pb-5 border-b border-zinc-800/75">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3.5">
            <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${iconBox}`}>
              {isTeal ? <Wind className="h-5 w-5" /> : <Sparkles className="h-5 w-5" />}
            </div>
            <div>
              <h2 className="text-lg font-bold tracking-tight text-white">{title}</h2>
              <div className="text-sm text-zinc-400">{subtitle}</div>
            </div>
          </div>

          <button
            type="button"
            onClick={onStart}
            className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-3.5 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-zinc-500 hover:text-white"
          >
            <Play className="h-3 w-3 fill-current" />
            {isTeal ? 'Breathe' : 'Sit'}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Metric Toggle: Coherence vs RMSSD */}
          <div className="inline-flex rounded-xl border border-zinc-800 bg-zinc-900/80 p-1 text-[13px]">
            <button
              type="button"
              onClick={() => setMetric('coherence')}
              className={`rounded-lg px-3 py-1 font-semibold transition ${
                metric === 'coherence'
                  ? 'bg-zinc-800 text-white shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Coherence (0–100)
            </button>
            <button
              type="button"
              onClick={() => setMetric('rmssd')}
              className={`rounded-lg px-3 py-1 font-semibold transition ${
                metric === 'rmssd'
                  ? 'bg-zinc-800 text-white shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              RMSSD (ms)
            </button>
          </div>

          {/* Date Range Filter */}
          <div className="inline-flex rounded-xl border border-zinc-800 bg-zinc-900/80 p-1 text-xs">
            {DATE_RANGES.map((dr) => (
              <button
                key={dr}
                type="button"
                onClick={() => setDateRange(dr)}
                className={`rounded-lg px-2.5 py-1 font-mono font-semibold transition ${
                  dateRange === dr ? `bg-zinc-800 ${activeTabText}` : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {dr === 'ALL' ? 'All' : dr}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 2-Row KPI Strip */}
      <div className="mt-5 space-y-3">
        <div
          className={`flex flex-wrap items-center justify-between gap-4 rounded-2xl border px-5 py-4 ${heroSurface}`}
        >
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Latest {metric === 'coherence' ? 'Coherence' : 'RMSSD'}{' '}
              {kpi.latestLabel ? `· ${kpi.latestLabel}` : ''}
            </div>
            <div className="mt-1 flex items-baseline gap-2.5">
              <span className={`font-mono text-4xl font-extrabold tabular-nums tracking-tight ${heroText}`}>
                {hasLatest
                  ? metric === 'coherence'
                    ? kpi.latestYield!.toFixed(1)
                    : Math.round(kpi.latestYield!)
                  : '—'}
              </span>
              <span className="text-sm font-medium text-zinc-400">
                {metric === 'coherence' ? '/ 100' : 'ms'}
              </span>
            </div>
          </div>

          <div className="flex flex-col items-start sm:items-end gap-1.5">
            {hasLatest && (
              <>
                {hasDelta ? (
                  <span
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
                ? `30d avg ${kpi.rolling30dAvg?.toFixed(1)} (${kpi.baselineCount} session(s))`
                : hasLatest
                  ? `First ${mode === 'breath' ? 'breath' : 'meditation'} session in 30d window`
                  : 'No matching sessions yet'}
            </div>
          </div>
        </div>

        {/* Row 2: 3 Spacious Supporting Tiles */}
        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
            <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">
              % High Coh
            </div>
            <div className="mt-1 font-mono text-xl font-bold tabular-nums text-emerald-300">
              {latestSession ? `${Math.round(latestSession.pctHigh)}%` : '—'}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
            <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">
              {metric === 'coherence' ? 'RMSSD' : 'Coherence'}
            </div>
            <div className="mt-1 font-mono text-xl font-bold tabular-nums text-zinc-100">
              {latestSession ? (
                metric === 'coherence' ? (
                  <>
                    {Math.round(latestSession.rmssdMs)}{' '}
                    <span className="text-sm font-normal text-zinc-400">ms</span>
                  </>
                ) : (
                  latestSession.coherenceScore.toFixed(1)
                )
              ) : (
                '—'
              )}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
            <div className="text-xs font-medium uppercase tracking-wider text-zinc-400">
              {mode === 'breath' ? 'RSA Swing' : 'HR Drop'}
            </div>
            <div className="mt-1 font-mono text-xl font-bold tabular-nums text-zinc-100">
              {latestSession ? (
                mode === 'breath' ? (
                  <>
                    {latestSession.rsaSwingBpm.toFixed(1)}{' '}
                    <span className="text-sm font-normal text-zinc-400">bpm</span>
                  </>
                ) : (
                  <>
                    {latestSession.hrDropBpm >= 0
                      ? `-${latestSession.hrDropBpm.toFixed(1)}`
                      : `+${Math.abs(latestSession.hrDropBpm).toFixed(1)}`}{' '}
                    <span className="text-sm font-normal text-zinc-400">bpm</span>
                  </>
                )
              ) : (
                '—'
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Legend */}
      <div className="mt-5 flex items-center justify-between text-xs text-zinc-400">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <span className={`h-2.5 w-2.5 rounded-full ${dotBg}`} />
          {metric === 'coherence' ? 'Coherence Score (0–100)' : 'RMSSD (ms)'}
        </span>
        <span className="text-xs text-zinc-500">Click any point for HRV trace</span>
      </div>

      {/* Compact 215px Chart */}
      <div className="mt-3 h-[215px] rounded-2xl border border-zinc-800/75 bg-zinc-950/85 p-4 flex flex-col">
        {chartPoints.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center text-center px-4">
            {isTeal ? (
              <Wind className="h-7 w-7 text-zinc-700" />
            ) : (
              <Sparkles className="h-7 w-7 text-zinc-700" />
            )}
            <div className="mt-2.5 text-sm font-semibold text-zinc-300">
              No {mode === 'breath' ? 'breath biofeedback' : 'meditation'} sessions yet
            </div>
            <button
              type="button"
              onClick={onStart}
              className={`mt-3.5 inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-bold text-zinc-950 transition ${
                isTeal ? 'bg-teal-400 hover:bg-teal-300' : 'bg-violet-400 hover:bg-violet-300'
              }`}
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {mode === 'breath' ? 'Start Breath Biofeedback' : 'Start Open Meditation'}
            </button>
          </div>
        ) : (
          <div className="h-full w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartPoints} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
                <CartesianGrid stroke="#27272a" strokeOpacity={0.5} strokeDasharray="3 3" />
                <XAxis
                  dataKey="ts"
                  type="number"
                  scale="time"
                  domain={timeDomain}
                  tickFormatter={(ts) =>
                    new Date(Number(ts)).toLocaleDateString(undefined, {
                      month: 'short',
                      day: 'numeric',
                    })
                  }
                  stroke="#71717a"
                  fontSize={12}
                  minTickGap={30}
                />
                <YAxis
                  stroke="#71717a"
                  fontSize={12}
                  width={48}
                  domain={metric === 'coherence' ? [0, 100] : ['auto', 'auto']}
                />
                <Tooltip content={<MindChartTooltip accent={accent} />} />
                <Line
                  type="monotone"
                  dataKey="value"
                  stroke={lineHex}
                  strokeWidth={2.5}
                  isAnimationActive={false}
                  dot={({ key, ...dotProps }: MindDotProps & { key?: React.Key }) => (
                    <MindDot
                      key={key}
                      {...dotProps}
                      color={lineHex}
                      onSelect={onSelectSession}
                    />
                  )}
                  activeDot={{ r: 6, strokeWidth: 0 }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Past 3 Sessions (<short desc>....<days ago>) */}
      <div className="mt-4 rounded-2xl border border-zinc-800/75 bg-zinc-900/35 px-4 py-3.5">
        <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
          Past 3 Sessions
        </div>
        {recentItems.length === 0 ? (
          <div className="py-1 text-sm text-zinc-500">
            No {mode === 'breath' ? 'breath' : 'meditation'} sessions logged yet
          </div>
        ) : (
          <ul className="space-y-1">
            {recentItems.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => onSelectSession(item.session)}
                  className="group flex w-full items-baseline gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-zinc-800/60"
                >
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 shrink-0 self-center rounded-full ${dotBg}`}
                  />
                  <span className="min-w-0 shrink truncate font-medium text-zinc-200 group-hover:text-white">
                    {item.desc}
                  </span>
                  <span
                    aria-hidden="true"
                    className="min-w-[1.5rem] flex-1 border-b border-dotted border-zinc-700/90 group-hover:border-zinc-500 -translate-y-0.5"
                  />
                  <span className="shrink-0 font-mono text-[13px] tabular-nums text-zinc-400 group-hover:text-zinc-100">
                    {item.daysAgo}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

interface MindDotProps {
  cx?: number;
  cy?: number;
  value?: number | null;
  payload?: { session: MindSessionSummary };
  color: string;
  onSelect: (s: MindSessionSummary) => void;
}

function MindDot({ cx, cy, value, payload, color, onSelect }: MindDotProps) {
  if (cx === undefined || cy === undefined || value === null || value === undefined || !payload) {
    return null;
  }
  const s = payload.session;
  return (
    <circle
      cx={cx}
      cy={cy}
      r={5}
      fill={color}
      stroke="#09090b"
      strokeWidth={2}
      className="cursor-pointer transition-transform hover:scale-125"
      onClick={() => onSelect(s)}
    />
  );
}

function MindChartTooltip({
  active,
  payload,
  accent,
}: {
  active?: boolean;
  payload?: Array<{ payload: { session: MindSessionSummary } }>;
  accent: 'teal' | 'violet';
}) {
  if (!active || !payload || payload.length === 0) return null;
  const s = payload[0].payload.session;
  return (
    <div className="rounded-xl border border-zinc-700 bg-zinc-950/95 p-4 text-sm shadow-2xl">
      <div className="flex items-center justify-between gap-4">
        <span className="font-bold text-white">
          {formatProtocolLabel(s.protocol, s.targetBreathBpm)}
        </span>
        <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs font-semibold capitalize text-zinc-300">
          {s.challengeLevel}
        </span>
      </div>
      <div className="mt-0.5 text-xs text-zinc-400">
        {new Date(s.startedAt).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1.5 border-t border-zinc-800 pt-2.5 text-[13px]">
        <span className="text-zinc-400">Coherence:</span>
        <span
          className={`text-right font-mono font-bold ${
            accent === 'teal' ? 'text-teal-300' : 'text-violet-300'
          }`}
        >
          {s.coherenceScore.toFixed(1)} / 100
        </span>
        <span className="text-zinc-400">High Zone:</span>
        <span className="text-right font-mono text-emerald-300">{Math.round(s.pctHigh)}%</span>
        <span className="text-zinc-400">RMSSD:</span>
        <span className="text-right font-mono text-zinc-200">{s.rmssdMs.toFixed(1)} ms</span>
        <span className="text-zinc-400">Avg HR / Drop:</span>
        <span className="text-right font-mono text-zinc-200">
          {s.avgHr.toFixed(0)} bpm ({s.hrDropBpm >= 0 ? `-${s.hrDropBpm}` : `+${Math.abs(s.hrDropBpm)}`})
        </span>
        <span className="text-zinc-400">RSA Swing:</span>
        <span className="text-right font-mono text-zinc-200">{s.rsaSwingBpm.toFixed(1)} bpm</span>
        <span className="text-zinc-400">Duration:</span>
        <span className="text-right font-mono text-zinc-200">
          {formatDuration(s.actualDurationSeconds)}
        </span>
      </div>
    </div>
  );
}
