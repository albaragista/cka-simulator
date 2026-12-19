/**
 * Preparation progress as percentages, derived purely from the status the
 * backend already reports per step. No new wire field is needed: `ok` and
 * `failed` are both settled, `pending` has not started, and `running` is
 * indeterminate while it is still in flight.
 */

import { asymptoticPercent, IN_FLIGHT_ITEM_CAP_PERCENT } from './labPrepProgress.ts';
import type { PrepStepStatus, PrepStepWire } from './types.ts';

/** Percentage for one step, or null while it is still running. */
export function stepPercent(status: PrepStepStatus): number | null {
  switch (status) {
    case 'pending':
      return 0;
    case 'running':
      return null;
    case 'ok':
      return 100;
    case 'failed':
      return 100;
  }
}

/** Overall percentage: settled (ok + failed) steps over the total, rounded. */
export function prepPercent(steps: PrepStepWire[]): number {
  if (steps.length === 0) return 0;
  const settled = steps.filter((step) => step.status === 'ok' || step.status === 'failed').length;
  return Math.round((settled / steps.length) * 100);
}

/**
 * Scaled per-step percentage (0..100) for compact progress bars:
 * `pending` -> 0, `ok`/`failed` -> 100, `running` -> bounded asymptotic 8..92%.
 */
export function scaledStepPercent(status: PrepStepStatus, runningElapsedMs = 0): number {
  switch (status) {
    case 'pending':
      return 0;
    case 'ok':
    case 'failed':
      return 100;
    case 'running':
      return asymptoticPercent(runningElapsedMs, 8, IN_FLIGHT_ITEM_CAP_PERCENT, 4500);
  }
}

/**
 * Overall scaled percentage across all mock-exam prep steps, incorporating
 * fractional in-flight progress for the currently running step (capped at 99%
 * until every step has settled).
 */
export function scaledPrepPercent(steps: PrepStepWire[], runningElapsedMs = 0): number {
  if (steps.length === 0) return 0;
  const allSettled = steps.every((step) => step.status === 'ok' || step.status === 'failed');
  if (allSettled) return 100;
  const total = steps.reduce(
    (sum, step) => sum + scaledStepPercent(step.status, runningElapsedMs),
    0,
  );
  return Math.min(99, Math.round(total / steps.length));
}
