/**
 * Preparation progress as percentages, derived purely from the status the
 * backend already reports per step. No new wire field is needed: `ok` and
 * `failed` are both settled, `pending` has not started, and `running` is
 * indeterminate while it is still in flight.
 */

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
