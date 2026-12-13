/**
 * SPEC 2 rules on the pure history helpers: kind filtering (newest-first
 * preserved), the human date/duration formatters, and the completion/score
 * rollups the Exercise-by-Sequence section reads.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  filterHistory,
  formatElapsed,
  formatWhen,
  latestExerciseScore,
  passingExerciseNumbers,
} from '../src/lib/history.ts';
import type { HistoryEntry } from '../src/lib/types.ts';

const entries: HistoryEntry[] = [
  { id: '1', kind: 'exercise', title: 'Lab 1', domain: 'cluster', score: 100, passed: true, durationMs: 300_000, submittedAt: '2026-12-05T10:00:00Z', exerciseNumber: 1 },
  { id: '2', kind: 'exam', title: 'Mock exam A', domain: null, score: 74, passed: true, durationMs: 1_800_000, submittedAt: '2026-12-04T09:00:00Z', exerciseNumber: null },
  { id: '3', kind: 'exercise', title: 'Lab 2', domain: 'workloads', score: 60, passed: false, durationMs: null, submittedAt: '2026-12-03T08:00:00Z', exerciseNumber: 2 },
];

test('filterHistory narrows by kind and never mutates the input', () => {
  const before = [...entries];
  assert.equal(filterHistory(entries, 'all').length, 3);
  assert.equal(filterHistory(entries, 'exam').length, 1);
  assert.equal(filterHistory(entries, 'exercise').length, 2);
  assert.deepEqual([...entries], before);
});

test('filterHistory keeps the newest-first order it was handed', () => {
  assert.deepEqual(filterHistory(entries, 'exercise').map((e) => e.exerciseNumber), [1, 2]);
});

test('formatWhen renders a readable date and an em dash for invalid input', () => {
  const formatted = formatWhen('2026-12-05T10:00:00Z');
  assert.ok(formatted.length > 0);
  assert.notEqual(formatted, '—');
  assert.equal(formatWhen('not-a-date'), '—');
});

test('formatElapsed renders human durations and an em dash fallback', () => {
  assert.equal(formatElapsed(0), '0s');
  assert.equal(formatElapsed(45_000), '45s');
  assert.equal(formatElapsed(750_000), '12m 30s');
  assert.equal(formatElapsed(null), '—');
  assert.equal(formatElapsed(Number.NaN), '—');
});

test('passingExerciseNumbers collects labs with at least one passing attempt', () => {
  const passed = passingExerciseNumbers(entries);
  assert.equal(passed.has(1), true);
  assert.equal(passed.has(2), false);
});

test('latestExerciseScore returns the most recent attempt per lab (newest-first)', () => {
  const latest = latestExerciseScore(entries);
  assert.equal(latest.get(1)?.score, 100);
  assert.equal(latest.get(1)?.passed, true);
  assert.equal(latest.get(2)?.passed, false);
  assert.equal(latest.get(3), undefined);
});
