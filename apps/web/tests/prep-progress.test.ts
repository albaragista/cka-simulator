/**
 * Preparation-progress percentages: overall prep and per-question steps.
 *
 * The screen no longer lists every seeding step while the learner waits; it
 * shows one overall percentage and, per question, its own percentage. Both are
 * derived from the status the backend already reports, so these rules are pure
 * and easy to pin down here.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { prepPercent, stepPercent } from '../src/lib/prepProgress.ts';
import type { PrepStepWire } from '../src/lib/types.ts';

function step(status: PrepStepWire['status']): PrepStepWire {
  return { questionNumber: 1, title: 'seeding', status };
}

test('prepPercent is 0 for an empty list', () => {
  assert.equal(prepPercent([]), 0);
});

test('prepPercent is 0 while every step is still pending', () => {
  assert.equal(prepPercent([step('pending'), step('pending'), step('pending'), step('pending')]), 0);
});

test('prepPercent counts only settled steps', () => {
  assert.equal(prepPercent([step('ok'), step('pending'), step('pending'), step('pending')]), 25);
  assert.equal(prepPercent([step('ok'), step('ok'), step('ok'), step('pending')]), 75);
});

test('prepPercent counts a failed step as settled', () => {
  assert.equal(prepPercent([step('ok'), step('failed'), step('pending'), step('pending')]), 50);
});

test('prepPercent reaches 100 only when every step has settled', () => {
  assert.equal(prepPercent([step('ok'), step('ok'), step('failed'), step('ok')]), 100);
});

test('prepPercent rounds to the nearest whole percent', () => {
  assert.equal(prepPercent([step('ok'), step('pending'), step('pending')]), 33);
});

test('stepPercent reports 0 pending, 100 settled, and null while running', () => {
  assert.equal(stepPercent('pending'), 0);
  assert.equal(stepPercent('running'), null);
  assert.equal(stepPercent('ok'), 100);
  assert.equal(stepPercent('failed'), 100);
});
