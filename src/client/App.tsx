import React, { useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Activity,
  Download,
  Dumbbell,
  Play,
  RefreshCw,
  Settings,
  ShieldAlert,
  Trash2,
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
import type {
  RecoveredJournalSession,
  RecoveredMindSession,
  RecoveredStrengthSession,
} from '../shared/journal.ts';
import {
  computeCardioKpi,
  computeStrengthKpi,
  filterByDateRange,
  filterCardioSessions,
  formatDaysAgo,
  formatDuration,
  formatShortCardioDesc,
  formatShortStrengthDesc,
} from '../shared/metrics.ts';
import type {
  CardioCategoryFilter,
  CardioDurationBucket,
  CardioSessionSummary,
  DateRangeFilter,
  MindSessionDetail,
  MindSessionMode,
  MindSessionSummary,
  SettingsPublic,
  StrengthFilterTemplate,
  StrengthSessionDetail,
  StrengthSessionSummary,
  TemplateId,
  WorkoutTemplate,
} from '../shared/types.ts';
import { AccountMenu } from './components/AccountMenu.tsx';
import { ActivityRibbon } from './components/ActivityRibbon.tsx';
import { AuthGate } from './components/AuthGate.tsx';
import { Concept2Modal } from './components/Concept2Modal.tsx';
import { ConfigureWorkoutsModal } from './components/ConfigureWorkoutsModal.tsx';
import { KpiStrip } from './components/KpiStrip.tsx';
import { LiveEmomModal } from './components/LiveEmomModal.tsx';
import { MindBreathDashboard } from './components/MindBreathDashboard.tsx';
import { MindBreathModal } from './components/MindBreathModal.tsx';
import {
  formatSplitPace500m,
  SessionDetailDrawer,
} from './components/SessionDetailDrawer.tsx';
import type { SelectedSessionTarget } from './components/SessionDetailDrawer.tsx';
import { api, setDataClient } from './lib/api.ts';
import { observeAuthUser, signOutUser } from './lib/firebase.ts';
import { createFirebaseDataClient } from './lib/firebaseDataClient.ts';
import {
  deleteLocalJournal,
  listLocalRecoveredJournals,
  mergePendingJournals,
  readLocalRawNdjson,
  setJournalUser,
} from './lib/workoutJournal.ts';

const DATE_RANGES: DateRangeFilter[] = ['30D', '90D', '6M', 'ALL'];

export function App() {
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);

  useEffect(() => {
    return observeAuthUser((user) => {
      if (user) {
        setJournalUser(user.uid);
        setDataClient(createFirebaseDataClient(user));
      } else {
        setJournalUser(null);
      }
      setAuthUser(user);
      setAuthReady(true);
    });
  }, []);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-zinc-950 text-zinc-300 flex items-center justify-center">
        <div className="flex items-center gap-3 text-sm font-medium text-zinc-400">
          <Activity className="h-5 w-5 animate-pulse text-emerald-400" />
          <span>Connecting to Ergon…</span>
        </div>
      </div>
    );
  }

  if (!authUser) {
    return <AuthGate />;
  }

  return <AuthenticatedErgonApp key={authUser.uid} user={authUser} />;
}

