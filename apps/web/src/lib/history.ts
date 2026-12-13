/**
 * History-list rules for the main page, kept free of React so they are
 * unit-testable. The list reads `kind`, `score`, `passed`, `submittedAt`.
 */

import type { HistoryEntry } from './types.ts';

/** Which attempts the History section shows. */
export type HistoryKind = 'all' | 'exam' | 'exercise';

/** Filter the attempts by kind, preserving the newest-first order from the API. */
export function filterHistory(attempts: HistoryEntry[], kind: HistoryKind): HistoryEntry[] {
  if (kind === 'all') return [...attempts];
  return attempts.filter((attempt) => attempt.kind === kind);
}

/**
 * Format a submit timestamp as a short, unambiguous local date.
 * Invalid or missing dates fall back to an em dash so a row never renders "NaN".
 */
export function formatWhen(submittedAt: string): string {
  const date = new Date(submittedAt);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Human duration, e.g. `12m 30s`. Null/absent falls back to an em dash. */
export function formatElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

/** The exercise numbers that have at least one passing attempt. */
export function passingExerciseNumbers(attempts: HistoryEntry[]): Set<number> {
  const passed = new Set<number>();
  for (const attempt of attempts) {
    if (attempt.kind === 'exercise' && attempt.passed && attempt.exerciseNumber !== null) {
      passed.add(attempt.exerciseNumber);
    }
  }
  return passed;
}

/**
 * The latest grade outcome per exercise number, for the "last score" badge.
 * Returns the score of the most recent attempt for each exercised lab.
 */
export function latestExerciseScore(
  attempts: HistoryEntry[],
): Map<number, { score: number | null; passed: boolean }> {
  const latest = new Map<number, { score: number | null; passed: boolean }>();
  // Attempts arrive newest-first, so the first sighting is the latest.
  for (const attempt of attempts) {
    if (attempt.kind !== 'exercise' || attempt.exerciseNumber === null) continue;
    if (!latest.has(attempt.exerciseNumber)) {
      latest.set(attempt.exerciseNumber, { score: attempt.score, passed: attempt.passed });
    }
  }
  return latest;
}
