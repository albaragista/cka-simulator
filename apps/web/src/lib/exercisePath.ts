/**
 * The exercise sequence: the "Exercise by sequence" ladder behind Exercise mode.
 *
 * Rules kept free of React so they can be unit-tested:
 *  - the sequence is the authored ladder ordered by ascending lab number (1..N),
 *    matching the sequence section on the start screen,
 *  - a lab is "done" only once it has a persisted passing attempt in history,
 *  - "next" from lab N is the first not-done lab with a number greater than N;
 *    when every later lab is already done it wraps to the earliest not-done lab
 *    so progress stays deterministic, and it is null once all labs are done.
 */

import type { ExerciseSummary } from './types.ts';

/** Order the practice ladder by ascending lab number. */
export function sequenceOrder(exercises: ExerciseSummary[]): ExerciseSummary[] {
  return [...exercises].sort((a, b) => a.number - b.number);
}

/**
 * The next lab to practise after `currentNumber`: the first not-done lab with a
 * greater number, else (every later one is done) the earliest not-done lab, else
 * null when the whole ladder is done. Never returns the current lab.
 */
export function sequenceNext(
  exercises: ExerciseSummary[],
  done: Set<number>,
  currentNumber: number,
): ExerciseSummary | null {
  const ordered = sequenceOrder(exercises);
  return (
    ordered.find((exercise) => exercise.number > currentNumber && !done.has(exercise.number)) ??
    ordered.find((exercise) => exercise.number !== currentNumber && !done.has(exercise.number)) ??
    null
  );
}

/** Progress through the sequence, by done labs. */
export function sequenceProgress(
  exercises: ExerciseSummary[],
  done: Set<number>,
): { done: number; total: number } {
  return { done: exercises.filter((exercise) => done.has(exercise.number)).length, total: exercises.length };
}
