import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deadlineReached,
  formatDuration,
  pauseRemaining,
  remainingUntil,
  resumeDeadline,
  timerTone,
} from '../src/lib/timer.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test('remainingUntil counts down from the deadline', () => {
  const deadline = 1_000_000_000;
  assert.equal(remainingUntil(deadline, deadline - 90_000), 90_000);
  assert.equal(remainingUntil(deadline, deadline), 0);
});

test('remainingUntil clamps at zero instead of going negative', () => {
  // A past deadline must not produce a negative countdown — a negative value
  // would render as "-10:00" and break the tone thresholds.
  assert.equal(remainingUntil(1_000, 5_000), 0);
  assert.equal(remainingUntil(1_000, 1_000), 0);
  assert.equal(formatDuration(remainingUntil(1_000, 5_000)), '00:00:00');
});

test('deadlineReached is false when no deadline is set', () => {
  // The destructive case: a null deadline ("no attempt in flight") must never
  // read as "zero seconds left", or the mount effect auto-submits immediately.
  assert.equal(deadlineReached(null, 0), false);
  assert.equal(deadlineReached(null, 1_000), false);
  assert.equal(deadlineReached(null, Number.NEGATIVE_INFINITY), false);
});

test('deadlineReached is true only with a real deadline and zero remaining', () => {
  assert.equal(deadlineReached(500_000, 0), true);
  assert.equal(deadlineReached(500_000, -1), true);
  assert.equal(deadlineReached(500_000, 1), false);
  // While the clock is still running there is nothing to expire.
  assert.equal(deadlineReached(500_000, 1_500_000), false);
});

test('a freshly seeded countdown must not be treated as expired', () => {
  // Regression pin for the "timer not starting" bug: the first seed is derived
  // from Date.now() against the real deadline, so it is a large positive number
  // and the expiry effect stays inert.
  const deadline = Date.now() + 90 * MINUTE;
  const seeded = remainingUntil(deadline, Date.now());
  assert.ok(seeded > 89 * MINUTE, `expected ~${90 * MINUTE}ms, got ${seeded}`);
  assert.equal(deadlineReached(deadline, seeded), false);
});

test('formatDuration renders HH:MM:SS and floors to zero', () => {
  assert.equal(formatDuration(0), '00:00:00');
  assert.equal(formatDuration(MINUTE), '00:01:00');
  assert.equal(formatDuration(60 * MINUTE), '01:00:00');
  assert.equal(formatDuration(60 * MINUTE + 7 * MINUTE + 30 * 1000), '01:07:30');
  assert.equal(formatDuration(1_500), '00:00:01');
});

test('timerTone steps down through the documented rungs', () => {
  // Each rung is an inclusive upper bound (`<=`), so a value exactly one ms
  // above a threshold falls to the next band down.
  assert.equal(timerTone(2 * HOUR), 'normal');
  assert.equal(timerTone(30 * MINUTE + 1), 'normal');
  assert.equal(timerTone(30 * MINUTE), 'caution');
  assert.equal(timerTone(30 * MINUTE - 1), 'caution');
  assert.equal(timerTone(15 * MINUTE + 1), 'caution');
  assert.equal(timerTone(15 * MINUTE), 'warning');
  assert.equal(timerTone(15 * MINUTE - 1), 'warning');
  assert.equal(timerTone(5 * MINUTE + 1), 'warning');
  assert.equal(timerTone(5 * MINUTE), 'critical');
  assert.equal(timerTone(0), 'critical');
});

test('remainingUntil stays monotone as the clock advances', () => {
  const deadline = 1_000_000;
  let previous = remainingUntil(deadline, 0);
  assert.equal(previous, deadline);
  for (let now = 30_000; now < deadline; now += 30_000) {
    const current = remainingUntil(deadline, now);
    assert.ok(current <= previous, `countdown grew at now=${now}`);
    previous = current;
  }
  // Exactly on the deadline it is zero — never negative.
  assert.equal(remainingUntil(deadline, deadline), 0);
  assert.equal(previous, deadline % 30_000);
});

test('pause captures the frozen remaining, resume re-anchors from it', () => {
  // Pause freezes whatever is left at that instant; resume re-anchors a fresh
  // deadline = now + frozen, so time spent paused is not deducted.
  const deadline = Date.now() + 60 * MINUTE;
  const atPause = Date.now();
  const frozen = pauseRemaining(deadline, atPause);
  assert.ok(Math.abs(frozen - 60 * MINUTE) < 1000, `expected ~60min frozen, got ${frozen}`);

  // ... the learner is away for 10 minutes of wall-clock ...
  const atResume = atPause + 10 * MINUTE;
  const resumed = resumeDeadline(frozen, atResume);
  // The new deadline still has the full frozen amount from the resume instant.
  assert.ok(Math.abs(remainingUntil(resumed, atResume) - frozen) < 1);
  // So the remaining time is untouched by the pause duration.
  assert.ok(Math.abs(remainingUntil(resumed, atResume) - 60 * MINUTE) < 1000);
});

test('pauseRemaining clamps at zero for an already-expired deadline', () => {
  assert.equal(pauseRemaining(Date.now() - 1000, Date.now()), 0);
  assert.equal(pauseRemaining(null, Date.now()), 0);
});

test('resumeDeadline never moves the clock backwards', () => {
  // A zero/negative frozen value re-anchors at "now", not in the past.
  assert.equal(resumeDeadline(0, 5_000), 5_000);
  assert.equal(resumeDeadline(-500, 5_000), 5_000);
  assert.equal(resumeDeadline(1_000, 5_000), 6_000);
});
