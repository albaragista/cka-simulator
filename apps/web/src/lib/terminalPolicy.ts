/**
 * Pure TypeScript terminal command-restriction policy wire types, ANSI/control
 * sanitization, non-spoofable WebSocket server-frame demultiplexer, and
 * break-glass admin override modal state machine.
 *
 * Security invariants:
 * - Zero hardcoded passphrases or client-side secret env vars (CWE-798).
 * - Zero client persistence in browser storage, cookies, or URLs.
 * - Strict plain-object checks rejecting `__proto__` / `constructor` / `prototype`
 *   keys and non-finite numeric fields (`TSB-EDGE-04`).
 * - Passphrase input is cleared immediately on every completion, close, reset,
 *   and dispose (`TSB-EDGE-05`).
 */

import { ApiRequestError } from './api.ts';

export type TerminalPolicySeverity = 'warning' | 'blocked';

export interface TerminalPolicyNotice {
  severity: TerminalPolicySeverity;
  code: string;
  commandPreview: string;
  message: string;
  strikes: number;
  maxStrikes: number;
  timestamp: string;
}

export interface TerminalAdminOverrideState {
  active: boolean;
  available: boolean;
  expiresAt: string | null;
}

export type TerminalPolicyDisconnectReason = 'policy_violation' | 'admin_lockout';

export interface TerminalRestrictionInfoBannerVisibilityInput {
  sessionId: string | null;
  infoBannerDismissed: boolean;
  showBanner: boolean;
  adminOverrideActive: boolean;
  policyDisconnect: TerminalPolicyDisconnectReason | null;
}

export interface TerminalDisconnectCalloutVisibilityInput {
  sessionId: string | null;
  status: 'connecting' | 'open' | 'closed' | 'error' | 'policy_locked';
  policyDisconnect: TerminalPolicyDisconnectReason | null;
  suppressTransientDisconnect: boolean;
  closeCode?: number | null;
}

export type TerminalInfoBannerLifecycleEvent = 'dismiss' | 'session_change' | 'reconnect';

export type ServerTerminalFrame =
  | { kind: 'output'; data: string }
  | { kind: 'policy_notice'; notice: TerminalPolicyNotice }
  | { kind: 'admin_override'; state: TerminalAdminOverrideState }
  | { kind: 'raw_output'; data: string };

export interface RawTerminalPolicyNotice {
  severity: TerminalPolicySeverity;
  code: string;
  commandPreview: string;
  message: string;
  strikes: number;
  maxStrikes: number;
  timestamp?: string;
}

export interface TerminalAdminModalState {
  open: boolean;
  submitting: boolean;
  revoking: boolean;
  errorMessage: string | null;
  errorCode: string | null;
  remainingAttempts: number | null;
  cooldownSeconds: number;
}

export interface TerminalAdminErrorClassification {
  message: string;
  code: string | null;
  remainingAttempts: number | null;
  retryAfterSeconds?: number;
}

export interface TerminalAdminControllerOptions {
  unlock: (passphrase: string) => Promise<TerminalAdminOverrideState>;
  lock: () => Promise<TerminalAdminOverrideState>;
  onOverrideChange?: (state: TerminalAdminOverrideState) => void;
  onPassphraseCleared?: () => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
}

export interface TerminalAdminController {
  getState(): TerminalAdminModalState;
  subscribe(listener: (state: TerminalAdminModalState) => void): () => void;
  open(): void;
  close(onPassphraseCleared?: () => void): void;
  submitPassphrase(passphrase: string, onPassphraseCleared?: () => void): Promise<boolean>;
  revoke(): Promise<boolean>;
  reset(onPassphraseCleared?: () => void): void;
  dispose(onPassphraseCleared?: () => void): void;
}

export const INITIAL_ADMIN_OVERRIDE_STATE: TerminalAdminOverrideState = {
  active: false,
  available: false,
  expiresAt: null,
};

