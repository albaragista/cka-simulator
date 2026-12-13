/**
 * Server-authoritative exam timing.
 *
 * The candidate's browser only renders what the server reports here; the
 * deadline lives on the server so a reload, a paused tab or a clock-skewed
 * client cannot buy extra time. `now` is injected so the logic is unit-testable
 * without waiting for real minutes to pass.
 */

export type SubmitReason = 'manual' | 'timeout';

export interface ExamState {
  examId: string;
  /** Allowed duration in minutes. */
  durationMinutes: number;
  /** Epoch ms when the attempt started. */
  startedAt: number;
  /** Epoch ms when time runs out. */
  deadline: number;
  submittedAt?: number;
  submittedReason?: SubmitReason;
  /** Epoch ms when the exam was paused (timer frozen while set). */
  pausedAt?: number;
  /** Question numbers whose solutions the candidate has revealed. */
  revealed?: number[];
}

/** What the client needs to draw the timer and the submit state. */
export interface ExamTiming {
  examId: string;
  durationMinutes: number;
  startedAt: number;
  deadline: number;
  submittedAt: number | null;
  submittedReason: SubmitReason | null;
  /** Epoch ms the client should count down to: `now + remainingMs`. */
  clockDeadline: number;
  /** Time left in ms; 0 once the deadline has passed. */
  remainingMs: number;
  elapsedMs: number;
  /** True when the clock has run out (submitted or not). */
  expired: boolean;
  /** True once the attempt has been submitted, manually or on timeout. */
  submitted: boolean;
  /** Question numbers whose solutions have been revealed. */
  revealedQuestions: number[];
}

export const MINUTE_MS = 60_000;

/** Start an attempt at `now`. */
export function startExam(input: { examId: string; durationMinutes: number; now: number }): ExamState {
  return {
    examId: input.examId,
    durationMinutes: input.durationMinutes,
    startedAt: input.now,
    deadline: input.now + input.durationMinutes * MINUTE_MS,
  };
}

/**
 * Record a submission. Idempotent: the first submission wins, so a late manual
 * "Submit" click after the timer already auto-submitted does not overwrite the
 * `timeout` reason. A manual submit that arrives at/after the deadline is
 * recorded as `timeout`, not `manual`.
 */
export function submitExam(exam: ExamState, requested: SubmitReason, now: number): ExamState {
  if (exam.submittedAt !== undefined) return exam;
  const reason: SubmitReason = requested === 'timeout' || now >= exam.deadline ? 'timeout' : 'manual';
  return { ...exam, submittedAt: now, submittedReason: reason };
}

/** Freeze the countdown clock at `now` if the exam is still active. */
export function pauseExam(exam: ExamState, now: number): ExamState {
  if (exam.submittedAt !== undefined || exam.pausedAt !== undefined) return exam;
  return { ...exam, pausedAt: now };
}

/** Resume a paused exam, shifting the deadline forward by the paused duration. */
export function resumeExam(exam: ExamState, now: number): ExamState {
  if (exam.pausedAt === undefined) return exam;
  const pausedDuration = Math.max(0, now - exam.pausedAt);
  return { ...exam, deadline: exam.deadline + pausedDuration, pausedAt: undefined };
}

/** Project the stored state into the countdown the client renders. */
export function examStatus(exam: ExamState, now: number): ExamTiming {
  const effectiveNow = exam.pausedAt ?? now;
  const remainingMs = Math.max(0, exam.deadline - effectiveNow);
  const expired = effectiveNow >= exam.deadline;
  return {
    examId: exam.examId,
    durationMinutes: exam.durationMinutes,
    startedAt: exam.startedAt,
    deadline: exam.deadline,
    submittedAt: exam.submittedAt ?? null,
    submittedReason: exam.submittedReason ?? null,
    // Anchored to the reporting `now`, not the absolute deadline, so a client
    // whose wall clock disagrees with the server still gets the full time left.
    clockDeadline: now + remainingMs,
    remainingMs,
    elapsedMs: Math.max(0, Math.min(effectiveNow, exam.deadline) - exam.startedAt),
    expired,
    submitted: exam.submittedAt !== undefined,
    revealedQuestions: exam.revealed ?? [],
  };
}

/**
 * Mark a question's solution as revealed. Refused once the attempt has been
 * submitted; idempotent for a question already revealed. Pure — no clock.
 */
export function revealQuestion(exam: ExamState, questionNumber: number): ExamState {
  if (exam.submittedAt !== undefined) return exam;
  if (exam.revealed?.includes(questionNumber)) return exam;
  return { ...exam, revealed: [...(exam.revealed ?? []), questionNumber] };
}