function AuthenticatedErgonApp({ user }: { user: User }) {
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  const [settings, setSettings] = useState<SettingsPublic | null>(null);
  const [templates, setTemplates] = useState<WorkoutTemplate[]>([]);
  const [strengthSessions, setStrengthSessions] = useState<StrengthSessionSummary[]>([]);
  const [cardioSessions, setCardioSessions] = useState<CardioSessionSummary[]>([]);
  const [mindSessions, setMindSessions] = useState<MindSessionSummary[]>([]);
  const [activeView, setActiveView] = useState<'conditioning' | 'mind'>('conditioning');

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
  const [recoveredStrength, setRecoveredStrength] = useState<RecoveredStrengthSession | null>(null);
  const [mindModalOpen, setMindModalOpen] = useState(false);
  const [mindModalMode, setMindModalMode] = useState<MindSessionMode>('breath');
  const [recoveredMind, setRecoveredMind] = useState<RecoveredMindSession | null>(null);
  const [configureOpen, setConfigureOpen] = useState(false);
  const [concept2ModalOpen, setConcept2ModalOpen] = useState(false);
  const [selectedSession, setSelectedSession] = useState<SelectedSessionTarget>(null);

  // Unsaved workout raw-journal recovery state
  const [pendingJournals, setPendingJournals] = useState<RecoveredJournalSession[]>([]);
  const [confirmDiscardJournalId, setConfirmDiscardJournalId] = useState<string | null>(null);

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
        setMindSessions(data.mindSessions);
        setPendingJournals(
          mergePendingJournals(data.pendingJournals ?? [], listLocalRecoveredJournals()),
        );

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
          setBootError(err instanceof Error ? err.message : 'Failed to load Ergon API');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const refreshPendingJournals = async () => {
    const serverJournals = await api.listPendingJournals().catch(() => []);
    setPendingJournals(mergePendingJournals(serverJournals, listLocalRecoveredJournals()));
  };

  const handleDownloadJournalRaw = (journalId: string) => {
    const localRaw = readLocalRawNdjson(journalId);
    if (localRaw) {
      const blob = new Blob([localRaw], { type: 'application/x-ndjson;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${journalId}.ndjson`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      return;
    }
    window.open(`/api/journals/${encodeURIComponent(journalId)}/raw`, '_blank', 'noopener');
  };

  const handleDiscardPendingJournal = async (journalId: string) => {
    deleteLocalJournal(journalId);
    await api.deleteJournal(journalId).catch(() => undefined);
    setConfirmDiscardJournalId(null);
    await refreshPendingJournals();
  };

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

  const strengthVisibleAllDates = useMemo(
    () =>
      strengthSessions
        .filter((s) => (showSim ? true : !s.isSimulated))
        .filter((s) =>
          strengthTemplateFilter === 'ALL' ? true : s.templateId === strengthTemplateFilter,
        )
        .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()),
    [strengthSessions, showSim, strengthTemplateFilter],
  );

  const strengthChartPoints = useMemo(() => {
    const inRange = filterByDateRange(
      strengthVisibleAllDates,
      (s) => s.startedAt,
      strengthDateRange,
    );
    return inRange.map((s) => ({
      ts: new Date(s.startedAt).getTime(),
      yieldA: s.templateId === 'A' ? s.yieldLbsPerBeat : null,
      yieldB: s.templateId === 'B' ? s.yieldLbsPerBeat : null,
      session: s,
    }));
  }, [strengthVisibleAllDates, strengthDateRange]);

  const recentStrengthItems = useMemo(
    () =>
      [...strengthVisibleAllDates]
        .reverse()
        .slice(0, 3)
        .map((s) => ({
          id: s.id,
          desc: formatShortStrengthDesc(s),
          daysAgo: formatDaysAgo(s.startedAt),
          dotColor: s.isPartial
            ? 'bg-amber-400'
            : s.templateId === 'B'
              ? 'bg-sky-400'
              : 'bg-emerald-400',
          onClick: () => setSelectedSession({ kind: 'strength', summary: s }),
        })),
    [strengthVisibleAllDates],
  );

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

  const recentCardioItems = useMemo(
    () =>
      [...cardioMatchingAllDates]
        .sort((a, b) => new Date(b.performedAt).getTime() - new Date(a.performedAt).getTime())
        .slice(0, 3)
        .map((s) => ({
          id: s.id,
          desc: formatShortCardioDesc(s),
          daysAgo: formatDaysAgo(s.performedAt),
          dotColor: s.category === 'intervals' ? 'bg-violet-400' : 'bg-cyan-400',
          onClick: () => setSelectedSession({ kind: 'cardio', summary: s }),
        })),
    [cardioMatchingAllDates],
  );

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
          Loading your Ergon workouts...
        </div>
      </div>
    );
  }

  if (bootError || !settings) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-6">
        <div className="max-w-md rounded-2xl border border-rose-500/40 bg-rose-950/20 p-6 text-sm text-rose-200">
          <div className="font-semibold text-rose-100">Unable to load your Ergon data</div>
          <p className="mt-2 text-xs text-rose-200/80">{bootError}</p>
          <p className="mt-3 text-xs text-zinc-400">
            Check your internet connection or try reloading. If the issue persists, sign out and
            sign back in.
          </p>
          <div className="mt-4 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-zinc-200"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-800"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col text-zinc-100">
      {/* Top Navigation & Action Bar — Option C (Editorial Athletic) */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/70 bg-zinc-950/80 backdrop-blur-xl">
        <div className="mx-auto flex h-[72px] max-w-[1680px] items-center justify-between gap-4 px-6">
          {/* Brand + View Switcher */}
          <div className="flex items-center gap-4 min-w-0">
            <div className="flex items-center gap-3 min-w-0">
              <span className="relative flex h-2.5 w-2.5 shrink-0">
                <span
                  className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${
                    activeView === 'mind' ? 'bg-teal-400' : 'bg-emerald-400'
                  }`}
                />
                <span
                  className={`relative inline-flex h-2.5 w-2.5 rounded-full ${
                    activeView === 'mind' ? 'bg-teal-400' : 'bg-emerald-400'
                  }`}
                />
              </span>
              <span className="text-2xl font-black tracking-tight text-white truncate">Ergon</span>
              <span className="hidden rounded-full border border-zinc-800 bg-zinc-900/60 px-3 py-0.5 text-xs font-medium text-zinc-400 xl:inline-block">
                Performance Lab
              </span>
            </div>

            <nav
              aria-label="Primary dashboard view"
              className="inline-flex rounded-full border border-zinc-800 bg-zinc-900/80 p-1 text-sm"
            >
              <button
                type="button"
                onClick={() => setActiveView('conditioning')}
                className={`rounded-full px-4 py-1 font-semibold transition ${
                  activeView === 'conditioning'
                    ? 'bg-zinc-800 text-white shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Conditioning
              </button>
              <button
                type="button"
                onClick={() => setActiveView('mind')}
                className={`rounded-full px-4 py-1 font-semibold transition ${
                  activeView === 'mind'
                    ? 'bg-zinc-800 text-teal-200 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Mind &amp; Breath
              </button>
            </nav>
          </div>

          {/* Primary Top-Bar Actions */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {activeView === 'conditioning' && (
              <>
                <button
                  type="button"
                  disabled={syncingC2}
                  onClick={handleSyncButtonClick}
                  className="inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-zinc-300 transition hover:bg-zinc-900 hover:text-white disabled:opacity-50"
                  title={
                    settings.concept2Connected
                      ? `Incremental fetch from Concept2 Logbook API${
                          settings.concept2LastSyncedAt
                            ? ` (last synced ${new Date(settings.concept2LastSyncedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })})`
                            : ''
                        }`
                      : 'Connect Concept2 OAuth or import CSV'
                  }
                >
                  <RefreshCw
                    className={`h-4 w-4 text-cyan-400 ${syncingC2 ? 'animate-spin' : ''}`}
                  />
                  <span>Sync Concept2</span>
                </button>

                <button
                  type="button"
                  onClick={() => setConfigureOpen(true)}
                  className="inline-flex items-center rounded-full px-4 py-2 text-sm font-medium text-zinc-300 transition hover:bg-zinc-900 hover:text-white"
                >
                  Workouts
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setConcept2ModalOpen(true)}
              aria-label="Settings, Concept2 OAuth & CSV"
              title="Settings, Concept2 OAuth, CSV & Simulator toggle"
              className="rounded-full p-2.5 text-zinc-400 transition hover:bg-zinc-900 hover:text-white"
            >
              <Settings className="h-[18px] w-[18px]" />
            </button>

            {activeView === 'conditioning' ? (
              <button
                type="button"
                onClick={() => {
                  setRecoveredStrength(null);
                  setEmomDefaultTpl(strengthTemplateFilter === 'B' ? 'B' : 'A');
                  setEmomOpen(true);
                }}
                className="ml-1 inline-flex items-center gap-2 rounded-full bg-white px-5 py-2 text-sm font-bold text-zinc-950 shadow-sm transition hover:bg-emerald-300"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                <span>Start Strength</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setRecoveredMind(null);
                  setMindModalMode('breath');
                  setMindModalOpen(true);
                }}
                className="ml-1 inline-flex items-center gap-2 rounded-full bg-white px-5 py-2 text-sm font-bold text-zinc-950 shadow-sm transition hover:bg-teal-300"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                <span>Start Breath / Sit</span>
              </button>
            )}
            <AccountMenu
              user={user}
              onBeforeSignOut={() => {
                setSelectedSession(null);
                setEmomOpen(false);
                setMindModalOpen(false);
                setConfigureOpen(false);
                setConcept2ModalOpen(false);
              }}
            />
          </div>
        </div>

        {bannerMsg && (
          <div
            className={`border-t px-6 py-2.5 text-sm flex items-center justify-between ${
              bannerMsg.type === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
            }`}
          >
            <span>{bannerMsg.text}</span>
            <button
              type="button"
              onClick={() => setBannerMsg(null)}
              className="text-xs font-medium text-zinc-400 hover:text-white"
            >
              Dismiss
            </button>
          </div>
        )}
      </header>

      {/* Unsaved Workout Telemetry Recovery Banner */}
      {pendingJournals.length > 0 && (
        <div className="mx-auto w-full max-w-[1680px] px-6 pt-4">
          <div className="rounded-2xl border border-amber-500/45 bg-amber-500/[0.08] p-4 shadow-lg">
            <div className="flex items-center gap-2.5 text-sm font-semibold text-amber-200">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
              <span>
                {pendingJournals.length === 1
                  ? '1 Unsaved Session Preserved in Raw Event Log'
                  : `${pendingJournals.length} Unsaved Sessions Preserved in Raw Event Log`}
              </span>
            </div>
            <div className="mt-3 space-y-2.5">
              {pendingJournals.map((j) => {
                const title =
                  j.kind === 'strength'
                    ? j.templateNameSnapshot
                    : j.mode === 'meditation'
                      ? 'Open Meditation'
                      : 'Breath Biofeedback';
                const details =
                  j.kind === 'strength'
                    ? `${formatDuration(j.wallDurationSeconds)} · ${j.completedRounds}/${j.plannedRounds} rounds · ${j.sampleCount.toLocaleString()} HR samples${
                        j.previewAvgHr ? ` · Avg ${j.previewAvgHr.toFixed(0)} bpm` : ''
                      }`
                    : `${formatDuration(j.actualDurationSeconds)} · ${j.sampleCount.toLocaleString()} RR beats`;
                const isConfirming = confirmDiscardJournalId === j.journalId;
                return (
                  <div
                    key={j.journalId}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/25 bg-zinc-950/75 px-4 py-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-zinc-100">{title}</span>
                        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-amber-300">
                          {j.wasInterrupted ? 'Interrupted' : 'Unsaved'}
                        </span>
                        {j.isSimulated && (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] font-medium text-zinc-400">
                            Simulated
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-zinc-400">
                        Started{' '}
                        {new Date(j.startedAt).toLocaleString(undefined, {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}{' '}
                        · <span className="font-mono text-zinc-300">{details}</span>
                      </div>
                      {j.lastSaveError && (
                        <div className="text-xs text-rose-300">
                          Last save error: {j.lastSaveError}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          if (j.kind === 'strength') {
                            setRecoveredStrength(j);
                            setEmomOpen(true);
                          } else {
                            setRecoveredMind(j);
                            setMindModalOpen(true);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-bold text-zinc-950 transition hover:bg-emerald-400"
                      >
                        Review &amp; Save
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadJournalRaw(j.journalId)}
                        title="Download raw NDJSON event log"
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-600 hover:text-white"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Raw Log
                      </button>
                      {!isConfirming ? (
                        <button
                          type="button"
                          onClick={() => setConfirmDiscardJournalId(j.journalId)}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 text-xs font-medium text-zinc-400 transition hover:border-rose-500/40 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Discard
                        </button>
                      ) : (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleDiscardPendingJournal(j.journalId)}
                            className="rounded-lg bg-rose-500 px-2.5 py-1.5 text-xs font-bold text-zinc-950 hover:bg-rose-400"
                          >
                            Confirm Discard
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDiscardJournalId(null)}
                            className="rounded-lg border border-zinc-700 px-2 py-1.5 text-xs text-zinc-300 hover:text-white"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Shared 4-Week Activity Overview (3 × 28 Telemetry Ribbon) */}
      <div className="mx-auto w-full max-w-[1680px] px-6 pt-5">
        <ActivityRibbon
          strengthSessions={strengthSessions}
          cardioSessions={cardioSessions}
          mindSessions={mindSessions}
          showSimulated={showSim}
          onSelectSession={(target) => setSelectedSession(target)}
        />
      </div>

      {/* Main 50% / 50% Vertically Split Desktop Dashboard */}
      {activeView === 'mind' ? (
        <MindBreathDashboard
          mindSessions={mindSessions}
          showSimulated={showSim}
          onStartMode={(m) => {
            setRecoveredMind(null);
            setMindModalMode(m);
            setMindModalOpen(true);
          }}
          onSelectSession={(s) => setSelectedSession({ kind: 'mind', summary: s })}
        />
      ) : (
      <main className="mx-auto grid w-full max-w-[1680px] items-start grid-cols-1 gap-6 px-6 pb-6 pt-5 lg:grid-cols-2">
        {/* LEFT PANEL — STRENGTH (lbs / beat) */}
        <section className="relative overflow-hidden flex flex-col rounded-3xl border border-zinc-800/80 bg-gradient-to-b from-zinc-900/70 via-zinc-950/90 to-zinc-950 p-6 shadow-[0_20px_50px_-24px_rgba(0,0,0,0.9)]">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-emerald-400/50 to-transparent"
          />

          {/* Panel Header & Filters */}
          <div className="space-y-4 pb-5 border-b border-zinc-800/75">
            <div className="flex items-center gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                <Dumbbell className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-lg font-bold tracking-tight text-white">
                  Strength Efficiency
                </h2>
                <div className="text-sm text-zinc-400">
                  EMOM tonnage per heartbeat (<code className="text-emerald-300 font-mono text-xs">lbs / beat</code>)
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              {/* Template Filter */}
              <div className="inline-flex rounded-xl border border-zinc-800 bg-zinc-900/80 p-1 text-[13px]">
                {(['ALL', 'A', 'B'] as StrengthFilterTemplate[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setStrengthTemplateFilter(f)}
                    className={`rounded-lg px-3 py-1 font-semibold transition ${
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
              <div className="inline-flex rounded-xl border border-zinc-800 bg-zinc-900/80 p-1 text-xs">
                {DATE_RANGES.map((dr) => (
                  <button
                    key={dr}
                    type="button"
                    onClick={() => setStrengthDateRange(dr)}
                    className={`rounded-lg px-2.5 py-1 font-mono font-semibold transition ${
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
          <div className="mt-5">
            <KpiStrip
              kpi={strengthKpi}
              unit="lbs / beat"
              accent="emerald"
              baselineContextNote="same-template session(s)"
            />
          </div>

          {/* Legend when both A & B shown */}
          <div className="mt-5 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
            <div className="flex items-center gap-4">
              {(strengthTemplateFilter === 'ALL' || strengthTemplateFilter === 'A') && (
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <span className="h-2.5 w-2.5 rounded-full bg-emerald-400" />
                  Workout A
                </span>
              )}
              {(strengthTemplateFilter === 'ALL' || strengthTemplateFilter === 'B') && (
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <span className="h-2.5 w-2.5 rounded-full bg-sky-400" />
                  Workout B
                </span>
              )}
              <span className="inline-flex items-center gap-1.5 text-zinc-500">
                <span className="h-2.5 w-2.5 rounded-full border-2 border-amber-400 bg-zinc-950" />
                Partial
              </span>
            </div>
            <span className="text-xs text-zinc-500">Click any point for 1Hz HR</span>
          </div>

          {/* Strength Time-Series Chart (Compact) */}
          <div className="mt-3 h-[215px] rounded-2xl border border-zinc-800/75 bg-zinc-950/85 p-4 flex flex-col">
            {strengthChartPoints.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center text-center px-4">
                <Dumbbell className="h-7 w-7 text-zinc-700" />
                <div className="mt-2.5 text-sm font-semibold text-zinc-300">
                  No strength sessions recorded in this view
                </div>
                <div className="mt-3.5 flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setEmomOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-bold text-zinc-950 hover:bg-emerald-400"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Launch EMOM Runner
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigureOpen(true)}
                    className="rounded-full border border-zinc-800 bg-zinc-900 px-4 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-700"
                  >
                    Review Workout A &amp; B
                  </button>
                </div>
              </div>
            ) : (
              <div className="h-full w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={strengthChartPoints}
                    margin={{ top: 8, right: 12, bottom: 4, left: 0 }}
                  >
                    <CartesianGrid stroke="#27272a" strokeOpacity={0.5} strokeDasharray="3 3" />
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
                      fontSize={12}
                      minTickGap={30}
                    />
                    <YAxis
                      stroke="#71717a"
                      fontSize={12}
                      width={48}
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
                        dot={({ key, ...dotProps }: DotRenderProps & { key?: React.Key }) => (
                          <StrengthDot
                            key={key}
                            {...dotProps}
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
                        dot={({ key, ...dotProps }: DotRenderProps & { key?: React.Key }) => (
                          <StrengthDot
                            key={key}
                            {...dotProps}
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

          {/* Past 3 Strength Workouts */}
          <RecentWorkoutsSection
            items={recentStrengthItems}
            emptyLabel="No strength workouts logged yet"
          />
        </section>

        {/* RIGHT PANEL — CARDIO (m / beat) */}
        <section className="relative overflow-hidden flex flex-col rounded-3xl border border-zinc-800/80 bg-gradient-to-b from-zinc-900/70 via-zinc-950/90 to-zinc-950 p-6 shadow-[0_20px_50px_-24px_rgba(0,0,0,0.9)]">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/50 to-transparent"
          />

          {/* Panel Header & Filters */}
          <div className="space-y-4 pb-5 border-b border-zinc-800/75">
            <div className="flex items-center gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-400 border border-cyan-500/30">
                <Waves className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-lg font-bold tracking-tight text-white">
                  Cardio Efficiency
                </h2>
                <div className="flex flex-wrap items-center gap-2 text-sm text-zinc-400">
                  <span>
                    Concept2 RowErg (<code className="text-cyan-300 font-mono text-xs">m / beat</code>)
                  </span>
                  {settings.skippedNoHrCount > 0 && (
                    <span className="text-xs text-zinc-500">
                      • {settings.skippedNoHrCount} skipped (no HR)
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {/* Steady State vs Intervals */}
                <div className="inline-flex rounded-xl border border-zinc-800 bg-zinc-900/80 p-1 text-[13px]">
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
                      className={`rounded-lg px-2.5 py-1 font-semibold transition disabled:opacity-30 ${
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
                  className={`rounded-xl border px-3 py-1.5 text-[13px] font-semibold transition ${
                    zone2Only
                      ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300'
                      : 'border-zinc-800 bg-zinc-900/80 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Zone 2 ≤{settings.maxZone2Hr}
                </button>

                {/* Duration Bucket */}
                <select
                  aria-label="Filter cardio duration bucket"
                  value={cardioDurationFilter}
                  onChange={(e) => setCardioDurationFilter(e.target.value as CardioDurationBucket)}
                  className="rounded-xl border border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5 text-[13px] font-medium text-zinc-300"
                >
                  <option value="ALL">Any Duration</option>
                  <option value="UNDER_20M">&lt; 20 min</option>
                  <option value="20M_TO_45M">20–45 min</option>
                  <option value="OVER_45M">45+ min</option>
                </select>
              </div>

              {/* Date Range */}
              <div className="inline-flex rounded-xl border border-zinc-800 bg-zinc-900/80 p-1 text-xs">
                {DATE_RANGES.map((dr) => (
                  <button
                    key={dr}
                    type="button"
                    onClick={() => setCardioDateRange(dr)}
                    className={`rounded-lg px-2.5 py-1 font-mono font-semibold transition ${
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
          <div className="mt-5">
            <KpiStrip
              kpi={cardioKpi}
              unit="m / beat"
              accent="cyan"
              baselineContextNote="matching row(s)"
            />
          </div>

          {/* Cardio Legend */}
          <div className="mt-5 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
            <div className="flex items-center gap-4">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span className="h-2.5 w-2.5 rounded-full bg-cyan-400" />
                Steady State
              </span>
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span className="h-2.5 w-2.5 rounded-full bg-violet-400" />
                Intervals
              </span>
            </div>
            <span className="text-xs text-zinc-500">Click any point for details</span>
          </div>

          {/* Cardio Time-Series Chart (Compact) */}
          <div className="mt-3 h-[215px] rounded-2xl border border-zinc-800/75 bg-zinc-950/85 p-4 flex flex-col">
            {cardioChartPoints.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center text-center px-4">
                <Waves className="h-7 w-7 text-zinc-700" />
                <div className="mt-2.5 text-sm font-semibold text-zinc-300">
                  No Concept2 RowErg workouts in this view
                </div>
                <div className="mt-3.5 flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setConcept2ModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-full bg-cyan-500 px-4 py-1.5 text-xs font-bold text-zinc-950 hover:bg-cyan-400"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Connect Concept2 / Import CSV
                  </button>
                </div>
              </div>
            ) : (
              <div className="h-full w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={cardioChartPoints}
                    margin={{ top: 8, right: 12, bottom: 4, left: 0 }}
                  >
                    <CartesianGrid stroke="#27272a" strokeOpacity={0.5} strokeDasharray="3 3" />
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
                      fontSize={12}
                      minTickGap={30}
                    />
                    <YAxis
                      stroke="#71717a"
                      fontSize={12}
                      width={48}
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
                      dot={({ key, ...dotProps }: CardioDotProps & { key?: React.Key }) => (
                        <CardioDot
                          key={key}
                          {...dotProps}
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

          {/* Past 3 Cardio Workouts */}
          <RecentWorkoutsSection
            items={recentCardioItems}
            emptyLabel="No Concept2 workouts synced yet"
          />
        </section>
      </main>
      )}

      {/* Modals & Drawers */}
      <LiveEmomModal
        open={emomOpen}
        templates={templates}
        initialTemplateId={emomDefaultTpl}
        recoveredSession={recoveredStrength}
        onClose={() => {
          setEmomOpen(false);
          setRecoveredStrength(null);
          void refreshPendingJournals();
        }}
        onSessionSaved={(saved: StrengthSessionDetail) => {
          setStrengthSessions((prev) => [...prev, saved]);
          setRecoveredStrength(null);
          void refreshPendingJournals();
        }}
        onJournalChanged={() => {
          void refreshPendingJournals();
        }}
      />

      <MindBreathModal
        open={mindModalOpen}
        initialMode={mindModalMode}
        settings={settings}
        recoveredSession={recoveredMind}
        onClose={() => {
          setMindModalOpen(false);
          setRecoveredMind(null);
          void refreshPendingJournals();
        }}
        onSessionSaved={(saved: MindSessionDetail, updatedSettings?: SettingsPublic) => {
          setMindSessions((prev) => [...prev, saved]);
          if (updatedSettings) setSettings(updatedSettings);
          setRecoveredMind(null);
          void refreshPendingJournals();
        }}
        onJournalChanged={() => {
          void refreshPendingJournals();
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
        onMindUpdated={(updated) => {
          setMindSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          setSelectedSession({ kind: 'mind', summary: updated });
        }}
        onMindDeleted={(id) => {
          setMindSessions((prev) => prev.filter((s) => s.id !== id));
        }}
      />
    </div>
  );
}

// Recent 3 Workouts Section (<short desc of workout>....<days ago>)

interface RecentWorkoutRow {
  id: string;
  desc: string;
  daysAgo: string;
  dotColor: string;
  onClick: () => void;
}

function RecentWorkoutsSection({
  items,
  emptyLabel,
}: {
  items: RecentWorkoutRow[];
  emptyLabel: string;
}) {
  return (
    <div className="mt-4 rounded-2xl border border-zinc-800/75 bg-zinc-900/35 px-4 py-3.5">
      <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
        Past 3 Workouts
      </div>
      {items.length === 0 ? (
        <div className="py-1 text-sm text-zinc-500">{emptyLabel}</div>
      ) : (
        <ul className="space-y-1">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                onClick={item.onClick}
                className="group flex w-full items-baseline gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-zinc-800/60"
              >
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 shrink-0 self-center rounded-full ${item.dotColor}`}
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
    <div className="rounded-xl border border-zinc-700 bg-zinc-950/95 p-4 text-sm shadow-2xl">
      <div className="flex items-center justify-between gap-4">
        <span className="font-bold text-white">{s.templateNameSnapshot}</span>
        {s.isPartial && (
          <span className="rounded bg-amber-500/20 px-2 py-0.5 text-xs font-bold text-amber-300">
            PARTIAL
          </span>
        )}
      </div>
      <div className="mt-0.5 text-xs text-zinc-400">
        {new Date(s.startedAt).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1.5 border-t border-zinc-800 pt-2.5 text-[13px]">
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
    <div className="rounded-xl border border-zinc-700 bg-zinc-950/95 p-4 text-sm shadow-2xl">
      <div className="flex items-center justify-between gap-4">
        <span className="font-bold text-white">
          {s.workDistanceM.toLocaleString()}m ({s.workoutType})
        </span>
        <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs font-semibold text-cyan-300">
          {s.category === 'intervals' ? 'Intervals' : 'Steady'}
        </span>
      </div>
      <div className="mt-0.5 text-xs text-zinc-400">
        {new Date(s.performedAt).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1.5 border-t border-zinc-800 pt-2.5 text-[13px]">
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