const MAX_COMMAND_PREVIEW_LEN = 80;
const MAX_CODE_LEN = 64;
const MAX_MESSAGE_LEN = 320;
const MAX_TIMESTAMP_LEN = 64;
const DEFAULT_ADMIN_LOCKOUT_SECONDS = 900;

const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_SEQUENCE_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g;
const WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

const FORBIDDEN_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

/**
 * Strip all ANSI CSI/OSC/ESC sequences plus C0/DEL/C1 control characters and
 * enforce a hard maximum character length.
 */
export function sanitizeTerminalNoticeText(input: string, maxLength: number): string {
  const stripped = input
    .replace(OSC_SEQUENCE_RE, '')
    .replace(CSI_SEQUENCE_RE, '')
    .replace(ESC_TWO_BYTE_RE, '')
    .replace(/\x1b/g, '')
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (maxLength <= 0) return '';
  return stripped.length > maxLength ? stripped.slice(0, maxLength) : stripped;
}

/** Sanitize and bound all fields of a validated `policy_notice` payload. */
export function sanitizePolicyNotice(raw: RawTerminalPolicyNotice): TerminalPolicyNotice {
  const sanitizedTimestamp =
    typeof raw.timestamp === 'string'
      ? sanitizeTerminalNoticeText(raw.timestamp, MAX_TIMESTAMP_LEN)
      : '';
  return {
    severity: raw.severity,
    code: sanitizeTerminalNoticeText(raw.code, MAX_CODE_LEN),
    commandPreview: sanitizeTerminalNoticeText(raw.commandPreview, MAX_COMMAND_PREVIEW_LEN),
    message: sanitizeTerminalNoticeText(raw.message, MAX_MESSAGE_LEN),
    strikes: Math.max(0, Math.floor(raw.strikes)),
    maxStrikes: Math.max(1, Math.floor(raw.maxStrikes)),
    timestamp: sanitizedTimestamp || new Date().toISOString(),
  };
}

export function sanitizeAdminOverrideState(
  raw: TerminalAdminOverrideState,
): TerminalAdminOverrideState {
  const sanitizedExpiry =
    typeof raw.expiresAt === 'string'
      ? sanitizeTerminalNoticeText(raw.expiresAt, MAX_TIMESTAMP_LEN) || null
      : null;
  return {
    active: Boolean(raw.active),
    available: Boolean(raw.available),
    expiresAt: sanitizedExpiry,
  };
}

function isSafePlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  for (const forbidden of FORBIDDEN_OWN_KEYS) {
    if (Object.hasOwn(value, forbidden)) {
      return false;
    }
  }
  return true;
}

