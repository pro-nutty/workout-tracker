import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Dumbbell,
  Play,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Upload,
  Waves,
} from 'lucide-react';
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
  computeCardioKpi,
  computeStrengthKpi,
  filterByDateRange,
  filterCardioSessions,
  formatDuration,
} from '../shared/metrics.ts';
import type {
  CardioCategoryFilter,
  CardioDurationBucket,
  CardioSessionSummary,
  DateRangeFilter,
  SettingsPublic,
  StrengthFilterTemplate,
  StrengthSessionDetail,
  StrengthSessionSummary,
  TemplateId,
  WorkoutTemplate,
} from '../shared/types.ts';
import { Concept2Modal } from './components/Concept2Modal.tsx';
import { ConfigureWorkoutsModal } from './components/ConfigureWorkoutsModal.tsx';
import { KpiStrip } from './components/KpiStrip.tsx';
import { LiveEmomModal } from './components/LiveEmomModal.tsx';
import {
  formatSplitPace500m,
  SessionDetailDrawer,
} from './components/SessionDetailDrawer.tsx';
import type { SelectedSessionTarget } from './components/SessionDetailDrawer.tsx';
import { api } from './lib/api.ts';

const DATE_RANGES: DateRangeFilter[] = ['30D', '90D', '6M', 'ALL'];

