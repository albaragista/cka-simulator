/**
 * Grading model.
 *
 * The upstream repository ships no machine-readable assertions: `GRADING.md` is
 * a human rubric and each lab's `## Verify` section is prose plus kubectl
 * commands. So the app grades against *authored* checks expressed in this small
 * DSL. Each check runs one command and asserts something about its result.
 *
 * `ClusterClient` is the only thing the grader needs from the outside world,
 * which keeps the whole engine unit-testable with a fake client.
 */

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ClusterClient {
  /** Run `kubectl <args>` and capture the result. */
  kubectl(args: string[], opts?: { stdin?: string; timeoutMs?: number }): Promise<CommandResult>;
  /** Run a shell snippet (pipes, loops, heredocs) under the exam bootstrap. */
  shell(script: string, opts?: { timeoutMs?: number }): Promise<CommandResult>;
}

export type Expectation =
  | { kind: 'exit-zero' }
  | { kind: 'exit-nonzero' }
  | { kind: 'contains'; value: string; ignoreCase?: boolean }
  | { kind: 'not-contains'; value: string; ignoreCase?: boolean }
  | { kind: 'matches'; pattern: string; flags?: string }
  | { kind: 'equals'; value: string; trim?: boolean };

export interface Check {
  id: string;
  title: string;
  /** kubectl args, without the leading `kubectl`. Ignored when `script` is set. */
  args: string[];
  /** Shell snippet to run instead of `args`. */
  script?: string;
  /** Human-facing command when script includes setup lines. */
  displayCommand?: string;
  expect: Expectation;
  /** Exit status contract for command-backed checks (0 unless explicitly overridden). */
  expectedExitCode?: number;
  /** Relative share of the lab score; defaults to 1. */
  weight?: number;
  /** Shown when the check fails, to help the learner. */
  hint?: string;
  /** Stable authoring contract used by the Admin Console projection. */
  executionMode?: 'argv' | 'script';
  expectationKind?: Expectation['kind'];
  expectedValue?: string;
  pattern?: string;
  flags?: string;
  /** Lifecycle phase for checks that may be evaluated before cleanup. */
  phase?: 'live' | 'post-cleanup';
}

export interface CheckSet {
  exerciseNumber: number;
  /** `authored` = hand-written and reviewed; `derived` = best-effort fallback. */
  source: 'authored' | 'derived';
  checks: Check[];
}

export interface CheckResult {
  id: string;
  title: string;
  passed: boolean;
  weight: number;
  command: string;
  observed: string;
  expected: string;
  hint?: string;
}

export interface GradeReport {
  exerciseNumber: number;
  source: CheckSet['source'];
  /** 0-100, normalised over the check weights. */
  score: number;
  passed: number;
  total: number;
  results: CheckResult[];
}

/** One row of the per-task checklist: a single grading check plus its display title. */
export interface TaskCheck {
  title: string;
  check: Check;
}

/** Verdict for one task check, returned by the verify-task endpoint. */
export interface TaskVerifyResult {
  index: number;
  title: string;
  passed: boolean;
  command: string;
  observed: string;
  expected: string;
  hint?: string;
}
