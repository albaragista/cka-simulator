import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import {
  useTerminalSession,
  type TerminalAdminOverrideState,
  type TerminalDisconnectDetail,
  type TerminalDisconnectReason,
  type TerminalPolicyDisconnectReason,
  type TerminalPolicyNotice,
  type TerminalStatus,
} from '../hooks/useTerminal.ts';
import { lockTerminalAdminOverride, preflightTerminalWorkspace, recoverInterruptedSession, restoreTerminalWorkspace, syncTerminalWorkspace, unlockTerminalAdminOverride } from '../lib/api.ts';
import type { WorkspaceConflict } from '../lib/types.ts';
import { MOBILE_TERMINAL_SHORTCUT_KEYS, useMobileMode } from '../lib/mobileMode.ts';
import {
  applyPolicyNoticeToStrikeCount,
  canSubmitTerminalAdminPassphrase,
  closeAdminModalOnPolicyDisconnect,
  createInitialTerminalAdminModalState,
  createTerminalAdminController,
  formatAdminCooldown,
  formatAdminOverrideRemaining,
  formatAdminRateLimitMessage,
  INITIAL_ADMIN_OVERRIDE_STATE,
  nextInfoBannerDismissedState,
  resolveEffectiveAdminOverride,
  shouldShowTerminalDisconnectCallout,
  shouldShowTerminalRestrictionInfoBanner,
  type TerminalAdminController,
  type TerminalAdminModalState,
} from '../lib/terminalPolicy.ts';
import { classifyTerminalDisconnect } from '../lib/terminalConnection.ts';

export interface TerminalPaneProps {
  sessionId: string | null;
  exerciseNumber?: number | null;
  cluster: string | null;
  onBackHome?: () => void;
  /** Optional initial state overrides for deterministic SSR/unit rendering tests. */
  initialPolicyNotice?: TerminalPolicyNotice | null;
  initialStrikes?: number;
  initialAdminOverride?: TerminalAdminOverrideState;
  initialPolicyDisconnect?: TerminalPolicyDisconnectReason | null;
  initialAdminModalState?: TerminalAdminModalState;
  initialNowMs?: number;
  initialInfoBannerDismissed?: boolean;
  /** Optional mobile-mode override (defaults to `useMobileMode().isMobileMode`). */
  mobileMode?: boolean;
  /** Whether this pane is currently visible (used to trigger refit when switching back to Terminal tab). */
  visible?: boolean;
  /** Optional initial keyboard state override for deterministic SSR/unit tests. */
  initialKeyboardOpen?: boolean;
  /** Optional initial expanded state for mobile restriction info banner. */
  initialInfoBannerExpanded?: boolean;
  /** Suppress non-1008 transient disconnect callouts during intentional pause/leave/switch. */
  suppressDisconnectBanner?: boolean;
  /** Keep App-level pause/end sync conflict-aware with the latest restored revision. */
  onWorkspaceRevisionChange?: (revision: string | null) => void;
  /** Optional initial status override for deterministic SSR/unit tests. */
  initialStatus?: TerminalStatus;
  /** Optional initial WS close code override for deterministic SSR/unit tests. */
  initialDisconnectCloseCode?: number | null;
}

const STATUS_LABEL: Record<TerminalStatus, string> = {
  connecting: 'connecting',
  open: 'connected',
  closed: 'closed',
  error: 'error',
  policy_locked: 'restricted',
};

const STATUS_CLASS: Record<TerminalStatus, string> = {
  connecting: 'bg-caution/15 text-caution',
  open: 'bg-green/15 text-green',
  closed: 'bg-ink-3 text-inv-muted',
  error: 'bg-critical/20 text-critical',
  policy_locked: 'border border-red-500/50 bg-red-800 text-red-50',
};

const WORKSPACE_RESTORE_TIMEOUT_MS = 15_000;

/** Keep a live terminal attached while retrying its Drive workspace restore. */
export function shouldReconnectForWorkspaceRetry(status: TerminalStatus): boolean {
  return status !== 'open';
}

/** Do not report the transient closed state while an explicit reconnect is pending. */
export function shouldMarkWorkspaceRestoreUnavailable(
  status: TerminalStatus,
  workspaceState: 'restoring' | 'synced' | 'syncing' | 'error' | 'blocked' | 'conflict',
  reconnectPending: boolean,
): boolean {
  return (
    (status === 'error' || status === 'closed') &&
    workspaceState === 'restoring' &&
    !reconnectPending
  );
}

/** Checkpoint the current workspace when an established terminal drops before the next interval. */
export function shouldCheckpointWorkspaceOnDisconnect(
  sessionId: string | null,
  exerciseNumber: number | null | undefined,
  status: TerminalStatus,
): boolean {
  return Boolean(sessionId && exerciseNumber && status === 'open');
}

export interface TerminalRestrictionInfoBannerProps {
  onDismiss: () => void;
  mobileMode?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
}

const TERMINAL_RESTRICTION_INFO_BADGE = 'SANDBOXED TERMINAL · CKA POLICY';
const TERMINAL_RESTRICTION_INFO_COPY =
  'Allowed: kubectl, helm, etcdctl, jq, and ssh control-plane / worker (kubeadm, crictl, systemctl). Restricted: docker/kind, host/network/IMDS escape, power, and raw disk commands (5 blocked attempts lock terminal).';

