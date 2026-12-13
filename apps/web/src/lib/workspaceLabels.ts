/**
 * Shared display labels for the workspace views (Practice, Usage, Insight).
 * Pure formatting helpers kept free of React so the same labels stay consistent
 * across every dashboard surface.
 */

import type { SessionStatus } from './types.ts';

/** Human label for a durable session status. */
export const SESSION_STATUS_LABEL: Record<SessionStatus, string> = {
  preparing: 'Preparing',
  running: 'Running',
  paused: 'Paused',
  grading: 'Grading',
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
};

/** Short pill tone per status (green = live/resumable, amber = paused, muted = over). */
export type StatusTone = 'live' | 'paused' | 'done' | 'muted';

export function statusTone(status: SessionStatus): StatusTone {
  switch (status) {
    case 'running':
    case 'preparing':
    case 'grading':
      return 'live';
    case 'paused':
      return 'paused';
    case 'completed':
      return 'done';
    default:
      return 'muted';
  }
}

/** Whether a session row can be resumed (a paused, still-alive cluster). */
export function canResume(status: SessionStatus): boolean {
  return status === 'paused' || status === 'running';
}

/** Whether a session row can be destroyed (any non-already-interrupted row). */
export function canDestroy(status: SessionStatus): boolean {
  return status !== 'interrupted';
}

/** Compact relative hint for a timestamp; falls through.
 * Returns an absolute short date when it is more than a month old or invalid.
 */
export function formatWhen(fromIso: string): string {
  const date = new Date(fromIso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Complete local date + time, e.g. `Dec 7, 2026, 05:44:12 PM`. */
export function formatDateTime(fromIso: string): string {
  const date = new Date(fromIso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** Human duration from ms, e.g. `2h 14m`; `—` for null/absent. */
export function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalMinutes = Math.floor(ms / 60_000);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** Whole hours, one decimal, for exam/practice effort totals (`3.4h`). */
export function formatHours(hours: number): string {
  const rounded = Math.round(hours * 10) / 10;
  return `${rounded.toFixed(1)}h`;
}

/** Percent formatter with a fallback for empty denominators (`—` vs `0%`). */
export function formatPercent(part: number, whole: number): string {
  if (!whole || whole <= 0) return '—';
  return `${Math.round((part / whole) * 100)}%`;
}
