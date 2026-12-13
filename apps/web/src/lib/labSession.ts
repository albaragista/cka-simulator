/**
 * Lab-session rules for the lab panel, kept free of React so they are
 * unit-testable: the per-lab count-up timer, the note box, and the grading
 * outcome summary.
 */

/** Format an elapsed duration as `H:MM:SS` (or `M:SS` under an hour). */
export function formatLabElapsed(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

/**
 * The persisted elapsed time to seed the count-up timer from. Guards against a
 * corrupt stored value (negative / NaN) by falling back to zero.
 */
export function seedElapsedMs(stored: number | null | undefined): number {
  return typeof stored === 'number' && Number.isFinite(stored) && stored > 0 ? stored : 0;
}

/**
 * Whether the timer heartbeat should persist the elapsed time. The timer is
 * only saved every `intervalMs` to avoid a store write on every render tick.
 */
export function shouldPersistElapsed(elapsedMs: number, lastSavedMs: number, intervalMs: number): boolean {
  return elapsedMs - lastSavedMs >= intervalMs;
}

/** Normalize a note for display/save: trim trailing whitespace, cap length. */
export function normalizeNote(note: string, maxLength = 4000): string {
  const trimmed = note.replace(/\s+$/, '');
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

/** Outcome of one lab grading run, derived from the grade report. */
export interface LabGradeSummary {
  score: number;
  passed: boolean;
  passedChecks: number;
  totalChecks: number;
}

/** Collapse a grade report into the pass/fail + per-check summary the UI shows. */
export function gradeSummary(report: { score: number; passed: number; total: number }): LabGradeSummary {
  const total = report.total;
  return {
    score: report.score,
    passed: total > 0 && report.passed === total,
    passedChecks: report.passed,
    totalChecks: total,
  };
}
