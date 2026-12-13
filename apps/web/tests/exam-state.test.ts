/**
 * Exam chrome rules: the three bugs that shipped, encoded as invariants.
 *
 *  1. a started attempt always has a ticking deadline,
 *  2. the submit button is enabled until the attempt is actually submitted,
 *  3. marking every question done makes one click submit (no confirm step),
 *  4. exercises carry a path, ordered by domain weight.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deadlineAfterSubmit,
  deadlineFrom,
  isRevealed,
  isRevealedPhase,
  isSubmitted,
  nextRevealPhase,
  nextSubmitPhase,
  revealButton,
  revealedCount,
  submitButton,
  submitToast,
  type RevealPhase,
  type SubmitPhase,
} from '../src/lib/examState.ts';
import { sequenceOrder, sequenceNext, sequenceProgress } from '../src/lib/exercisePath.ts';
import type { ExamTiming, ExerciseSummary } from '../src/lib/types.ts';

function timing(overrides: Partial<ExamTiming> = {}): ExamTiming {
  return {
    examId: 'mock-1',
    durationMinutes: 120,
    startedAt: 0,
    deadline: 120 * 60_000,
    submittedAt: null,
    submittedReason: null,
    clockDeadline: 120 * 60_000,
    remainingMs: 120 * 60_000,
    elapsedMs: 0,
    expired: false,
    submitted: false,
    revealedQuestions: [],
    ...overrides,
  };
}

// --- 1. deadline -----------------------------------------------------------

test('deadlineFrom seeds a live deadline from the server clock anchor', () => {
  // The server said it has 90 s left; the browser clock is 40 s behind it.
  const now = 1_000_000;
  assert.equal(deadlineFrom(timing({ clockDeadline: now + 90_000, remainingMs: 90_000 }), now), now + 90_000);
});

test('deadlineFrom survives a skewed clock by trusting the server anchor over remainingMs alone', () => {
  const now = 5_000;
  // remaining alone would already be stale (0) but the anchor is still ahead.
  assert.equal(deadlineFrom(timing({ clockDeadline: 65_000, remainingMs: 0 }), now), 65_000);
});

test('deadlineFrom falls back to remainingMs when the payload has no anchor', () => {
  const now = 1_000;
  const legacy = timing({ remainingMs: 42_000 });
  delete (legacy as { clockDeadline?: number }).clockDeadline;
  assert.equal(deadlineFrom(legacy, now), 1_000 + 42_000);
});

test('deadlineFrom is null for an expired, unsubmitted attempt', () => {
  assert.equal(deadlineFrom(timing({ clockDeadline: 500, remainingMs: 0 }), 1_000), null);
});

test('deadlineFrom is null when there is no attempt', () => {
  assert.equal(deadlineFrom(null, 0), null);
});

test('deadlineFrom is null once submitted, so the clock stops', () => {
  assert.equal(deadlineFrom(timing({ submitted: true, remainingMs: 5_000 }), 0), null);
});

test('deadlineAfterSubmit stops the clock but keeps a live deadline if the server says otherwise', () => {
  const now = Date.now();
  assert.equal(deadlineAfterSubmit(timing({ submitted: true })), null);
  assert.ok((deadlineAfterSubmit(timing({ submitted: false, remainingMs: 60_000 })) ?? 0) >= now + 59_000);
});

test('isSubmitted only trusts the submitted flag', () => {
  assert.equal(isSubmitted(null), false);
  assert.equal(isSubmitted(undefined), false);
  assert.equal(isSubmitted(timing()), false);
  assert.equal(isSubmitted(timing({ submitted: true })), true);
});

// --- 2. submit button never locks early ------------------------------------

const PHASES: SubmitPhase[] = ['idle', 'confirming', 'submitting', 'submitted'];

test('the submit button is enabled until the attempt is really submitted', () => {
  assert.equal(submitButton('idle', false).disabled, false);
  assert.equal(submitButton('idle', true).disabled, false);
  assert.equal(submitButton('confirming', false).disabled, false);
  assert.equal(submitButton('confirming', true).disabled, false);
  assert.equal(submitButton('submitting', false).disabled, true);
  assert.equal(submitButton('submitted', false).disabled, true);
});

test('an idle button says the exam is not yet submitted when questions are still open', () => {
  assert.equal(submitButton('idle', false).label, 'Submit early…');
  assert.equal(submitButton('idle', true).label, 'Submit exam');
  assert.equal(submitButton('confirming', true).label, 'Confirm submit?');
  assert.equal(submitButton('submitting', true).label, 'Submitting…');
  assert.equal(submitButton('submitted', false).label, 'Submitted');
});

test('the done dot only shows once every question is marked done', () => {
  for (const phase of PHASES) {
    assert.equal(submitButton(phase, true).showDot, phase === 'idle' || phase === 'confirming');
    assert.equal(submitButton(phase, false).showDot, false);
  }
});

// --- 3. submit flow --------------------------------------------------------

test('all questions done: one click submits directly', () => {
  assert.equal(nextSubmitPhase('idle', true), 'submitting');
  assert.equal(nextSubmitPhase('confirming', true), 'submitting');
});

test('questions still open: first click asks, second click submits', () => {
  assert.equal(nextSubmitPhase('idle', false), 'confirming');
  assert.equal(nextSubmitPhase('confirming', false), 'submitting');
});

test('in-flight and submitted attempts ignore further clicks', () => {
  assert.equal(nextSubmitPhase('submitting', true), 'submitting');
  assert.equal(nextSubmitPhase('submitted', true), 'submitted');
  assert.equal(nextSubmitPhase('submitted', false), 'submitted');
});

test('clicking through twice with everything done submits on the first click', () => {
  let phase: SubmitPhase = 'idle';
  phase = nextSubmitPhase(phase, true);
  assert.equal(phase, 'submitting');
});

test('the strip explains what is left instead of leaving the learner guessing', () => {
  assert.match((submitToast('idle', 14, 15, null) as { text: string }).text, /1 question not marked done/);
  assert.match((submitToast('confirming', 14, 15, null) as { text: string }).text, /1 of 15 unanswered/);
  assert.equal(submitToast('idle', 15, 15, null), null);
  assert.equal(submitToast('submitted', 15, 15, null), null);
});

test('a submit error is surfaced with its message', () => {
  const toast = submitToast('idle', 15, 15, 'boom');
  assert.equal(toast?.kind, 'error');
  assert.match(toast!.text, /boom/);
});

// --- 4. exercise path ------------------------------------------------------

function exercise(number: number, domain: ExerciseSummary['domain']): ExerciseSummary {
  return {
    number,
    id: `ex-${number}`,
    title: `Lab ${number}`,
    domain,
    domainName: domain,
    domainWeight: 0,
    runnable: 'direct',
    requirements: [],
    countsTowardWeight: true,
    summary: '',
    hints: [],
    setupBlocks: [],
    solution: { summary: '', prose: [], blocks: [] },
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
  };
}

const LADDER = [exercise(1, 'storage'), exercise(2, 'troubleshooting'), exercise(3, 'workloads-scheduling')];

test('the sequence orders labs by ascending number', () => {
  assert.deepEqual(
    sequenceOrder(LADDER).map((lab) => lab.number),
    [1, 2, 3],
  );
});

test('next in the sequence skips the current lab and wraps to the earliest not-done', () => {
  assert.equal(sequenceNext(LADDER, new Set(), 1)?.number, 2);
  // later labs are done -> from lab 2 the next is lab 3
  assert.equal(sequenceNext(LADDER, new Set([2]), 1)?.number, 3);
  // every lab except the current is done -> null (no other lab to go to)
  assert.equal(sequenceNext(LADDER, new Set([2, 3]), 1), null);
  // the whole ladder is done -> null
  assert.equal(sequenceNext(LADDER, new Set([1, 2, 3]), 1), null);
});

test('progress counts only done labs', () => {
  assert.deepEqual(sequenceProgress(LADDER, new Set([2])), { done: 1, total: 3 });
});

// --- 5. reveal flow --------------------------------------------------------

const REVEAL_PHASES: RevealPhase[] = ['idle', 'warning', 'revealing', 'revealed'];

test('a press opens the warning and pressing again keeps it open', () => {
  assert.equal(nextRevealPhase('idle', 'press'), 'warning');
  assert.equal(nextRevealPhase('warning', 'press'), 'warning');
  assert.equal(nextRevealPhase('revealing', 'press'), 'warning');
});

test('confirm cannot reveal without a press first', () => {
  assert.equal(nextRevealPhase('idle', 'confirm'), 'idle');
  assert.equal(nextRevealPhase('warning', 'confirm'), 'revealing');
});

test('done only completes a reveal that was confirmed', () => {
  assert.equal(nextRevealPhase('revealing', 'done'), 'revealed');
  assert.equal(nextRevealPhase('idle', 'done'), 'idle');
  assert.equal(nextRevealPhase('warning', 'done'), 'warning');
});

test('cancel returns to idle', () => {
  assert.equal(nextRevealPhase('warning', 'cancel'), 'idle');
  assert.equal(nextRevealPhase('revealing', 'cancel'), 'idle');
  assert.equal(nextRevealPhase('idle', 'cancel'), 'idle');
});

test('once revealed, every action stays revealed', () => {
  for (const action of ['press', 'confirm', 'cancel', 'done'] as const) {
    assert.equal(nextRevealPhase('revealed', action), 'revealed');
  }
  assert.equal(isRevealedPhase('revealed'), true);
  assert.equal(isRevealedPhase('revealing'), false);
});

test('the reveal button is hidden once submitted and locked while revealing or revealed', () => {
  for (const phase of REVEAL_PHASES) {
    assert.deepEqual(revealButton(phase, true), {
      visible: false,
      disabled: true,
      label: 'Reveal answer',
    });
  }
  assert.deepEqual(revealButton('idle', false), {
    visible: true,
    disabled: false,
    label: 'Reveal answer',
  });
  assert.deepEqual(revealButton('warning', false), {
    visible: true,
    disabled: false,
    label: 'Reveal answer',
  });
  assert.deepEqual(revealButton('revealing', false), {
    visible: true,
    disabled: true,
    label: 'Revealing…',
  });
  assert.deepEqual(revealButton('revealed', false), {
    visible: true,
    disabled: true,
    label: 'Revealed',
  });
});

test('isRevealed reports membership in the revealed question list', () => {
  assert.equal(isRevealed(null, 1), false);
  assert.equal(isRevealed(undefined, 1), false);
  assert.equal(isRevealed({}, 1), false);
  assert.equal(isRevealed({ revealedQuestions: [] }, 1), false);
  assert.equal(isRevealed({ revealedQuestions: [1, 3] }, 1), true);
  assert.equal(isRevealed({ revealedQuestions: [1, 3] }, 2), false);
});

test('revealedCount counts revealed questions and tolerates a missing list', () => {
  assert.equal(revealedCount(null), 0);
  assert.equal(revealedCount(undefined), 0);
  assert.equal(revealedCount({}), 0);
  assert.equal(revealedCount({ revealedQuestions: [] }), 0);
  assert.equal(revealedCount({ revealedQuestions: [2] }), 1);
  assert.equal(revealedCount({ revealedQuestions: [1, 2, 4] }), 3);
});
