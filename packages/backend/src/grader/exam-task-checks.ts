/**
 * Per-task checks for Mock Exam 01.
 *
 * The post-submit grade uses the question-level CheckSet (5 checks for Q1,
 * 2 for Q2, …). The in-exam task checklist is finer-grained: each row wraps
 * exactly one of those checks so a learner can re-verify one task at a time.
 * Deriving the rows from the authored sets keeps the two views in lockstep.
 */

import { AUTHORED_EXAM_CHECK_SETS } from './exam-checks.ts';
import type { TaskCheck } from './types.ts';

export const EXAM_TASK_CHECKS: Map<number, TaskCheck[]> = new Map(
  AUTHORED_EXAM_CHECK_SETS.map((set) => [
    set.exerciseNumber,
    set.checks.map((check) => ({ title: check.title, check })),
  ]),
);

/** Ordered task checks for a mock-exam question, or undefined when none exist. */
export function examTaskChecks(questionNumber: number): TaskCheck[] | undefined {
  return EXAM_TASK_CHECKS.get(questionNumber);
}
