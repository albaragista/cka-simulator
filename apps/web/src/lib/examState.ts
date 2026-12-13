/**
 * Pure rules for the exam attempt chrome: which submit step the button is on,
 * which toast to show, and how to turn a submit response into UI state.
 *
 * Kept free of React so the rules can be unit-tested against the exact bugs that
 * shipped: a deadline frozen at 00:00:00, a submit button that never unlocked,
 * and a `submitted` flag that was seeded from a null `exam` on session create.
 */

import type { ExamTiming } from './types.ts';

export type SubmitPhase = 'idle' | 'confirming' | 'submitting' | 'submitted';

export interface SubmitButton {
  /** Disabled only once submitted or while the request is in flight. */
  disabled: boolean;
  label: string;
  /** The dot marking that every question is answered. */
  showDot: boolean;
}

export type SubmitToast =
  | { kind: 'confirm'; text: string; tone: 'caution' | 'warning' }
  | { kind: 'draft'; text: string; tone: 'neutral' }
  | { kind: 'error'; text: string; tone: 'error' }
  | null;

/**
 * A first click while questions are still open starts the confirm step; a
 * second click within the confirm window submits. When every question is
 * answered the first click submits directly — no confirmation to click twice.
 */
export function nextSubmitPhase(phase: SubmitPhase, allDone: boolean): SubmitPhase {
  if (phase === 'submitting' || phase === 'submitted') return phase;
  if (allDone || phase === 'confirming') return 'submitting';
  return 'confirming';
}

export function submitButton(phase: SubmitPhase, allDone: boolean): SubmitButton {
  switch (phase) {
    case 'submitted':
      return { disabled: true, label: 'Submitted', showDot: false };
    case 'submitting':
      return { disabled: true, label: 'Submitting…', showDot: false };
    case 'confirming':
      return { disabled: false, label: 'Confirm submit?', showDot: allDone };
    case 'idle':
      return { disabled: false, label: allDone ? 'Submit exam' : 'Submit early…', showDot: allDone };
  }
}

/** The strip under the bar: what a click did, or what it is waiting for. */
export function submitToast(phase: SubmitPhase, answered: number, total: number, error: string | null): SubmitToast {
  if (error) return { kind: 'error', text: `Could not submit: ${error}`, tone: 'error' };
  if (phase === 'confirming') {
    return answered < total
      ? {
          kind: 'confirm',
          text: `Submit with ${total - answered} of ${total} unanswered? Click Submit again to confirm.`,
          tone: 'warning',
        }
      : { kind: 'confirm', text: 'Click Submit again to confirm.', tone: 'caution' };
  }
  if (phase === 'idle' && answered < total) {
    return {
      kind: 'draft',
      text: `${total - answered} question${total - answered === 1 ? '' : 's'} not marked done — Submit will ask to confirm.`,
      tone: 'neutral',
    };
  }
  return null;
}

/**
 * The countdown deadline to render. Prefers the server's `clockDeadline`, which
 * is anchored to server time, so a skewed local clock cannot tell the browser
 * the attempt already expired. Falls back to `now + remainingMs` for older
 * payloads.
 */
export function deadlineFrom(exam: ExamTiming | null, now: number): number | null {
  if (!exam || exam.submitted) return null;
  const anchored = exam.clockDeadline;
  if (typeof anchored === 'number' && anchored > now) return anchored;
  const derived = now + exam.remainingMs;
  return derived > now ? derived : null;
}

/** Deadline after a successful submit: the clock stops. */
export function deadlineAfterSubmit(exam: ExamTiming): number | null {
  return exam.submitted ? null : deadlineFrom(exam, Date.now());
}

export function isSubmitted(exam: ExamTiming | null | undefined): boolean {
  return exam?.submitted === true;
}

export type RevealPhase = 'idle' | 'warning' | 'revealing' | 'revealed';

export type RevealAction = 'press' | 'confirm' | 'cancel' | 'done';

/**
 * The reveal flow is a one-way gate: a press opens the warning, only a confirm
 * from that warning may start a reveal, and a completed reveal is final. A
 * `confirm` from idle — or a `done` arriving without one — cannot reveal.
 */
export function nextRevealPhase(phase: RevealPhase, action: RevealAction): RevealPhase {
  if (phase === 'revealed') return 'revealed';
  switch (action) {
    case 'press':
      return 'warning';
    case 'cancel':
      return 'idle';
    case 'confirm':
      return phase === 'warning' ? 'revealing' : phase;
    case 'done':
      return phase === 'revealing' ? 'revealed' : phase;
  }
}

export function isRevealedPhase(phase: RevealPhase): boolean {
  return phase === 'revealed';
}

export function isRevealed(
  exam: { revealedQuestions?: number[] } | null | undefined,
  questionNumber: number,
): boolean {
  return exam?.revealedQuestions?.includes(questionNumber) === true;
}

export function revealedCount(exam: { revealedQuestions?: number[] } | null | undefined): number {
  return exam?.revealedQuestions?.length ?? 0;
}

export function revealButton(
  phase: RevealPhase,
  submitted: boolean,
): { disabled: boolean; label: string; visible: boolean } {
  if (submitted) return { visible: false, disabled: true, label: 'Reveal answer' };
  if (phase === 'revealed') return { visible: true, disabled: true, label: 'Revealed' };
  if (phase === 'revealing') return { visible: true, disabled: true, label: 'Revealing…' };
  return { visible: true, disabled: false, label: 'Reveal answer' };
}