/** Accessible WCAG AA proactive sandbox restriction info strip rendered above xterm. */
export function TerminalRestrictionInfoBanner({
  onDismiss,
  mobileMode = false,
  expanded = false,
  onToggleExpanded,
}: TerminalRestrictionInfoBannerProps) {
  if (mobileMode) {
    return (
      <div
        role="region"
        aria-label="Terminal sandbox command restrictions"
        data-testid="terminal-restriction-info-banner"
        className="shrink-0 border-b border-b-emerald-500/40 border-l-4 border-l-emerald-500 bg-ink-2 px-2.5 py-1.5 text-[12px] leading-snug text-inv"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 truncate items-center rounded border border-emerald-500/50 bg-emerald-900 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-emerald-50">
            {TERMINAL_RESTRICTION_INFO_BADGE}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="terminal-restriction-info-toggle"
              aria-expanded={expanded}
              onClick={onToggleExpanded}
              className="rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
            >
              {expanded ? 'Hide' : 'Details'}
            </button>
            <button
              type="button"
              aria-label="Dismiss terminal sandbox command restrictions"
              data-testid="terminal-restriction-info-dismiss"
              onClick={onDismiss}
              className="rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
            >
              Dismiss
            </button>
          </div>
        </div>
        {expanded ? (
          <p className="mt-1.5 break-words text-[12px] text-inv">
            {TERMINAL_RESTRICTION_INFO_COPY}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="Terminal sandbox command restrictions"
      data-testid="terminal-restriction-info-banner"
      className="shrink-0 border-b border-b-emerald-500/40 border-l-4 border-l-emerald-500 bg-ink-2 px-3 py-2 text-[12px] leading-snug text-inv"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex shrink-0 items-center rounded border border-emerald-500/50 bg-emerald-900 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.08em] text-emerald-50">
            {TERMINAL_RESTRICTION_INFO_BADGE}
          </span>
          <span className="min-w-0 break-words text-[12px] text-inv">
            {TERMINAL_RESTRICTION_INFO_COPY}
          </span>
        </div>
        <button
          type="button"
          aria-label="Dismiss terminal sandbox command restrictions"
          data-testid="terminal-restriction-info-dismiss"
          onClick={onDismiss}
          className="shrink-0 rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

export interface TerminalPolicyBannerProps {
  notice: TerminalPolicyNotice;
  onDismiss: () => void;
}

/** Accessible WCAG AA restriction / workstation tip banner strip rendered above xterm. */
export function TerminalPolicyBanner({ notice, onDismiss }: TerminalPolicyBannerProps) {
  const isBlocked = notice.severity === 'blocked';

  return (
    <div
      role={isBlocked ? 'alert' : 'status'}
      aria-live={isBlocked ? 'assertive' : 'polite'}
      data-testid="terminal-policy-banner"
      data-severity={notice.severity}
      className={`shrink-0 border-b border-l-4 px-3 py-2 text-[12px] leading-snug text-inv ${
        isBlocked
          ? 'border-b-critical/50 border-l-critical bg-ink-2'
          : 'border-b-caution/50 border-l-caution bg-ink-2'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.08em] ${
              isBlocked
                ? 'border border-red-500/50 bg-red-800 text-red-50'
                : 'border border-amber-500/50 bg-amber-800 text-amber-50'
            }`}
          >
            {isBlocked
              ? `RESTRICTED · Strike ${notice.strikes}/${notice.maxStrikes}`
              : 'WORKSTATION TIP · 0 Strikes'}
          </span>
          {notice.commandPreview ? (
            <code
              data-testid="terminal-policy-command"
              className="max-w-full truncate rounded border border-ink-line bg-ink px-1.5 py-0.5 font-mono text-[11.5px] text-inv"
            >
              {notice.commandPreview}
            </code>
          ) : null}
          <span className="min-w-0 break-words text-[12px] text-inv">{notice.message}</span>
        </div>
        <button
          type="button"
          aria-label="Dismiss terminal policy notice"
          data-testid="terminal-policy-dismiss"
          onClick={onDismiss}
          className="shrink-0 rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

export interface TerminalPolicyDisconnectCalloutProps {
  reason: TerminalPolicyDisconnectReason;
  onReconnect: () => void;
  onBackHome?: () => void;
}

export interface TerminalConnectionErrorCalloutProps {
  reason: TerminalDisconnectReason;
  onReconnect: () => void;
}

export function TerminalConnectionErrorCallout({ reason, onReconnect }: TerminalConnectionErrorCalloutProps) {
  const message = reason === 'rate_limited'
    ? 'Terminal input was rate-limited. Your lab is still running; wait a moment and reconnect.'
    : reason === 'revalidation_required'
      ? 'Your terminal session needs revalidation. Reconnect to refresh the secure session.'
      : reason === 'sandbox_capacity_exceeded'
        ? 'No sandbox capacity is available right now. Retry in a moment; your lab state is preserved.'
        : 'The terminal sandbox is unavailable. Retry the connection; no lab state was changed.';
  return (
    <div role="alert" aria-live="assertive" data-testid="terminal-connection-error-callout" data-reason={reason} className="absolute inset-x-3 bottom-3 z-20 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-critical/60 bg-ink-2/95 px-3.5 py-2.5 shadow-lift backdrop-blur">
      <span className="min-w-0 flex-1 font-mono text-[12px] text-inv">{message}</span>
      <button type="button" data-testid="terminal-connection-reconnect" onClick={onReconnect} className="rounded-md bg-green px-2.5 py-1 text-[11.5px] font-semibold text-ink">Reconnect</button>
    </div>
  );
}

/** High-contrast callout shown after WS 1008 POLICY_VIOLATION or ADMIN_UNLOCK_LOCKOUT. */
export function TerminalPolicyDisconnectCallout({
  reason,
  onReconnect,
  onBackHome,
}: TerminalPolicyDisconnectCalloutProps) {
  const message =
    reason === 'policy_violation'
      ? 'Terminal disconnected after reaching 5/5 blocked commands. Your lab cluster is still running — click Reconnect to open a fresh shell.'
      : 'Terminal disconnected because admin override is locked out for 15 minutes after 3 failed attempts. Your lab cluster is still running — click Reconnect to open a fresh sandboxed shell.';

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="terminal-policy-disconnect-callout"
      data-reason={reason}
      className="absolute inset-x-3 bottom-3 z-20 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-critical/60 border-l-4 border-l-critical bg-ink-2/98 px-3.5 py-3 shadow-lift backdrop-blur"
    >
      <p className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-inv">{message}</p>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          data-testid="terminal-policy-reconnect"
          onClick={onReconnect}
          className="rounded-md bg-green px-3 py-1.5 text-[12px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green"
        >
          Reconnect
        </button>
        {onBackHome ? (
          <button
            type="button"
            onClick={onBackHome}
            className="rounded-md border border-ink-line bg-ink px-2.5 py-1.5 text-[12px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
          >
            Back to home
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface TerminalAdminOverrideModalProps {
  modalState: TerminalAdminModalState;
  onSubmitPassphrase: (passphrase: string, onPassphraseCleared?: () => void) => Promise<boolean>;
  onClose: (onPassphraseCleared?: () => void) => void;
}

/** Accessible masked break-glass admin override modal (rendered only when server enables it). */
export function TerminalAdminOverrideModal({
  modalState,
  onSubmitPassphrase,
  onClose,
}: TerminalAdminOverrideModalProps) {
  const [passphrase, setPassphrase] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus the passphrase input on mount and guarantee plaintext state clears on unmount (TSB-EDGE-05).
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      setPassphrase('');
    };
  }, []);

  // Support Escape key to close the modal when not submitting.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !modalState.submitting) {
        event.preventDefault();
        setPassphrase('');
        onClose(() => setPassphrase(''));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [modalState.submitting, onClose]);

  const activeError =
    modalState.cooldownSeconds > 0
      ? formatAdminRateLimitMessage(modalState.cooldownSeconds)
      : modalState.errorMessage;

  const submitAllowed = canSubmitTerminalAdminPassphrase(modalState, passphrase);

  const handleCancel = () => {
    if (modalState.submitting) return;
    setPassphrase('');
    onClose(() => setPassphrase(''));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!submitAllowed) return;
    const submittedValue = passphrase;
    try {
      await onSubmitPassphrase(submittedValue, () => setPassphrase(''));
    } finally {
      // Defense in depth (TSB-EDGE-05): clear plaintext passphrase on every outcome.
      setPassphrase('');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4 py-6 backdrop-blur-xs">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="terminal-admin-modal-title"
        data-testid="terminal-admin-modal"
        className="w-full max-w-md rounded-xl border border-ink-line bg-ink-2 p-5 text-inv shadow-lift"
      >
        <h2
          id="terminal-admin-modal-title"
          className="text-[16px] font-semibold tracking-tight text-inv"
        >
          Terminal Admin Override
        </h2>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-inv-muted">
          Enter the exact blocked command for a two-step administrator review. The server
          issues a scoped one-time token and consumes it for this session only; all activity is audited.
        </p>

        {activeError ? (
          <div
            id="terminal-admin-error"
            data-testid="terminal-admin-error"
            role="alert"
            aria-live="assertive"
            className="mt-3.5 rounded-lg border border-critical/50 border-l-4 border-l-critical bg-ink px-3 py-2 text-[12px] leading-relaxed text-inv"
          >
            {activeError}
          </div>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-4 space-y-4">
          <div>
            <label
              htmlFor="terminal-admin-passphrase"
              className="block text-[12.5px] font-medium text-inv"
            >
              Command for review
            </label>
            <input
              ref={inputRef}
              id="terminal-admin-passphrase"
              data-testid="terminal-admin-passphrase-input"
              name="passphrase"
              type="password"
              autoComplete="off"
              required
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              disabled={modalState.submitting}
              aria-invalid={Boolean(activeError)}
              aria-describedby={activeError ? 'terminal-admin-error' : undefined}
              placeholder="Enter the blocked command"
              className="mt-1.5 block min-h-[44px] w-full rounded-lg border border-ink-line bg-ink px-3 py-2 text-base sm:text-base text-inv placeholder:text-inv-muted/75 focus:border-green focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-60"
            />
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="terminal-admin-cancel"
              onClick={handleCancel}
              disabled={modalState.submitting}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-3 px-3.5 py-2 text-[12.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="terminal-admin-submit"
              disabled={!submitAllowed}
              aria-busy={modalState.submitting}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-4 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
            >
              {modalState.submitting
                ? 'Verifying…'
                : modalState.cooldownSeconds > 0
                  ? `Locked (${formatAdminCooldown(modalState.cooldownSeconds)})`
                  : 'Enable Override'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** The right-hand pane: a title strip over a live xterm bound to the session. */
export function TerminalPane({
  sessionId,
  exerciseNumber,
  cluster,
  onBackHome,
  initialPolicyNotice = null,
  initialStrikes,
  initialAdminOverride = INITIAL_ADMIN_OVERRIDE_STATE,
  initialPolicyDisconnect = null,
  initialAdminModalState,
  initialNowMs,
  initialInfoBannerDismissed = false,
  mobileMode,
  visible = true,
  initialKeyboardOpen,
  initialInfoBannerExpanded = false,
  suppressDisconnectBanner = false,
  onWorkspaceRevisionChange,
  initialStatus,
  initialDisconnectCloseCode = null,
}: TerminalPaneProps) {
  const { isMobileMode: detectedMobileMode } = useMobileMode();
  const isMobileMode = mobileMode ?? detectedMobileMode;
  const hostRef = useRef<HTMLDivElement>(null);
  const [connectionState, setConnectionState] = useState<{
    sessionId: string | null;
    status: TerminalStatus;
    closeCode: number | null;
  }>(() => ({
    sessionId,
    status: initialStatus ?? (initialPolicyDisconnect ? 'policy_locked' : 'connecting'),
    closeCode: initialDisconnectCloseCode,
  }));
  const status: TerminalStatus =
    connectionState.sessionId === sessionId ? connectionState.status : 'connecting';
  const disconnectCloseCode: number | null =
    connectionState.sessionId === sessionId ? connectionState.closeCode : null;
  const [reconnectKey, setReconnectKey] = useState(0);
  const [policyNotice, setPolicyNotice] = useState<TerminalPolicyNotice | null>(
    initialPolicyNotice,
  );
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [infoBannerDismissed, setInfoBannerDismissed] = useState(initialInfoBannerDismissed);
  const [infoBannerExpanded, setInfoBannerExpanded] = useState(initialInfoBannerExpanded);
  const [strikeCounter, setStrikeCounter] = useState(() => ({
    strikes:
      initialStrikes ??
      (initialPolicyNotice?.severity === 'blocked' ? initialPolicyNotice.strikes : 0),
    maxStrikes: initialPolicyNotice?.severity === 'blocked' ? initialPolicyNotice.maxStrikes : 5,
  }));
  const [adminOverride, setAdminOverride] = useState<TerminalAdminOverrideState>(
    initialAdminOverride,
  );
  const [policyDisconnect, setPolicyDisconnect] = useState<TerminalPolicyDisconnectReason | null>(
    initialPolicyDisconnect,
  );
  const [connectionErrorReason, setConnectionErrorReason] = useState<TerminalDisconnectReason | null>(null);
  const [adminModalState, setAdminModalState] = useState<TerminalAdminModalState>(
    () => initialAdminModalState ?? createInitialTerminalAdminModalState(),
  );
  const [nowMs, setNowMs] = useState<number>(() => initialNowMs ?? Date.now());
  const [workspaceState, setWorkspaceState] = useState<'restoring' | 'synced' | 'syncing' | 'error' | 'blocked' | 'conflict'>('restoring');
  const [workspaceMessage, setWorkspaceMessage] = useState<string | null>(null);
  const [workspaceGate, setWorkspaceGate] = useState<'checking' | 'ready' | 'blocked' | 'error'>(exerciseNumber ? 'checking' : 'ready');
  const [workspaceAttempt, setWorkspaceAttempt] = useState(0);
  const [workspaceConflicts, setWorkspaceConflicts] = useState<WorkspaceConflict[]>([]);
  const [workspaceResolutions, setWorkspaceResolutions] = useState<Record<string, 'keep_local' | 'keep_drive' | 'skip'>>({});
  const workspaceRevisionRef = useRef<string | undefined>(undefined);
  const workspaceReconnectPendingRef = useRef(false);

  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const terminalStatusRef = useRef(status);
  terminalStatusRef.current = status;

  const adminControllerRef = useRef<TerminalAdminController | null>(null);

  useEffect(() => {
    if (!exerciseNumber) {
      setWorkspaceGate('ready');
      workspaceRevisionRef.current = undefined;
      return;
    }
    if (!sessionId) {
      setWorkspaceGate('checking');
      return;
    }
    let cancelled = false;
    setWorkspaceGate('checking');
    setWorkspaceMessage('Checking Google Drive workspace…');
    void preflightTerminalWorkspace(sessionId, exerciseNumber).then((result) => {
      if (cancelled) return;
      workspaceRevisionRef.current = result.revision ?? undefined;
      onWorkspaceRevisionChange?.(result.revision ?? null);
      setWorkspaceGate('ready');
      setWorkspaceState('restoring');
      setWorkspaceMessage(result.fileCount > 0 ? `${result.fileCount} file${result.fileCount === 1 ? '' : 's'} ready to restore` : 'Drive workspace ready');
    }).catch((error: unknown) => {
      if (cancelled) return;
      const code = (error as { code?: string })?.code;
      const required = code === 'WORKSPACE_SYNC_REQUIRED' || code === 'DRIVE_SCOPE_REQUIRED' || code === 'UNAUTHORIZED' || code === 'OAUTH_NOT_CONFIGURED';
      setWorkspaceState(required ? 'blocked' : 'error');
      setWorkspaceConflicts([]);
      setWorkspaceGate(required ? 'blocked' : 'error');
      setWorkspaceMessage(required ? 'Connect Google Drive with app-data access before opening the terminal.' : (error instanceof Error ? error.message : 'Google Drive workspace unavailable'));
    });
    return () => { cancelled = true; };
  }, [sessionId, exerciseNumber, workspaceAttempt, onWorkspaceRevisionChange]);

  const terminalSessionId = exerciseNumber ? (workspaceGate === 'ready' ? sessionId : null) : sessionId;

  useEffect(() => {
    const controller = createTerminalAdminController({
      unlock: async (passphrase) => {
        const activeSessionId = sessionIdRef.current;
        if (!activeSessionId) {
          throw new Error('No active terminal session.');
        }
        return unlockTerminalAdminOverride(activeSessionId, passphrase);
      },
      lock: async () => {
        const activeSessionId = sessionIdRef.current;
        if (!activeSessionId) {
          throw new Error('No active terminal session.');
        }
        return lockTerminalAdminOverride(activeSessionId);
      },
      onOverrideChange: (nextState) => {
        setAdminOverride(nextState);
        if (nextState.active) {
          setNowMs(Date.now());
        }
      },
    });
    adminControllerRef.current = controller;
    const unsubscribe = controller.subscribe((next) => setAdminModalState(next));
    return () => {
      unsubscribe();
      controller.dispose();
      if (adminControllerRef.current === controller) {
        adminControllerRef.current = null;
      }
    };
  }, []);

  const handleStatusChange = useCallback(
    (nextStatus: TerminalStatus) => {
      if (nextStatus === 'open') {
        workspaceReconnectPendingRef.current = false;
      } else if ((nextStatus === 'closed' || nextStatus === 'error') && workspaceReconnectPendingRef.current) {
        // A failed retry should become actionable again; a closed state from a
        // successful retry is handled by the workspace restore effect instead.
        workspaceReconnectPendingRef.current = false;
      }
      setConnectionState((prev) => ({
        sessionId: sessionIdRef.current,
        status: nextStatus,
        closeCode:
          nextStatus === 'connecting' || nextStatus === 'open'
            ? null
            : prev.sessionId === sessionIdRef.current
              ? prev.closeCode
              : null,
      }));
    },
    [],
  );

  useEffect(() => {
    if (!terminalSessionId || !exerciseNumber || status !== 'open') return;
    let cancelled = false;
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => controller.abort(), WORKSPACE_RESTORE_TIMEOUT_MS);
    setWorkspaceState('restoring');
    setWorkspaceMessage(null);
    void restoreTerminalWorkspace(terminalSessionId, exerciseNumber, controller.signal).then((result) => {
      if (cancelled) return;
      workspaceRevisionRef.current = result.revision ?? undefined;
      onWorkspaceRevisionChange?.(result.revision ?? null);
      setWorkspaceState('synced');
      setWorkspaceConflicts([]);
      setWorkspaceMessage(`${result.restoredFileCount} file${result.restoredFileCount === 1 ? '' : 's'} restored`);
    }).catch((error: unknown) => {
      if (cancelled) return;
      const code = (error as { code?: string })?.code;
      setWorkspaceState(code === 'DRIVE_SCOPE_REQUIRED' || code === 'UNAUTHORIZED' || code === 'OAUTH_NOT_CONFIGURED' || code === 'WORKSPACE_SYNC_REQUIRED' ? 'blocked' : 'error');
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      setWorkspaceMessage(
        aborted
          ? 'Terminal sandbox did not become ready. Retry restore or leave the session.'
          : code === 'DRIVE_SCOPE_REQUIRED' || code === 'UNAUTHORIZED'
            ? 'Connect Google Drive to persist terminal files.'
            : (error instanceof Error ? error.message : 'Workspace restore failed'),
      );
    });
    return () => {
      cancelled = true;
      controller.abort();
      globalThis.clearTimeout(timeout);
    };
  }, [terminalSessionId, exerciseNumber, status, workspaceAttempt, onWorkspaceRevisionChange]);

  useEffect(() => {
    if (!exerciseNumber || !shouldMarkWorkspaceRestoreUnavailable(status, workspaceState, workspaceReconnectPendingRef.current)) return;
    setWorkspaceState('error');
    setWorkspaceMessage('Terminal sandbox did not become ready. Retry restore or leave the session.');
  }, [exerciseNumber, status, workspaceState]);

  useEffect(() => {
    if (!terminalSessionId || !exerciseNumber || status !== 'open' || workspaceState !== 'synced') return;
    let cancelled = false;
    const checkpoint = () => {
      setWorkspaceState('syncing');
      void syncTerminalWorkspace(terminalSessionId, {
        exerciseNumber,
        baseRevision: workspaceRevisionRef.current,
      }).then((result) => {
        if (cancelled) return;
        workspaceRevisionRef.current = result.revision;
        onWorkspaceRevisionChange?.(result.revision);
        setWorkspaceState('synced');
        setWorkspaceMessage(`${result.fileCount} file${result.fileCount === 1 ? '' : 's'} checkpointed`);
      }).catch((error: unknown) => {
        if (cancelled) return;
        const apiError = error as { code?: string; details?: { conflicts?: WorkspaceConflict[]; remoteRevision?: string } };
        if (apiError.code === 'WORKSPACE_CONFLICT' && apiError.details?.conflicts?.length) {
          setWorkspaceConflicts(apiError.details.conflicts);
          setWorkspaceState('conflict');
          setWorkspaceMessage('Resolve Drive conflicts before continuing sync.');
          return;
        }
        setWorkspaceState('error');
        setWorkspaceMessage(error instanceof Error ? error.message : 'Workspace checkpoint failed; retry available.');
      });
    };
    const interval = window.setInterval(checkpoint, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [terminalSessionId, exerciseNumber, status, workspaceState, onWorkspaceRevisionChange]);

  const resolveWorkspaceConflict = useCallback((path: string, action: 'keep_local' | 'keep_drive' | 'skip') => {
    if (!terminalSessionId || !exerciseNumber) return;
    const next = { ...workspaceResolutions, [path]: action };
    setWorkspaceResolutions(next);
    setWorkspaceState('syncing');
    void syncTerminalWorkspace(terminalSessionId, {
      exerciseNumber,
      baseRevision: workspaceRevisionRef.current,
      resolutions: Object.entries(next).map(([conflictPath, conflictAction]) => ({ path: conflictPath, action: conflictAction })),
    }).then((result) => {
      workspaceRevisionRef.current = result.revision;
      onWorkspaceRevisionChange?.(result.revision);
      setWorkspaceConflicts([]);
      setWorkspaceResolutions({});
      setWorkspaceState('synced');
      setWorkspaceMessage(`${result.fileCount} file${result.fileCount === 1 ? '' : 's'} checkpointed`);
    }).catch((error: unknown) => {
      const apiError = error as { code?: string; details?: { conflicts?: WorkspaceConflict[] } };
      if (apiError.code === 'WORKSPACE_CONFLICT' && apiError.details?.conflicts?.length) {
        setWorkspaceConflicts(apiError.details.conflicts);
        setWorkspaceState('conflict');
        setWorkspaceMessage('Choose a resolution for each conflicting file.');
      } else {
        setWorkspaceState('error');
        setWorkspaceMessage(error instanceof Error ? error.message : 'Conflict resolution failed; retry available.');
      }
    });
  }, [exerciseNumber, terminalSessionId, workspaceResolutions, onWorkspaceRevisionChange]);

  const handleDisconnect = useCallback((detail: TerminalDisconnectDetail) => {
    setConnectionErrorReason(classifyTerminalDisconnect(detail.code, detail.reason));
    const activeSessionId = sessionIdRef.current;
    const activeExerciseNumber = exerciseNumber;
    if (shouldCheckpointWorkspaceOnDisconnect(activeSessionId, activeExerciseNumber, terminalStatusRef.current)) {
      void syncTerminalWorkspace(activeSessionId!, {
        exerciseNumber: activeExerciseNumber!,
        baseRevision: workspaceRevisionRef.current ?? undefined,
      }).then((result) => {
        workspaceRevisionRef.current = result.revision;
        onWorkspaceRevisionChange?.(result.revision);
      }).catch(() => {
        // A dropped connection can race backend teardown; the next restore/checkpoint remains retryable.
      });
    }
    setConnectionState((prev) => ({
      sessionId: activeSessionId,
      status: prev.sessionId === activeSessionId ? prev.status : 'closed',
      closeCode: detail.code,
    }));
  }, [exerciseNumber, onWorkspaceRevisionChange]);

  const handlePolicyNotice = useCallback((notice: TerminalPolicyNotice) => {
    setPolicyNotice(notice);
    setNoticeDismissed(false);
    setStrikeCounter((prev) =>
      applyPolicyNoticeToStrikeCount(prev.strikes, prev.maxStrikes, notice),
    );
  }, []);

  const handleAdminOverride = useCallback((nextState: TerminalAdminOverrideState) => {
    setAdminOverride(nextState);
    if (nextState.active) {
      setNowMs(Date.now());
    }
  }, []);

  const handlePolicyDisconnect = useCallback((reason: TerminalPolicyDisconnectReason) => {
    setPolicyDisconnect(reason);
    closeAdminModalOnPolicyDisconnect(reason, adminControllerRef.current);
  }, []);

  const {
    focusTerminal,
    refitTerminal,
    sendTerminalInput,
    keyboardOpen,
    pageUnloading,
    showKeyboard,
    hideKeyboard,
  } = useTerminalSession(
    hostRef,
    terminalSessionId,
    handleStatusChange,
    reconnectKey,
    {
      onPolicyNotice: handlePolicyNotice,
      onAdminOverride: handleAdminOverride,
      onPolicyDisconnect: handlePolicyDisconnect,
      onDisconnect: handleDisconnect,
    },
    {
      mobileMode: isMobileMode,
      initialKeyboardOpen,
      suppressTransientDisconnect: suppressDisconnectBanner,
    },
  );

  // Reset per-session policy, override, disconnect, and modal state cleanly when sessionId changes.
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    setConnectionState({
      sessionId,
      status: 'connecting',
      closeCode: null,
    });
    setPolicyNotice(null);
    setNoticeDismissed(false);
    setInfoBannerDismissed((prev) => nextInfoBannerDismissedState(prev, 'session_change'));
    setInfoBannerExpanded(false);
    setStrikeCounter({ strikes: 0, maxStrikes: 5 });
    setAdminOverride(INITIAL_ADMIN_OVERRIDE_STATE);
    setPolicyDisconnect(null);
    setConnectionErrorReason(null);
    adminControllerRef.current?.reset();
  }, [sessionId]);

  // Live 1-second countdown while admin override is active with a valid expiry timestamp.
  // Auto-expires `adminOverride.active` and clears the interval immediately at/past `expiresAt`.
  useEffect(() => {
    if (!adminOverride.active || !adminOverride.expiresAt) return;
    const expiryMs = Date.parse(adminOverride.expiresAt);
    if (!Number.isFinite(expiryMs)) return;

    const initialNow = Date.now();
    setNowMs(initialNow);
    if (initialNow >= expiryMs) {
      setAdminOverride((prev) => (prev.active ? { ...prev, active: false, expiresAt: null } : prev));
      return;
    }

    const id = window.setInterval(() => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      if (currentNow >= expiryMs) {
        window.clearInterval(id);
        setAdminOverride((prev) =>
          prev.active ? { ...prev, active: false, expiresAt: null } : prev,
        );
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [adminOverride.active, adminOverride.expiresAt]);

  const effectiveAdminOverride = resolveEffectiveAdminOverride(adminOverride, nowMs);
  const { strikes, maxStrikes } = strikeCounter;
  const showBanner = Boolean(policyNotice) && !noticeDismissed;
  const showInfoBanner = shouldShowTerminalRestrictionInfoBanner({
    sessionId,
    infoBannerDismissed,
    showBanner,
    adminOverrideActive: effectiveAdminOverride.active,
    policyDisconnect,
  });

  // Refit xterm on discrete layout transitions (mobile tab becoming visible or banner/mode changes)
  // via useTerminalSession's single coalesced rAF scheduler instead of stacked double-rAF loops.
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    if (!visible) {
      prevVisibleRef.current = false;
      return;
    }
    const becameVisible = !prevVisibleRef.current;
    prevVisibleRef.current = true;
    refitTerminal({ force: becameVisible });
  }, [
    visible,
    isMobileMode,
    showInfoBanner,
    infoBannerExpanded,
    showBanner,
    effectiveAdminOverride.active,
    policyDisconnect,
    refitTerminal,
  ]);

  const handlePolicyReconnect = useCallback(() => {
    setPolicyDisconnect(null);
    setPolicyNotice(null);
    setNoticeDismissed(false);
    setInfoBannerDismissed((prev) => nextInfoBannerDismissedState(prev, 'reconnect'));
    setInfoBannerExpanded(false);
    setStrikeCounter({ strikes: 0, maxStrikes: 5 });
    setConnectionErrorReason(null);
    setReconnectKey((k) => k + 1);
  }, []);

  const handleTerminalReconnect = useCallback(async () => {
    setConnectionErrorReason(null);
    if (sessionId && shouldReconnectForWorkspaceRetry(status)) {
      try {
        await recoverInterruptedSession(sessionId);
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === 'SESSION_UNAVAILABLE' || (error as { status?: number })?.status === 410) {
          setWorkspaceState('error');
          setWorkspaceMessage('This lab session ended after the backend restart. Return home and start a new Lab 1 session; Drive workspace data is unchanged.');
          return;
        }
        // A transient recovery failure can still be retried through the WS.
      }
    }
    setReconnectKey((key) => key + 1);
  }, [sessionId, status]);

  const handleWorkspaceRetry = useCallback(() => {
    workspaceReconnectPendingRef.current = shouldReconnectForWorkspaceRetry(status);
    setWorkspaceState('restoring');
    setWorkspaceMessage('Retrying Google Drive workspace restore…');
    setWorkspaceConflicts([]);
    setWorkspaceAttempt((attempt) => attempt + 1);
    if (shouldReconnectForWorkspaceRetry(status)) {
      void handleTerminalReconnect();
    }
  }, [handleTerminalReconnect, status]);

  const handleOpenAdminModal = useCallback(() => {
    adminControllerRef.current?.open();
  }, []);

  const handleCloseAdminModal = useCallback(
    (onPassphraseCleared?: () => void) => {
      adminControllerRef.current?.close(onPassphraseCleared);
      focusTerminal();
    },
    [focusTerminal],
  );

  const handleSubmitAdminPassphrase = useCallback(
    async (passphrase: string, onPassphraseCleared?: () => void): Promise<boolean> => {
      const controller = adminControllerRef.current;
      if (!controller) {
        onPassphraseCleared?.();
        return false;
      }
      const succeeded = await controller.submitPassphrase(passphrase, onPassphraseCleared);
      if (succeeded) {
        focusTerminal();
      }
      return succeeded;
    },
    [focusTerminal],
  );

  const handleRevokeAdminOverride = useCallback(() => {
    void adminControllerRef.current?.revoke().then(() => {
      focusTerminal();
    });
  }, [focusTerminal]);

  const disconnected = shouldShowTerminalDisconnectCallout({
    sessionId,
    status,
    policyDisconnect,
    suppressTransientDisconnect: connectionErrorReason
      ? false
      : Boolean(suppressDisconnectBanner || pageUnloading),
    closeCode: disconnectCloseCode,
  });
  const overrideRemaining = effectiveAdminOverride.active
    ? formatAdminOverrideRemaining(effectiveAdminOverride.expiresAt, nowMs)
    : null;
  const showAdminModal =
    effectiveAdminOverride.available && !effectiveAdminOverride.active && adminModalState.open;

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-term">
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-b border-ink-line bg-ink-2 px-3 py-1">
        <span className="flex items-center gap-1.5" aria-hidden>
          <span className="h-2.5 w-2.5 rounded-full bg-critical/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-time/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-green/80" />
        </span>
        <span className="ml-1 font-mono text-[11.5px] text-inv-muted">
          bash — {cluster ?? 'session'}
        </span>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {sessionId && exerciseNumber ? (
            <span
              data-testid="terminal-workspace-status"
              role={workspaceState === 'error' || workspaceState === 'blocked' || workspaceState === 'conflict' ? 'alert' : 'status'}
              className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.08em] ${workspaceState === 'synced' ? 'bg-green/15 text-green' : workspaceState === 'blocked' || workspaceState === 'error' || workspaceState === 'conflict' ? 'bg-critical/20 text-critical' : 'bg-caution/15 text-caution'}`}
              title={workspaceMessage ?? undefined}
            >
              {workspaceState === 'synced' ? `DRIVE · ${workspaceMessage ?? 'SYNCED'}` : workspaceState === 'blocked' ? 'DRIVE · REQUIRED' : workspaceState === 'conflict' ? 'DRIVE · CONFLICT' : workspaceState === 'error' ? 'DRIVE · RETRY' : workspaceState === 'syncing' ? 'DRIVE · SYNCING' : 'DRIVE · RESTORING'}
            </span>
          ) : null}
          {effectiveAdminOverride.active ? (
            <>
              <span
                data-testid="terminal-admin-active-pill"
                className="inline-flex items-center rounded border border-amber-500/50 bg-amber-800 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.08em] text-amber-50"
              >
                {overrideRemaining
                  ? `ADMIN OVERRIDE · ${overrideRemaining}`
                  : 'ADMIN OVERRIDE ACTIVE'}
              </span>
              <button
                type="button"
                data-testid="terminal-admin-revoke-button"
                onClick={handleRevokeAdminOverride}
                disabled={adminModalState.revoking}
                aria-busy={adminModalState.revoking}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-amber-500/60 bg-ink-3 px-2.5 py-2 text-[11.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
              >
                {adminModalState.revoking ? 'Revoking…' : 'Revoke'}
              </button>
            </>
          ) : (
            <>
              <span
                data-testid="terminal-sandbox-pill"
                className="inline-flex items-center rounded border border-emerald-500/40 bg-emerald-950 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.1em] text-emerald-100"
              >
                SANDBOXED
              </span>
              {strikes > 0 ? (
                <span
                  data-testid="terminal-strikes-pill"
                  className="inline-flex items-center rounded border border-red-500/50 bg-red-800 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-red-50"
                >
                  {strikes}/{maxStrikes} strikes
                </span>
              ) : null}
              {effectiveAdminOverride.available ? (
                <button
                  type="button"
                  data-testid="terminal-admin-trigger"
                  onClick={handleOpenAdminModal}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-ink-line bg-ink-3 px-2.5 py-2 text-[11.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
                >
                  Admin Override
                </button>
              ) : null}
            </>
          )}

          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.12em] ${STATUS_CLASS[status]}`}
          >
            {STATUS_LABEL[status]}
          </span>
        </div>
      </div>

      {showBanner && policyNotice ? (
        <TerminalPolicyBanner
          notice={policyNotice}
          onDismiss={() => {
            setNoticeDismissed(true);
            focusTerminal();
          }}
        />
      ) : showInfoBanner ? (
        <TerminalRestrictionInfoBanner
          mobileMode={isMobileMode}
          expanded={infoBannerExpanded}
          onToggleExpanded={() => setInfoBannerExpanded((prev) => !prev)}
          onDismiss={() => {
            setInfoBannerDismissed((prev) => nextInfoBannerDismissedState(prev, 'dismiss'));
            setInfoBannerExpanded(false);
            focusTerminal();
          }}
        />
      ) : null}

      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} className="absolute inset-0 px-2 py-2" />
        {(workspaceGate !== 'ready' || workspaceState === 'restoring' || workspaceState === 'error' || workspaceState === 'blocked') && exerciseNumber ? (
          <div className="absolute inset-0 z-30 grid place-items-center bg-term/95 px-5 text-center">
            <div className="max-w-md rounded-lg border border-ink-line bg-ink-2 px-5 py-5 shadow-lift">
              <p className="font-mono text-xs uppercase tracking-[0.12em] text-caution">Google Drive workspace</p>
              <p className="mt-2 text-sm text-inv">{workspaceGate === 'checking' ? 'Checking Drive access before opening the terminal…' : workspaceState === 'restoring' ? 'Restoring your Drive workspace before terminal readiness…' : workspaceMessage ?? 'Drive persistence is required for this lab.'}</p>
              {workspaceGate !== 'checking' && workspaceState !== 'restoring' ? (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <button type="button" onClick={handleWorkspaceRetry} className="rounded-md bg-green px-3 py-2 text-xs font-semibold text-ink">Retry restore</button>
                  {onBackHome ? (
                    <button type="button" onClick={onBackHome} className="rounded-md border border-ink-line bg-ink px-3 py-2 text-xs font-medium text-inv-muted hover:text-inv">Leave session</button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
        {workspaceConflicts.length > 0 ? (
          <div className="absolute inset-x-3 bottom-3 z-20 rounded-lg border border-time/50 bg-ink-2/95 p-3 shadow-lift backdrop-blur" role="alert">
            <p className="font-mono text-xs font-semibold uppercase tracking-[0.08em] text-caution">Drive conflicts need a choice</p>
            <p className="mt-1 text-[12px] text-inv-muted">These files changed locally and in Drive. Nothing is overwritten until you choose.</p>
            <div className="mt-2 space-y-2">
              {workspaceConflicts.map((conflict) => (
                <div key={conflict.path} className="flex flex-wrap items-center gap-1.5 text-[12px]">
                  <div className="min-w-0 flex-1 truncate text-inv"><code>{conflict.path}</code><span className="ml-2 text-[10px] text-inv-muted">local {conflict.local?.sha256.slice(0, 8) ?? 'missing'} · Drive {conflict.drive?.sha256.slice(0, 8) ?? 'missing'}</span></div>
                  {(['keep_local', 'keep_drive', 'skip'] as const).map((action) => (
                    <button key={action} type="button" onClick={() => resolveWorkspaceConflict(conflict.path, action)} className="rounded border border-ink-line bg-ink-3 px-2 py-1 text-[11px] text-inv hover:bg-surface-hover">
                      {action === 'keep_local' ? 'Keep local' : action === 'keep_drive' ? 'Keep Drive' : 'Skip'}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {policyDisconnect ? (
          <TerminalPolicyDisconnectCallout
            reason={policyDisconnect}
            onReconnect={handlePolicyReconnect}
            onBackHome={onBackHome}
          />
        ) : null}
        {connectionErrorReason && disconnected ? (
          <TerminalConnectionErrorCallout reason={connectionErrorReason} onReconnect={() => void handleTerminalReconnect()} />
        ) : null}
        {disconnected && !connectionErrorReason ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="terminal-disconnect-callout"
            className="absolute inset-x-3 bottom-3 z-20 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ink-line bg-ink-2/95 px-3.5 py-2.5 shadow-lift backdrop-blur"
          >
            <span className="font-mono text-[12px] text-inv">
              Terminal {status === 'error' ? 'connection error' : 'session closed'}.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleTerminalReconnect()}
                className="rounded-md bg-green px-2.5 py-1 text-[11.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green"
              >
                Reconnect
              </button>
              {onBackHome ? (
                <button
                  type="button"
                  onClick={onBackHome}
                  className="rounded-md border border-ink-line bg-ink px-2.5 py-1 text-[11.5px] font-medium text-inv-muted transition-colors hover:text-inv focus-visible:outline-2 focus-visible:outline-green"
                >
                  Back to home
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {sessionId ? null : (
          <div className="absolute inset-0 grid place-items-center bg-term">
            <p className="font-mono text-[12px] text-inv-muted">Waiting for a cluster session…</p>
          </div>
        )}
      </div>

      {isMobileMode && Boolean(sessionId) ? (
        <div
          data-testid="terminal-mobile-toolbar"
          className="flex shrink-0 items-center gap-1.5 border-t border-ink-line bg-ink-2 px-2 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]"
        >
          <button
            type="button"
            data-testid="terminal-keyboard-toggle"
            aria-pressed={keyboardOpen}
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (keyboardOpen) {
                hideKeyboard();
              } else {
                showKeyboard();
              }
            }}
            className={`inline-flex min-h-[40px] shrink-0 items-center justify-center rounded-md border px-2.5 text-[12px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-green ${
              keyboardOpen
                ? 'border-emerald-500/50 bg-emerald-800 text-emerald-50'
                : 'border-ink-line bg-ink-3 text-inv hover:bg-surface-hover'
            }`}
          >
            {keyboardOpen ? 'Hide Keyboard' : 'Show Keyboard'}
          </button>
          <div
            data-testid="terminal-mobile-keybar"
            role="toolbar"
            aria-label="Terminal special keys"
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto scroll-slim py-0.5"
          >
            {MOBILE_TERMINAL_SHORTCUT_KEYS.map((key) => (
              <button
                key={key.id}
                type="button"
                data-testid={key.testId}
                aria-label={key.ariaLabel}
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => sendTerminalInput(key.seq)}
                className="inline-flex min-h-[40px] min-w-[36px] shrink-0 items-center justify-center rounded-md border border-ink-line bg-ink-3 px-2.5 font-mono text-[12px] font-semibold text-inv transition-colors active:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
              >
                {key.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {showAdminModal ? (
        <TerminalAdminOverrideModal
          modalState={adminModalState}
          onSubmitPassphrase={handleSubmitAdminPassphrase}
          onClose={handleCloseAdminModal}
        />
      ) : null}
    </section>
  );
}
