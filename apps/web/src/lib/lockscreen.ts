import {
  ApiRequestError,
  getLockscreenStatus,
  isLockscreenRequiredError,
  lockLockscreen,
  onLockscreenRequired,
  runtimeEnvironment,
  unlockLockscreen,
  type LockscreenLockResponse,
  type LockscreenStatus,
  type LockscreenUnlockResponse,
  type WebRuntime,
} from './api.ts';

export type LockscreenPhase = 'checking' | 'locked' | 'unlocked';

export interface LockscreenState {
  phase: LockscreenPhase;
  enabled: boolean;
  unlocked: boolean;
  expiresAt?: string;
  /** Set when boot/retry status check failed closed so the gate offers a Retry action. */
  statusError: string | null;
  /** User-facing error message for unlock/lock/re-lock states. */
  errorMessage: string | null;
  /** Machine-readable error code associated with `errorMessage`, if available. */
  errorCode: string | null;
  /** Remaining 429 rate-limit cooldown in whole seconds. */
  cooldownSeconds: number;
  /** True while `POST /api/lockscreen/unlock` is in flight. */
  submitting: boolean;
  /** True while `POST /api/lockscreen/lock` is in flight. */
  locking: boolean;
  /** True while `GET /api/lockscreen/status` is in flight. */
  checkingStatus: boolean;
}

export interface LockscreenErrorClassification {
  message: string;
  code: string | null;
  retryAfterSeconds?: number;
}

export interface LockscreenControllerOptions {
  getStatus?: () => Promise<LockscreenStatus>;
  unlock?: (passphrase: string) => Promise<LockscreenUnlockResponse>;
  lock?: () => Promise<LockscreenLockResponse>;
  getEnvironment?: () => WebRuntime;
  onLocked?: () => void;
  onUnlocked?: (status: LockscreenStatus) => void;
  subscribeLockRequired?: (listener: () => void) => () => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
}

export interface LockscreenController {
  getState(): LockscreenState;
  subscribe(listener: (state: LockscreenState) => void): () => void;
  checkStatus(): Promise<LockscreenState>;
  submitPassphrase(passphrase: string, onPassphraseCleared?: () => void): Promise<boolean>;
  manualLock(): Promise<void>;
  handleLockRequired(): void;
  dispose(): void;
}

const DEFAULT_RATE_LIMIT_SECONDS = 60;

export function createInitialLockscreenState(): LockscreenState {
  return {
    phase: 'checking',
    enabled: false,
    unlocked: false,
    statusError: null,
    errorMessage: null,
    errorCode: null,
    cooldownSeconds: 0,
    submitting: false,
    locking: false,
    checkingStatus: false,
  };
}

/** Format remaining lockscreen cooldown seconds as `Xm Ys`, `Xm`, or `Ys`. */
export function formatLockscreenCountdown(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  if (whole >= 60) {
    const minutes = Math.floor(whole / 60);
    const remainingSeconds = whole % 60;
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }
  return `${whole}s`;
}

export function formatRateLimitMessage(seconds: number): string {
  return `Too many failed attempts. Try again in ${formatLockscreenCountdown(seconds)}.`;
}

export function shouldShowLockButton(
  state: Pick<LockscreenState, 'phase' | 'enabled' | 'unlocked'>,
): boolean {
  return state.phase === 'unlocked' && state.enabled && state.unlocked;
}

export function canSubmitLockscreenPassphrase(
  state: Pick<LockscreenState, 'submitting' | 'cooldownSeconds'>,
  passphrase: string,
): boolean {
  return !state.submitting && state.cooldownSeconds <= 0 && passphrase.length > 0;
}

export interface PassphraseInputAttributes {
  type: 'password' | 'text';
  autoComplete: 'current-password' | 'off';
  autoCapitalize: 'off';
  autoCorrect: 'off';
  spellCheck: false;
}

export interface PassphraseToggleAttributes {
  ariaPressed: boolean;
  ariaLabel: 'Show passphrase' | 'Hide passphrase';
  label: 'Show' | 'Hide';
}

export function togglePassphraseVisibility(current: boolean): boolean {
  return !current;
}

export function resolvePassphraseVisibilityOnVisibilityChange(
  current: boolean,
  visibilityState: DocumentVisibilityState | string | undefined,
): boolean {
  return visibilityState === 'hidden' ? false : current;
}

