/**
 * Main-page stats derivation — kept free of React so it is unit-testable.
 * Reads the newest-first history list, the study-path summaries, and the
 * learner's path progress to produce the numbers the StatsStrip shows.
 */

import type {
  ExerciseSummary,
  HistoryEntry,
  PathProgressWire,
  StudyPathSummary,
} from './types.ts';

export interface MainStats {
  /** Count of history entries with kind 'exercise'. */
  labsAttempted: number;
  /** Unique exercise numbers that have at least one passing attempt. */
  labsPassed: number;
  /** Unique exercises passed at least once, for the all-exercise denominator. */
  completedExercises: number;
  /** Total exercises in the authenticated exercise catalog. */
  totalExercises: number;
  /** Number of passing attempt rows, for the attempt pass-rate denominator. */
  attemptsPassed: number;
  /** 0-100 integer attempt pass rate; 0 when nothing has been attempted. */
  passRate: number;
  /** Count of kind 'exam' entries. */
  examAttempted: number;
  /** Non-null exam scores, oldest → newest. */
  examScores: number[];
  /** Last 5 exam scores (the 5 most recent), oldest → newest for a sparkline. */
  examScoresLast5: number[];
  /** The path the learner is on, with derived progress. */
  activePath: { id: string; title: string; done: number; total: number; percent: number } | null;
}

export interface CoverageOverride {
  all: { completed: number; total: number };
  selectedPath: { completed: number; total: number } | null;
}

export function computeMainStats(
  history: HistoryEntry[],
  paths: StudyPathSummary[],
  progress: PathProgressWire,
  exercises: ExerciseSummary[] = [],
  requiredPathExercises: number[] = [],
  coverage?: CoverageOverride,
): MainStats {
  const exerciseEntries = history.filter((e) => e.kind === 'exercise');
  const labsAttempted = exerciseEntries.length;

  const passedSet = new Set<number>();
  for (const attempt of exerciseEntries) {
    if (attempt.passed && attempt.exerciseNumber !== null) {
      passedSet.add(attempt.exerciseNumber);
    }
  }
  const labsPassed = passedSet.size;
  const attemptsPassed = exerciseEntries.filter((attempt) => attempt.passed).length;

  const passRate = labsAttempted === 0 ? 0 : Math.round((attemptsPassed / labsAttempted) * 100);

  const examAttempted = history.filter((e) => e.kind === 'exam').length;
  // History is newest-first from the API, so reverse to get oldest → newest.
  const examScores = history
    .filter((e) => e.kind === 'exam' && e.score !== null)
    .map((e) => e.score as number)
    .reverse();
  const examScoresLast5 = examScores.slice(-5);

  let activePath: MainStats['activePath'] = null;
  if (progress.pathId !== null) {
    const path = paths.find((p) => p.id === progress.pathId);
    if (path) {
    const required = [...new Set(requiredPathExercises)];
    const total = coverage?.selectedPath?.total ?? (required.length > 0 ? required.length : path.stepCount);
    const done = coverage?.selectedPath?.completed ?? (required.length > 0
      ? required.filter((number) => passedSet.has(number)).length
      : Math.min(exercises.filter((exercise) => passedSet.has(exercise.number)).length, total));
      const percent = total > 0 ? Math.round((done / total) * 100) : 0;
      activePath = { id: path.id, title: path.title, done, total, percent };
    }
  }

  return {
    labsAttempted,
    labsPassed,
    completedExercises: coverage?.all.completed ?? passedSet.size,
    totalExercises: coverage?.all.total ?? exercises.length,
    attemptsPassed,
    passRate,
    examAttempted,
    examScores,
    examScoresLast5,
    activePath,
  };
}

export function formatPassRate(rate: number): string {
  return `${rate}%`;
}
