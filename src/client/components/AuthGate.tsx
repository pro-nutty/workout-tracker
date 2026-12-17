import React, { useState } from 'react';
import { Activity, AlertCircle, Dumbbell, Waves } from 'lucide-react';
import { signInWithApple, signInWithGoogle } from '../lib/firebase.ts';

function friendlyAuthError(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  switch (code) {
    case 'auth/popup-closed-by-user':
      return 'Sign-in was cancelled before completing.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the sign-in popup. Allow popups for this site and try again.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with this email using another sign-in provider. Sign in with your original provider instead.';
    case 'auth/operation-not-allowed':
      return 'This sign-in provider is not yet enabled in Firebase Auth Console.';
    case 'auth/unauthorized-domain':
      return 'This domain is not authorized for Firebase Authentication yet.';
    default:
      return err instanceof Error ? err.message : 'Unable to sign in. Please try again.';
  }
}

export function AuthGate() {
  const [busyProvider, setBusyProvider] = useState<'google' | 'apple' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleGoogle = async () => {
    setBusyProvider('google');
    setError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleApple = async () => {
    setBusyProvider('apple');
    setError(null);
    try {
      await signInWithApple();
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      setBusyProvider(null);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col items-center justify-center px-4 py-12">
      <div className="w-full max-w-md rounded-3xl border border-zinc-800/90 bg-zinc-900/60 p-8 shadow-2xl backdrop-blur">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
            <Activity className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-white">ERGON</h1>
            <p className="text-xs font-medium uppercase tracking-widest text-zinc-400">
              Work Per Heartbeat &amp; HRV Coherence
            </p>
          </div>
        </div>

        <p className="mt-5 text-sm leading-relaxed text-zinc-300">
          Track strength yield (<span className="font-mono text-emerald-300">lbs/beat</span>),
          Concept2 rowing efficiency (<span className="font-mono text-sky-300">m/beat</span>), and
          Polar RR-interval cardiac coherence across web and mobile.
        </p>

        <div className="mt-6 grid grid-cols-2 gap-2.5 text-xs text-zinc-400">
          <div className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3 py-2.5">
            <Dumbbell className="h-4 w-4 text-emerald-400 shrink-0" />
            <span>EMOM + Polar BLE</span>
          </div>
          <div className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3 py-2.5">
            <Waves className="h-4 w-4 text-violet-400 shrink-0" />
            <span>Mind &amp; Breath HRV</span>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-5 flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-950/40 px-3.5 py-3 text-xs text-rose-200"
          >
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <div className="mt-6 space-y-3">
          <button
            type="button"
            disabled={busyProvider !== null}
            onClick={handleGoogle}
            className="flex w-full items-center justify-center gap-3 rounded-xl bg-white px-4 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-60"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65Z"
              />
              <path
                fill="#34A853"
                d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.29v3.1A12 12 0 0 0 12 24Z"
              />
              <path
                fill="#FBBC05"
                d="M5.29 14.29a7.2 7.2 0 0 1 0-4.58v-3.1H1.29a12 12 0 0 0 0 10.78l4-3.1Z"
              />
              <path
                fill="#EA4335"
                d="M12 4.76c1.76 0 3.34.61 4.59 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.61l4 3.1c.94-2.84 3.59-4.95 6.71-4.95Z"
              />
            </svg>
            {busyProvider === 'google' ? 'Signing in with Google…' : 'Continue with Google'}
          </button>

          <button
            type="button"
            disabled={busyProvider !== null}
            onClick={handleApple}
            className="flex w-full items-center justify-center gap-3 rounded-xl border border-zinc-700 bg-zinc-950 px-4 py-3 text-sm font-semibold text-white transition hover:bg-zinc-800 disabled:opacity-60"
          >
            <svg className="h-4 w-4 fill-current" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09l.01-.01ZM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25Z" />
            </svg>
            {busyProvider === 'apple' ? 'Signing in with Apple…' : 'Sign in with Apple'}
          </button>
        </div>

        <p className="mt-6 text-center text-[11px] text-zinc-500">
          Your heart rate traces, workouts, and Concept2 sync tokens are strictly isolated to your
          personal account.
        </p>
      </div>
    </div>
  );
}