export function getPassphraseInputAttributes(showPassphrase: boolean): PassphraseInputAttributes {
  return {
    type: showPassphrase ? 'text' : 'password',
    autoComplete: showPassphrase ? 'off' : 'current-password',
    autoCapitalize: 'off',
    autoCorrect: 'off',
    spellCheck: false,
  };
}

export function getPassphraseToggleAttributes(showPassphrase: boolean): PassphraseToggleAttributes {
  return {
    ariaPressed: showPassphrase,
    ariaLabel: showPassphrase ? 'Hide passphrase' : 'Show passphrase',
    label: showPassphrase ? 'Hide' : 'Show',
  };
}

export function registerPassphraseVisibilityRemask(
  doc: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  onRemask: () => void,
): () => void {
  const handleVisibilityChange = () => {
    if (!resolvePassphraseVisibilityOnVisibilityChange(true, doc.visibilityState)) {
      onRemask();
    }
  };
  doc.addEventListener('visibilitychange', handleVisibilityChange);
  return () => {
    doc.removeEventListener('visibilitychange', handleVisibilityChange);
  };
}

export interface PassphraseSubmitHandlers {
  /** Called synchronously before `onUnlock` so plaintext input is masked while unlock is in-flight. */
  onRemaskBeforeSubmit: () => void;
  /** Called when unlock settles (and in `finally` as defense-in-depth) to clear passphrase state and re-mask. */
  onClearPassphrase: () => void;
  /** Async or sync unlock handler invoked with the submitted passphrase. */
  onUnlock: (passphrase: string, onPassphraseCleared?: () => void) => Promise<boolean> | boolean;
}

/**
 * Coordinates a lockscreen passphrase submission, synchronously re-masking visibility
 * before `onUnlock` awaits any network/scrypt round-trip and clearing/re-masking again
 * in `finally` as defense-in-depth.
 */
export async function executePassphraseSubmit(
  passphrase: string,
  submitAllowed: boolean,
  handlers: PassphraseSubmitHandlers,
): Promise<boolean> {
  if (!submitAllowed) return false;
  handlers.onRemaskBeforeSubmit();
  try {
    return Boolean(await handlers.onUnlock(passphrase, handlers.onClearPassphrase));
  } finally {
    handlers.onClearPassphrase();
  }
}

/**
 * Only local development falls back to unlocked on HTTP 404 (e.g., older local
 * backend without lockscreen routes). Preview/Production and all 423/503/500/
 * network failures always fail closed.
 */
export function shouldFallbackUnlockedOnStatusError(
  cause: unknown,
  environment: WebRuntime | null,
): boolean {
  return environment === 'local' && cause instanceof ApiRequestError && cause.status === 404;
}

export function classifyLockscreenError(
  cause: unknown,
  context: 'status' | 'unlock' | 'lock',
): LockscreenErrorClassification {
  if (cause instanceof ApiRequestError) {
    const code = cause.code ?? null;

    if (cause.status === 401 || code === 'INVALID_PASSPHRASE') {
      return {
        message: 'Invalid passphrase. Please check and try again.',
        code: 'INVALID_PASSPHRASE',
      };
    }

    if (cause.status === 429 || code === 'LOCKSCREEN_RATE_LIMITED') {
      const retryAfterSeconds =
        typeof cause.retryAfterSeconds === 'number' &&
        Number.isFinite(cause.retryAfterSeconds) &&
        cause.retryAfterSeconds > 0
          ? Math.ceil(cause.retryAfterSeconds)
          : DEFAULT_RATE_LIMIT_SECONDS;
      return {
        message: formatRateLimitMessage(retryAfterSeconds),
        code: 'LOCKSCREEN_RATE_LIMITED',
        retryAfterSeconds,
      };
    }

    if (cause.status === 403 || code === 'CSRF_FORBIDDEN') {
      return {
        message:
          'Request blocked by origin security check. Reload this page from the official application URL and try again.',
        code: 'CSRF_FORBIDDEN',
      };
    }

    if (cause.status === 503 || code === 'LOCKSCREEN_MISCONFIGURED' || code === 'LOCKSCREEN_UNAVAILABLE') {
      if (code === 'LOCKSCREEN_MISCONFIGURED') {
        return {
          message:
            'Lock screen is misconfigured on the server. Contact the deployment administrator.',
          code: 'LOCKSCREEN_MISCONFIGURED',
        };
      }
      return {
        message:
          'Lock screen service is temporarily unavailable. Please wait a moment and try again.',
        code: 'LOCKSCREEN_UNAVAILABLE',
      };
    }

    if (cause.status === 423 || code === 'LOCKSCREEN_REQUIRED') {
      return {
        message: 'Session is locked. Enter the admin passphrase to continue.',
        code: 'LOCKSCREEN_REQUIRED',
      };
    }
  }

  if (context === 'status') {
    return {
      message:
        'Unable to verify lock screen status. Access remains locked until status can be confirmed.',
      code: cause instanceof ApiRequestError ? (cause.code ?? null) : null,
    };
  }

  if (context === 'lock') {
    return {
      message:
        'Could not confirm lock with the server. Local access has been locked; reload or retry if needed.',
      code: cause instanceof ApiRequestError ? (cause.code ?? null) : null,
    };
  }

  return {
    message: 'Unable to verify passphrase right now. Please try again.',
    code: cause instanceof ApiRequestError ? (cause.code ?? null) : null,
  };
}

