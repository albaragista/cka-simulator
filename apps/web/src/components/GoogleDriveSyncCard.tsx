import { useCallback, useEffect, useState } from 'react';

import {
  deleteDriveRemoteBackup,
  getAuthSession,
  getDriveSyncPreview,
  initDriveSync,
  logoutAuth,
  runDriveSync,
  startGoogleAuth,
  updateDriveSyncSettings,
} from '../lib/api.ts';
import {
  DRIVE_STRATEGY_META,
  DRIVE_SYNC_STATUS_LABEL,
  buildPersistedDriveErrorSignature,
  classifyDriveError,
  executeDrivePushOverwrite,
  resolvePersistedDriveError,
  resolveSyncDebounceMs,
  type DriveSyncErrorAction,
} from '../lib/driveSync.ts';
import { applySyncedTheme, getThemeSyncPayload } from '../lib/theme.ts';
import type {
  AuthSessionWire,
  AuthUserWire,
  DrivePreviewWire,
  DriveSyncStatus,
  DriveSyncStrategy,
} from '../lib/types.ts';
import { formatDateTime } from '../lib/workspaceLabels.ts';
import { DriveSyncPreviewModal } from './DriveSyncPreviewModal.tsx';

export interface AuthNoticeBanner {
  tone: 'success' | 'info' | 'error';
  message: string;
}

export interface GoogleDriveSyncCardProps {
  /** Session owned by parent (`App.tsx`); falls back to local fetch when omitted. */
  session?: AuthSessionWire | null;
  loading?: boolean;
  sessionError?: string | null;
  authNotice?: AuthNoticeBanner | null;
  onDismissAuthNotice?: () => void;
  /** When true (after `?auth=drive_connected`), automatically open the preview modal. */
  autoOpenPreview?: boolean;
  onAutoOpenPreviewConsumed?: () => void;
  /** Update parent auth session after login/logout/settings/sync transitions. */
  onSessionChange?: (next: AuthSessionWire) => void;
  onRefreshSession?: () => Promise<AuthSessionWire | null>;
  /** Trigger parent & settings refresh after Drive init/sync mutates workspace data. */
  onDataSynced?: () => void;
  /** Relative path to return to after OAuth redirect. Defaults to `/#settings`. */
  returnTo?: string;
  /** Test seam: override navigation helper. */
  onNavigateAuth?: (scope: 'profile' | 'drive', returnTo: string) => void;
  /** Optional initial preview modal open state for SSR/unit tests. */
  initialPreviewOpen?: boolean;
  /** Optional initial overwrite confirmation state for SSR/unit tests. */
  initialConfirmOverwrite?: boolean;
  /** Optional initial delete backup confirmation state for SSR/unit tests. */
  initialConfirmDelete?: boolean;
}

const DEFAULT_RETURN_TO = '/#settings';
const DEFAULT_DRIVE_SYNC_STATE = {
  scopeGranted: false,
  enabled: false,
  autoSync: false,
  lastSyncedAt: null,
  lastStatus: 'idle' as DriveSyncStatus,
  lastError: null,
};

function statusBadgeStyle(status: DriveSyncStatus): string {
  switch (status) {
    case 'synced':
      return 'border-green/40 bg-green/12 text-green';
    case 'syncing':
      return 'border-accent/40 bg-accent/12 text-accent';
    case 'error':
      return 'border-critical/40 bg-critical/12 text-critical';
    default:
      return 'border-ink-line bg-ink text-inv-muted';
  }
}