function ownProperty(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * Non-spoofable Server -> Client WebSocket frame demultiplexer (`TSB-EDGE-04`).
 *
 * - `{ type: 'output', data: string }` is NEVER re-parsed: PTY stdout containing
 *   forged `policy_notice` or `admin_override` JSON stays plain terminal output.
 * - `{ type: 'policy_notice', ... }` and `{ type: 'admin_override', ... }` are
 *   accepted only as strict plain objects with exact primitive field types.
 * - Any other payload (including legacy plain-text PTY chunks and arbitrary JSON)
 *   falls back to `{ kind: 'raw_output', data: raw }`.
 */
export function parseServerTerminalFrame(raw: string): ServerTerminalFrame {
  if (!raw.startsWith('{')) {
    return { kind: 'raw_output', data: raw };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { kind: 'raw_output', data: raw };
  }

  if (!isSafePlainObject(parsed)) {
    return { kind: 'raw_output', data: raw };
  }

  const frameType = ownProperty(parsed, 'type');

  if (frameType === 'output') {
    const data = ownProperty(parsed, 'data');
    if (typeof data === 'string') {
      return { kind: 'output', data };
    }
    return { kind: 'raw_output', data: raw };
  }

  if (frameType === 'policy_notice') {
    const severity = ownProperty(parsed, 'severity');
    const code = ownProperty(parsed, 'code');
    const commandPreview = ownProperty(parsed, 'commandPreview');
    const message = ownProperty(parsed, 'message');
    const strikes = ownProperty(parsed, 'strikes');
    const maxStrikes = ownProperty(parsed, 'maxStrikes');
    const timestamp = ownProperty(parsed, 'timestamp');

    if (
      (severity === 'warning' || severity === 'blocked') &&
      typeof code === 'string' &&
      typeof commandPreview === 'string' &&
      typeof message === 'string' &&
      typeof strikes === 'number' &&
      Number.isFinite(strikes) &&
      typeof maxStrikes === 'number' &&
      Number.isFinite(maxStrikes) &&
      (timestamp === undefined || typeof timestamp === 'string')
    ) {
      return {
        kind: 'policy_notice',
        notice: sanitizePolicyNotice({
          severity,
          code,
          commandPreview,
          message,
          strikes,
          maxStrikes,
          timestamp,
        }),
      };
    }
    return { kind: 'raw_output', data: raw };
  }

  if (frameType === 'admin_override') {
    const active = ownProperty(parsed, 'active');
    const available = ownProperty(parsed, 'available');
    const expiresAt = ownProperty(parsed, 'expiresAt');

    if (
      typeof active === 'boolean' &&
      typeof available === 'boolean' &&
      (expiresAt === null || expiresAt === undefined || typeof expiresAt === 'string')
    ) {
      return {
        kind: 'admin_override',
        state: {
          active,
          available,
          expiresAt:
            typeof expiresAt === 'string'
              ? sanitizeTerminalNoticeText(expiresAt, MAX_TIMESTAMP_LEN) || null
              : null,
        },
      };
    }
    return { kind: 'raw_output', data: raw };
  }

  return { kind: 'raw_output', data: raw };
}

/**
 * Resolve effective admin override state at `nowMs`. When `active` is true and
 * `expiresAt` is a valid timestamp at or before `nowMs`, immediately transitions
 * to `{ ...state, active: false, expiresAt: null }` so the header never stalls
 * at `ADMIN OVERRIDE · 00:00`.
 */
export function resolveEffectiveAdminOverride(
  state: TerminalAdminOverrideState,
  nowMs = Date.now(),
): TerminalAdminOverrideState {
  if (!state.active || typeof state.expiresAt !== 'string') {
    return state;
  }
  const expiryMs = Date.parse(state.expiresAt);
  if (Number.isFinite(expiryMs) && nowMs >= expiryMs) {
    return {
      ...state,
      active: false,
      expiresAt: null,
    };
  }
  return state;
}

/**
 * Update session strike counters from an incoming `policy_notice`.
 * Warning notices (workstation tips) never mutate or reset accumulated strikes.
 */
export function applyPolicyNoticeToStrikeCount(
  currentStrikes: number,
  currentMaxStrikes: number,
  notice: TerminalPolicyNotice,
): { strikes: number; maxStrikes: number } {
  if (notice.severity !== 'blocked') {
    return {
      strikes: currentStrikes,
      maxStrikes: currentMaxStrikes,
    };
  }
  return {
    strikes: notice.strikes,
    maxStrikes: notice.maxStrikes,
  };
}

/**
 * Handle any terminal policy disconnect (`policy_violation` or `admin_lockout`)
 * by unconditionally closing an open admin override modal and clearing any
 * in-progress passphrase state (`P3-1` / `TSB-EDGE-05`).
 */
export function closeAdminModalOnPolicyDisconnect(
  _reason: TerminalPolicyDisconnectReason,
  controller: Pick<TerminalAdminController, 'close'> | null,
  onPassphraseCleared?: () => void,
): void {
  controller?.close(onPassphraseCleared);
}

/**
 * Determine whether the proactive, per-session dismissible command-restriction
 * info banner should occupy the single top banner slot above `xterm`.
 */
export function shouldShowTerminalRestrictionInfoBanner({
  sessionId,
  infoBannerDismissed,
  showBanner,
  adminOverrideActive,
  policyDisconnect,
}: TerminalRestrictionInfoBannerVisibilityInput): boolean {
  return (
    Boolean(sessionId) &&
    !infoBannerDismissed &&
    !showBanner &&
    !adminOverrideActive &&
    !policyDisconnect
  );
}

/**
 * Determine whether the generic terminal disconnect/error callout should render.
 * Suppresses transient disconnects during intentional pause/leave/switch/unmount,
 * while always preserving WS 1008 policy/ticket close errors and never stacking
 * alongside `TerminalPolicyDisconnectCallout`.
 */
export function shouldShowTerminalDisconnectCallout({
  sessionId,
  status,
  policyDisconnect,
  suppressTransientDisconnect,
  closeCode = null,
}: TerminalDisconnectCalloutVisibilityInput): boolean {
  if (!sessionId || policyDisconnect !== null) {
    return false;
  }
  if (status !== 'closed' && status !== 'error') {
    return false;
  }
  if (closeCode === 1008) {
    return true;
  }
  return !suppressTransientDisconnect;
}

/**
 * Pure per-session dismiss & reset transition for the proactive command-restriction
 * info banner. Dismiss hides it for the active session; session change or reconnect
 * restores it to visible (`false`).
 */
export function nextInfoBannerDismissedState(
  currentDismissed: boolean,
  event: TerminalInfoBannerLifecycleEvent,
): boolean {
  if (event === 'dismiss') return true;
  if (event === 'session_change' || event === 'reconnect') return false;
  return currentDismissed;
}

/** Format active admin override expiry as `mm:ss`, or `null` when unavailable/unparseable. */
export function formatAdminOverrideRemaining(
  expiresAt: string | null,
  nowMs = Date.now(),
): string | null {
  if (!expiresAt) return null;
  const expiryMs = Date.parse(expiresAt);
  if (Number.isNaN(expiryMs)) return null;
  const remainingSeconds = Math.max(0, Math.ceil((expiryMs - nowMs) / 1000));
  const minutes = String(Math.floor(remainingSeconds / 60)).padStart(2, '0');
  const seconds = String(remainingSeconds % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

/** Format remaining admin override rate-limit cooldown seconds as `Xm Ys`, `Xm`, or `Ys`. */
export function formatAdminCooldown(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  if (whole >= 60) {
    const minutes = Math.floor(whole / 60);
    const remainingSeconds = whole % 60;
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }
  return `${whole}s`;
}

export function formatAdminRateLimitMessage(seconds: number): string {
  return `Too many failed admin override attempts. Try again in ${formatAdminCooldown(seconds)}.`;
}

export function createInitialTerminalAdminModalState(): TerminalAdminModalState {
  return {
    open: false,
    submitting: false,
    revoking: false,
    errorMessage: null,
    errorCode: null,
    remainingAttempts: null,
    cooldownSeconds: 0,
  };
}

export function canSubmitTerminalAdminPassphrase(
  state: Pick<TerminalAdminModalState, 'submitting' | 'cooldownSeconds'>,
  passphrase: string,
): boolean {
  return !state.submitting && state.cooldownSeconds <= 0 && passphrase.length > 0;
}

export function classifyTerminalAdminError(cause: unknown): TerminalAdminErrorClassification {
  if (cause instanceof ApiRequestError) {
    const code = cause.code ?? null;

    if (cause.status === 401 || code === 'INVALID_ADMIN_PASSPHRASE') {
      const remaining =
        typeof cause.remainingAttempts === 'number' &&
        Number.isFinite(cause.remainingAttempts) &&
        cause.remainingAttempts >= 0
          ? Math.floor(cause.remainingAttempts)
          : null;
      let message: string;
      if (remaining === 0) {
        message =
          'Invalid admin passphrase. Terminal admin override is now locked out for 15 minutes.';
      } else if (remaining !== null) {
        const noun = remaining === 1 ? 'attempt' : 'attempts';
        message = `Invalid admin passphrase. ${remaining} ${noun} remaining before 15-minute lockout.`;
      } else {
        message = 'Invalid admin passphrase. Please check and try again.';
      }
      return {
        message,
        code: 'INVALID_ADMIN_PASSPHRASE',
        remainingAttempts: remaining,
      };
    }

    if (cause.status === 429 || code === 'ADMIN_UNLOCK_RATE_LIMITED') {
      const retryAfterSeconds =
        typeof cause.retryAfterSeconds === 'number' &&
        Number.isFinite(cause.retryAfterSeconds) &&
        cause.retryAfterSeconds > 0
          ? Math.ceil(cause.retryAfterSeconds)
          : DEFAULT_ADMIN_LOCKOUT_SECONDS;
      return {
        message: formatAdminRateLimitMessage(retryAfterSeconds),
        code: 'ADMIN_UNLOCK_RATE_LIMITED',
        remainingAttempts: 0,
        retryAfterSeconds,
      };
    }

    if (
      cause.status === 403 ||
      code === 'ADMIN_OVERRIDE_DISABLED' ||
      code === 'FORBIDDEN' ||
      code === 'CSRF_FORBIDDEN'
    ) {
      if (code === 'ADMIN_OVERRIDE_DISABLED') {
        return {
          message: 'Terminal admin override is disabled on this server.',
          code: 'ADMIN_OVERRIDE_DISABLED',
          remainingAttempts: null,
        };
      }
      if (code === 'CSRF_FORBIDDEN') {
        return {
          message:
            'Request blocked by origin security check. Reload this page from the official application URL and try again.',
          code: 'CSRF_FORBIDDEN',
          remainingAttempts: null,
        };
      }
      return {
        message: 'Admin override is not permitted for this session.',
        code: code ?? 'FORBIDDEN',
        remainingAttempts: null,
      };
    }

    if (cause.status === 423 || code === 'LOCKSCREEN_REQUIRED') {
      return {
        message: 'Session is locked. Enter the lock screen passphrase to continue.',
        code: 'LOCKSCREEN_REQUIRED',
        remainingAttempts: null,
      };
    }
  }

  return {
    message: 'Unable to verify admin passphrase right now. Please try again.',
    code: cause instanceof ApiRequestError ? (cause.code ?? null) : null,
    remainingAttempts: null,
  };
}

/**
 * Pure state machine for the break-glass terminal admin override modal.
 * Guarantees `onPassphraseCleared` fires immediately on every submit outcome
 * (`200`, `401`, `403`, `429`, `423`, network error), `close()`, `reset()`, and
 * `dispose()` (`TSB-EDGE-05`), and never stores passphrases in state, storage,
 * cookies, or URLs.
 */
export function createTerminalAdminController(
  options: TerminalAdminControllerOptions,
): TerminalAdminController {
  const {
    unlock,
    lock,
    onOverrideChange,
    onPassphraseCleared: defaultClearPassphrase,
    setIntervalFn = (fn: () => void, ms: number) => globalThis.setInterval(fn, ms),
    clearIntervalFn = (handle: ReturnType<typeof setInterval>) => globalThis.clearInterval(handle),
  } = options;

  let state: TerminalAdminModalState = createInitialTerminalAdminModalState();
  const listeners = new Set<(next: TerminalAdminModalState) => void>();
  let cooldownTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const emit = (next: TerminalAdminModalState): void => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) {
      listener(state);
    }
  };

  const clearPassphrase = (callback?: () => void): void => {
    callback?.();
    defaultClearPassphrase?.();
  };

  const stopCooldownTimer = (): void => {
    if (cooldownTimer !== null) {
      clearIntervalFn(cooldownTimer);
      cooldownTimer = null;
    }
  };

  const startCooldown = (seconds: number): void => {
    stopCooldownTimer();
    const initial = Math.max(1, Math.ceil(seconds));
    emit({
      ...state,
      submitting: false,
      cooldownSeconds: initial,
      remainingAttempts: 0,
      errorCode: 'ADMIN_UNLOCK_RATE_LIMITED',
      errorMessage: formatAdminRateLimitMessage(initial),
    });

    cooldownTimer = setIntervalFn(() => {
      if (disposed) {
        stopCooldownTimer();
        return;
      }
      const nextSeconds = Math.max(0, state.cooldownSeconds - 1);
      if (nextSeconds <= 0) {
        stopCooldownTimer();
        emit({
          ...state,
          cooldownSeconds: 0,
          errorMessage:
            state.errorCode === 'ADMIN_UNLOCK_RATE_LIMITED' ? null : state.errorMessage,
          errorCode: state.errorCode === 'ADMIN_UNLOCK_RATE_LIMITED' ? null : state.errorCode,
        });
        return;
      }
      emit({
        ...state,
        cooldownSeconds: nextSeconds,
        errorCode: 'ADMIN_UNLOCK_RATE_LIMITED',
        errorMessage: formatAdminRateLimitMessage(nextSeconds),
      });
    }, 1000);
  };

  const open = (): void => {
    if (disposed) return;
    emit({
      ...state,
      open: true,
      errorMessage: state.cooldownSeconds > 0 ? state.errorMessage : null,
      errorCode: state.cooldownSeconds > 0 ? state.errorCode : null,
      remainingAttempts: state.cooldownSeconds > 0 ? state.remainingAttempts : null,
    });
  };

  const close = (onPassphraseCleared?: () => void): void => {
    clearPassphrase(onPassphraseCleared);
    if (disposed) return;
    emit({
      ...state,
      open: false,
      errorMessage: state.cooldownSeconds > 0 ? state.errorMessage : null,
      errorCode: state.cooldownSeconds > 0 ? state.errorCode : null,
      remainingAttempts: state.cooldownSeconds > 0 ? state.remainingAttempts : null,
    });
  };

  const submitPassphrase = async (
    passphrase: string,
    onPassphraseCleared?: () => void,
  ): Promise<boolean> => {
    if (disposed || !canSubmitTerminalAdminPassphrase(state, passphrase)) {
      return false;
    }

    emit({
      ...state,
      submitting: true,
      errorMessage: null,
      errorCode: null,
      remainingAttempts: null,
    });

    try {
      const nextOverride = sanitizeAdminOverrideState(await unlock(passphrase));
      clearPassphrase(onPassphraseCleared);
      if (disposed) return false;
      stopCooldownTimer();
      emit(createInitialTerminalAdminModalState());
      onOverrideChange?.(nextOverride);
      return true;
    } catch (cause: unknown) {
      clearPassphrase(onPassphraseCleared);
      if (disposed) return false;
      const classified = classifyTerminalAdminError(cause);
      if (classified.retryAfterSeconds && classified.retryAfterSeconds > 0) {
        startCooldown(classified.retryAfterSeconds);
      } else {
        emit({
          ...state,
          submitting: false,
          errorMessage: classified.message,
          errorCode: classified.code,
          remainingAttempts: classified.remainingAttempts,
        });
      }
      return false;
    }
  };

  const revoke = async (): Promise<boolean> => {
    if (disposed || state.revoking) return false;
    emit({
      ...state,
      revoking: true,
    });
    try {
      const nextOverride = sanitizeAdminOverrideState(await lock());
      if (disposed) return false;
      emit({
        ...state,
        revoking: false,
      });
      onOverrideChange?.(nextOverride);
      return true;
    } catch {
      if (disposed) return false;
      emit({
        ...state,
        revoking: false,
      });
      return false;
    }
  };

  const reset = (onPassphraseCleared?: () => void): void => {
    clearPassphrase(onPassphraseCleared);
    stopCooldownTimer();
    if (disposed) return;
    emit(createInitialTerminalAdminModalState());
  };

  const dispose = (onPassphraseCleared?: () => void): void => {
    clearPassphrase(onPassphraseCleared);
    disposed = true;
    stopCooldownTimer();
    listeners.clear();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open,
    close,
    submitPassphrase,
    revoke,
    reset,
    dispose,
  };
}