/**
 * Pure TypeScript state machine coordinating lockscreen boot status checks,
 * fail-closed error handling, unlock + 429 live countdown, mid-session 423/1008
 * re-lock, and manual lock.
 *
 * Passphrases are never stored in state, storage, cookies, or URLs.
 */
export function createLockscreenController(
  options: LockscreenControllerOptions = {},
): LockscreenController {
  const {
    getStatus = () => getLockscreenStatus(),
    unlock = (passphrase: string) => unlockLockscreen(passphrase),
    lock = () => lockLockscreen(),
    getEnvironment = () => runtimeEnvironment(),
    onLocked,
    onUnlocked,
    subscribeLockRequired = onLockscreenRequired,
    setIntervalFn = (fn: () => void, ms: number) => globalThis.setInterval(fn, ms),
    clearIntervalFn = (handle: ReturnType<typeof setInterval>) => globalThis.clearInterval(handle),
  } = options;

  let state: LockscreenState = createInitialLockscreenState();
  const listeners = new Set<(next: LockscreenState) => void>();
  let cooldownTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const emit = (next: LockscreenState): void => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) {
      listener(state);
    }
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
      errorCode: 'LOCKSCREEN_RATE_LIMITED',
      errorMessage: formatRateLimitMessage(initial),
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
            state.errorCode === 'LOCKSCREEN_RATE_LIMITED' ? null : state.errorMessage,
          errorCode: state.errorCode === 'LOCKSCREEN_RATE_LIMITED' ? null : state.errorCode,
        });
        return;
      }
      emit({
        ...state,
        cooldownSeconds: nextSeconds,
        errorCode: 'LOCKSCREEN_RATE_LIMITED',
        errorMessage: formatRateLimitMessage(nextSeconds),
      });
    }, 1000);
  };

  const resolveEnvSafe = (): WebRuntime | null => {
    try {
      return getEnvironment();
    } catch {
      return null;
    }
  };

  const handleLockRequired = (): void => {
    if (disposed) return;
    onLocked?.();
    emit({
      ...state,
      phase: 'locked',
      enabled: true,
      unlocked: false,
      expiresAt: undefined,
      statusError: null,
      errorMessage: 'Session is locked. Enter the admin passphrase to continue.',
      errorCode: 'LOCKSCREEN_REQUIRED',
      submitting: false,
      locking: false,
      checkingStatus: false,
    });
  };

  const unsubscribeLockRequired = subscribeLockRequired(handleLockRequired);

  const checkStatus = async (): Promise<LockscreenState> => {
    if (disposed) return state;
    emit({
      ...state,
      checkingStatus: true,
    });

    try {
      const status = await getStatus();
      if (disposed) return state;

      const isUnlocked = !status.enabled || status.unlocked;
      if (isUnlocked) {
        stopCooldownTimer();
        emit({
          phase: 'unlocked',
          enabled: status.enabled,
          unlocked: status.unlocked,
          expiresAt: status.expiresAt,
          statusError: null,
          errorMessage: null,
          errorCode: null,
          cooldownSeconds: 0,
          submitting: false,
          locking: false,
          checkingStatus: false,
        });
        onUnlocked?.(status);
      } else {
        emit({
          ...state,
          phase: 'locked',
          enabled: true,
          unlocked: false,
          expiresAt: undefined,
          statusError: null,
          checkingStatus: false,
        });
      }
      return state;
    } catch (cause: unknown) {
      if (disposed) return state;

      const environment = resolveEnvSafe();
      if (shouldFallbackUnlockedOnStatusError(cause, environment)) {
        stopCooldownTimer();
        const fallbackStatus: LockscreenStatus = { enabled: false, unlocked: true };
        emit({
          phase: 'unlocked',
          enabled: false,
          unlocked: true,
          expiresAt: undefined,
          statusError: null,
          errorMessage: null,
          errorCode: null,
          cooldownSeconds: 0,
          submitting: false,
          locking: false,
          checkingStatus: false,
        });
        onUnlocked?.(fallbackStatus);
        return state;
      }

      const classified = classifyLockscreenError(cause, 'status');
      emit({
        ...state,
        phase: 'locked',
        enabled: true,
        unlocked: false,
        expiresAt: undefined,
        statusError: classified.message,
        errorCode: classified.code,
        checkingStatus: false,
      });
      return state;
    }
  };

  const submitPassphrase = async (
    passphrase: string,
    onPassphraseCleared?: () => void,
  ): Promise<boolean> => {
    if (disposed || !canSubmitLockscreenPassphrase(state, passphrase)) {
      return false;
    }

    emit({
      ...state,
      submitting: true,
      errorMessage: null,
      errorCode: null,
    });

    try {
      const result = await unlock(passphrase);
      onPassphraseCleared?.();
      if (disposed) return false;
      stopCooldownTimer();
      const unlockedStatus: LockscreenStatus = {
        enabled: true,
        unlocked: result.unlocked,
        expiresAt: result.expiresAt,
      };
      emit({
        phase: 'unlocked',
        enabled: true,
        unlocked: true,
        expiresAt: result.expiresAt,
        statusError: null,
        errorMessage: null,
        errorCode: null,
        cooldownSeconds: 0,
        submitting: false,
        locking: false,
        checkingStatus: false,
      });
      onUnlocked?.(unlockedStatus);
      return true;
    } catch (cause: unknown) {
      onPassphraseCleared?.();
      if (disposed) return false;
      const classified = classifyLockscreenError(cause, 'unlock');
      if (classified.retryAfterSeconds && classified.retryAfterSeconds > 0) {
        startCooldown(classified.retryAfterSeconds);
      } else {
        emit({
          ...state,
          submitting: false,
          errorMessage: classified.message,
          errorCode: classified.code,
        });
      }
      return false;
    }
  };

  const manualLock = async (): Promise<void> => {
    if (disposed || state.locking) return;
    emit({
      ...state,
      locking: true,
    });

    try {
      await lock();
      if (disposed) return;
      stopCooldownTimer();
      onLocked?.();
      emit({
        phase: 'locked',
        enabled: true,
        unlocked: false,
        expiresAt: undefined,
        statusError: null,
        errorMessage: null,
        errorCode: null,
        cooldownSeconds: 0,
        submitting: false,
        locking: false,
        checkingStatus: false,
      });
    } catch (cause: unknown) {
      if (disposed) return;
      onLocked?.();
      if (isLockscreenRequiredError(cause)) {
        emit({
          phase: 'locked',
          enabled: true,
          unlocked: false,
          expiresAt: undefined,
          statusError: null,
          errorMessage: null,
          errorCode: null,
          cooldownSeconds: state.cooldownSeconds,
          submitting: false,
          locking: false,
          checkingStatus: false,
        });
        return;
      }
      const classified = classifyLockscreenError(cause, 'lock');
      emit({
        phase: 'locked',
        enabled: true,
        unlocked: false,
        expiresAt: undefined,
        statusError: null,
        errorMessage: classified.message,
        errorCode: classified.code,
        cooldownSeconds: state.cooldownSeconds,
        submitting: false,
        locking: false,
        checkingStatus: false,
      });
    }
  };

  const dispose = (): void => {
    disposed = true;
    stopCooldownTimer();
    unsubscribeLockRequired();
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
    checkStatus,
    submitPassphrase,
    manualLock,
    handleLockRequired,
    dispose,
  };
}
