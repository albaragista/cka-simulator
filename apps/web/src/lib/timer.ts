/**
 * Countdown presentation helpers. The value of truth is the server deadline
 * (see `useCountdown`); these functions only format and colour it.
 */

export const MINUTE_MS = 60_000;

export type TimerTone = 'normal' | 'caution' | 'warning' | 'critical';

/** The 30 / 15 / 5 minute rungs from the brief. */
export function timerTone(remainingMs: number): TimerTone {
  if (remainingMs <= 5 * MINUTE_MS) return 'critical';
  if (remainingMs <= 15 * MINUTE_MS) return 'warning';
  if (remainingMs <= 30 * MINUTE_MS) return 'caution';
  return 'normal';
}

export const TIMER_TONE_CLASS: Record<TimerTone, string> = {
  normal: 'text-time',
  caution: 'text-caution',
  warning: 'text-warning',
  critical: 'text-critical',
};

export const TIMER_TONE_LABEL: Record<TimerTone, string> = {
  normal: 'Time remaining',
  caution: 'Under 30 minutes left',
  warning: 'Under 15 minutes left',
  critical: 'Under 5 minutes left',
};

/** `HH:MM:SS`, clamped at zero. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Milliseconds left until `deadlineAt`, clamped at zero. A deadline in the past
 * yields exactly `0`; it never yields a negative countdown.
 */
export function remainingUntil(deadlineAt: number, now: number): number {
  return Math.max(0, deadlineAt - now);
}

/**
 * Whether the countdown has run out and the attempt should be submitted.
 *
 * A `null` deadline means "no attempt in flight" — it must never read as
 * "zero seconds left", which is what an unseeded placeholder once did and
 * auto-submitted every freshly opened exam.
 */
export function deadlineReached(deadlineAt: number | null, remaining: number): boolean {
  return deadlineAt !== null && remaining <= 0;
}

/**
 * A paused lab freezes the clock: capture how much time is left at the moment
 * of the pause. Paired with `resumeDeadline`, pause neither gifts nor steals
 * practice time — whatever was left when the learner stepped away is what they
 * come back to.
 */
export function pauseRemaining(deadlineAt: number | null, now: number): number {
  if (deadlineAt === null) return 0;
  return remainingUntil(deadlineAt, now);
}

/**
 * Recompute a live deadline from the frozen remaining time the moment the
 * learner resumes, so time elapsed during the pause does not count.
 */
export function resumeDeadline(frozenRemainingMs: number, now: number): number {
  return now + Math.max(0, frozenRemainingMs);
}

/** `M:SS` or `H:MM:SS` — used for per-question time budgets. */
export function formatMinutes(minutes: number): string {
  return `${minutes} min`;
}
