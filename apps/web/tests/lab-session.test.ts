/**
 * SPEC 1 rules, encoded as invariants on the pure helpers the lab panel and
 * the Exercise-by-Sequence section depend on: the count-up timer format, the
 * seeding/persistence guards, the note normalization, and the grade summary
 * that decides pass/fail for a lab.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatLabElapsed,
  gradeSummary,
  normalizeNote,
  seedElapsedMs,
  shouldPersistElapsed,
} from '../src/lib/labSession.ts';

test('formatLabElapsed renders M:SS under an hour and H:MM:SS beyond', () => {
  assert.equal(formatLabElapsed(0), '0:00');
  assert.equal(formatLabElapsed(59_000), '0:59');
  assert.equal(formatLabElapsed(60_000), '1:00');
  assert.equal(formatLabElapsed(3_723_000), '1:02:03');
});

test('formatLabElapsed guards a corrupt negative/NaN value', () => {
  assert.equal(formatLabElapsed(-5_000), '0:00');
  assert.equal(formatLabElapsed(Number.NaN), '0:00');
});

test('seedElapsedMs falls back to zero for a corrupt stored value', () => {
  assert.equal(seedElapsedMs(undefined), 0);
  assert.equal(seedElapsedMs(null), 0);
  assert.equal(seedElapsedMs(Number.NaN), 0);
  assert.equal(seedElapsedMs(-1), 0);
  assert.equal(seedElapsedMs(75_000), 75_000);
});

test('shouldPersistElapsed only fires past the interval', () => {
  const interval = 30_000;
  assert.equal(shouldPersistElapsed(0, 0, interval), false);
  assert.equal(shouldPersistElapsed(29_999, 0, interval), false);
  assert.equal(shouldPersistElapsed(30_000, 0, interval), true);
  assert.equal(shouldPersistElapsed(35_000, 30_000, interval), false);
  assert.equal(shouldPersistElapsed(60_000, 30_000, interval), true);
});

test('normalizeNote trims trailing whitespace and caps length', () => {
  assert.equal(normalizeNote('  wrote stuff\n\n'), '  wrote stuff');
  const long = 'a'.repeat(5_000);
  assert.equal(normalizeNote(long).length, 4_000);
  assert.equal(normalizeNote('', 10), '');
});

test('gradeSummary treats a lab as passed only when every check does', () => {
  // passed is the COUNT of passing checks in a grade report.
  const all = gradeSummary({ score: 100, passed: 4, total: 4 });
  assert.equal(all.passed, true);
  assert.equal(all.passedChecks, 4);
  assert.equal(all.totalChecks, 4);

  const partial = gradeSummary({ score: 55, passed: 2, total: 3 });
  assert.equal(partial.passed, false);
  assert.equal(partial.passedChecks, 2);

  // An empty check set cannot be "passed".
  assert.equal(gradeSummary({ score: 0, passed: 0, total: 0 }).passed, false);
});
