/**
 * Pure state & payload helpers for Usage & Settings reset controls (Task 9).
 */

import type { ResetResult, ResetScope } from './types.ts';

/** Requested sequential scope order: all > plan > history > sessions. */
export const RESET_SCOPE_ORDER: readonly ResetScope[] = ['all', 'plan', 'history', 'sessions'];

export type ResetPhase = 'idle' | 'confirming';

/**
 * Normalize ticked checkboxes into the canonical `scopes` payload sent to
 * `POST /api/admin/reset`. Selecting `all` subsumes the narrower scopes.
 */
export function buildResetScopes(selected: Iterable<ResetScope>): ResetScope[] {
  const set = new Set(selected);
  if (set.size === 0) return [];
  if (set.has('all')) return ['all'];
  return RESET_SCOPE_ORDER.filter((scope) => scope !== 'all' && set.has(scope));
}

/**
 * `all` and `sessions` destroy live/paused cluster state and therefore require
 * an explicit two-step confirmation before firing.
 */
export function requiresResetConfirm(selected: Iterable<ResetScope>): boolean {
  const set = new Set(selected);
  return set.has('all') || set.has('sessions');
}

/**
 * Pure state machine for the Reset button:
 * - Empty selection never fires.
 * - `all` (or `sessions`) moves `idle -> confirming` on first press (`execute: false`)
 *   and only fires on `confirm` (`execute: true`).
 * - Narrow non-cluster scopes (`plan`, `history`) can still confirm or fire cleanly;
 *   we require explicit confirm for `all`/`sessions` and allow direct or confirmed reset.
 */
export function nextResetStep(
  phase: ResetPhase,
  action: 'press' | 'confirm' | 'cancel',
  selected: Iterable<ResetScope>,
): { phase: ResetPhase; execute: boolean; scopes: ResetScope[] } {
  const scopes = buildResetScopes(selected);
  if (scopes.length === 0 || action === 'cancel') {
    return { phase: 'idle', execute: false, scopes: [] };
  }
  if (action === 'press') {
    if (requiresResetConfirm(scopes)) {
      return { phase: 'confirming', execute: false, scopes };
    }
    return { phase: 'idle', execute: true, scopes };
  }
  // action === 'confirm'
  if (phase !== 'confirming') {
    return { phase: 'idle', execute: false, scopes: [] };
  }
  return { phase: 'idle', execute: true, scopes };
}

export function formatResetOutcome(res: ResetResult): {
  summary: string;
  warnings: string[];
} {
  const parts = Object.entries(res.counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k}`);
  const summary = parts.length > 0 ? `Cleared ${parts.join(', ')}.` : 'Cleared nothing (already empty).';
  return {
    summary,
    warnings: res.warnings ?? [],
  };
}
