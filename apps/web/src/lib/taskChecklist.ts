/**
 * The per-task checklist: the little boxes a learner ticks off next to each
 * task step while working through a lab.
 *
 * Two layers now live here:
 *  - Server verdicts are authoritative and gate progression: the backend's
 *    `verify-task` results drive `rowStates`/`allPassed`/`nextUnlockedIndex`,
 *    so only the first unpassed row is unlocked and the task is complete only
 *    when every row passes.
 *  - The self-check ticks (`toggleCheck`/`checkedCount`/`allChecked`) are purely
 *    personal: they are client-side, never sent to the grader and never gate
 *    submit. Their rules (stable ids, toggling, counting) stay simple and
 *    mutation-free.
 *
 * Rules kept free of React so they can be unit-tested:
 *  - a step is identified by its position path (dot-joined child indices, e.g.
 *    "0.1"), which stays stable as long as the task tree itself is unchanged,
 *  - depth is simply the number of dots in that id, so top-level tasks are 0,
 *  - continuation lines are folded into one sentence, so each box reads as one
 *    task rather than a ragged block,
 *  - a box only remembers the ids that are actually checked; unchecking drops
 *    the key instead of storing `false`.
 */

import type { TaskRowState, TaskStep, TaskVerifyResultWire } from './types.ts';

export interface FlatTask {
  /** Stable position-path id, e.g. "0", "0.1", "0.1.2". */
  id: string;
  /** Task text with continuation lines merged (single spaces, trimmed). */
  text: string;
  /** Nesting depth; 0 for top-level tasks. */
  depth: number;
}

/** Flatten a task tree depth-first into checklist rows, in display order. */
export function flattenTasks(steps: TaskStep[]): FlatTask[] {
  const flat: FlatTask[] = [];

  const walk = (siblings: TaskStep[], parentId: string | null): void => {
    siblings.forEach((step, index) => {
      const id = parentId === null ? `${index}` : `${parentId}.${index}`;
      flat.push({ id, text: taskText(step), depth: id.split('.').length - 1 });
      walk(step.children ?? [], id);
    });
  };

  walk(steps, null);
  return flat;
}

/** Returns a NEW record. Toggling an unchecked id sets it true; toggling a checked id removes the key. */
export function toggleCheck(checked: Record<string, boolean>, id: string): Record<string, boolean> {
  const next = { ...checked };
  if (next[id] === true) {
    delete next[id];
  } else {
    next[id] = true;
  }
  return next;
}

/** How many of `ids` are true in `checked` (unknown ids ignored, duplicates counted once). */
export function checkedCount(checked: Record<string, boolean>, ids: string[]): number {
  const seen = new Set<string>();
  let count = 0;
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (checked[id] === true) count += 1;
  }
  return count;
}

/** True only when `ids` is non-empty and every id is checked. */
export function allChecked(checked: Record<string, boolean>, ids: string[]): boolean {
  return ids.length > 0 && ids.every((id) => checked[id] === true);
}

/** One task line: the marker text followed by its non-blank continuation lines. */
function taskText(step: TaskStep): string {
  const continuation = (step.continuation ?? [])
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
  return [step.text.trim(), ...continuation].join(' ').trim();
}

/**
 * Row states for a gated task list.
 *
 * The first row that has not passed is the only unlocked one; rows before it
 * have passed; rows after it stay locked. A row with an in-flight request is
 * `checking` regardless of position, and a row that ran and failed stays
 * unlocked so it can be retried.
 */
export function rowStates(
  results: Record<number, TaskVerifyResultWire>,
  total: number,
): TaskRowState[] {
  const states: TaskRowState[] = [];
  let unlocked = true;
  for (let index = 0; index < total; index += 1) {
    const result = results[index];
    if (result?.passed) {
      states.push('passed');
      continue;
    }
    if (unlocked) {
      states.push(result ? 'failed' : 'idle');
      unlocked = false;
      continue;
    }
    states.push('locked');
  }
  return states;
}

/** True only when every one of `total` rows has a passing verdict. */
export function allPassed(results: Record<number, TaskVerifyResultWire>, total: number): boolean {
  if (total <= 0) return false;
  for (let index = 0; index < total; index += 1) {
    if (!results[index]?.passed) return false;
  }
  return true;
}

/** Index of the first row that has not passed, or null when all have passed. */
export function nextUnlockedIndex(
  results: Record<number, TaskVerifyResultWire>,
  total: number,
): number | null {
  for (let index = 0; index < total; index += 1) {
    if (!results[index]?.passed) return index;
  }
  return null;
}