export function App() {
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  const [settings, setSettings] = useState<SettingsPublic | null>(null);
  const [templates, setTemplates] = useState<WorkoutTemplate[]>([]);
  const [strengthSessions, setStrengthSessions] = useState<StrengthSessionSummary[]>([]);
  const [cardioSessions, setCardioSessions] = useState<CardioSessionSummary[]>([]);

  // Filter states — Left Strength Panel
  const [strengthTemplateFilter, setStrengthTemplateFilter] =
    useState<StrengthFilterTemplate>('ALL');
  const [strengthDateRange, setStrengthDateRange] = useState<DateRangeFilter>('90D');

  // Filter states — Right Cardio Panel
  const [cardioCategoryFilter, setCardioCategoryFilter] = useState<CardioCategoryFilter>('ALL');
  const [cardioDurationFilter, setCardioDurationFilter] = useState<CardioDurationBucket>('ALL');
  const [zone2Only, setZone2Only] = useState(false);
  const [cardioDateRange, setCardioDateRange] = useState<DateRangeFilter>('90D');

  // Modal & Drawer states
  const [emomOpen, setEmomOpen] = useState(false);
  const [emomDefaultTpl, setEmomDefaultTpl] = useState<TemplateId>('A');
  const [configureOpen, setConfigureOpen] = useState(false);
  const [concept2ModalOpen, setConcept2ModalOpen] = useState(false);
  const [selectedSession, setSelectedSession] = useState<SelectedSessionTarget>(null);

  // Concept2 sync status banner
  const [syncingC2, setSyncingC2] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .bootstrap()
      .then((data) => {
        if (cancelled) return;
        setSettings(data.settings);
        setTemplates(data.templates);
        setStrengthSessions(data.strengthSessions);
        setCardioSessions(data.cardioSessions);

        // Check URL query flags from Concept2 OAuth callback
        const params = new URLSearchParams(window.location.search);
        if (params.get('concept2') === 'connected') {
          window.history.replaceState({}, '', window.location.pathname);
          setBannerMsg({
            type: 'ok',
            text: 'Concept2 connected! Running initial historical backfill...',
          });
          void triggerConcept2Sync(true);
        } else if (params.get('concept2_error')) {
          const errText = params.get('concept2_error') || 'OAuth failed';
          window.history.replaceState({}, '', window.location.pathname);
          setBannerMsg({ type: 'err', text: `Concept2 connection error: ${errText}` });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : 'Failed to load BeatYield API');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const triggerConcept2Sync = async (full = false) => {
    setSyncingC2(true);
    setBannerMsg(null);
    try {
      const res = await api.syncConcept2(full);
      setSettings(res.settings);
      setCardioSessions(res.cardioSessions);
      setBannerMsg({
        type: 'ok',
        text: `Synced ${res.importedOrUpdated} Concept2 row(s)${
          res.skippedMissingHr > 0 ? ` • ${res.skippedMissingHr} skipped (no HR)` : ''
        }.`,
      });
    } catch (err) {
      setBannerMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Concept2 sync failed',
      });
    } finally {
      setSyncingC2(false);
    }
  };

  const handleSyncButtonClick = () => {
    if (!settings?.concept2Connected) {
      setConcept2ModalOpen(true);
      return;
    }
    void triggerConcept2Sync(false);
  };

  // Strength filtered data & KPI
  const showSim = settings?.showSimulated ?? false;

  const strengthKpi = useMemo(
    () => computeStrengthKpi(strengthSessions, strengthTemplateFilter, showSim),
    [strengthSessions, strengthTemplateFilter, showSim],
  );

  const strengthChartPoints = useMemo(() => {
    const visible = strengthSessions
      .filter((s) => (showSim ? true : !s.isSimulated))
      .filter((s) =>
        strengthTemplateFilter === 'ALL' ? true : s.templateId === strengthTemplateFilter,
      );
    const inRange = filterByDateRange(visible, (s) => s.startedAt, strengthDateRange);
    return inRange
      .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())
      .map((s) => ({
        ts: new Date(s.startedAt).getTime(),
        yieldA: s.templateId === 'A' ? s.yieldLbsPerBeat : null,
        yieldB: s.templateId === 'B' ? s.yieldLbsPerBeat : null,
        session: s,
      }));
  }, [strengthSessions, showSim, strengthTemplateFilter, strengthDateRange]);

  // Cardio filtered data & KPI
  const maxZone2Hr = settings?.maxZone2Hr ?? 145;

  const cardioMatchingAllDates = useMemo(
    () =>
      filterCardioSessions(cardioSessions, {
        category: cardioCategoryFilter,
        durationBucket: cardioDurationFilter,
        zone2Only,
        maxZone2Hr,
        dateRange: 'ALL',
      }),
    [cardioSessions, cardioCategoryFilter, cardioDurationFilter, zone2Only, maxZone2Hr],
  );

  const cardioKpi = useMemo(
    () => computeCardioKpi(cardioMatchingAllDates),
    [cardioMatchingAllDates],
  );

  const cardioChartPoints = useMemo(() => {
    const inRange = filterByDateRange(
      cardioMatchingAllDates,
      (s) => s.performedAt,
      cardioDateRange,
    );
    return inRange
      .sort((a, b) => new Date(a.performedAt).getTime() - new Date(b.performedAt).getTime())
      .map((s) => ({
        ts: new Date(s.performedAt).getTime(),
        yieldVal: s.yieldMPerBeat,
        session: s,
      }));
  }, [cardioMatchingAllDates, cardioDateRange]);

  const computeTimeDomain = (points: Array<{ ts: number }>): [number, number] | ['dataMin', 'dataMax'] => {
    if (points.length === 1) {
      const only = points[0].ts;
      return [only - 86_400_000, only + 86_400_000];
    }
    return ['dataMin', 'dataMax'];
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 text-zinc-400">
        <div className="flex items-center gap-3 text-sm">
          <Activity className="h-5 w-5 animate-pulse text-emerald-400" />
          Loading BeatYield local database...
        </div>
      </div>
    );
  }

  if (bootError || !settings) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-6">
        <div className="max-w-md rounded-2xl border border-rose-500/40 bg-rose-950/20 p-6 text-sm text-rose-200">
          <div className="font-semibold text-rose-100">Unable to reach local BeatYield API</div>
          <p className="mt-2 text-xs text-rose-200/80">{bootError}</p>
          <p className="mt-3 text-xs text-zinc-400">
            Make sure both API and Web servers are running via <code>npm run dev</code>.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      {/* Top Navigation & Action Bar */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/90 bg-zinc-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1680px] flex-wrap items-center justify-between gap-4 px-5 py-3.5">
          {/* Brand */}
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/15 text-emerald-400 shadow-[0_0_20px_rgba(16,185,129,0.18)]">
              <Activity className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-lg font-extrabold tracking-tight text-white">BeatYield</span>
                <span className="hidden rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400 sm:inline-block">
                  Work / Heartbeat
                </span>
              </div>
              <p className="text-[11px] text-zinc-400">
                Cardiac-normalized strength (<code>lbs/beat</code>) &amp; Concept2 rowing (
                <code>m/beat</code>)
              </p>
            </div>
          </div>

          {/* Primary Top-Bar Actions */}
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                setEmomDefaultTpl(
                  strengthTemplateFilter === 'B' ? 'B' : 'A',
                );
                setEmomOpen(true);
              }}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-zinc-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Start Strength Session
            </button>

            <div className="inline-flex items-center rounded-xl border border-zinc-800 bg-zinc-900/80">
              <button
                type="button"
                disabled={syncingC2}
                onClick={handleSyncButtonClick}
                className="inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-semibold text-zinc-200 transition hover:text-white disabled:opacity-50"
                title={
                  settings.concept2Connected
                    ? 'Incremental fetch from Concept2 Logbook API'
                    : 'Connect Concept2 OAuth or import CSV'
                }
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 text-cyan-400 ${syncingC2 ? 'animate-spin' : ''}`}
                />
                <span>Sync Concept2</span>
                {settings.concept2LastSyncedAt && (
                  <span className="hidden font-mono text-[10px] text-zinc-400 xl:inline">
                    •{' '}
                    {new Date(settings.concept2LastSyncedAt).toLocaleDateString(undefined, {
                      month: 'short',
                      day: 'numeric',
                    })}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setConcept2ModalOpen(true)}
                aria-label="Concept2 OAuth, CSV & Zone 2 settings"
                title="Concept2 OAuth, CSV Import & Zone 2 Settings"
                className="border-l border-zinc-800 px-2.5 py-2.5 text-zinc-400 hover:text-zinc-100"
              >
                <Settings className="h-3.5 w-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setConfigureOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/80 px-3.5 py-2.5 text-xs font-semibold text-zinc-200 transition hover:border-zinc-700 hover:text-white"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-emerald-400" />
              Configure Workouts
            </button>
          </div>
        </div>

        {bannerMsg && (
          <div
            className={`border-t px-5 py-2 text-xs flex items-center justify-between ${
              bannerMsg.type === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
            }`}
          >
            <span>{bannerMsg.text}</span>
            <button
              type="button"
              onClick={() => setBannerMsg(null)}
              className="text-zinc-400 hover:text-white"
            >
              Dismiss
            </button>
          </div>
        )}
      </header>

      {/* Main 50% / 50% Vertically Split Desktop Dashboard */}
      <main className="mx-auto grid w-full max-w-[1680px] flex-1 grid-cols-1 gap-5 p-5 lg:grid-cols-2">
        {/* LEFT PANEL — STRENGTH (lbs / beat) */}
        <section className="flex flex-col rounded-2xl border border-zinc-800/90 bg-zinc-900/25 p-5">
          {/* Panel Header & Filters */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-zinc-800/80">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                <Dumbbell className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold tracking-tight text-white">
                  Strength Efficiency
                </h2>
                <div className="text-[11px] text-zinc-400">
                  EMOM Tonnage per Heartbeat (<code className="text-emerald-300">lbs / beat</code>)
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Template Filter */}
              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900/90 p-0.5 text-xs">
                {(['ALL', 'A', 'B'] as StrengthFilterTemplate[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setStrengthTemplateFilter(f)}
                    className={`rounded-md px-2.5 py-1 font-semibold transition ${
                      strengthTemplateFilter === f
                        ? 'bg-zinc-800 text-white shadow-sm'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {f === 'ALL' ? 'All' : `Workout ${f}`}
                  </button>
                ))}
              </div>

              {/* Date Range Filter */}
              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900/90 p-0.5 text-xs">
                {DATE_RANGES.map((dr) => (
                  <button
                    key={dr}
                    type="button"
                    onClick={() => setStrengthDateRange(dr)}
                    className={`rounded-md px-2 py-1 font-mono text-[11px] font-semibold transition ${
                      strengthDateRange === dr
                        ? 'bg-zinc-800 text-emerald-300'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {dr === 'ALL' ? 'All' : dr}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* KPI Strip */}
          <div className="mt-4">
            <KpiStrip
              kpi={strengthKpi}
              unit="lbs / beat"
              accent="emerald"
              baselineContextNote="same-template session(s)"
            />
          </div>

          {/* Legend when both A & B shown */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
            <div className="flex items-center gap-4">
              {(strengthTemplateFilter === 'ALL' || strengthTemplateFilter === 'A') && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-emerald-400" />
                  Workout A
                </span>
              )}
              {(strengthTemplateFilter === 'ALL' || strengthTemplateFilter === 'B') && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-sky-400" />
                  Workout B
                </span>
              )}
              <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500">
                <span className="h-2.5 w-2.5 rounded-full border-2 border-amber-400 bg-zinc-950" />
                Partial (Ended Early)
              </span>
            </div>
            <span className="text-[11px] text-zinc-500">Click any point to inspect 1Hz HR</span>
          </div>

          {/* Strength Time-Series Chart */}
          <div className="mt-3 min-h-[340px] flex-1 rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-4 flex flex-col">
            {strengthChartPoints.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center text-center p-6">
                <Dumbbell className="h-9 w-9 text-zinc-700" />
                <div className="mt-3 text-sm font-semibold text-zinc-300">
                  No strength sessions recorded in this view
                </div>
                <p className="mt-1 max-w-sm text-xs text-zinc-500">
                  Pair your Polar chest strap (or use Simulator Mode) to run Workout A or Workout B
                  and start tracking <code>lbs / beat</code>.
                </p>
                <div className="mt-4 flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setEmomOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-zinc-950 hover:bg-emerald-400"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Launch EMOM Runner
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigureOpen(true)}
                    className="rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-300 hover:border-zinc-700"
                  >
                    Review Workout A &amp; B
                  </button>
                </div>
              </div>
            ) : (
              <div className="h-[340px] w-full flex-1">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={strengthChartPoints}
                    margin={{ top: 12, right: 16, bottom: 8, left: 4 }}
                  >
                    <CartesianGrid stroke="#18181b" strokeDasharray="3 3" />
                    <XAxis
                      dataKey="ts"
                      type="number"
                      scale="time"
                      domain={computeTimeDomain(strengthChartPoints)}
                      tickFormatter={(ts) =>
                        new Date(Number(ts)).toLocaleDateString(undefined, {
                          month: 'short',
                          day: 'numeric',
                        })
                      }
                      stroke="#71717a"
                      fontSize={11}
                      minTickGap={28}
                    />
                    <YAxis
                      stroke="#71717a"
                      fontSize={11}
                      width={46}
                      domain={['auto', 'auto']}
                      tickFormatter={(v) => Number(v).toFixed(1)}
                    />
                    <Tooltip content={<StrengthChartTooltip />} />
                    {(strengthTemplateFilter === 'ALL' || strengthTemplateFilter === 'A') && (
                      <Line
                        type="monotone"
                        dataKey="yieldA"
                        name="Workout A"
                        stroke="#34d399"
                        strokeWidth={2.5}
                        connectNulls
                        isAnimationActive={false}
                        dot={(props) => (
                          <StrengthDot
                            {...props}
                            color="#34d399"
                            onSelect={(s) => setSelectedSession({ kind: 'strength', summary: s })}
                          />
                        )}
                        activeDot={{ r: 6, strokeWidth: 0 }}
                      />
                    )}
                    {(strengthTemplateFilter === 'ALL' || strengthTemplateFilter === 'B') && (
                      <Line
                        type="monotone"
                        dataKey="yieldB"
                        name="Workout B"
                        stroke="#38bdf8"
                        strokeWidth={2.5}
                        connectNulls
                        isAnimationActive={false}
                        dot={(props) => (
                          <StrengthDot
                            {...props}
                            color="#38bdf8"
                            onSelect={(s) => setSelectedSession({ kind: 'strength', summary: s })}
                          />
                        )}
                        activeDot={{ r: 6, strokeWidth: 0 }}
                      />
                    )}
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </section>

        {/* RIGHT PANEL — CARDIO (m / beat) */}
        <section className="flex flex-col rounded-2xl border border-zinc-800/90 bg-zinc-900/25 p-5">
          {/* Panel Header & Filters */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-zinc-800/80">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-400 border border-cyan-500/30">
                <Waves className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold tracking-tight text-white">
                  Cardio Efficiency (Concept2 RowErg)
                </h2>
                <div className="flex items-center gap-2 text-[11px] text-zinc-400">
                  <span>
                    Meters Rowed per Heartbeat (<code className="text-cyan-300">m / beat</code>)
                  </span>
                  {settings.skippedNoHrCount > 0 && (
                    <span className="text-zinc-500">
                      • {settings.skippedNoHrCount} skipped (no HR)
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Steady State vs Intervals */}
              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900/90 p-0.5 text-xs">
                {(
                  [
                    ['ALL', 'All'],
                    ['steady_state', 'Steady'],
                    ['intervals', 'Intervals'],
                  ] as Array<[CardioCategoryFilter, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    disabled={zone2Only && val === 'intervals'}
                    onClick={() => setCardioCategoryFilter(val)}
                    className={`rounded-md px-2 py-1 font-semibold transition disabled:opacity-30 ${
                      cardioCategoryFilter === val && !zone2Only
                        ? 'bg-zinc-800 text-white'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Zone 2 Only Toggle */}
              <button
                type="button"
                onClick={() => setZone2Only((v) => !v)}
                title={`Steady State sessions with Avg HR ≤ ${settings.maxZone2Hr} BPM`}
                className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
                  zone2Only
                    ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300'
                    : 'border-zinc-800 bg-zinc-900/90 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Zone 2 (≤{settings.maxZone2Hr})
              </button>

              {/* Duration Bucket */}
              <select
                aria-label="Filter cardio duration bucket"
                value={cardioDurationFilter}
                onChange={(e) => setCardioDurationFilter(e.target.value as CardioDurationBucket)}
                className="rounded-lg border border-zinc-800 bg-zinc-900/90 px-2 py-1 text-xs font-medium text-zinc-300"
              >
                <option value="ALL">Any Duration</option>
                <option value="UNDER_20M">&lt; 20 min</option>
                <option value="20M_TO_45M">20–45 min</option>
                <option value="OVER_45M">45+ min</option>
              </select>

              {/* Date Range */}
              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900/90 p-0.5 text-xs">
                {DATE_RANGES.map((dr) => (
                  <button
                    key={dr}
                    type="button"
                    onClick={() => setCardioDateRange(dr)}
                    className={`rounded-md px-2 py-1 font-mono text-[11px] font-semibold transition ${
                      cardioDateRange === dr
                        ? 'bg-zinc-800 text-cyan-300'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {dr === 'ALL' ? 'All' : dr}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* KPI Strip */}
          <div className="mt-4">
            <KpiStrip
              kpi={cardioKpi}
              unit="m / beat"
              accent="cyan"
              baselineContextNote="matching row(s)"
            />
          </div>

          {/* Cardio Legend */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
            <div className="flex items-center gap-4">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-cyan-400" />
                Steady State
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-violet-400" />
                Intervals
              </span>
            </div>
            <span className="text-[11px] text-zinc-500">Click any point to inspect details</span>
          </div>

          {/* Cardio Time-Series Chart */}
          <div className="mt-3 min-h-[340px] flex-1 rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-4 flex flex-col">
            {cardioChartPoints.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center text-center p-6">
                <Waves className="h-9 w-9 text-zinc-700" />
                <div className="mt-3 text-sm font-semibold text-zinc-300">
                  No Concept2 RowErg workouts in this view
                </div>
                <p className="mt-1 max-w-sm text-xs text-zinc-500">
                  Connect your Concept2 Online Logbook via OAuth 2.0 or import a season CSV export
                  to track <code>m / beat</code> efficiency.
                </p>
                <div className="mt-4 flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setConcept2ModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500 px-4 py-2 text-xs font-bold text-zinc-950 hover:bg-cyan-400"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Connect Concept2 / Import CSV
                  </button>
                </div>
              </div>
            ) : (
              <div className="h-[340px] w-full flex-1">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={cardioChartPoints}
                    margin={{ top: 12, right: 16, bottom: 8, left: 4 }}
                  >
                    <CartesianGrid stroke="#18181b" strokeDasharray="3 3" />
                    <XAxis
                      dataKey="ts"
                      type="number"
                      scale="time"
                      domain={computeTimeDomain(cardioChartPoints)}
                      tickFormatter={(ts) =>
                        new Date(Number(ts)).toLocaleDateString(undefined, {
                          month: 'short',
                          day: 'numeric',
                        })
                      }
                      stroke="#71717a"
                      fontSize={11}
                      minTickGap={28}
                    />
                    <YAxis
                      stroke="#71717a"
                      fontSize={11}
                      width={46}
                      domain={['auto', 'auto']}
                      tickFormatter={(v) => Number(v).toFixed(2)}
                    />
                    <Tooltip content={<CardioChartTooltip />} />
                    <Line
                      type="monotone"
                      dataKey="yieldVal"
                      name="Cardio Yield"
                      stroke="#22d3ee"
                      strokeWidth={2.5}
                      isAnimationActive={false}
                      dot={(props) => (
                        <CardioDot
                          {...props}
                          onSelect={(s) => setSelectedSession({ kind: 'cardio', summary: s })}
                        />
                      )}
                      activeDot={{ r: 6, strokeWidth: 0 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </section>
      </main>

      {/* Modals & Drawers */}
      <LiveEmomModal
        open={emomOpen}
        templates={templates}
        initialTemplateId={emomDefaultTpl}
        onClose={() => setEmomOpen(false)}
        onSessionSaved={(saved: StrengthSessionDetail) => {
          setStrengthSessions((prev) => [...prev, saved]);
        }}
      />

      <ConfigureWorkoutsModal
        open={configureOpen}
        templates={templates}
        settings={settings}
        onClose={() => setConfigureOpen(false)}
        onUpdated={(data) => {
          if (data.templates) setTemplates(data.templates);
          if (data.settings) setSettings(data.settings);
        }}
      />

      <Concept2Modal
        open={concept2ModalOpen}
        settings={settings}
        onClose={() => setConcept2ModalOpen(false)}
        onDataUpdated={(data) => {
          setSettings(data.settings);
          if (data.cardioSessions) setCardioSessions(data.cardioSessions);
        }}
      />

      <SessionDetailDrawer
        target={selectedSession}
        onClose={() => setSelectedSession(null)}
        onStrengthUpdated={(updated) => {
          setStrengthSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          setSelectedSession({ kind: 'strength', summary: updated });
        }}
        onStrengthDeleted={(id) => {
          setStrengthSessions((prev) => prev.filter((s) => s.id !== id));
        }}
        onCardioUpdated={(updated) => {
          setCardioSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          setSelectedSession({ kind: 'cardio', summary: updated });
        }}
        onCardioDeleted={(id) => {
          setCardioSessions((prev) => prev.filter((s) => s.id !== id));
        }}
      />
    </div>
  );
}

// Custom Dot Renderers & Tooltips

interface DotRenderProps {
  cx?: number;
  cy?: number;
  value?: number | null;
  payload?: { session: StrengthSessionSummary };
  color: string;
  onSelect: (s: StrengthSessionSummary) => void;
}

function StrengthDot({ cx, cy, value, payload, color, onSelect }: DotRenderProps) {
  if (cx === undefined || cy === undefined || value === null || value === undefined || !payload) {
    return null;
  }
  const s = payload.session;
  return (
    <circle
      cx={cx}
      cy={cy}
      r={s.isPartial ? 5.5 : 5}
      fill={s.isPartial ? '#09090b' : color}
      stroke={s.isPartial ? '#fbbf24' : '#09090b'}
      strokeWidth={2}
      className="cursor-pointer transition-transform hover:scale-125"
      onClick={() => onSelect(s)}
    />
  );
}

interface CardioDotProps {
  cx?: number;
  cy?: number;
  value?: number | null;
  payload?: { session: CardioSessionSummary };
  onSelect: (s: CardioSessionSummary) => void;
}

function CardioDot({ cx, cy, value, payload, onSelect }: CardioDotProps) {
  if (cx === undefined || cy === undefined || value === null || value === undefined || !payload) {
    return null;
  }
  const s = payload.session;
  const fill = s.category === 'intervals' ? '#a78bfa' : '#22d3ee';
  return (
    <circle
      cx={cx}
      cy={cy}
      r={5}
      fill={fill}
      stroke="#09090b"
      strokeWidth={2}
      className="cursor-pointer transition-transform hover:scale-125"
      onClick={() => onSelect(s)}
    />
  );
}

function StrengthChartTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload: { session: StrengthSessionSummary } }>;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const s = payload[0].payload.session;
  return (
    <div className="rounded-xl border border-zinc-700 bg-zinc-950/95 p-3.5 text-xs shadow-xl">
      <div className="flex items-center justify-between gap-4">
        <span className="font-bold text-white">{s.templateNameSnapshot}</span>
        {s.isPartial && (
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
            PARTIAL
          </span>
        )}
      </div>
      <div className="mt-0.5 text-[11px] text-zinc-400">
        {new Date(s.startedAt).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })}
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-x-5 gap-y-1 border-t border-zinc-800 pt-2">
        <span className="text-zinc-400">Yield:</span>
        <span className="text-right font-mono font-bold text-emerald-400">
          {s.yieldLbsPerBeat.toFixed(3)} lbs/beat
        </span>
        <span className="text-zinc-400">Tonnage:</span>
        <span className="text-right font-mono text-zinc-200">
          {Math.round(s.totalTonnageLbs).toLocaleString()} lbs
        </span>
        <span className="text-zinc-400">Avg HR:</span>
        <span className="text-right font-mono text-zinc-200">{s.avgHr.toFixed(1)} bpm</span>
        <span className="text-zinc-400">Total Beats:</span>
        <span className="text-right font-mono text-zinc-200">
          {Math.round(s.totalHeartbeats).toLocaleString()}
        </span>
        <span className="text-zinc-400">Duration:</span>
        <span className="text-right font-mono text-zinc-200">
          {formatDuration(s.wallDurationSeconds)}
        </span>
      </div>
    </div>
  );
}

function CardioChartTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload: { session: CardioSessionSummary } }>;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const s = payload[0].payload.session;
  return (
    <div className="rounded-xl border border-zinc-700 bg-zinc-950/95 p-3.5 text-xs shadow-xl">
      <div className="flex items-center justify-between gap-4">
        <span className="font-bold text-white">
          {s.workDistanceM.toLocaleString()}m ({s.workoutType})
        </span>
        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-300">
          {s.category === 'intervals' ? 'Intervals' : 'Steady'}
        </span>
      </div>
      <div className="mt-0.5 text-[11px] text-zinc-400">
        {new Date(s.performedAt).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })}
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-x-5 gap-y-1 border-t border-zinc-800 pt-2">
        <span className="text-zinc-400">Yield:</span>
        <span className="text-right font-mono font-bold text-cyan-400">
          {s.yieldMPerBeat?.toFixed(3)} m/beat
        </span>
        <span className="text-zinc-400">Pace:</span>
        <span className="text-right font-mono text-zinc-200">
          {formatSplitPace500m(s.workDistanceM, s.workTimeTenths)}
        </span>
        <span className="text-zinc-400">Duration:</span>
        <span className="text-right font-mono text-zinc-200">
          {formatDuration(Math.round(s.workTimeTenths / 10))}
        </span>
        <span className="text-zinc-400">Avg HR:</span>
        <span className="text-right font-mono text-zinc-200">{s.avgHr} bpm</span>
        <span className="text-zinc-400">Total Beats:</span>
        <span className="text-right font-mono text-zinc-200">
          {s.totalHeartbeats ? Math.round(s.totalHeartbeats).toLocaleString() : '—'}
        </span>
      </div>
    </div>
  );
}