function userInitials(user: AuthUserWire): string {
  const source = (user.name || user.email || '?').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function GoogleDriveSyncCard({
  session: controlledSession,
  loading: controlledLoading,
  sessionError: controlledSessionError,
  authNotice,
  onDismissAuthNotice,
  autoOpenPreview = false,
  onAutoOpenPreviewConsumed,
  onSessionChange,
  onRefreshSession,
  onDataSynced,
  returnTo = DEFAULT_RETURN_TO,
  onNavigateAuth = startGoogleAuth,
  initialPreviewOpen = false,
  initialConfirmOverwrite = false,
  initialConfirmDelete = false,
}: GoogleDriveSyncCardProps) {
  const isControlled = controlledSession !== undefined || controlledLoading !== undefined;
  const [localSession, setLocalSession] = useState<AuthSessionWire | null>(null);
  const [localLoading, setLocalLoading] = useState(!isControlled);
  const [localSessionError, setLocalSessionError] = useState<string | null>(null);

  const session = isControlled ? (controlledSession ?? null) : localSession;
  const loading = isControlled ? Boolean(controlledLoading) : localLoading;
  const sessionError = isControlled ? (controlledSessionError ?? null) : localSessionError;
  // Auth bootstrap responses can be temporarily absent or partial. Keep the
  // card render-safe while the parent replaces them with the complete session.
  const drive = { ...DEFAULT_DRIVE_SYNC_STATE, ...(session?.drive ?? {}) };
  const normalizedSession = session ? { ...session, drive } : null;

  const [avatarFailed, setAvatarFailed] = useState(false);
  const [busyAction, setBusyAction] = useState<
    null | 'logout' | 'sync' | 'overwrite' | 'settings' | 'disable' | 'delete'
  >(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<DriveSyncErrorAction | null>(null);
  const [dismissedErrorSignature, setDismissedErrorSignature] = useState<string | null>(null);
  const [confirmOverwriteRemote, setConfirmOverwriteRemote] = useState(initialConfirmOverwrite);

  const [previewOpen, setPreviewOpen] = useState(initialPreviewOpen);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<DrivePreviewWire | null>(null);
  const [previewError, setPreviewError] = useState<DriveSyncErrorAction | null>(null);
  const [initSubmitting, setInitSubmitting] = useState(false);
  const [initError, setInitError] = useState<DriveSyncErrorAction | null>(null);

  const [confirmDeleteBackup, setConfirmDeleteBackup] = useState(initialConfirmDelete);

  useEffect(() => {
    setAvatarFailed(false);
  }, [session?.user?.pictureUrl]);

  useEffect(() => {
    if (
      drive.lastStatus === 'synced' ||
      (drive.lastStatus === 'idle' && !drive.lastError)
    ) {
      setDismissedErrorSignature(null);
      setConfirmOverwriteRemote(false);
    }
  }, [drive.lastStatus, drive.lastError]);

  const commitSession = useCallback(
    (next: AuthSessionWire) => {
      if (!isControlled) setLocalSession(next);
      onSessionChange?.(next);
    },
    [isControlled, onSessionChange],
  );

  const refreshSession = useCallback(async (): Promise<AuthSessionWire | null> => {
    if (onRefreshSession) {
      return onRefreshSession();
    }
    try {
      const next = await getAuthSession();
      setLocalSession(next);
      setLocalSessionError(null);
      return next;
    } catch (cause) {
      setLocalSessionError(cause instanceof Error ? cause.message : 'Could not check Google session.');
      return null;
    } finally {
      setLocalLoading(false);
    }
  }, [onRefreshSession]);

  useEffect(() => {
    if (isControlled) return;
    void refreshSession();
  }, [isControlled, refreshSession]);

  const openPreview = useCallback(async () => {
    setPreviewOpen(true);
    setPreviewLoading(true);
    setPreviewError(null);
    setInitError(null);
    setPreviewData(null);
    try {
      const data = await getDriveSyncPreview();
      setPreviewData(data);
    } catch (cause) {
      setPreviewError(classifyDriveError(cause));
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  useEffect(() => {
    if (
      autoOpenPreview &&
      session?.authenticated &&
      !session.isPreviewBypass &&
      drive.scopeGranted &&
      !drive.enabled &&
      !previewOpen
    ) {
      onAutoOpenPreviewConsumed?.();
      void openPreview();
    }
  }, [autoOpenPreview, session, previewOpen, onAutoOpenPreviewConsumed, openPreview]);

  const handleInitConfirm = async (strategy: DriveSyncStrategy) => {
    setInitSubmitting(true);
    setInitError(null);
    setActionError(null);
    setDismissedErrorSignature(null);
    setConfirmOverwriteRemote(false);
    try {
      const result = await initDriveSync({
        strategy,
        clientLocalStorage: getThemeSyncPayload(),
      });
      applySyncedTheme(result.clientLocalStorage, result.syncedAt);
      setPreviewOpen(false);
      setPreviewData(null);
      setPreviewError(null);
      const strategyLabel = DRIVE_STRATEGY_META[strategy]?.title ?? result.strategyApplied;
      setStatusMessage(
        `Google Drive sync enabled (${strategyLabel}). Synced ${result.summary.attempts} attempt(s), ${result.summary.completedExercises} exercise(s), and ${result.summary.knowledgeRead} article(s).`,
      );
      if (session) {
        commitSession({
          ...session,
          drive: {
            ...drive,
            enabled: true,
            lastSyncedAt: result.syncedAt,
            lastStatus: 'synced',
            lastError: null,
          },
        });
      }
      await refreshSession();
      onDataSynced?.();
    } catch (cause) {
      setInitError(classifyDriveError(cause));
    } finally {
      setInitSubmitting(false);
    }
  };

  const handleSyncNow = async () => {
    if (!session) return;
    setBusyAction('sync');
    setActionError(null);
    setStatusMessage(null);
    setDismissedErrorSignature(null);
    setConfirmOverwriteRemote(false);
    commitSession({
      ...session,
      drive: { ...drive, lastStatus: 'syncing', lastError: null },
    });
    try {
      const result = await runDriveSync({
        direction: 'merge',
        clientLocalStorage: getThemeSyncPayload(),
      });
      applySyncedTheme(result.clientLocalStorage, result.syncedAt);
      commitSession({
        ...session,
        drive: {
          ...drive,
          lastSyncedAt: result.syncedAt,
          lastStatus: 'synced',
          lastError: null,
        },
      });
      setStatusMessage(
        `Synced with Google Drive (${result.summary.attempts} attempt(s), ${result.summary.completedExercises} exercise(s), ${result.summary.knowledgeRead} article(s)).`,
      );
      onDataSynced?.();
    } catch (cause) {
      const classified = classifyDriveError(cause);
      setActionError(classified);
      commitSession({
        ...session,
        drive: {
          ...drive,
          lastStatus: 'error',
          lastError: classified.message,
        },
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleOverwriteRemoteWithLocal = async () => {
    if (!session) return;
    setBusyAction('overwrite');
    setActionError(null);
    setStatusMessage(null);
    setDismissedErrorSignature(null);
    commitSession({
      ...session,
      drive: { ...drive, lastStatus: 'syncing', lastError: null },
    });
    try {
      const { result, nextSession, statusMessage: nextStatusMessage } =
        await executeDrivePushOverwrite(normalizedSession!, getThemeSyncPayload());
      setConfirmOverwriteRemote(false);
      applySyncedTheme(result.clientLocalStorage, result.syncedAt);
      commitSession(nextSession);
      setStatusMessage(nextStatusMessage);
      onDataSynced?.();
    } catch (cause) {
      const classified = classifyDriveError(cause);
      setActionError(classified);
      commitSession({
        ...session,
        drive: {
          ...drive,
          lastStatus: 'error',
          lastError: classified.message,
        },
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDismissError = () => {
    const rawErrorForSig = drive.lastError ?? actionError?.message ?? null;
    setActionError(null);
    setConfirmOverwriteRemote(false);
    if (session || rawErrorForSig) {
      setDismissedErrorSignature(
        buildPersistedDriveErrorSignature({
          lastError: rawErrorForSig,
          lastSyncedAt: drive.lastSyncedAt ?? null,
        }),
      );
    }
  };

  const handleToggleAutoSync = async () => {
    if (!session) return;
    const nextAutoSync = !drive.autoSync;
    setBusyAction('settings');
    setActionError(null);
    try {
      const res = await updateDriveSyncSettings({ autoSync: nextAutoSync });
      commitSession({ ...session, drive: res.drive });
      setStatusMessage(nextAutoSync ? 'Auto-sync enabled.' : 'Auto-sync paused.');
    } catch (cause) {
      setActionError(classifyDriveError(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisableDriveSync = async () => {
    if (!session) return;
    setBusyAction('disable');
    setActionError(null);
    setConfirmOverwriteRemote(false);
    try {
      const res = await updateDriveSyncSettings({ enabled: false });
      commitSession({ ...session, drive: res.drive });
      setConfirmDeleteBackup(false);
      setStatusMessage('Google Drive sync disabled. Local workspace data and your Drive backup are untouched.');
    } catch (cause) {
      setActionError(classifyDriveError(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteRemoteBackup = async () => {
    if (!session) return;
    setBusyAction('delete');
    setActionError(null);
    setDismissedErrorSignature(null);
    setConfirmOverwriteRemote(false);
    try {
      await deleteDriveRemoteBackup();
      setConfirmDeleteBackup(false);
      setStatusMessage('Google Drive backup deleted. Your local workspace data is untouched.');
      await refreshSession();
    } catch (cause) {
      setActionError(classifyDriveError(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSignOut = async () => {
    const wasPreviewBypass = session?.isPreviewBypass === true;
    setBusyAction('logout');
    setActionError(null);
    setStatusMessage(null);
    setConfirmDeleteBackup(false);
    setConfirmOverwriteRemote(false);
    setDismissedErrorSignature(null);
    try {
      await logoutAuth();
      if (session) {
        commitSession({
          configured: session.configured,
          authenticated: false,
          user: null,
          previewBypassAvailable: session.previewBypassAvailable,
          isPreviewBypass: false,
          drive: {
            scopeGranted: false,
            enabled: false,
            autoSync: false,
            lastSyncedAt: null,
            lastStatus: 'idle',
            lastError: null,
            syncDebounceMs: drive.syncDebounceMs,
          },
        });
      }
      setStatusMessage(
        wasPreviewBypass
          ? 'Ended Preview Bypass session.'
          : 'Signed out of Google. Your local workspace data remains intact.',
      );
      await refreshSession();
    } catch (cause) {
      setActionError(classifyDriveError(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const persistedDriveError = !actionError
    ? resolvePersistedDriveError(normalizedSession, dismissedErrorSignature)
    : null;

  const displayedError = actionError ?? persistedDriveError;
  const canOverwriteRemoteNow = Boolean(
    displayedError?.canOverwriteRemote &&
      session?.authenticated &&
      drive.scopeGranted &&
      drive.enabled,
  );
  const debounceSec = Math.round(resolveSyncDebounceMs(normalizedSession) / 1000);
  const badgeStatus: DriveSyncStatus =
    busyAction === 'sync' || busyAction === 'overwrite'
      ? 'syncing'
      : drive.lastStatus;

  return (
    <section
      aria-labelledby="google-drive-sync-heading"
      data-testid="google-drive-sync-card"
      className="rounded-card border border-ink-line bg-ink-2 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2
            id="google-drive-sync-heading"
            className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted"
          >
            Google Account &amp; Drive Sync
          </h2>
          <p className="mt-1 text-[12px] text-inv-muted">
            Back up and sync study progress, attempts, read articles, and theme preference across devices via your private Google Drive app folder.
          </p>
        </div>
        {session?.authenticated && !session.isPreviewBypass && drive.scopeGranted && drive.enabled ? (
          <span
            data-testid="drive-sync-status"
            className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium ${statusBadgeStyle(
              badgeStatus,
            )}`}
          >
            {DRIVE_SYNC_STATUS_LABEL[badgeStatus]}
          </span>
        ) : null}
      </div>

      {authNotice ? (
        <div
          role={authNotice.tone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          data-testid="google-auth-notice"
          className={`mt-3 flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-[12.5px] ${
            authNotice.tone === 'error'
              ? 'border-critical/40 bg-critical/12 text-critical'
              : authNotice.tone === 'success'
                ? 'border-green/40 bg-green/12 text-green'
                : 'border-accent/40 bg-accent/12 text-accent'
          }`}
        >
          <span>{authNotice.message}</span>
          {onDismissAuthNotice ? (
            <button
              type="button"
              data-testid="google-auth-notice-dismiss"
              onClick={onDismissAuthNotice}
              aria-label="Dismiss notification"
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3 py-2 text-[12px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}

      {loading && !session ? (
        <p
          role="status"
          aria-live="polite"
          data-testid="google-session-loading"
          className="mt-3 font-mono text-[12px] text-inv-muted"
        >
          Checking Google account session…
        </p>
      ) : sessionError && !session ? (
        <div
          role="alert"
          data-testid="google-session-error"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-critical/40 bg-critical/12 px-3 py-2.5 text-[12.5px] text-critical"
        >
          <span>Could not check Google session: {sessionError}</span>
          <button
            type="button"
            data-testid="google-session-retry-button"
            onClick={() => void refreshSession()}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md border border-critical/50 bg-ink-2 px-3 py-2 text-[12px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
          >
            Retry
          </button>
        </div>
      ) : session && session.authenticated && session.isPreviewBypass === true ? (
        <div
          data-testid="preview-bypass-session-notice"
          className="mt-3 space-y-3 rounded-md border border-caution/60 bg-ink px-3.5 py-3 text-[12.5px] text-inv"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <span className="inline-flex items-center rounded-md border border-caution bg-ink-2 px-2 py-0.5 font-mono text-[11px] font-semibold tracking-[0.06em] text-caution">
                PREVIEW BYPASS SESSION
              </span>
              <p className="text-[12.5px] leading-relaxed text-inv">
                Labs, mock exams, and terminals are active under an isolated preview session (
                <span className="font-mono text-[12px] text-inv">
                  {session.user?.email ?? 'preview@cka-simulator.local'}
                </span>
                ).
              </p>
              <p className="text-[12px] leading-relaxed text-inv-muted">
                Google Drive Sync is disabled in Preview Bypass mode.
              </p>
            </div>
            <button
              type="button"
              disabled={busyAction !== null}
              aria-busy={busyAction === 'logout'}
              data-testid="preview-bypass-logout-button"
              onClick={() => void handleSignOut()}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md border border-ink-line bg-ink-3 px-3.5 py-2 text-[12.5px] font-semibold text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busyAction === 'logout' ? 'Ending Preview Bypass…' : 'End Preview Bypass'}
            </button>
          </div>
        </div>
      ) : session && !session.configured ? (
        <div
          data-testid="google-oauth-unconfigured"
          className="mt-3 rounded-md border border-ink-line bg-ink px-3.5 py-3 text-[12.5px] text-inv-muted"
        >
          <p className="font-medium text-inv">Google Login &amp; Drive Sync is not configured.</p>
          <p className="mt-0.5 text-[12px] text-inv-muted">
            Configure Google OAuth client credentials on the backend server to enable sign-in and Drive progress sync. Your local workspace continues to work offline.
          </p>
        </div>
      ) : session && !session.authenticated ? (
        <div data-testid="google-signed-out" className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-ink-line bg-ink px-3.5 py-3">
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-inv">Not signed in</p>
            <p className="mt-0.5 text-[12px] text-inv-muted">
              Sign in with Google first, then optionally connect Google Drive to back up your CKA progress.
            </p>
          </div>
          <button
            type="button"
            data-testid="google-sign-in-button"
            onClick={() => onNavigateAuth('profile', returnTo)}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-2 rounded-md bg-green px-4 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green"
          >
            Sign in with Google
          </button>
        </div>
      ) : session && session.authenticated && session.user ? (
        <div className="mt-3 space-y-3">
          {/* User identity row */}
          <div
            data-testid="google-user-profile"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-ink-line bg-ink px-3.5 py-3"
          >
            <div className="flex min-w-0 items-center gap-3">
              {session.user.pictureUrl && !avatarFailed ? (
                <img
                  src={session.user.pictureUrl}
                  alt={session.user.name ? `${session.user.name} avatar` : `${session.user.email} avatar`}
                  referrerPolicy="no-referrer"
                  onError={() => setAvatarFailed(true)}
                  className="h-9 w-9 shrink-0 rounded-full border border-ink-line object-cover"
                />
              ) : (
                <span
                  aria-hidden
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-ink-line bg-ink-3 font-mono text-[12px] font-semibold text-inv"
                >
                  {userInitials(session.user)}
                </span>
              )}
              <div className="min-w-0">
                <p className="truncate text-[13px] font-semibold text-inv">
                  {session.user.name || session.user.email}
                </p>
                <p className="truncate font-mono text-[11.5px] text-inv-muted">
                  {session.user.email}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={busyAction !== null}
              data-testid="google-sign-out-button"
              onClick={() => void handleSignOut()}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3.5 py-2 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busyAction === 'logout' ? 'Signing out…' : 'Sign out'}
            </button>
          </div>

          {/* State A: Signed in, profile-only (Drive scope not granted) */}
          {!drive.scopeGranted ? (
            <div
              data-testid="google-profile-only"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-ink-line bg-ink px-3.5 py-3"
            >
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-inv">Google Drive not connected</p>
                <p className="mt-0.5 text-[12px] text-inv-muted">
                  Grant access to this app’s private Google Drive folder to enable encrypted cloud progress backups.
                </p>
              </div>
              <button
                type="button"
                disabled={busyAction !== null}
                data-testid="connect-google-drive-button"
                onClick={() => onNavigateAuth('drive', returnTo)}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
              >
                Connect Google Drive
              </button>
            </div>
          ) : !drive.enabled ? (
            /* State B: Drive scope granted, not yet enabled */
            <div
              data-testid="google-drive-not-enabled"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-ink-line bg-ink px-3.5 py-3"
            >
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-inv">Google Drive permission granted</p>
                <p className="mt-0.5 text-[12px] text-inv-muted">
                  Preview local and Drive progress before enabling sync so you can merge or choose a direction safely.
                </p>
              </div>
              <button
                type="button"
                disabled={busyAction !== null}
                data-testid="setup-drive-sync-button"
                onClick={() => void openPreview()}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
              >
                Set up Google Drive Sync
              </button>
            </div>
          ) : (
            /* State C: Drive sync enabled */
            <div data-testid="google-drive-enabled" className="space-y-3 rounded-md border border-ink-line bg-ink p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-[12px] text-inv-muted">
                  <span className="font-medium text-inv">Last synced:</span>{' '}
                  <span data-testid="drive-last-synced" className="font-mono tabular-nums">
                    {drive.lastSyncedAt ? formatDateTime(drive.lastSyncedAt) : 'Never'}
                  </span>
                </div>

                <button
                  type="button"
                  disabled={busyAction !== null}
                  data-testid="drive-sync-now-button"
                  onClick={() => void handleSyncNow()}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busyAction === 'sync' ? 'Syncing…' : 'Sync now'}
                </button>
              </div>

              {/* Auto-sync toggle */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-line pt-3">
                <div className="min-w-0">
                  <span id="drive-auto-sync-label" className="block text-[12.5px] font-medium text-inv">
                    Auto-sync
                  </span>
                  <span id="drive-auto-sync-desc" className="block text-[11.5px] text-inv-muted">
                    Syncs automatically in the background ({debounceSec}s debounce) after study profile or graded progress updates.
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={drive.autoSync}
                  aria-labelledby="drive-auto-sync-label"
                  aria-describedby="drive-auto-sync-desc"
                  disabled={busyAction !== null}
                  data-testid="drive-auto-sync-toggle"
                  onClick={() => void handleToggleAutoSync()}
                  className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span
                    aria-hidden
                    className={`inline-flex h-6 w-11 items-center rounded-full border p-0.5 transition-colors ${
                      drive.autoSync
                        ? 'border-green/50 bg-green/30'
                        : 'border-ink-line bg-ink-3'
                    }`}
                  >
                    <span
                      aria-hidden
                      className={`h-4 w-4 rounded-full transition-transform ${
                        drive.autoSync
                          ? 'translate-x-5 bg-green'
                          : 'translate-x-0 bg-inv-muted'
                      }`}
                    />
                  </span>
                </button>
              </div>

              {/* Disable Drive Sync + Delete Drive Backup */}
              <div className="flex flex-wrap items-center gap-2 border-t border-ink-line pt-3">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  data-testid="drive-disable-button"
                  onClick={() => void handleDisableDriveSync()}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3.5 py-2 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busyAction === 'disable' ? 'Disabling…' : 'Disable Drive Sync'}
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  data-testid="drive-delete-backup-button"
                  onClick={() => setConfirmDeleteBackup((prev) => !prev)}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-critical/50 bg-ink px-3.5 py-2 text-[12.5px] font-medium text-critical transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Delete Drive Backup
                </button>
              </div>

              {confirmDeleteBackup ? (
                <div
                  role="alert"
                  data-testid="drive-delete-confirm-banner"
                  className="rounded-md border border-critical/40 bg-critical/12 px-3.5 py-3 text-[12px] text-inv"
                >
                  <p className="font-medium text-critical">
                    Delete your remote Google Drive backup file?
                  </p>
                  <p className="mt-0.5 text-inv-muted">
                    This removes the backup stored in Google Drive. Your local workspace progress on this machine will stay intact.
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      data-testid="drive-delete-confirm-button"
                      onClick={() => void handleDeleteRemoteBackup()}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-red-700 px-3.5 py-2 text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {busyAction === 'delete' ? 'Deleting…' : 'Confirm delete backup'}
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      data-testid="drive-delete-cancel-button"
                      onClick={() => setConfirmDeleteBackup(false)}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3.5 py-2 text-[12.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {/* Actionable sync error banner */}
      {displayedError ? (
        <div
          role="alert"
          data-testid="drive-sync-error-banner"
          className="mt-3 rounded-md border border-critical/40 bg-critical/12 px-3.5 py-3 text-[12.5px] text-critical"
        >
          <p className="font-medium">{displayedError.message}</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {displayedError.canRetry && session?.authenticated && drive.enabled ? (
              <button
                type="button"
                disabled={busyAction !== null}
                data-testid="drive-error-retry-button"
                onClick={() => void handleSyncNow()}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-red-700 px-3.5 py-2 text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
              >
                Retry
              </button>
            ) : null}
            {canOverwriteRemoteNow ? (
              <button
                type="button"
                disabled={busyAction !== null}
                data-testid="drive-error-overwrite-button"
                onClick={() => setConfirmOverwriteRemote(true)}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3.5 py-2 text-[12.5px] font-semibold text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
              >
                Overwrite Drive with local data
              </button>
            ) : null}
            {displayedError.needsReconnect ? (
              <button
                type="button"
                disabled={busyAction !== null}
                data-testid="drive-error-reconnect-button"
                onClick={() => onNavigateAuth('drive', returnTo)}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
              >
                Reconnect Google Drive
              </button>
            ) : null}
            <button
              type="button"
              disabled={busyAction !== null}
              data-testid="drive-error-dismiss-button"
              onClick={handleDismissError}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-critical/50 bg-ink-2 px-3.5 py-2 text-[12.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
            >
              Dismiss
            </button>
          </div>

          {confirmOverwriteRemote && canOverwriteRemoteNow ? (
            <div
              role="region"
              aria-label="Confirm overwriting Google Drive backup"
              data-testid="drive-overwrite-confirm-banner"
              className="mt-3 rounded-md border border-critical/40 bg-ink px-3.5 py-3 text-[12px] text-inv"
            >
              <p className="font-medium text-inv">
                Replace the Google Drive backup with this device’s current local progress? Your local workspace data stays intact, and the broken or outdated Drive snapshot will be overwritten.
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  aria-busy={busyAction === 'overwrite'}
                  data-testid="drive-overwrite-confirm-button"
                  onClick={() => void handleOverwriteRemoteWithLocal()}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-red-700 px-3.5 py-2 text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busyAction === 'overwrite' ? 'Overwriting Drive…' : 'Confirm overwrite Drive'}
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  data-testid="drive-overwrite-cancel-button"
                  onClick={() => setConfirmOverwriteRemote(false)}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3.5 py-2 text-[12.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {statusMessage ? (
        <p
          role="status"
          aria-live="polite"
          data-testid="drive-sync-status-message"
          className="mt-3 font-mono text-[11.5px] text-green"
        >
          {statusMessage}
        </p>
      ) : null}

      <DriveSyncPreviewModal
        open={previewOpen}
        loading={previewLoading}
        preview={previewData}
        previewError={previewError}
        submitting={initSubmitting}
        submitError={initError}
        onConfirm={(strategy) => void handleInitConfirm(strategy)}
        onRetryPreview={() => void openPreview()}
        onReconnectDrive={() => onNavigateAuth('drive', returnTo)}
        onClose={() => {
          if (!initSubmitting) setPreviewOpen(false);
        }}
      />
    </section>
  );
}
