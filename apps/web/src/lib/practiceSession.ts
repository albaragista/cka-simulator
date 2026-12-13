/**
 * Pure decision & filtering helpers for the Practice session table and
 * resume-before-spawn flow (SPEC: add-practice-session-lifecycle /
 * restructure-practice-workspace Task 6.5).
 */

import { SESSION_STATUS_LABEL } from './workspaceLabels.ts';
import type { SessionSummaryWire } from './types.ts';

export type LabSessionResolution =
  | { action: 'resume'; sessionId: string }
  | { action: 'spawn'; exerciseNumber: number };

/**
 * Only live (`running` | `paused`) practice sessions belong in the active
 * Practice table. Preserves the server's `updatedAt DESC` ordering verbatim.
 */
export function activePracticeSessions(rows: SessionSummaryWire[]): SessionSummaryWire[] {
  return rows.filter(
    (row) =>
      (row.kind === 'exercise' || row.kind === undefined) &&
      (row.status === 'paused' || row.status === 'running'),
  );
}

/**
 * Case-insensitive A–Z filter over lab number/title, cluster/session id, and
 * status. Never mutates or reorders the server-provided `updatedAt DESC` list.
 */
export function filterPracticeSessions(
  rows: SessionSummaryWire[],
  query: string,
  labTitles?: ReadonlyMap<number, string>,
): SessionSummaryWire[] {
  const active = activePracticeSessions(rows);
  const q = query.trim().toLowerCase();
  if (!q) return active;
  return active.filter((row) => {
    const labLabel = row.exerciseNumber != null ? `lab ${row.exerciseNumber}` : '';
    const title = row.exerciseNumber != null ? (labTitles?.get(row.exerciseNumber) ?? '') : '';
    const statusLabel = SESSION_STATUS_LABEL[row.status] ?? row.status;
    return (
      labLabel.toLowerCase().includes(q) ||
      title.toLowerCase().includes(q) ||
      row.status.toLowerCase().includes(q) ||
      statusLabel.toLowerCase().includes(q) ||
      (row.clusterName ?? '').toLowerCase().includes(q) ||
      row.id.toLowerCase().includes(q)
    );
  });
}

/**
 * Decide whether opening `exerciseNumber` should resume an existing paused
 * session (newest match wins, relying on `sessions` being ordered newest-first)
 * or spawn a fresh cluster.
 */
export function resolveSessionForLab(
  exerciseNumber: number,
  sessions: SessionSummaryWire[],
): LabSessionResolution {
  const match = sessions.find(
    (row) =>
      (row.kind === 'exercise' || row.kind === undefined) &&
      row.status === 'paused' &&
      row.exerciseNumber === exerciseNumber,
  );
  if (match) {
    return { action: 'resume', sessionId: match.id };
  }
  return { action: 'spawn', exerciseNumber };
}
