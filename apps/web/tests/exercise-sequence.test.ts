import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  exerciseDetail,
  manifestOverview,
  runnableExercises,
} from '../src/lib/exercises.ts';
import {
  formatLabElapsed,
  seedElapsedMs,
  shouldPersistElapsed,
  normalizeNote,
  gradeSummary,
} from '../src/lib/labSession.ts';
import type { ExerciseSummary } from '../src/lib/types.ts';

function lab(overrides: Partial<ExerciseSummary> = {}): ExerciseSummary {
  return {
    number: 1,
    id: 'exercise-1',
    title: 'Lab 1',
    domain: 'workloads-scheduling',
    domainName: 'Workloads & Scheduling',
    domainWeight: 0.15,
    estimatedMinutes: 10,
    runnable: 'direct',
    requirements: [],
    countsTowardWeight: false,
    summary: 'summary',
    hints: [{ level: 1, title: 'nudge', items: [], prose: [] }],
    setupBlocks: [],
    solution: {
      summary: '',
      prose: [],
      blocks: [
        {
          lang: 'yaml',
          content: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: payments\n',
        },
      ],
    },
    tasks: [],
    taskText: [],
    gotchas: [],
    keyLearning: [],
    conventions: [],
    context: [],
    setupProse: [],
    verifyBlocks: [],
    cleanupBlocks: [],
    resources: [],
    taskChecks: [],
    ...overrides,
  };
}

test('runnableExercises filters non-kind labs; sequence keeps numbers ordered', () => {
  const list = [
    lab({ number: 3 }),
    lab({ number: 1 }),
    lab({ number: 2, runnable: 'not-on-kind' }),
  ];
  const path = runnableExercises(list);
  assert.deepEqual(path.map((e) => e.number), [3, 1]);
  // exerciseDetail returns the run book for a runnable lab.
  assert.equal(exerciseDetail(list, 1)?.position, 2);
  // Non-runnable lab has no run book.
  assert.equal(exerciseDetail(list, 2), null);
});

test('manifestOverview lists the resources a lab touches from solution YAML', () => {
  const resources = manifestOverview(lab());
  assert.deepEqual(resources, [{ kind: 'Deployment', name: 'payments' }]);
});

test('manifestOverview falls back to authored resources when no YAML', () => {
  const resources = manifestOverview(
    lab({ solution: { summary: '', prose: [], blocks: [] }, resources: ['configmap/my-app'] }),
  );
  assert.deepEqual(resources, [{ kind: 'Configmap', name: 'my-app' }]);
});

test('formatLabElapsed renders M:SS and H:MM:SS', () => {
  assert.equal(formatLabElapsed(0), '0:00');
  assert.equal(formatLabElapsed(65_000), '1:05');
  assert.equal(formatLabElapsed(3_661_000), '1:01:01');
});

test('seedElapsedMs rejects corrupt stored values', () => {
  assert.equal(seedElapsedMs(5000), 5000);
  assert.equal(seedElapsedMs(-1), 0);
  assert.equal(seedElapsedMs(Number.NaN), 0);
  assert.equal(seedElapsedMs(null), 0);
});

test('timer heartbeat persists only past the interval', () => {
  assert.equal(shouldPersistElapsed(10_000, 0, 30_000), false);
  assert.equal(shouldPersistElapsed(30_000, 0, 30_000), true);
});

test('note normalization trims trailing whitespace and caps length', () => {
  assert.equal(normalizeNote('run kubectl   '), 'run kubectl');
  assert.equal(normalizeNote('x'.repeat(4100)).length, 4000);
});

test('gradeSummary collapses a grade report to pass/fail + checks', () => {
  const all = gradeSummary({ score: 100, passed: 3, total: 3 });
  assert.equal(all.passed, true);
  assert.deepEqual([all.passedChecks, all.totalChecks], [3, 3]);
  const partial = gradeSummary({ score: 50, passed: 1, total: 2 });
  assert.equal(partial.passed, false);
  const empty = gradeSummary({ score: 0, passed: 0, total: 0 });
  assert.equal(empty.passed, false);
});
