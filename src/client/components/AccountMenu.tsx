import React, { useId, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { ChevronDown, LogOut, Trash2, User as UserIcon } from 'lucide-react';
import { signOutUser } from '../lib/firebase.ts';
import { deleteAccountCompletely } from '../lib/firebaseDataClient.ts';

interface AccountMenuProps {
  user: User;
  onBeforeSignOut?: () => void;
}

export function AccountMenu({ user, onBeforeSignOut }: AccountMenuProps) {
  const menuId = useId();
  const triggerId = useId();
  const deleteDialogRef = useRef<HTMLDialogElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const displayLabel = user.displayName || user.email || 'Account';
  const initials = (user.displayName || user.email || 'E')
    .split(/[\s@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');

  const closeMenu = () => {
    try {
      popoverRef.current?.hidePopover();
    } catch {
      // Ignore if already closed
    }
  };

  const handleSignOut = async () => {
    closeMenu();
    onBeforeSignOut?.();
    await signOutUser();
  };

  const handleOpenDeleteDialog = () => {
    closeMenu();
    setDeleteError(null);
    deleteDialogRef.current?.showModal();
  };

  const handleConfirmDeleteAccount = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      onBeforeSignOut?.();
      await deleteAccountCompletely();
      deleteDialogRef.current?.close();
      await signOutUser();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Unable to delete account');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="relative">
      <button
        id={triggerId}
        type="button"
        aria-haspopup="menu"
        {...({ commandfor: menuId, command: 'toggle-popover' } as Record<string, string>)}
        onClick={() => {
          // Progressive fallback if commandfor isn't active on an older Chromium
          if (!('commandForElement' in HTMLButtonElement.prototype)) {
            popoverRef.current?.togglePopover();
          }
        }}
        className="inline-flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/80 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800"
      >
        {user.photoURL ? (
          <img
            src={user.photoURL}
            alt=""
            referrerPolicy="no-referrer"
            className="h-5 w-5 rounded-full object-cover"
          />
        ) : (
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/20 text-[10px] font-bold text-emerald-300">
            {initials || <UserIcon className="h-3 w-3" />}
          </span>
        )}
        <span className="hidden max-w-[130px] truncate sm:inline">{displayLabel}</span>
        <ChevronDown className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
      </button>

      <div
        id={menuId}
        ref={popoverRef}
        popover="auto"
        className="ergon-account-popover m-0 mt-2 w-64 rounded-2xl border border-zinc-800 bg-zinc-950 p-2 text-zinc-100 shadow-2xl"
      >
        <div
          aria-labelledby={triggerId}
          {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
          className="flex flex-col gap-1"
        >
          <div className="px-3 py-2">
            <div className="truncate text-xs font-semibold text-white">
              {user.displayName || 'Ergon Athlete'}
            </div>
            {user.email && <div className="truncate text-[11px] text-zinc-400">{user.email}</div>}
          </div>

          <hr aria-hidden="true" className="my-1 border-zinc-800" />

          <button
            type="button"
            onClick={handleSignOut}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
          >
            <LogOut className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
            Sign Out
          </button>

          <button
            type="button"
            onClick={handleOpenDeleteDialog}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs font-medium text-rose-300 transition hover:bg-rose-950/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5 text-rose-400" aria-hidden="true" />
            Delete Account &amp; Data
          </button>
        </div>
      </div>

      <dialog
        ref={deleteDialogRef}
        aria-labelledby="delete-account-title"
        className="m-auto w-[min(440px,92vw)] rounded-2xl border border-zinc-800 bg-zinc-950 p-6 text-zinc-100 shadow-2xl"
      >
        <h1 id="delete-account-title" className="text-base font-semibold text-white">
          Delete your Ergon account?
        </h1>
        <p className="mt-2 text-xs leading-relaxed text-zinc-400">
          This permanently deletes your profile, Workout A/B templates, Concept2 tokens, and all
          strength, cardio, and Mind &amp; Breath sessions. This action cannot be undone.
        </p>

        {deleteError && (
          <p role="alert" className="mt-3 rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
            {deleteError}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button
            type="button"
            autoFocus
            disabled={deleting}
            onClick={() => deleteDialogRef.current?.close()}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-200 transition hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={deleting}
            onClick={handleConfirmDeleteAccount}
            className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-60"
          >
            {deleting ? 'Deleting…' : 'Delete Permanently'}
          </button>
        </div>
      </dialog>
    </div>
  );
}
