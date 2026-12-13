import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLabWeights,
  domainNextSteps,
  pathExerciseList,
  pathSegments,
  isDone,
  pathProgress,
  formatPathMinutes,
  readinessLabel,
  isActivePath,
} from '../src/lib/studyPath.ts';
import type { PathProgressWire, StudyPathView } from '../src/lib/types.ts';

function view(overrides: Partial<StudyPathView> = {}): StudyPathView {
  return {
    pathId: 'path-1',
    pathTitle: 'Complete Beginner',
    custom: false,
    timeline: '45-50 hours over 5 weeks',
    matchedCondition: 'Average Score <4',
    reasons: ['Average self-score 3.0/10.'],
    focusDomains: ['storage', 'troubleshooting'],
    segments: [
      { domain: 'storage', domainName: 'Storage', domainWeight: 0.1, exercises: [12, 25], notes: [] },
      { domain: 'troubleshooting', domainName: 'Troubleshooting', domainWeight: 0.3, exercises: [11, 5], notes: [] },
    ],
    readiness: 'not-ready',
    ...overrides,
  };
}

test('pathExerciseList returns ordered, de-duplicated labs across segments', () => {
  const path = view({
    segments: [
      { domain: 'storage', domainName: 'Storage', domainWeight: 0.1, exercises: [12, 25, 12], notes: [] },
      { domain: 'storage', domainName: 'Storage', domainWeight: 0.1, exercises: [25, 3], notes: [] },
    ],
  });
  assert.deepEqual(pathExerciseList(path), [12, 25, 3]);
});

test('pathSegments drops empty segments', () => {
  const path = view({
    segments: [
      { domain: 'storage', domainName: 'Storage', domainWeight: 0.1, exercises: [12], notes: [] },
      { domain: 'storage', domainName: 'Storage', domainWeight: 0.1, exercises: [], notes: ['Mock exams'] },
    ],
  });
  assert.equal(pathSegments(path).length, 1);
  assert.equal(pathSegments(path)[0]!.exercises[0], 12);
});

test('isDone and pathProgress track checked-off labs', () => {
  const path = view();
  const progress: PathProgressWire = { pathId: 'path-1', done: [12] };
  assert.equal(isDone(progress, 12), true);
  assert.equal(isDone(progress, 25), false);
  assert.deepEqual(pathProgress(path, progress), {
    total: 4,
    done: 1,
    remaining: 3,
    percent: 25,
  });
});

test('pathProgress handles an all-done path and a path with no labs', () => {
  const path = view();
  const all: PathProgressWire = { pathId: 'path-1', done: [12, 25, 11, 5] };
  assert.deepEqual(pathProgress(path, all), { total: 4, done: 4, remaining: 0, percent: 100 });

  // Time-boxed path (4/5) has no concrete labs → 0/0 renders as 0%, not NaN.
  const empty = view({ segments: [] });
  assert.deepEqual(pathProgress(empty, { pathId: 'path-5', done: [] }), {
    total: 0,
    done: 0,
    remaining: 0,
    percent: 0,
  });
});

test('formatPathMinutes renders hours, minutes and a dash for zero', () => {
  assert.equal(formatPathMinutes(0), '—');
  assert.equal(formatPathMinutes(-5), '—');
  assert.equal(formatPathMinutes(45), '45m');
  assert.equal(formatPathMinutes(120), '2h');
  assert.equal(formatPathMinutes(150), '2h 30m');
});

test('readinessLabel maps each verdict to a label + color class', () => {
  assert.deepEqual(readinessLabel('ready'), { label: 'Ready', className: 'text-green-400' });
  assert.deepEqual(readinessLabel('borderline'), { label: 'Borderline', className: 'text-amber-400' });
  assert.deepEqual(readinessLabel('not-ready'), { label: 'Not ready', className: 'text-red-400' });
  assert.deepEqual(readinessLabel('unknown'), { label: 'Assess to gauge', className: 'text-slate-400' });
});

test('isActivePath matches the active path id', () => {
  const progress: PathProgressWire = { pathId: 'path-2', done: [] };
  assert.equal(isActivePath(progress, 'path-2'), true);
  assert.equal(isActivePath(progress, 'path-1'), false);
  assert.equal(isActivePath({ pathId: null, done: [] }, 'path-1'), false);
});

test('computeLabWeights normalizes per-lab weights to sum to 100% and handles empty paths', () => {
  const path = view({
    segments: [
      { domain: 'troubleshooting', domainName: 'Troubleshooting', domainWeight: 0.3, exercises: [11, 17, 29], notes: [] },
      { domain: 'storage', domainName: 'Storage', domainWeight: 0.1, exercises: [12, 25], notes: [] },
      { domain: 'workloads-scheduling', domainName: 'Workloads', domainWeight: 0.15, exercises: [1, 2], notes: [] },
    ],
  });
  const weights = computeLabWeights(path);
  const sum = [...weights.values()].reduce((a, b) => a + b, 0);
  assert.equal(sum, 100, 'per-lab percentages sum to exactly 100%');
  assert.equal(weights.size, 7);

  assert.equal(computeLabWeights(view({ segments: [] })).size, 0);
});

test('domainNextSteps reports official weight and next uncompleted lab per domain', () => {
  const path = view();
  const steps = domainNextSteps(path, { pathId: 'path-1', done: [12, 11, 5] });
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0], {
    domain: 'storage',
    domainName: 'Storage',
    weightPercent: 10,
    nextExercise: 25,
    completedCount: 1,
    totalCount: 2,
  });
  assert.equal(steps[1]!.nextExercise, null, 'all troubleshooting labs done');
});
