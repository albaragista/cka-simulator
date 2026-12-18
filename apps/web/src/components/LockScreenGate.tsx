import { useState, type FormEvent } from 'react';
import {
  canSubmitLockscreenPassphrase,
  formatLockscreenCountdown,
  formatRateLimitMessage,
} from '../lib/lockscreen.ts';

export interface LockScreenGateProps {
  /** Boot/retry status check failure message (fail-closed mode). */
  statusError?: string | null;
  /** Error message returned by unlock/lock/re-lock transitions. */
  errorMessage?: string | null;
  /** Remaining 429 rate-limit cooldown in whole seconds. */
  cooldownSeconds?: number;
  /** True while an unlock submission is in flight. */
  submitting?: boolean;
  /** True while a status check retry is in flight. */
  checkingStatus?: boolean;
  /** Called with the submitted passphrase; receives a callback to clear local input state immediately. */
  onUnlock: (passphrase: string, onPassphraseCleared?: () => void) => Promise<boolean> | boolean;
  /** Called when the user clicks "Retry status check" after a fail-closed status error. */
  onRetryStatus?: () => void;
}

export function LockScreenGate({
  statusError = null,
  errorMessage = null,
  cooldownSeconds = 0,
  submitting = false,
  checkingStatus = false,
  onUnlock,
  onRetryStatus,
}: LockScreenGateProps) {
  const [passphrase, setPassphrase] = useState('');

  const activeError =
    cooldownSeconds > 0
      ? formatRateLimitMessage(cooldownSeconds)
      : errorMessage ?? statusError ?? null;

  const submitAllowed = canSubmitLockscreenPassphrase({ submitting, cooldownSeconds }, passphrase);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!submitAllowed) return;
    const submittedValue = passphrase;
    try {
      await onUnlock(submittedValue, () => setPassphrase(''));
    } finally {
      // Defense in depth: guarantee plaintext passphrase never lingers in React state or DOM.
      setPassphrase('');
    }
  };

  return (
    <main
      data-testid="lockscreen-gate"
      className="flex min-h-full items-center justify-center bg-ink px-4 py-12 text-inv"
    >
      <div className="w-full max-w-md rounded-2xl border border-ink-line bg-ink-2 p-7 shadow-lift">
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden
            className="grid h-7 w-7 place-items-center rounded-md bg-green text-[12px] font-bold text-ink"
          >
            K8s
          </span>
          <span className="font-mono text-[11px] font-semibold tracking-[0.16em] text-inv">
            CKA SIMULATOR
          </span>
        </div>

        <h1 className="mt-5 text-[22px] font-semibold tracking-tight text-inv">
          Admin passphrase required
        </h1>
        <p className="mt-2 text-[13px] leading-relaxed text-inv-muted">
          This environment is locked. Enter the administrator passphrase to unlock access to labs, mock exams, and cluster terminals.
        </p>

        {activeError ? (
          <div
            id="lockscreen-error"
            data-testid="lockscreen-error-alert"
            role="alert"
            aria-live="assertive"
            className="mt-4 rounded-lg border border-critical/40 bg-critical/12 px-3.5 py-2.5 text-[12px] leading-relaxed text-critical"
          >
            {activeError}
          </div>
        ) : null}

        {statusError && onRetryStatus ? (
          <div className="mt-4">
            <button
              type="button"
              data-testid="lockscreen-retry-status-button"
              onClick={onRetryStatus}
              disabled={checkingStatus || submitting}
              aria-busy={checkingStatus}
              className="flex w-full items-center justify-center rounded-lg border border-ink-line bg-ink px-4 py-2 text-[13px] font-medium text-inv transition-colors hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
            >
              {checkingStatus ? 'Checking status…' : 'Retry status check'}
            </button>
          </div>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-6 space-y-4">
          <div>
            <label
              htmlFor="lockscreen-passphrase"
              className="block text-[12.5px] font-medium text-inv"
            >
              Administrator passphrase
            </label>
            <input
              id="lockscreen-passphrase"
              data-testid="lockscreen-passphrase-input"
              name="passphrase"
              type="password"
              autoComplete="current-password"
              required
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              disabled={submitting}
              aria-invalid={Boolean(activeError)}
              aria-describedby={activeError ? 'lockscreen-error' : undefined}
              placeholder="Enter passphrase"
              className="mt-1.5 block w-full rounded-lg border border-ink-line bg-ink px-3.5 py-2.5 text-base sm:text-[14px] text-inv placeholder:text-inv-muted/70 focus:border-green focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-60"
            />
          </div>

          <button
            type="submit"
            data-testid="lockscreen-submit-button"
            disabled={!submitAllowed}
            aria-busy={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-green px-4 py-2.5 text-[14px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting
              ? 'Unlocking…'
              : cooldownSeconds > 0
                ? `Try again in ${formatLockscreenCountdown(cooldownSeconds)}`
                : 'Unlock'}
          </button>
        </form>
      </div>
    </main>
  );
}

export interface LockButtonProps {
  onLock: () => void;
  locking?: boolean;
  className?: string;
}

export function LockButton({ onLock, locking = false, className = '' }: LockButtonProps) {
  return (
    <button
      type="button"
      data-testid="lockscreen-lock-button"
      onClick={onLock}
      disabled={locking}
      aria-busy={locking}
      title="Lock this environment and require the admin passphrase"
      className={`inline-flex h-8 items-center gap-1.5 rounded-md border border-ink-line px-3 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-white/5 hover:text-inv focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50 ${className}`.trim()}
    >
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-3.5 w-3.5 shrink-0"
      >
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
      <span>{locking ? 'Locking…' : 'Lock'}</span>
    </button>
  );
}
