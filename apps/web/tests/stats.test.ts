/**
 * Tests for `lib/stats.ts` — derivation of the main-page overview numbers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeMainStats, formatPassRate } from '../src/lib/stats.ts';
import type { ExerciseSummary, HistoryEntry, PathProgressWire, StudyPathSummary } from '../src/lib/types.ts';

let seq = 0;

function examEntry(score: number | null, passed: boolean): HistoryEntry {
  return {
    id: `e${seq++}`,
    kind: 'exam',
    title: 'CKA Mock 1',
    domain: null,
    score,
    passed,
    durationMs: 60000,
    submittedAt: new Date().toISOString(),
    exerciseNumber: null,
  };
}

function labEntry(exerciseNumber: number, score: number, passed: boolean): HistoryEntry {
  return {
    id: `x${seq++}`,
    kind: 'exercise',
    title: `Lab ${exerciseNumber}`,
    domain: 'storage',
    score,
    passed,
    durationMs: 30000,
    submittedAt: new Date().toISOString(),
    exerciseNumber,
  };
}

function path(id: string, stepCount: number): StudyPathSummary {
  return {
    id,
    number: 1,
    title: `Path ${id}`,
    condition: 'test',
    timeline: null,
    stepCount,
    focusDomains: [],
    totalMinutes: 120,
  };
}

function exercise(number: number): ExerciseSummary {
  return {
    number,
    id: `lab-${number}`,
    title: `Lab ${number}`,
    domain: 'storage',
    domainName: 'Storage',
    domainWeight: 0.2,
    runnable: 'direct',
    requirements: [],
    countsTowardWeight: true,
  };
}

test('empty history → all zeros, no active path', () => {
  const s = computeMainStats([], [], { pathId: null, done: [] });
  assert.equal(s.labsAttempted, 0);
  assert.equal(s.labsPassed, 0);
  assert.equal(s.passRate, 0);
  assert.deepEqual(s.examScores, []);
  assert.deepEqual(s.examScoresLast5, []);
  assert.equal(s.activePath, null);
});

test('lab coverage and attempt pass rate keep unique exercises separate from attempt rows', () => {
  const history = [
    labEntry(1, 20, false), // newest retry must not erase the earlier pass
    labEntry(1, 100, true),
    labEntry(2, 100, true),
    labEntry(3, 40, false),
    labEntry(1, 90, true),  // duplicate exerciseNumber — still counts as 1 passed
    labEntry(4, 55, false),
  ];
  const s = computeMainStats(history, [], { pathId: null, done: [] }, [1, 2, 3, 4, 5].map(exercise));
  assert.equal(s.labsAttempted, 6);
  assert.equal(s.labsPassed, 2); // unique passed: 1 and 2
  assert.equal(s.completedExercises, 2); // unique numerator / total exercises = 2/5 coverage
  assert.equal(s.totalExercises, 5);
  assert.equal(s.attemptsPassed, 3); // attempt-row numerator, including repeated pass
  assert.equal(s.passRate, 50); // round(3/6 * 100), never unique/attempt rows
});

test('exam score trend: >5 scores → last 5 oldest->newest', () => {
  // API returns newest-first; so list goes newest → oldest.
  const history = [
    examEntry(90, true),   // newest
    examEntry(80, true),
    examEntry(70, false),
    examEntry(60, false),
    examEntry(50, true),
    examEntry(40, false),  // oldest
  ];
  const s = computeMainStats(history, [], { pathId: null, done: [] });
  // oldest → newest: [40, 50, 60, 70, 80, 90] → last 5: [50, 60, 70, 80, 90]
  assert.deepEqual(s.examScores, [40, 50, 60, 70, 80, 90]);
  assert.deepEqual(s.examScoresLast5, [50, 60, 70, 80, 90]);
  assert.equal(s.examAttempted, 6);
});

test('exam score trend: null scores are excluded', () => {
  const history = [examEntry(null, false), examEntry(75, true)];
  const s = computeMainStats(history, [], { pathId: null, done: [] });
  assert.deepEqual(s.examScores, [75]);
  assert.deepEqual(s.examScoresLast5, [75]);
});

test('active path: matched → title/done/total/percent', () => {
  const paths = [path('storage', 13), path('network', 8)];
  const progress: PathProgressWire = { pathId: 'storage', done: [1, 2, 3] };
  const s = computeMainStats([labEntry(1, 100, true), labEntry(2, 100, true), labEntry(3, 100, true)], paths, progress, [1, 2, 3].map(exercise));
  assert.ok(s.activePath);
  assert.equal(s.activePath.title, 'Path storage');
  assert.equal(s.activePath.done, 3);
  assert.equal(s.activePath.total, 13);
  assert.equal(s.activePath.percent, 23); // round(3/13 * 100) = 23
});

test('active path uses required exercise coverage, not progress rows or summary step count', () => {
  const paths = [path('storage', 5)];
  const history = [1, 2, 3, 4, 5, 6].map((n) => labEntry(n, 100, true));
  const s = computeMainStats(history, paths, { pathId: 'storage', done: [1, 2, 3, 4, 5] },
    Array.from({ length: 34 }, (_, i) => exercise(i + 1)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.equal(s.completedExercises, 6);
  assert.equal(s.totalExercises, 34);
  assert.equal(s.activePath?.done, 6);
  assert.equal(s.activePath?.total, 13);
  assert.equal(s.activePath?.percent, 46);
});

test('active path: done exceeds total → capped at total', () => {
  const paths = [path('small', 2)];
  const progress: PathProgressWire = { pathId: 'small', done: [1, 2, 3, 4] };
  const s = computeMainStats([labEntry(1, 100, true), labEntry(2, 100, true)], paths, progress, [1, 2].map(exercise));
  assert.ok(s.activePath);
  assert.equal(s.activePath.done, 2);
  assert.equal(s.activePath.percent, 100);
});

test('active path: null pathId → null', () => {
  const s = computeMainStats([], [path('x', 5)], { pathId: null, done: [1] });
  assert.equal(s.activePath, null);
});

test('formatPassRate', () => {
  assert.equal(formatPassRate(0), '0%');
  assert.equal(formatPassRate(43), '43%');
  assert.equal(formatPassRate(100), '100%');
});
