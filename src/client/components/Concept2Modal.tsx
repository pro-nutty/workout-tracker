import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  Link2Off,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import type { CardioSessionSummary, SettingsPublic } from '../../shared/types.ts';
import { api } from '../lib/api.ts';

interface Concept2ModalProps {
  open: boolean;
  settings: SettingsPublic;
  onClose: () => void;
  onDataUpdated: (payload: {
    settings: SettingsPublic;
    cardioSessions?: CardioSessionSummary[];
  }) => void;
}

export function Concept2Modal({
  open,
  settings,
  onClose,
  onDataUpdated,
}: Concept2ModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [clientId, setClientId] = useState(settings.concept2ClientId);
  const [clientSecret, setClientSecret] = useState('');
  const [environment, setEnvironment] = useState<'production' | 'development'>(
    settings.concept2Environment,
  );
  const [maxZone2Hr, setMaxZone2Hr] = useState(settings.maxZone2Hr);
  const [showSimulated, setShowSimulated] = useState(settings.showSimulated);

  const [busy, setBusy] = useState(false);
  const [copiedRedirect, setCopiedRedirect] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const redirectUri =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/concept2/callback`
      : 'http://localhost:5173/api/concept2/callback';

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setClientId(settings.concept2ClientId);
      setClientSecret('');
      setEnvironment(settings.concept2Environment);
      setMaxZone2Hr(settings.maxZone2Hr);
      setShowSimulated(settings.showSimulated);
      setStatusMessage(null);
      setErrorMessage(null);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, settings]);

  const handleCopyRedirect = async () => {
    try {
      await navigator.clipboard.writeText(redirectUri);
      setCopiedRedirect(true);
      setTimeout(() => setCopiedRedirect(false), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleSavePreferences = async () => {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const updated = await api.updateSettings({
        concept2ClientId: clientId,
        ...(clientSecret.trim() ? { concept2ClientSecret: clientSecret.trim() } : {}),
        concept2Environment: environment,
        maxZone2Hr,
        showSimulated,
      });
      onDataUpdated({ settings: updated });
      setClientSecret('');
      setStatusMessage('Settings saved.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setBusy(false);
    }
  };

  const handleConnectOAuth = async () => {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const updated = await api.updateSettings({
        concept2ClientId: clientId,
        ...(clientSecret.trim() ? { concept2ClientSecret: clientSecret.trim() } : {}),
        concept2Environment: environment,
        maxZone2Hr,
        showSimulated,
      });
      onDataUpdated({ settings: updated });
      const { authorizeUrl } = await api.getConcept2AuthUrl();
      window.location.href = authorizeUrl;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to start Concept2 OAuth flow');
      setBusy(false);
    }
  };

  const handleFullSync = async () => {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await api.syncConcept2(true);
      onDataUpdated({ settings: res.settings, cardioSessions: res.cardioSessions });
      setStatusMessage(
        `Backfill synced ${res.importedOrUpdated} workouts with HR (${res.skippedMissingHr} missing HR skipped).`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Concept2 sync failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      const updated = await api.disconnectConcept2();
      onDataUpdated({ settings: updated });
      setStatusMessage('Disconnected Concept2 OAuth tokens.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to disconnect');
    } finally {
      setBusy(false);
    }
  };

  const handleCsvFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const text = await file.text();
      const res = await api.importConcept2Csv(text);
      onDataUpdated({ settings: res.settings, cardioSessions: res.cardioSessions });
      setStatusMessage(
        `Imported ${res.importedOrUpdated} RowErg workouts from CSV (${res.skippedMissingHr} skipped without HR).`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'CSV import failed');
    } finally {
      setBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <dialog
      ref={dialogRef}
      closedby="any"
      aria-labelledby="concept2-modal-title"
      onClose={onClose}
      className="m-auto w-[min(720px,95vw)] max-h-[92vh] rounded-2xl border border-zinc-800 bg-zinc-950 text-zinc-100 shadow-2xl open:flex open:flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/60 px-6 py-4">
        <div>
          <h1 id="concept2-modal-title" className="text-lg font-semibold text-zinc-100">
            Concept2 Sync, CSV Import &amp; Settings
          </h1>
          <p className="text-xs text-zinc-400">
            Pull RowErg workouts via Concept2 Logbook OAuth 2.0 or upload a season CSV export.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Concept2 settings"
          className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-6 space-y-6">
        {/* OAuth 2.0 Section */}
        <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                1. Concept2 Logbook OAuth 2.0
              </h2>
              <p className="text-xs text-zinc-400">
                Create a free developer key at <code>log.concept2.com/developers/keys</code> with{' '}
                <code>results:read</code> scope.
              </p>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                settings.concept2Connected
                  ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border border-zinc-700 bg-zinc-800 text-zinc-400'
              }`}
            >
              {settings.concept2Connected ? 'Connected' : 'Not Connected'}
            </span>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-zinc-400">OAuth Callback / Redirect URI:</span>
              <button
                type="button"
                onClick={handleCopyRedirect}
                className="inline-flex items-center gap-1 text-sky-400 hover:text-sky-300"
              >
                <Copy className="h-3.5 w-3.5" />
                {copiedRedirect ? 'Copied!' : 'Copy URI'}
              </button>
            </div>
            <div className="mt-1 font-mono text-zinc-200 select-all break-all">{redirectUri}</div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="c2-client-id" className="block text-xs text-zinc-400">
                Client ID
              </label>
              <input
                id="c2-client-id"
                type="text"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="Concept2 OAuth Client ID"
                className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100"
              />
            </div>

            <div>
              <label htmlFor="c2-client-secret" className="block text-xs text-zinc-400">
                Client Secret{' '}
                {settings.hasConcept2ClientSecret && (
                  <span className="text-emerald-400">(Saved locally)</span>
                )}
              </label>
              <input
                id="c2-client-secret"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={
                  settings.hasConcept2ClientSecret
                    ? '•••••••••••••••• (leave blank to keep)'
                    : 'Concept2 OAuth Client Secret'
                }
                className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <label htmlFor="c2-env">Server:</label>
              <select
                id="c2-env"
                value={environment}
                onChange={(e) => setEnvironment(e.target.value as 'production' | 'development')}
                className="rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200"
              >
                <option value="production">log.concept2.com (Production)</option>
                <option value="development">log-dev.concept2.com (Dev)</option>
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {settings.concept2Connected && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleFullSync}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                    Full Historical Backfill
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleDisconnect}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:text-rose-300"
                  >
                    <Link2Off className="h-3.5 w-3.5" /> Disconnect
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={busy || !clientId.trim()}
                onClick={handleConnectOAuth}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-2 text-xs font-bold text-zinc-950 hover:bg-sky-400 disabled:opacity-40"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {settings.concept2Connected ? 'Reconnect OAuth' : 'Connect Concept2'}
              </button>
            </div>
          </div>
        </section>

        {/* CSV Fallback Section */}
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
          <div className="space-y-1">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
              <FileSpreadsheet className="h-4 w-4 text-sky-400" />
              2. Concept2 Season CSV Import (Fallback)
            </h2>
            <p className="text-xs text-zinc-400">
              Export your season CSV from Concept2 Logbook and upload it directly — deduplicated
              automatically.
            </p>
          </div>
          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              onChange={handleCsvFileChange}
              className="hidden"
              id="c2-csv-file"
            />
            <label
              htmlFor="c2-csv-file"
              className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-xs font-semibold text-zinc-100 hover:border-zinc-600 hover:bg-zinc-800"
            >
              <Upload className="h-4 w-4 text-sky-400" />
              Upload Concept2 CSV
            </label>
          </div>
        </section>

        {/* Zone 2 & Simulator Settings */}
        <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
          <h2 className="text-sm font-semibold text-zinc-100">
            3. Analytics &amp; Filter Preferences
          </h2>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <label htmlFor="zone2-hr-input" className="text-xs font-medium text-zinc-200">
                Max Zone 2 Heart Rate Ceiling (BPM)
              </label>
              <p className="text-xs text-zinc-400">
                Used when the Cardio panel&apos;s <strong>Zone 2 Only</strong> filter is active
                (Steady State rows with Avg HR ≤ ceiling).
              </p>
            </div>
            <input
              id="zone2-hr-input"
              type="number"
              min={80}
              max={220}
              value={maxZone2Hr}
              onChange={(e) => setMaxZone2Hr(Math.max(80, parseInt(e.target.value || '145', 10)))}
              className="w-24 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-sm text-zinc-100"
            />
          </div>

          <label className="flex items-center justify-between gap-4 border-t border-zinc-800/80 pt-3 cursor-pointer">
            <div>
              <div className="text-xs font-medium text-zinc-200">
                Show Simulated Strength Sessions on Chart (Dev Toggle)
              </div>
              <div className="text-xs text-zinc-400">
                Simulated sessions never affect your 30-day rolling baseline even when shown.
              </div>
            </div>
            <input
              type="checkbox"
              checked={showSimulated}
              onChange={(e) => setShowSimulated(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-700"
            />
          </label>
        </section>

        {statusMessage && (
          <p className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-200">
            {statusMessage}
          </p>
        )}
        {errorMessage && (
          <p className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
            {errorMessage}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-zinc-800 bg-zinc-900/60 px-6 py-4">
        <div className="text-xs text-zinc-500">
          {settings.skippedNoHrCount > 0
            ? `${settings.skippedNoHrCount} synced workout(s) missing HR hidden from charts`
            : 'All synced workouts with HR ready'}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-300 hover:bg-zinc-800"
          >
            Close
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={handleSavePreferences}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            <Check className="h-4 w-4" />
            Save Preferences
          </button>
        </div>
      </div>
    </dialog>
  );
}
