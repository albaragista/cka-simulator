/**
 * HTTP + WebSocket API.
 *
 * Binds to localhost only. The frontend uses it to list exercises, create a
 * session (which provisions a disposable kind cluster), seed a lab, grade a lab
 * and open an interactive terminal over `/ws/terminal`.
 */

import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { extname, posix, resolve, sep } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';

import { WebSocketServer, type WebSocket } from 'ws';

import { REPO_ROOT, type ContentBundle } from './content.ts';
import { DOMAIN_IDS, layoutStudyPath, pickBestPath, type Exercise, type LearnerProfile, type StudyPath } from '@cka/content';
import { examStatus, revealQuestion, submitExam, type SubmitReason } from './exam.ts';
import { gradeCheckSet, runSingleCheck, commandOf, describeExpectation } from './grader/engine.ts';
import { actionableCheckFromCheck, labTaskChecks, checkSetFor, normalizeVerificationChecks } from './grader/registry.ts';
import { projectCanonicalLabs } from './canonicalLabs.ts';
import { normalizeVerificationCommand } from './verification.ts';
import { authoredExamCheckSet } from './grader/exam-checks.ts';
import { examTaskChecks } from './grader/exam-task-checks.ts';
import { SessionCapacityError, type Session, type SessionManager } from './sessions.ts';
import type { Check, ClusterClient, TaskCheck, TaskVerifyResult } from './grader/types.ts';
import type { SessionFilter, SessionStatus, Store } from './store.ts';
import { summariseInsight, summariseMapping, summariseUsage } from './summary.ts';
import { resourceCapacityFor, resourceRetentionFor } from './resourceRetention.ts';
import { setupExercise } from './tasks/setup.ts';
import {
  attachTerminal,
  prepareTerminalShell,
  validateTerminalDimensions,
  type PtyProcessLike,
  type TerminalShell,
  type TerminalSocket,
} from './terminal.ts';
import {
  TERMINAL_WS_BYTE_BURST,
  TERMINAL_WS_BYTES_PER_SEC,
  TERMINAL_WS_MESSAGE_BURST,
  TERMINAL_WS_MESSAGES_PER_SEC,
  TerminalWsRateLimiter,
  resolveTerminalWsRateLimitConfig,
  type TerminalWsRateLimitConfig,
  type TerminalWsRateLimitDecision,
  type TerminalWsRateLimitKind,
} from './terminalRateLimit.ts';
import {
  TERMINAL_POLICY_MAX_STRIKES,
  evaluateDirectSshLine,
  makeTerminalAdminOverrideFrame,
  makeTerminalOutputFrame,
  makeTerminalPolicyNoticeFrame,
  sanitizeCommandPreview,
  lab17InteractiveDebugNodeFromCommand,
  resolveLab17AllowlistedDebugNode,
  TERMINAL_WS_CLOSE_REASONS,
  type TerminalPolicyContext,
  type TerminalPolicyDecision,
} from './terminalPolicy.ts';
import {
  SandboxCapacityError,
  SandboxUnavailableError,
  TerminalSandboxManager,
  buildInteractiveNodeExecArgs,
  buildSanitizedNodeExecEnv,
  confineHostWorkspacePath,
  parseAndPinSshArgs,
} from './terminalSandbox.ts';
import { assertValidWorkspaceSubpath, deriveWorkspaceSubpath } from './workspace.ts';
import {
  TerminalAdminController,
  resolveTerminalAdminConfigSafe,
  type TerminalAdminConfig,
} from './terminalAdmin.ts';
import type { CommandRunner } from './shell.ts';
import { registerAuthAndSyncRoutes, resolveAuthenticatedAccount } from './auth/routes.ts';
import {
  assertValidPreviewAuthBypassConfig,
  isAllowedPreviewBypassOrigin,
  isPreviewAuthBypassAvailable,
  isPreviewBypassAccount,
  isPreviewProviderAccount,
} from './auth/previewBypass.ts';
import {
  isAllowedCsrfOrigin,
  parseCookies,
  resolveAllowedCorsOrigin,
  resolveAuthConfig,
  resolveSanitizedPreviewOrigins,
  SESSION_COOKIE_NAME,
  type AuthEnvInput,
  type FetchLike,
} from './auth/google.ts';
import { sha256Hex } from './crypto.ts';
import {
  applyKnowledgeReadingTick,
  defaultKnowledgeReadingTime,
  isValidKnowledgeDay,
  isValidKnowledgeEntryId,
  isValidKnowledgeIdleTimeoutMs,
  isValidTickDeltaMs,
  KNOWLEDGE_READING_TIME_KEY,
  KnowledgeTimeCapError,
  normalizeStoredKnowledgeReadingTime,
  readKnowledgeReadingTime,
  shanghaiDayOf,
  toKnowledgeReadingTimeResponse,
  type KnowledgeReadingTime,
} from './knowledgeTime.ts';
import {
  applyExamCalendarPatch,
  buildCalendarPlannerReport,
  computeCalendarPlannerFromStore,
  defaultExamCalendarConfig,
  EXAM_CALENDAR_KEY,
  ExamCalendarValidationError,
  isValidCoverageMode,
  normalizeStoredExamCalendarConfig,
  readExamCalendarConfig,
  type CoverageMode,
  type ExamCalendarConfig,
} from './calendarPlanner.ts';
import {
  computeScorePredictionFromStore,
  parseTargetScoreQuery,
} from './scorePrediction.ts';
import {
  assertJobOwner,
  isOwnedSession,
  type Environment,
  type EnvelopeVerifierLike,
  type JobStore,
  type SignedEnvelope,
  type TerminalTicketAdapter,
} from './productionBoundary.ts';
import type { NeonRequestContext, NeonStoreSync } from './neonBoundary.ts';
import { approvalEmailIdempotencyKey, type ApprovalEmailSender } from './approvalEmail.ts';
import {
  InMemoryLockscreenStore,
  LOCKSCREEN_COOKIE_NAME,
  LOCKSCREEN_MAX_PASSPHRASE_BYTES,
  LockscreenBurstLimiter,
  NeonLockscreenStore,
  SqliteLockscreenStore,
  UpstashLockscreenStore,
  buildClearUnlockCookie,
  buildUnlockCookie,
  hashClientIp,
  processKdfSemaphore,
  resolveClientIp,
  resolveLockscreenConfigSafe,
  shouldSetSecureLockscreenCookie,
  signUnlockToken,
  verifyPassphrase,
  verifyUnlockToken,
  type LockscreenAuditEntry,
  type LockscreenAuditLogger,
  type LockscreenConfig,
  type LockscreenPreCheckResult,
  type LockscreenStore,
  type ScryptDeriveFn,
} from './lockscreen.ts';
import {
  LokiHttpBatchShipper,
  MetricsRegistry,
  PROMETHEUS_CONTENT_TYPE,
  canonicalizeRequestPathname,
  classifyRouteGroup,
  createLokiShipperFromConfig,
  evaluateMetricsAccess,
  isSkippedLogPath,
  normalizeHttpMethod,
  redactForLoki,
  resolveLokiShipperConfigSafe,
  resolveMetricsConfigSafe,
  verifyMetricsBearerAuth,
  type MetricsConfig,
  type StorageAdapterLabel,
  type StorageOperationLabel,
} from './observability.ts';

export interface ServerDeps {
  content: ContentBundle;
  sessions: SessionManager;
  /** Durable store; when absent (tests) history endpoints return empty. */
  store?: Store;
  /** Optional Neon lazy hydration + transactional write-through controller. */
  neonStoreSync?: NeonStoreSync;
  /** Overridable so tests need no native PTY. */
  createPty?: (shell: TerminalShell, workspace?: import('./previewMockRunner.ts').PreviewWorkspaceAdapter) => Promise<PtyProcessLike>;
  /** kubectl bound into the terminal; from the client wiring. */
  kubectlBinary?: string;
  /** Optional Google OAuth/sync env override (defaults to `process.env`). */
  authEnv?: AuthEnvInput;
  /** Optional `fetch` override for Google OAuth/JWKS/Drive calls in tests. */
  fetchFn?: FetchLike;
  /** Optional Google Drive upstream fetch timeout override (ms) for tests; defaults to 10s. */
  driveTimeoutMs?: number;
  /** Optional clock override for auth/sync timestamps in tests. */
  authNow?: () => Date;
  /** Optional timeout (ms) for receiving the first WS `{ type: "ticket" }` frame in boundary mode (default 5000ms). */
  terminalTicketHandshakeTimeoutMs?: number;
  /** Optional compiled frontend dist directory (`index.html` + `assets/*`); `null` disables static SPA serving. */
  webDistDir?: string | null;
  /** True only when `CKA_ENVIRONMENT=preview` and `CKA_PREVIEW_MOCK_RUNNER=true`. */
  previewMockRunner?: boolean;
  logger?: boolean;
  /** Production/Preview runner boundary adapters; omitted by local dev and unit fixtures. */
  productionBoundary?: {
    jobs: JobStore;
    runnerVerifier: EnvelopeVerifierLike;
    callbackVerifier: EnvelopeVerifierLike;
    tickets: TerminalTicketAdapter;
    environment?: Environment;
  };
  /** Optional pre-resolved admin lockscreen config (typically supplied by `createMainServer`). */
  lockscreen?: LockscreenConfig;
  /** Optional runtime env override for lockscreen config, proxy IP resolution, and cookie Secure flag. */
  lockscreenEnv?: NodeJS.ProcessEnv;
  /** Optional pluggable lockscreen lockout/KV store. */
  lockscreenStore?: LockscreenStore;
  /** Optional clock override for lockscreen timestamps/burst windows in tests. */
  lockscreenNow?: () => Date;
  /** Optional async scrypt derivation override for DoS/semaphore/spy tests. */
  lockscreenScrypt?: ScryptDeriveFn;
  /** Optional structured redacted audit log callback for tests/observability. */
  lockscreenAuditLog?: LockscreenAuditLogger;
  /** Optional runtime env override for metrics & Loki shipper configuration. */
  metricsEnv?: NodeJS.ProcessEnv;
  /** Optional runtime env override for `GET /api/release-identity` (`SSM-DEPLOY-05`). */
  releaseIdentityEnv?: NodeJS.ProcessEnv;
  /** Live Neon Auth user lookup for the Neon session exchange. */
  neonAuthUserLookup?: (subject: string, email: string) => Promise<{ email?: string | null; role?: string | null; banned?: boolean; emailVerified?: boolean } | null>;
  /** Authoritative Neon Auth role mutation used by Admin Console approval. */
  neonAuthUserRoleUpdater?: (subject: string, role: string) => Promise<void>;
  /** Server-side approval notification sender; never exposed to the browser. */
  approvalEmailSender?: ApprovalEmailSender;
  /** Optional pre-resolved metrics configuration (typically supplied by `createMainServer`). */
  metricsConfig?: MetricsConfig;
  /** Optional shared Prometheus metrics registry override for tests. */
  metricsRegistry?: MetricsRegistry;
  /** Passive zero-DB check returning whether the lazy Neon pool has been initialized. */
  isNeonPoolInitialized?: () => boolean;
  /** Optional pre-configured Loki HTTP batch shipper (`null` disables explicitly). */
  lokiShipper?: LokiHttpBatchShipper | null;
  /** Optional `fetch` override for Loki HTTP batch shipper in tests. */
  lokiFetchFn?: FetchLike;
  /** Optional Loki push timeout override (ms) for tests (clamped <= 2500ms). */
  lokiTimeoutMs?: number;
  /** Optional runtime env override for terminal sandbox & break-glass admin override. */
  terminalEnv?: NodeJS.ProcessEnv;
  /** Optional validated non-tmp runtime directory override for TerminalSandboxManager. */
  sandboxRuntimeDir?: string;
  /** Optional pre-resolved break-glass terminal admin config (typically from `createMainServer`). */
  terminalAdminConfig?: TerminalAdminConfig;
  /** Optional admin override TTL override (ms) for tests (defaults to 5m / 300000ms). */
  terminalAdminOverrideTtlMs?: number;
  /** Optional clock override for terminal admin override timestamps/lockouts in tests. */
  terminalAdminNow?: () => Date;
  /** Optional async scrypt derivation override for terminal admin override tests. */
  terminalAdminScrypt?: ScryptDeriveFn;
  /** Optional terminal sandbox manager override for tests. */
  terminalSandboxManager?: TerminalSandboxManager;
  /** Optional CommandRunner for Docker sandbox & SSH broker commands in tests. */
  terminalSandboxRunner?: CommandRunner;
  /** Optional structured redacted terminal policy audit log callback for tests. */
  terminalPolicyAuditLog?: (entry: Record<string, unknown>) => void;
  /** Optional stdout line writer when `lokiShipper === null` in Production/journald mode (`SRE P1-2`). */
  terminalAuditStdout?: (line: string) => void;
  /** Optional monotonic clock override (ms, defaults to `performance.now()`) for `/ws/terminal` token buckets & resize damping in tests. */
  monotonicNowMs?: () => number;
  /** Optional override for `/ws/terminal` dual token-bucket rate limiter limits in tests. */
  wsRateLimit?: Partial<TerminalWsRateLimitConfig>;
}

export const TERMINAL_MAX_CONNECTIONS_PER_SESSION = 4;
export const TERMINAL_MAX_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_TERMINAL_TICKET_HANDSHAKE_TIMEOUT_MS = 5_000;
export const TERMINAL_RESIZE_MIN_INTERVAL_MS = 100;
export const TERMINAL_RESIZE_COALESCE_MIN_MS = 50;

export {
  TERMINAL_WS_BYTE_BURST,
  TERMINAL_WS_BYTES_PER_SEC,
  TERMINAL_WS_MESSAGE_BURST,
  TERMINAL_WS_MESSAGES_PER_SEC,
  TerminalWsRateLimiter,
  resolveTerminalWsRateLimitConfig,
  type TerminalWsRateLimitConfig,
  type TerminalWsRateLimitDecision,
  type TerminalWsRateLimitKind,
};

function wsRawDataByteLength(data: import('ws').RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) total += chunk.byteLength;
    return total;
  }
  return data.byteLength;
}

function exerciseSummary(exercise: ContentBundle['exercises'][number]) {
  return {
    number: exercise.number,
    id: exercise.id,
    title: exercise.title,
    domain: exercise.domain,
    domainName: exercise.domainName,
    domainWeight: exercise.domainWeight,
    difficulty: exercise.difficulty,
    estimatedMinutes: exercise.estimatedMinutes,
    runnable: exercise.runnable,
    requirements: exercise.requirements,
    countsTowardWeight: exercise.countsTowardWeight,
  };
}

/**
 * Build the learner-facing grading contract from the same check set used by
 * POST /grade.  Content fields are optional legacy authoring data, so the API
 * must not leak an empty `actionableChecks` field when a derived set exists.
 * Labs that cannot run on kind are classified explicitly and never receive
 * checks that would imply they are gradeable in this environment.
 */
function learnerGradingFields(exercise: ContentBundle['exercises'][number]) {
  if (exercise.runnable === 'not-on-kind') {
    return {
      actionableChecks: [],
      commandValidations: [],
      grading: { status: 'unsupported' as const, reason: exercise.runnableReason ?? 'This lab is not supported on kind.' },
    };
  }

  const set = checkSetFor(exercise);
  const checks = set.checks.map((check) => ({
    ...actionableCheckFromCheck(check),
    target: commandOf(check),
    command: commandOf(check),
    expectedExitCode: check.expectedExitCode ?? 0,
  }));
  const byId = new Map(checks.map((check) => [check.id, check]));
  const projection = projectCanonicalLabs([exercise])[0]!;
  const commandValidations = projection.verificationRows.map((row) => {
    const check = row.checkId ? byId.get(row.checkId) : undefined;
    return {
      id: row.id,
      title: row.title,
      target: row.command,
      command: row.command,
      executionMode: check?.executionMode ?? 'argv',
      expectedExitCode: check?.expectedExitCode ?? row.expectedExitCode,
      gradeable: row.actionable,
      ...(check?.expectationKind ? { expectationKind: check.expectationKind } : {}),
      ...(check?.expectedValue !== undefined ? { expectedValue: check.expectedValue } : {}),
      ...(check?.pattern !== undefined ? { pattern: check.pattern } : {}),
      ...(check?.flags !== undefined ? { flags: check.flags } : {}),
      ...(row.condition ? { condition: row.condition } : {}),
    };
  });
  // Some reviewed labs (for example Lab 17) have an intentional authored
  // check without a literal `## Verify` command. Keep the API contract
  // complete by exposing that check as its own validation row.
  if (commandValidations.length === 0) {
    commandValidations.push(...checks.map((check) => ({
      id: check.id,
      title: check.title,
      target: check.target,
      command: check.target,
      executionMode: check.executionMode,
      expectedExitCode: check.expectedExitCode,
      gradeable: true,
      expectationKind: check.expectationKind,
      ...(check.expectedValue !== undefined ? { expectedValue: check.expectedValue } : {}),
      ...(check.pattern !== undefined ? { pattern: check.pattern } : {}),
      ...(check.flags !== undefined ? { flags: check.flags } : {}),
    })));
  }
  // Preserve explicit authoring rows (including canonical admin overrides)
  // that are not represented by a Verify block.
  const explicitRows = normalizeVerificationChecks(
    exercise.number,
    Array.isArray((exercise as unknown as Record<string, unknown>).commandValidations)
      ? (exercise as unknown as Record<string, unknown>).commandValidations as unknown[]
      : [],
  );
  const knownCommands = new Set(commandValidations.map((row) => row.command));
  for (const check of explicitRows) {
    const command = commandOf(check);
    if (knownCommands.has(command)) continue;
    knownCommands.add(command);
    commandValidations.push({
      id: check.id,
      title: check.title,
      target: command,
      command,
      executionMode: check.executionMode ?? (check.script ? 'script' : 'argv'),
      expectedExitCode: check.expectedExitCode ?? 0,
      gradeable: true,
      expectationKind: check.expectationKind ?? check.expect.kind,
      ...(check.expectedValue !== undefined ? { expectedValue: check.expectedValue } : {}),
      ...(check.pattern !== undefined ? { pattern: check.pattern } : {}),
      ...(check.flags !== undefined ? { flags: check.flags } : {}),
    });
  }
  return {
    actionableChecks: checks,
    commandValidations,
    grading: { status: 'available' as const, source: set.source },
  };
}

/** Apply Check.expectedExitCode at the HTTP grading boundary without changing
 * the legacy engine's output-only expectation contract. */
function expectedExitClient(client: ClusterClient, checks: Check[]): ClusterClient {
  const byCommand = new Map(checks.map((check) => [commandOf(check), check]));
  const enforce = (check: Check | undefined, result: import('./grader/types.ts').CommandResult) => {
    const outputCheck = check && check.expect.kind !== 'exit-zero' && check.expect.kind !== 'exit-nonzero';
    if (!outputCheck || check.expectedExitCode === undefined || result.code === check.expectedExitCode) return result;
    return { ...result, stdout: '', stderr: `expected exit ${check.expectedExitCode}, got ${result.code}`, code: 255 };
  };
  return {
    async kubectl(args, opts) {
      const result = await client.kubectl(args, opts);
      return enforce(byCommand.get(`kubectl ${args.join(' ')}`), result);
    },
    async shell(script, opts) {
      const result = await client.shell(script, opts);
      return enforce(checks.find((check) => check.script === script), result);
    },
  };
}

/** Mock exam list entry: header fields only, no questions. */
function examSummary(exam: ContentBundle['mockExams'][number]) {
  return {
    id: exam.id,
    number: exam.number,
    title: exam.title,
    kubernetesVersion: exam.kubernetesVersion,
    durationMinutes: exam.durationMinutes,
    questionCount: exam.questionCount,
    passingScore: exam.passingScore,
  };
}

/**
 * A question as sent to a candidate mid-exam. Solutions are withheld unless
 * explicitly requested (`?solutions=1`), which the review screen uses after
 * submitting.
 */
function questionFor(
  question: ContentBundle['mockExams'][number]['questions'][number],
  withSolution: boolean,
) {
  const base = {
    number: question.number,
    id: question.id,
    title: question.title,
    domain: question.domain,
    points: question.points,
    timeBudgetMinutes: question.timeBudgetMinutes,
    prompt: question.prompt,
    taskSteps: question.taskSteps,
    contextCommands: question.contextCommands,
    // The per-task checklist is finer-grained than the markdown steps, so the
    // client needs the server's ordered row titles to render it.
    taskChecks: examTaskChecks(question.number)?.map((task) => task.title) ?? [],
      taskCheckDetails: examTaskChecks(question.number)?.map((task) => ({ id: task.check.id, title: task.title, command: commandOf(task.check), expected: describeExpectation(task.check.expect) })) ?? [],
  };
  return withSolution ? { ...base, solution: question.solution } : base;
}

function sessionView(session: Session, now: number, capacity = resourceCapacityFor(0)) {
  return {
    id: session.id,
    cluster: session.cluster.name,
    context: session.cluster.context,
    createdAt: session.createdAt,
    exam: session.exam ? examStatus(session.exam, now) : null,
    prep: session.prep ?? null,
    // Set for a practice session started from a specific lab, so the client can
    // resume the lab panel on reload.
    exerciseNumber: session.exerciseNumber ?? null,
    planPath: session.planPath ?? null,
    title: session.title ?? null,
    status: session.status,
    resourceRetention: resourceRetentionFor({
      status: session.status,
      planPath: session.planPath,
      lastActivityAt: session.lastActivityAt ?? session.createdAt,
      nowMs: now,
    }),
    resourceCapacity: capacity,
  };
}

/** Compact wire row for the Practice page's session table (from a durable row). */
function sessionSummaryWire(
  row: import('./store.ts').SessionRow,
  planPath?: number[] | null,
  title?: string | null,
  nowMs = Date.now(),
  capacity = resourceCapacityFor(0),
) {
  return {
    id: row.id,
    clusterName: row.clusterName,
    clusterContext: row.clusterName ? `kind-${row.clusterName}` : null,
    kind: row.kind,
    exerciseNumber: row.exerciseNumber,
    planPath: planPath ?? null,
    title: title ?? null,
    status: row.status,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    updatedAt: row.updatedAt,
    resourceRetention: resourceRetentionFor({
      status: row.status,
      planPath,
      lastActivityAt: row.updatedAt,
      nowMs,
    }),
    resourceCapacity: capacity,
  };
}

const VALID_SESSION_STATUSES = new Set<SessionStatus>([
  'preparing',
  'running',
  'paused',
  'grading',
  'completed',
  'failed',
  'interrupted',
]);

function resolveExerciseLinks(exercise: Exercise): { label: string; href: string }[] {
  const baseDir = posix.dirname(exercise.sourcePath || '');
  const out: { label: string; href: string }[] = [];
  for (const link of exercise.frontMatter?.links ?? []) {
    if (!link.href) continue;
    if (/^https?:\/\//i.test(link.href)) {
      out.push({ label: link.label, href: link.href });
      continue;
    }
    const hashIdx = link.href.indexOf('#');
    const rawPath = hashIdx >= 0 ? link.href.slice(0, hashIdx) : link.href;
    const hash = hashIdx >= 0 ? link.href.slice(hashIdx) : '';
    const joined = posix.normalize(baseDir ? posix.join(baseDir, rawPath) : rawPath).replace(/^\/+/, '');
    if (!joined || joined.startsWith('..')) continue;
    out.push({ label: link.label, href: `/api/docs/${joined}${hash}` });
  }
  return out;
}

async function defaultCreatePty(shell: TerminalShell): Promise<PtyProcessLike> {
  const { createPty } = await import('./pty.ts');
  return createPty(shell);
}

/** Wire shape of one graded question returned by the submit/grade endpoints. */
interface QuestionResultWire {
  questionNumber: number;
  points: number;
  awarded: number;
  score: number;
  passed: boolean;
  report: import('./grader/types.ts').GradeReport;
  suggestion: string;
}

/**
 * Grade every exam question against the live cluster and sum to a total score.
 *
 * Each question's authored check set scores 0-100 (`gradeCheckSet`); that is
 * applied to the question's `points` to get points awarded, and the exam total
 * is the sum across all questions (points sum to 100). A question whose grading
 * throws (cluster gone, kubectl failure) scores zero rather than failing the
 * whole submit. Every graded question also carries a human-readable suggestion.
 */
async function gradeExamAttempt(
  deps: ServerDeps,
  session: Session,
  now: number,
  persist: boolean,
  accountId?: string,
): Promise<{
  attemptId: string | null;
  score: number;
  passingScore: number;
  passed: boolean;
  questionResults: QuestionResultWire[];
}> {
  const exam = session.exam!;
  const mock = deps.content.mockById.get(exam.examId);
  const passingScore = mock?.passingScore ?? 66;

  const questionResults: QuestionResultWire[] = [];
  for (const question of mock?.questions ?? []) {
    const checkSet = authoredExamCheckSet(question.number);
    let report: import('./grader/types.ts').GradeReport;
    if (!checkSet) {
      report = {
        exerciseNumber: question.number,
        source: 'authored',
        score: 0,
        passed: 0,
        total: 0,
        results: [],
      };
    } else {
      try {
        report = await gradeCheckSet(checkSet, session.client);
      } catch {
        // A failing command must not sink the whole attempt.
        report = {
          exerciseNumber: question.number,
          source: checkSet.source,
          score: 0,
          passed: 0,
          total: checkSet.checks.length,
          results: checkSet.checks.map((check) => ({
            id: check.id,
            title: check.title,
            passed: false,
            weight: check.weight ?? 1,
            command: `kubectl ${check.args.join(' ')}`,
            observed: 'grading failed (cluster or kubectl unavailable)',
            expected: check.hint ?? check.title,
          })),
        };
      }
    }

    const awarded = round2((report.score / 100) * question.points);
    questionResults.push({
      questionNumber: question.number,
      points: question.points,
      awarded,
      score: report.score,
      passed: report.score >= 100,
      report,
      suggestion: suggestionFor(question, report),
    });
  }

  const totalScore = round2(questionResults.reduce((sum, q) => sum + q.awarded, 0));
  const passed = totalScore >= passingScore;

  // Persist the attempt + per-question breakdown so history survives restart.
  // Only the first submit writes a row; a repeat submit just re-grades the same
  // cluster and returns the breakdown without duplicating history.
  let attemptId: string | null = null;
  if (deps.store && persist) {
    const startedAt = new Date(exam.startedAt).toISOString();
    const submittedAt = new Date(now).toISOString();
    const ownerId = deps.store.getSession(session.id)?.accountId ?? session.accountId ?? accountId ?? null;
    const id = deps.store.insertAttempt({
      sessionId: session.id,
      kind: 'exam',
      examId: exam.examId,
      exerciseNumber: null,
      title: mock?.title ?? exam.examId,
      domain: null,
      score: Math.round(totalScore),
      passed: passed ? 1 : 0,
      durationMs: Math.max(0, now - exam.startedAt),
      startedAt,
      submittedAt,
      detail: {
        ...(ownerId ? { accountId: ownerId } : {}),
        reason: exam.submittedReason ?? 'manual',
        passingScore,
        perQuestion: questionResults.map((q) => ({
          questionNumber: q.questionNumber,
          awarded: q.awarded,
          points: q.points,
          score: q.score,
          passed: q.passed,
        })),
      },
    });
    deps.store.insertQuestionResults(
      id,
      questionResults.map((q) => ({
        attemptId: id,
        questionNumber: q.questionNumber,
        awarded: q.awarded,
        points: q.points,
        score: q.score,
        passed: q.passed ? 1 : 0,
        report: q.report,
        suggestion: q.suggestion,
      })),
    );
    attemptId = id;
  }

  return { attemptId, score: totalScore, passingScore, passed, questionResults };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Persisted study-path progress: the chosen path + which exercises are done. */
interface StudyProgress {
  pathId: string | null;
  /** Exercise numbers the learner has checked off on the active path. */
  done: number[];
}

/**
 * Persist a lab grade as an `attempts` row (`kind='exercise'`) so practice
 * history survives restart. Fire-and-forget: a store hiccup must not sink the
 * grading response. `detail` collapses the checks into a compact summary.
 */
async function persistExerciseAttempt(
  deps: ServerDeps,
  session: Session,
  exercise: Exercise,
  report: import('./grader/types.ts').GradeReport,
  now: number,
  accountId?: string,
  onStorageError?: () => void,
): Promise<void> {
  if (!deps.store) return;
  try {
    // Pull the learner's note + elapsed timer for this lab so the history row
    // carries the study context, not just the grade.
    const ownerId = deps.store.getSession(session.id)?.accountId ?? session.accountId ?? accountId ?? null;
    const progressKey = `lab:${session.id}:${exercise.number}`;
    const progress = deps.store.getLearnerState<{ note?: string; elapsedMs?: number }>(
      ownerId ? `account:${ownerId}:${progressKey}` : progressKey,
    ) ?? (ownerId
      ? deps.store.getLearnerState<{ note?: string; elapsedMs?: number }>(progressKey)
      : undefined);
    const noteState = deps.store.getLearnerState<{ note?: string }>(
      ownerId ? `account:${ownerId}:lab-note:${exercise.number}` : `lab-note:${exercise.number}`,
    ) ?? (ownerId
      ? deps.store.getLearnerState<{ note?: string }>(`lab-note:${exercise.number}`)
      : undefined);
    deps.store.insertAttempt({
      sessionId: session.id,
      kind: 'exercise',
      exerciseNumber: exercise.number,
      title: exercise.title ?? `Exercise ${exercise.number}`,
      domain: exercise.domain ?? null,
      score: report.score,
      // report.passed is the COUNT of passing checks; a lab is passed only when
      // every check does, matching the in-lab badge and gradeSummary().
      passed: report.total > 0 && report.passed === report.total ? 1 : 0,
      durationMs: Math.max(0, now - new Date(session.createdAt).getTime()),
      startedAt: session.createdAt,
      submittedAt: new Date(now).toISOString(),
      detail: {
        ...(ownerId ? { accountId: ownerId } : {}),
        total: report.total,
        passedChecks: report.results.filter((r) => r.passed).length,
        note: typeof noteState?.note === 'string'
          ? noteState.note
          : (typeof progress?.note === 'string' ? progress.note : ''),
        elapsedMs: typeof progress?.elapsedMs === 'number' ? progress.elapsedMs : 0,
        results: report.results.map((r) => ({
          title: r.title,
          passed: r.passed,
          command: r.command,
          observed: r.observed,
          expected: r.expected,
        })),
      },
    });
  } catch {
    // Fire-and-forget: a store hiccup must not sink the grading response.
    onStorageError?.();
  }
}

/**
 * A human-readable "how to answer this" line for a graded question: prefer the
 * first failed check's hint, else name the failed checks and what they expect.
 */
function suggestionFor(
  question: ContentBundle['mockExams'][number]['questions'][number],
  report: import('./grader/types.ts').GradeReport,
): string {
  if (report.score >= 100) return 'All checks passed.';
  const failed = report.results.filter((r) => !r.passed);
  const withHint = failed.find((r) => r.hint);
  if (withHint?.hint) return withHint.hint;
  if (failed.length > 0) {
    const names = failed.map((r) => r.title).join('; ');
    return `Not yet correct. Failed: ${names}. Review the question's task steps and re-run the checks.`;
  }
  return `Scored ${report.score}/100. Review the question's task steps and the expected state.`;
}

function isHealthPath(rawUrl: string): boolean {
  const path = rawUrl.split('?', 1)[0];
  return path === '/health' || path === '/ready' || path === '/api/health' || path === '/api/ready';
}

function isNonDbReadPath(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  if (upper === 'GET' && pathname === '/api/release-identity') return true;
  if (upper !== 'GET' && upper !== 'HEAD') return false;
  return (
    pathname === '/api/exercises' ||
    pathname === '/api/mock-exams' ||
    pathname.startsWith('/api/mock-exams/') ||
    pathname === '/api/changelog' ||
    pathname.startsWith('/api/docs/') ||
    pathname === '/api/study/paths'
  );
}

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function mimeTypeForPath(filePath: string): string {
  return STATIC_MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function resolveWebDistDir(explicit: string | null | undefined): string | null {
  if (explicit === null) return null;
  const candidates =
    explicit !== undefined
      ? [resolve(explicit)]
      : [resolve(REPO_ROOT, 'apps', 'web', 'dist'), '/app/apps/web/dist'];
  for (const candidate of candidates) {
    const indexPath = resolve(candidate, 'index.html');
    if (!existsSync(indexPath)) continue;
    try {
      const realDir = realpathSync(candidate);
      const realIndex = realpathSync(indexPath);
      if (realIndex.startsWith(`${realDir}${sep}`) && statSync(realIndex).isFile()) {
        return realDir;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function injectPreviewOriginsMeta(html: string, origins: string[]): string {
  if (origins.length === 0) return html;
  const content = origins.join(',');
  if (/["'<>&\s]/.test(content)) return html;
  const metaTag = `<meta name="cka-preview-origins" content="${content}" />`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `    ${metaTag}\n  </head>`);
  }
  return `${metaTag}\n${html}`;
}

function hasPathTraversalAttempt(rawPathname: string): boolean {
  if (
    rawPathname.includes('\0') ||
    /%00/i.test(rawPathname) ||
    rawPathname.includes('\\') ||
    /%5c/i.test(rawPathname) ||
    /%25(?:2e|2f|5c|00)/i.test(rawPathname) ||
    /(?:^|\/|%2f)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|%2f|$)/i.test(rawPathname)
  ) {
    return true;
  }
  return false;
}

const MAX_LOGGED_HTTP_PATH_LENGTH = 256;
const DEFAULT_RELEASE_IDENTITY_FILE = '/opt/cka-simulator/current/.release-identity.json';
const MAX_RELEASE_IDENTITY_BYTES = 1024;
const RELEASE_ARTIFACT_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const RELEASE_COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

interface ReleaseIdentityPayload {
  artifactDigest: string;
  commitSha: string;
}

function isMetricsTarget(canonicalPath: string, routeUrl: string | undefined): boolean {
  return canonicalPath === '/api/metrics' || routeUrl === '/api/metrics';
}

function isReleaseIdentityGetRequest(method: string, canonicalPath: string): boolean {
  return method.toUpperCase() === 'GET' && canonicalPath === '/api/release-identity';
}

function resolveReleaseIdentityToken(env: NodeJS.ProcessEnv): string | null {
  const raw = env.CKA_RELEASE_IDENTITY_TOKEN;
  if (typeof raw !== 'string' || raw.length === 0 || /[\x00-\x20\x7f]/.test(raw)) {
    return null;
  }
  return raw;
}

function readReleaseIdentityFile(filePath: string): ReleaseIdentityPayload | null {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return null;
  }
  let fd: number | null = null;
  try {
    const lstat = lstatSync(filePath);
    if (
      lstat.isSymbolicLink() ||
      !lstat.isFile() ||
      lstat.size <= 0 ||
      lstat.size > MAX_RELEASE_IDENTITY_BYTES
    ) {
      return null;
    }
    const openFlags =
      fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    fd = openSync(filePath, openFlags);
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.size <= 0 || fstat.size > MAX_RELEASE_IDENTITY_BYTES) {
      return null;
    }
    const buf = Buffer.alloc(MAX_RELEASE_IDENTITY_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const n = readSync(fd, buf, totalRead, buf.length - totalRead, null);
      if (n === 0) break;
      totalRead += n;
    }
    if (totalRead === 0 || totalRead > MAX_RELEASE_IDENTITY_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(buf.subarray(0, totalRead).toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Object.getPrototypeOf(parsed) !== Object.prototype
    ) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const artifactDigest = record.artifactDigest;
    const commitSha = record.commitSha;
    if (
      typeof artifactDigest !== 'string' ||
      !RELEASE_ARTIFACT_DIGEST_RE.test(artifactDigest) ||
      typeof commitSha !== 'string' ||
      !RELEASE_COMMIT_SHA_RE.test(commitSha)
    ) {
      return null;
    }
    return { artifactDigest, commitSha };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on release identity fd.
      }
    }
  }
}

function isApiTarget(canonicalPath: string, routeUrl: string | undefined): boolean {
  return (
    canonicalPath === '/api' ||
    canonicalPath.startsWith('/api/') ||
    routeUrl === '/api' ||
    (typeof routeUrl === 'string' && routeUrl.startsWith('/api/'))
  );
}

function requiresSessionCookieBeforeDb(pathname: string): boolean {
  return (
    pathname === '/api/production/jobs' ||
    pathname === '/api/production/terminal-ticket/redeem' ||
    /^\/api\/(?:production\/)?sessions\/[^/]+\/terminal-ticket$/.test(pathname) ||
    pathname.startsWith('/api/sync/drive/') ||
    pathname === '/api/study/plan' ||
    pathname === '/api/study/profile' ||
    pathname === '/api/study/progress' ||
    pathname === '/api/study/calendar-planner' ||
    pathname === '/api/study/score-prediction' ||
    pathname === '/api/history' ||
    pathname.startsWith('/api/history/') ||
    pathname === '/api/admin/reset'
    || pathname === '/api/admin/labs'
    || pathname.startsWith('/api/admin/labs/')
    || pathname === '/api/admin/canonical-labs'
  );
}

type LabAuthoringPayload = {
  title?: unknown;
  taskSteps?: unknown;
  steps?: unknown;
  commandValidations?: unknown;
  references?: unknown;
  domainId?: unknown;
  notes?: unknown;
  published?: unknown;
};

const SAFE_METADATA_REDACTED = '[REDACTED]';
const SAFE_METADATA_SENSITIVE_KEY = /(?:pass(?:word|phrase)?|credential|secret|token|authorization|auth(?:orization)?[-_ ]?header|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|cookie|session)/i;
const SAFE_METADATA_EXECUTABLE_KEY = /^(?:script|scripts|executable|exec|shell|run|commandline|command[-_ ]?script)$/i;

/**
 * Keep metadata JSON-safe and declarative. Unknown fields are retained for
 * forward compatibility, but credentials are replaced and executable/script
 * payloads are omitted at every nesting level.
 */
export function safeMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => safeMetadata(entry));
  if (!value || typeof value !== 'object') return value;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SAFE_METADATA_EXECUTABLE_KEY.test(key)) continue;
    if (SAFE_METADATA_SENSITIVE_KEY.test(key)) {
      output[key] = SAFE_METADATA_REDACTED;
      continue;
    }
    output[key] = safeMetadata(entry);
  }
  return output;
}

const LAB_COMMAND_FORBIDDEN = /[\r\n;`]|&&|\|\||\$\(|[<>]/;
function parseLabPayload(raw: unknown, partial: boolean): import('./store.ts').UpdateLabInput | { title: string; taskSteps: string[]; commandValidations: import('./store.ts').LabRow['commandValidations']; references: import('./store.ts').LabRow['references']; domainId: string; notes: string; published: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('body must be an object');
  const body = raw as LabAuthoringPayload;
  const out: Record<string, unknown> = {};
  if (!partial || body.title !== undefined) {
    if (typeof body.title !== 'string' || !body.title.trim()) throw new Error('title must be non-empty text');
    out.title = body.title.trim();
  }
  const stepsRaw = body.taskSteps ?? body.steps;
  if (!partial || stepsRaw !== undefined) {
    if (!Array.isArray(stepsRaw) || stepsRaw.length === 0 || stepsRaw.some((x) => typeof x !== 'string' || !x.trim())) throw new Error('taskSteps must contain non-empty text entries');
    out.taskSteps = stepsRaw.map((x) => (x as string).trim());
  }
  if (!partial || body.commandValidations !== undefined) {
    if (!Array.isArray(body.commandValidations)) throw new Error('commandValidations must be an array');
    out.commandValidations = body.commandValidations.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid command validation');
      const value = safeMetadata(item) as Record<string, unknown>;
      if (typeof value.command !== 'string' || LAB_COMMAND_FORBIDDEN.test(value.command)) throw new Error('invalid command validation command');
      const normalized = normalizeVerificationCommand(value);
      if (!normalized) throw new Error('invalid command validation command');
      return normalized;
    });
  }
  if (!partial || body.references !== undefined) {
    if (!Array.isArray(body.references)) throw new Error('references must be an array');
    out.references = body.references.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid reference');
      const value = item as Record<string, unknown>;
      if (typeof value.label !== 'string' || !value.label.trim() || typeof value.url !== 'string' || !value.url.trim()) throw new Error('reference requires label and URL');
      // References are author-controlled labels/values, not navigational URLs;
      // preserve arbitrary values without imposing a protocol allowlist.
      return { label: value.label.trim(), url: value.url };
    });
  }
  if (!partial || body.domainId !== undefined) {
    if (typeof body.domainId !== 'string' || !DOMAIN_IDS.includes(body.domainId as typeof DOMAIN_IDS[number])) throw new Error('invalid domainId');
    out.domainId = body.domainId;
  }
  if (!partial || body.notes !== undefined) {
    if (typeof body.notes !== 'string') throw new Error('notes must be text');
    out.notes = body.notes;
  }
  if (body.published !== undefined) {
    if (typeof body.published !== 'boolean') throw new Error('published must be boolean');
    out.published = body.published;
  } else if (!partial) out.published = false;
  return out as never;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const effectiveAuthEnv = deps.authEnv ?? process.env;
  assertValidPreviewAuthBypassConfig(effectiveAuthEnv, {
    boundaryEnvironment: deps.productionBoundary?.environment,
  });

  const app = Fastify({ logger: deps.logger ?? false });

  // Public binds require a browser session on every application API. Local
  // loopback development retains the historical unauthenticated behavior.
  const publicBind = effectiveAuthEnv.CKA_PUBLIC_MODE === 'true';
  const lockscreenRuntimeEnv: NodeJS.ProcessEnv =
    deps.lockscreenEnv ?? (deps.authEnv as NodeJS.ProcessEnv | undefined) ?? process.env;
  const lockscreenConfig: LockscreenConfig =
    deps.lockscreen ??
    resolveLockscreenConfigSafe(lockscreenRuntimeEnv, deps.productionBoundary?.environment);
  const lockscreenStore: LockscreenStore =
    deps.lockscreenStore ??
    (deps.store && !deps.neonStoreSync
      ? new SqliteLockscreenStore(deps.store.db)
      : new InMemoryLockscreenStore());
  const lockscreenBurstLimiter = new LockscreenBurstLimiter();
  const lockscreenNowMs = (): number =>
    (deps.lockscreenNow ?? deps.authNow ?? (() => new Date()))().getTime();
  const terminalRuntimeEnv: NodeJS.ProcessEnv =
    deps.terminalEnv ??
    deps.lockscreenEnv ??
    (deps.authEnv as NodeJS.ProcessEnv | undefined) ??
    process.env;
  const monotonicNowMs = deps.monotonicNowMs ?? (() => performance.now());
  const wsRateLimitConfig = resolveTerminalWsRateLimitConfig(terminalRuntimeEnv, deps.wsRateLimit);
  const terminalCapabilityCache = new Map<string, { expiresAt: number; allowed: boolean; admin: boolean }>();
  const TERMINAL_CAPABILITY_CACHE_TTL_MS = 30_000;
  const invalidateTerminalCapabilityCache = (): void => terminalCapabilityCache.clear();
  const terminalAdminConfig: TerminalAdminConfig =
    deps.terminalAdminConfig ?? resolveTerminalAdminConfigSafe(terminalRuntimeEnv);
  const terminalAdminNowMs = (): number =>
    (deps.terminalAdminNow ?? deps.lockscreenNow ?? deps.authNow ?? (() => new Date()))().getTime();
  const terminalAdminController = new TerminalAdminController({
    config: terminalAdminConfig,
    overrideTtlMs: deps.terminalAdminOverrideTtlMs,
    nowMs: terminalAdminNowMs,
    deriveFn: deps.terminalAdminScrypt ?? deps.lockscreenScrypt,
  });
  const ownsSandboxManager = !deps.terminalSandboxManager;
  const terminalSandboxManager =
    deps.terminalSandboxManager ??
    new TerminalSandboxManager({
      runner: deps.terminalSandboxRunner,
      env: terminalRuntimeEnv,
      publicMode: publicBind,
      productionBoundary: Boolean(deps.productionBoundary),
      previewMockRunner: Boolean(deps.previewMockRunner),
      tempBaseDir: deps.sandboxRuntimeDir,
    });
  const releaseIdentityEnv: NodeJS.ProcessEnv =
    deps.releaseIdentityEnv ??
    deps.metricsEnv ??
    deps.lockscreenEnv ??
    (deps.authEnv as NodeJS.ProcessEnv | undefined) ??
    process.env;
  const extraRedactionSecrets: string[] = [];
  for (const secretKey of [
    'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH',
    'CKA_LOCKSCREEN_PASSPHRASE_HASH',
    'CKA_LOCKSCREEN_SIGNING_SECRET',
    'CKA_METRICS_BEARER_TOKEN',
    'CKA_RELEASE_IDENTITY_TOKEN',
    'CKA_RUNNER_SIGNING_SECRET',
    'CKA_CALLBACK_SIGNING_SECRET',
    'CKA_TOKEN_ENCRYPTION_KEY',
    'GOOGLE_CLIENT_SECRET',
    'GRAFANA_API_KEY',
  ] as const) {
    const val = releaseIdentityEnv[secretKey] ?? terminalRuntimeEnv[secretKey] ?? process.env[secretKey];
    if (typeof val === 'string' && val.length >= 8) {
      extraRedactionSecrets.push(val);
    }
  }
  const metricsRuntimeEnv: NodeJS.ProcessEnv =
    deps.metricsEnv ?? deps.lockscreenEnv ?? (deps.authEnv as NodeJS.ProcessEnv | undefined) ?? process.env;
  const metricsModeFlags = {
    publicMode: publicBind,
    productionBoundary: Boolean(deps.productionBoundary),
    previewMockRunner: Boolean(deps.previewMockRunner),
    neonStoreSync: Boolean(deps.neonStoreSync),
    boundaryEnvironment: deps.productionBoundary?.environment,
  };
  const metricsConfig: MetricsConfig =
    deps.metricsConfig ?? resolveMetricsConfigSafe(metricsRuntimeEnv, metricsModeFlags);
  const ownsMetricsRegistry = !deps.metricsRegistry;
  const metrics: MetricsRegistry =
    deps.metricsRegistry ??
    new MetricsRegistry({
      environment: metricsConfig.environment,
      getActiveLabSessions: () =>
        deps.sessions
          .list()
          .filter((s) => s.status === 'running' || s.status === 'preparing').length,
      isNeonPoolInitialized: deps.isNeonPoolInitialized ?? (() => false),
    });
  const ownsLokiShipper = deps.lokiShipper === undefined;
  const lokiShipper: LokiHttpBatchShipper | null =
    deps.lokiShipper !== undefined
      ? deps.lokiShipper
      : createLokiShipperFromConfig(
        resolveLokiShipperConfigSafe(metricsRuntimeEnv, metricsConfig.environment),
        {
          fetchFn: deps.lokiFetchFn,
          timeoutMs: deps.lokiTimeoutMs,
        },
      );

  const emitLokiAudit = (record: Record<string, unknown>): void => {
    lokiShipper?.enqueue({ env: metricsConfig.environment, ...record });
  };
  const recordStorageError = (
    adapter: StorageAdapterLabel,
    operation: StorageOperationLabel,
  ): void => {
    metrics.recordStorageError(adapter, operation);
    emitLokiAudit({
      event: 'storage_error',
      level: 'error',
      adapter,
      operation,
    });
  };
  const lockscreenStorageAdapter = (): StorageAdapterLabel => {
    if (lockscreenStore instanceof UpstashLockscreenStore) return 'upstash';
    if (lockscreenStore instanceof NeonLockscreenStore) return 'neon';
    if (lockscreenStore instanceof SqliteLockscreenStore) return 'sqlite';
    return deps.neonStoreSync ? 'neon' : 'sqlite';
  };
  const provisionWithMetrics = async <T>(fn: () => Promise<T>): Promise<T> => {
    const startNs = process.hrtime.bigint();
    try {
      const result = await fn();
      const durationSeconds = Math.max(0, Number(process.hrtime.bigint() - startNs) / 1e9);
      metrics.recordLabProvision('success', durationSeconds);
      return result;
    } catch (err) {
      const durationSeconds = Math.max(0, Number(process.hrtime.bigint() - startNs) / 1e9);
      metrics.recordLabProvision('error', durationSeconds);
      throw err;
    }
  };
  const currentResourceCapacity = () => {
    const manager = deps.sessions as SessionManager & { resourceCapacity?: () => ReturnType<typeof resourceCapacityFor> };
    return typeof manager.resourceCapacity === 'function' ? manager.resourceCapacity() : resourceCapacityFor(0);
  };

  const emitLockscreenAudit = (
    request: import('fastify').FastifyRequest,
    level: 'info' | 'warn' | 'error',
    entry: LockscreenAuditEntry,
  ): void => {
    deps.lockscreenAuditLog?.(entry);
    emitLokiAudit({ level, ...entry });
    request.log[level](entry, entry.event);
  };
  const isAllowedAccountEmail = (email: string): boolean => {
    const config = resolveAuthConfig(deps.authEnv ?? process.env);
    if (publicBind || config.allowedEmails.size > 0) {
      return config.allowedEmails.has(email.trim().toLowerCase());
    }
    return true;
  };
  const isPreviewBypassActiveForRequest = (
    request: { headers: import('node:http').IncomingHttpHeaders },
  ): boolean =>
    isPreviewAuthBypassAvailable(request, deps.authEnv ?? process.env, deps.productionBoundary);
  const isAllowedAuthenticatedAccount = (
    request: { headers: import('node:http').IncomingHttpHeaders },
    account: import('./store.ts').AuthAccountRow,
  ): boolean => {
    if (isPreviewProviderAccount(account)) {
      return isPreviewBypassActiveForRequest(request) && isPreviewBypassAccount(account);
    }
    // Neon Auth has already verified the identity during session exchange. Lab
    // eligibility is deliberately enforced by enforceLabAccess at lab routes
    // so pending/banned users retain the correct 403 response instead of being
    // collapsed into a public-mode 401 before the route can explain the state.
    if (account.provider === 'neon_auth') return true;
    return isAllowedAccountEmail(account.email);
  };
  const resolveSessionAuth = (
    request: { headers: import('node:http').IncomingHttpHeaders },
    nowMs = (deps.authNow ?? (() => new Date()))().getTime(),
  ) => {
    if (!deps.store) return null;
    return resolveAuthenticatedAccount(request, deps.store, nowMs, {
      allowPreviewBypass: isPreviewBypassActiveForRequest(request),
    });
  };
  const isAllowedRequestCsrf = (
    request: { headers: import('node:http').IncomingHttpHeaders },
    allowedOrigins: ReadonlySet<string>,
  ): boolean => {
    if (isAllowedCsrfOrigin(request.headers, allowedOrigins)) {
      return true;
    }
    const env = deps.authEnv ?? process.env;
    return (
      isPreviewAuthBypassAvailable(request, env, deps.productionBoundary) &&
      isAllowedPreviewBypassOrigin(request.headers, allowedOrigins, env)
    );
  };

  const requestStartNs = new WeakMap<object, bigint>();
  const requestCanonicalPaths = new WeakMap<object, string | null>();
  const getRequestCanonicalPath = (request: import('fastify').FastifyRequest): string | null => {
    if (requestCanonicalPaths.has(request)) {
      return requestCanonicalPaths.get(request) ?? null;
    }
    const rawUrl = request.raw.url ?? request.url;
    const rawCanonical = canonicalizeRequestPathname(rawUrl);
    const fastifyCanonical =
      request.raw.url && request.raw.url !== request.url
        ? canonicalizeRequestPathname(request.url)
        : rawCanonical;
    const canonical =
      rawCanonical !== null && fastifyCanonical !== null && rawCanonical === fastifyCanonical
        ? rawCanonical
        : null;
    requestCanonicalPaths.set(request, canonical);
    return canonical;
  };

  app.addHook('onRequest', (request, _reply, done) => {
    requestStartNs.set(request, process.hrtime.bigint());
    done();
  });

  const requestContexts = new WeakMap<object, NeonRequestContext>();
  if (deps.neonStoreSync) {
    const storeSync = deps.neonStoreSync;
    app.addHook('onRequest', (request, _reply, done) => {
      const canonicalPath = getRequestCanonicalPath(request);
      const routeUrl = request.routeOptions?.url;
      if (
        canonicalPath === null ||
        isHealthPath(canonicalPath) ||
        isMetricsTarget(canonicalPath, routeUrl) ||
        isReleaseIdentityGetRequest(request.method, canonicalPath)
      ) {
        done();
        return;
      }
      const ctx = storeSync.createRequestContext();
      requestContexts.set(request, ctx);
      storeSync.runWithContext(ctx, done);
    });
    app.addHook('preHandler', (request, _reply, done) => {
      const ctx = requestContexts.get(request);
      if (!ctx) {
        done();
        return;
      }
      storeSync.runWithContext(ctx, done);
    });
  }

  app.addHook('onRequest', async (request, reply) => {
    const authEnv = deps.authEnv ?? process.env;
    const { allowedOrigins } = resolveAuthConfig(authEnv);
    const corsOrigin = resolveAllowedCorsOrigin(request.headers, allowedOrigins);
    if (request.headers.origin !== undefined) {
      reply.header('vary', 'Origin');
    }
    if (corsOrigin) {
      reply.header('access-control-allow-origin', corsOrigin);
      reply.header('access-control-allow-credentials', 'true');
      reply.header('vary', 'Origin');
    }

    if (request.method === 'OPTIONS') {
      reply.header('vary', 'Origin');
      if (!corsOrigin) {
        return reply.code(403).send({
          error: 'CORS_FORBIDDEN',
          message: 'Origin is not allowed.',
        });
      }
      reply.header('access-control-allow-methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');
      reply.header('access-control-allow-headers', 'Content-Type, Authorization, X-Requested-With');
      reply.header('access-control-max-age', '600');
      return reply.code(204).send();
    }

    const canonicalPath = getRequestCanonicalPath(request);
    const routeUrl = request.routeOptions?.url;
    if (canonicalPath === null) {
      reply.header('cache-control', 'no-store');
      return reply.code(400).send({ error: 'bad_request' });
    }

    // `/api/metrics` MUST be evaluated BEFORE the Lock Screen 423 browser-cookie
    // gate and BEFORE `neonStoreSync.ensureHydrated()` (0 SQL queries, 0 pool init).
    // Access control runs BEFORE the 405 method check so disabled/unauthenticated
    // callers receive 404/401 instead of leaking endpoint existence via 405.
    if (isMetricsTarget(canonicalPath, routeUrl)) {
      reply.header('cache-control', 'no-store');
      const decision = evaluateMetricsAccess({
        config: metricsConfig,
        authorizationHeader: request.headers.authorization,
        remoteAddress: request.raw.socket?.remoteAddress,
      });
      if (!decision.allowed) {
        if (decision.wwwAuthenticate) {
          reply.header('www-authenticate', decision.wwwAuthenticate);
        }
        return reply.code(decision.statusCode).send({ error: decision.error });
      }
      const upperMethod = request.method.toUpperCase();
      if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        reply.header('allow', 'GET, HEAD');
        return reply.code(405).send({ error: 'METHOD_NOT_ALLOWED' });
      }
      return;
    }

    // `GET /api/release-identity` (`SSM-DEPLOY-05`) MUST be evaluated BEFORE the
    // Lock Screen 423 browser-cookie gate and BEFORE `neonStoreSync.ensureHydrated()`
    // (0 SQL queries, 0 Neon pool init). Strictly scoped to exact canonical `GET`.
    if (isReleaseIdentityGetRequest(request.method, canonicalPath)) {
      reply.header('cache-control', 'no-store');
      const configuredToken = resolveReleaseIdentityToken(releaseIdentityEnv);
      if (!configuredToken) {
        return reply.code(404).send({ error: 'Not Found' });
      }
      if (!verifyMetricsBearerAuth(request.headers.authorization, configuredToken)) {
        reply.header('www-authenticate', 'Bearer');
        return reply.code(401).send({ error: 'UNAUTHORIZED' });
      }
      return;
    }

    // Health probes, non-API static/SPA paths, runner HMAC endpoints, and
    // lockscreen endpoints never trigger the 423 lockscreen gate or Neon
    // storeSync hydration so idle instances allow Neon Free to auto-suspend.
    if (isHealthPath(canonicalPath)) return;
    if (!isApiTarget(canonicalPath, routeUrl)) return;
    if (deps.productionBoundary && canonicalPath.startsWith('/api/runner/')) return;
    if (
      canonicalPath === '/api/lockscreen/status' ||
      canonicalPath === '/api/lockscreen/unlock' ||
      canonicalPath === '/api/lockscreen/lock'
    ) {
      reply.header('cache-control', 'no-store');
      if (
        (canonicalPath === '/api/lockscreen/unlock' || canonicalPath === '/api/lockscreen/lock') &&
        request.method === 'POST' &&
        !isAllowedRequestCsrf(request, allowedOrigins)
      ) {
        return reply.code(403).send({
          error: 'CSRF_FORBIDDEN',
          message: 'Missing or disallowed Origin/Referer header.',
        });
      }
      return;
    }

    // Server-enforced Admin Passphrase Lock Screen gate: strictly BEFORE
    // /api/prerequisites, /api/auth/*, /api/sync/*, CSRF,
    // neonStoreSync.ensureHydrated(), and all other /api/* routes.
    if (lockscreenConfig.enabled) {
      if (!lockscreenConfig.configured) {
        reply.header('cache-control', 'no-store');
        return reply.code(503).send({ error: 'LOCKSCREEN_MISCONFIGURED' });
      }
      const unlockCookie = parseCookies(request.headers.cookie)[LOCKSCREEN_COOKIE_NAME];
      const verified = unlockCookie
        ? verifyUnlockToken(unlockCookie, lockscreenConfig, lockscreenNowMs())
        : null;
      if (!verified) {
        reply.header('cache-control', 'no-store');
        return reply.code(423).send({ error: 'LOCKSCREEN_REQUIRED' });
      }
    }

    if (
      deps.previewMockRunner &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      canonicalPath === '/api/prerequisites'
    ) {
      return;
    }
    if (canonicalPath.startsWith('/api/auth/') && canonicalPath !== '/api/auth/neon/session') return;

    // Zero-DB pre-checks before touching Neon: enforce CSRF Origin on all
    // mutating `/api/*` requests and reject unauthenticated requests (missing
    // cka_session cookie) with 0 SQL queries.
    const upperMethod = request.method.toUpperCase();
    if (
      (deps.neonStoreSync || publicBind) &&
      upperMethod !== 'GET' &&
      upperMethod !== 'HEAD' &&
      upperMethod !== 'OPTIONS'
    ) {
      if (!isAllowedRequestCsrf(request, allowedOrigins)) {
        return reply.code(403).send({
          error: 'CSRF_FORBIDDEN',
          message: 'Missing or disallowed Origin/Referer header.',
        });
      }
    }

    const publicCurriculumRead = !lockscreenConfig.enabled && isNonDbReadPath(request.method, canonicalPath);
    if (canonicalPath !== '/api/auth/neon/session' && ((publicBind && !publicCurriculumRead) || (deps.neonStoreSync && deps.store && requiresSessionCookieBeforeDb(canonicalPath)))) {
      const rawToken = parseCookies(request.headers.cookie)[SESSION_COOKIE_NAME];
      if (!rawToken) {
        return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
      }
    }

    // Non-DB read routes never need Neon hydration when no public-mode session
    // validation against the DB is required.
    if (isNonDbReadPath(request.method, canonicalPath) && (!publicBind || publicCurriculumRead)) return;

    if (deps.neonStoreSync) {
      const ctx = requestContexts.get(request);
      try {
        await deps.neonStoreSync.ensureHydrated(ctx);
      } catch (err) {
        recordStorageError('neon', 'hydrate');
        throw err;
      }
    }

    // Neon Auth moderation is mutable independently of the browser session.
    // Refresh the locally hydrated account on every authenticated request so a
    // role removal or ban takes effect for already-issued sessions, including
    // session lifecycle and terminal-ticket routes. A missing/unreadable live
    // identity fails closed by revoking the local session.
    const liveModerationToken = parseCookies(request.headers.cookie)[SESSION_COOKIE_NAME];
    if (
      liveModerationToken &&
      deps.store &&
      deps.neonAuthUserLookup &&
      canonicalPath !== '/api/auth/neon/session'
    ) {
      const liveSessionHash = sha256Hex(liveModerationToken);
      const liveSession = deps.store.getAuthSession(liveSessionHash);
      const liveAccount = liveSession ? deps.store.getAuthAccount(liveSession.accountId) : null;
      if (liveSession && liveAccount?.provider === 'neon_auth') {
        try {
          const liveUser = await deps.neonAuthUserLookup(liveAccount.providerSub, liveAccount.email);
          if (!liveUser) {
            deps.store.deleteAuthSession(liveSessionHash);
            invalidateTerminalCapabilityCache();
            return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
          }
          const liveRole = liveUser.role ?? null;
          const liveBanned = liveUser.banned === true;
          if (liveRole !== liveAccount.role || liveBanned !== liveAccount.banned) {
            deps.store.updateAuthAccountModeration(
              liveAccount.id,
              liveRole,
              liveBanned,
              new Date((deps.authNow ?? (() => new Date()))().getTime()).toISOString(),
            );
            invalidateTerminalCapabilityCache();
          }
        } catch {
          deps.store.deleteAuthSession(liveSessionHash);
          invalidateTerminalCapabilityCache();
          return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
        }
      }
    }

    if (!publicBind) return;
    const auth = resolveSessionAuth(request);
    if (!auth || !isAllowedAuthenticatedAccount(request, auth.account)) {
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
    }
  });

  if (deps.neonStoreSync) {
    const storeSync = deps.neonStoreSync;
    app.addHook('onSend', async (request, _reply, payload) => {
      const ctx = requestContexts.get(request);
      if (ctx && storeSync.isDirty(ctx)) {
        try {
          await storeSync.flush(ctx);
        } catch (err) {
          recordStorageError('neon', 'flush');
          throw err;
        }
      }
      return payload;
    });
    const cleanupRequestContext = (request: import('fastify').FastifyRequest) => {
      const ctx = requestContexts.get(request);
      if (ctx) {
        requestContexts.delete(request);
        storeSync.disposeContext(ctx);
      }
    };
    app.addHook('onResponse', async (request) => {
      cleanupRequestContext(request);
    });
    app.addHook('onRequestAbort', async (request) => {
      cleanupRequestContext(request);
    });
  }

  app.addHook('onResponse', async (request, reply) => {
    const canonicalPath = getRequestCanonicalPath(request);
    const routeUrl = request.routeOptions?.url;
    const startedNs = requestStartNs.get(request);
    const durationSeconds =
      startedNs !== undefined
        ? Math.max(0, Number(process.hrtime.bigint() - startedNs) / 1e9)
        : 0;
    const method = normalizeHttpMethod(request.method);
    const routeGroup =
      canonicalPath === null
        ? 'other'
        : classifyRouteGroup(canonicalPath, reply.statusCode, routeUrl);
    metrics.recordHttpRequest(method, routeGroup, reply.statusCode, durationSeconds);

    if (
      lokiShipper &&
      canonicalPath !== null &&
      reply.statusCode !== 423 &&
      !isMetricsTarget(canonicalPath, routeUrl) &&
      !isSkippedLogPath(canonicalPath)
    ) {
      const level =
        reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'warn' : 'info';
      const loggedPath =
        canonicalPath.length > MAX_LOGGED_HTTP_PATH_LENGTH
          ? canonicalPath.slice(0, MAX_LOGGED_HTTP_PATH_LENGTH)
          : canonicalPath;
      lokiShipper.enqueue(
        {
          event: 'http_request',
          level,
          env: metricsConfig.environment,
          method,
          route_group: routeGroup,
          path: loggedPath,
          status: reply.statusCode,
          duration_ms: Math.round(durationSeconds * 1000 * 100) / 100,
        },
        canonicalPath,
      );
      lokiShipper.triggerAsyncFlush();
    }
  });

  if (deps.neonStoreSync || deps.productionBoundary) {
    app.setErrorHandler((error, _request, reply) => {
      const statusCode =
        typeof (error as { statusCode?: unknown }).statusCode === 'number' &&
          (error as { statusCode: number }).statusCode >= 400 &&
          (error as { statusCode: number }).statusCode < 500
          ? (error as { statusCode: number }).statusCode
          : 500;
      if (statusCode >= 500) {
        return reply.code(500).send({ error: 'internal_server_error' });
      }
      return reply.code(statusCode).send({ error: 'bad_request' });
    });
  }

  // The production/preview runner boundary is deliberately opt-in: local dev and
  // existing mock fixtures retain their local session behavior.
  const boundary = deps.productionBoundary;
  if (boundary) {
    const account = (request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
      if (!deps.store) { reply.code(503).send({ error: 'STORE_UNAVAILABLE' }); return null; }
      const auth = resolveSessionAuth(request);
      if (!auth || !isAllowedAuthenticatedAccount(request, auth.account)) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
      return auth.account.id;
    };
    const boundaryError = (
      error: unknown,
      reply: import('fastify').FastifyReply,
      operation: StorageOperationLabel = 'other',
    ) => {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'job_not_found' || message === 'ownership_mismatch') return reply.code(404).send({ error: message });
      if (message === 'idempotency_conflict' || message === 'environment_mismatch' || message === 'invalid_terminal_ticket') {
        return reply.code(409).send({ error: message });
      }
      if (
        message === 'replayed_or_expired' ||
        message === 'invalid_signature' ||
        message === 'invalid_audience' ||
        message === 'invalid_key_id' ||
        message === 'invalid_envelope'
      ) {
        return reply.code(401).send({ error: message });
      }
      if (message.startsWith('invalid_transition:')) return reply.code(409).send({ error: 'invalid_state' });
      if (message === 'invalid_submission') return reply.code(400).send({ error: message });
      recordStorageError(deps.neonStoreSync ? 'neon' : 'sqlite', operation);
      return reply.code(500).send({ error: 'boundary_internal_error' });
    };

    app.post<{ Body: { sessionId?: string; idempotencyKey?: string; environment?: Environment } }>('/api/production/jobs', async (request, reply) => {
      if (!enforceLocalCsrf(request, reply)) return reply;
      const accountId = account(request, reply); if (!accountId) return reply;
      const { sessionId, idempotencyKey, environment = boundary.environment ?? 'production' } = request.body ?? {};
      if (!sessionId || !idempotencyKey || (environment !== 'production' && environment !== 'preview')) return reply.code(400).send({ error: 'invalid_submission' });
      if (boundary.environment && environment !== boundary.environment) return reply.code(409).send({ error: 'environment_mismatch' });
      const session = deps.store?.getSession(sessionId);
      if (!isOwnedSession(session, accountId)) return reply.code(404).send({ error: 'session_not_found' });
      const fingerprint = JSON.stringify({ sessionId, environment });
      try {
        const result = await boundary.jobs.create(accountId, sessionId, environment, idempotencyKey, Date.now(), fingerprint);
        return reply.code(result.created ? 202 : 200).send({ job: result.job, created: result.created });
      } catch (error) {
        return boundaryError(error, reply, 'boundary_job');
      }
    });

    app.post<{ Params: { id: string }; Body: SignedEnvelope<{ jobId: string; accountId: string; sessionId: string; environment: Environment }> }>('/api/runner/jobs/:id', async (request, reply) => {
      let stage: StorageOperationLabel = 'boundary_nonce';
      try {
        const payload = await boundary.runnerVerifier.verify(request.body);
        stage = 'boundary_job';
        if (payload.jobId !== request.params.id) return reply.code(400).send({ error: 'job_id_mismatch' });
        const job = await boundary.jobs.get(payload.jobId, payload.accountId);
        if (!job) return reply.code(404).send({ error: 'job_not_found' });
        assertJobOwner(job, payload.accountId, payload.sessionId);
        if (payload.environment !== job.environment) return reply.code(409).send({ error: 'environment_mismatch' });
        return { job };
      } catch (error) { return boundaryError(error, reply, stage); }
    });

    app.post<{ Body: SignedEnvelope<{ jobId: string; accountId: string; sessionId: string; environment: Environment; state: Exclude<import('./productionBoundary.ts').JobState, 'queued'> }> }>('/api/runner/callback', async (request, reply) => {
      let stage: StorageOperationLabel = 'boundary_nonce';
      try {
        const payload = await boundary.callbackVerifier.verify(request.body);
        stage = 'boundary_job';
        const job = await boundary.jobs.get(payload.jobId, payload.accountId);
        if (!job) return reply.code(404).send({ error: 'job_not_found' });
        assertJobOwner(job, payload.accountId, payload.sessionId);
        if (payload.environment !== job.environment) return reply.code(409).send({ error: 'environment_mismatch' });
        return { job: await boundary.jobs.transition(payload.jobId, payload.accountId, payload.state) };
      } catch (error) { return boundaryError(error, reply, stage); }
    });

    const issueTerminalTicket = async (request: import('fastify').FastifyRequest<{ Params: { id: string }; Body: { sessionId?: string } }>, reply: import('fastify').FastifyReply) => {
      if (!enforceLocalCsrf(request, reply)) return reply;
      const accountId = account(request, reply); if (!accountId) return reply;
      if (!enforceLabAccess(request, reply)) return reply;
      const sessionId = request.params.id;
      const durable = deps.store?.getSession(sessionId);
      if (!isOwnedSession(durable, accountId) || durable?.status !== 'running') {
        return reply.code(404).send({ error: 'session_not_found' });
      }
      const session = deps.sessions.get(sessionId);
      if (session && typeof session.status === 'string' && session.status !== 'running') {
        return reply.code(404).send({ error: 'session_not_found' });
      }
      try {
        return reply.code(201).send({ ticket: await boundary.tickets.issue(accountId, sessionId) });
      } catch (error) {
        return boundaryError(error, reply, 'boundary_ticket');
      }
    };
    app.post<{ Params: { id: string }; Body: { sessionId?: string } }>('/api/sessions/:id/terminal-ticket', issueTerminalTicket);
    app.post<{ Params: { id: string }; Body: { sessionId?: string } }>('/api/production/sessions/:id/terminal-ticket', issueTerminalTicket);
    app.post<{ Body: { ticket?: string; sessionId?: string } }>('/api/production/terminal-ticket/redeem', async (request, reply) => {
      if (!enforceLocalCsrf(request, reply)) return reply;
      const accountId = account(request, reply); if (!accountId) return reply;
      if (!request.body?.ticket || !request.body.sessionId) return reply.code(400).send({ error: 'invalid_terminal_ticket' });
      try { return { attachment: await boundary.tickets.redeem(request.body.ticket, accountId, request.body.sessionId) }; }
      catch (error) { return boundaryError(error, reply, 'boundary_ticket'); }
    });
  }

  // Planner and prediction data is account-owned. Keep the existing durable
  // store API while namespacing learner-state keys by the authenticated account.
  function requireStudyAccount(request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) {
    if (!deps.store) {
      reply.code(503).send({ error: 'STORE_UNAVAILABLE', message: 'Durable store is required.' });
      return null;
    }
    const auth = resolveSessionAuth(request);
    if (!auth || !isAllowedAuthenticatedAccount(request, auth.account)) {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
      return null;
    }
    return auth.account;
  }

  function accountStateKey(accountId: string, key: string): string {
    return `account:${accountId}:${key}`;
  }

  function resolveOptionalStudyAccount(request: import('fastify').FastifyRequest) {
    if (!deps.store) return null;
    const auth = resolveSessionAuth(request);
    if (!auth || !isAllowedAuthenticatedAccount(request, auth.account)) return null;
    return auth.account;
  }

  function isLabApprovedAccount(account: import('./store.ts').AuthAccountRow): boolean {
    // The synthetic preview-bypass identity is intentionally pre-approved; it
    // is not a real learner account and is only issued by the guarded bypass
    // route. Other preview-provider rows must still pass the normal approval
    // policy instead of inheriting the authentication exemption.
    if (isPreviewBypassAccount(account)) return true;
    if (account.provider !== 'neon_auth' && account.provider !== 'preview') return true;
    const config = resolveAuthConfig(deps.authEnv ?? process.env);
    return !account.banned && (config.allowedEmails.has(account.email.trim().toLowerCase()) || account.role === 'admin' || account.role === 'lab_approved');
  }

  function enforceLabAccess(request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply): boolean {
    const auth = resolveSessionAuth(request);
    const account = auth?.account ?? null;
    if (!account) {
      if (publicBind) {
        reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
        return false;
      }
      return true;
    }
    if (account.banned) {
      metrics.recordLabAccessDenied('banned');
      emitLokiAudit({ event: 'lab_access_denied', level: 'warn', reason: 'banned' });
      reply.code(403).send({ error: 'ACCOUNT_BANNED', message: 'This account is banned.' });
      return false;
    }
    if (!isLabApprovedAccount(account)) {
      metrics.recordLabAccessDenied('pending_approval');
      emitLokiAudit({ event: 'lab_access_denied', level: 'warn', reason: 'pending_approval' });
      reply.code(403).send({ error: 'LAB_ACCESS_PENDING_APPROVAL', message: 'Lab access is pending approval.' });
      return false;
    }
    return true;
  }

  function scopedOrLocalStore(request: import('fastify').FastifyRequest): Store | undefined {
    if (!deps.store) return undefined;
    const account = resolveOptionalStudyAccount(request);
    return account ? accountStore(account.id) : deps.store;
  }

  function resolveSessionOwnerId(id: string, activeSession?: Session | null): string | null {
    const durable = deps.store?.getSession(id);
    if (durable && durable.accountId !== undefined && durable.accountId !== null) {
      return durable.accountId;
    }
    const mem = activeSession ?? deps.sessions.get(id);
    if (mem && typeof mem.accountId === 'string' && mem.accountId.length > 0) {
      return mem.accountId;
    }
    return null;
  }

  function assertCallerOwnsSession(
    request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
    id: string,
    activeSession?: Session | null,
  ): boolean {
    const durableOwnerId = resolveSessionOwnerId(id, activeSession);
    const callerAccount = resolveOptionalStudyAccount(request);
    if (publicBind || Boolean(deps.productionBoundary)) {
      if (!callerAccount || durableOwnerId !== callerAccount.id) {
        reply.code(404).send({ error: 'session not found' });
        return false;
      }
      return true;
    }
    if (durableOwnerId !== null && (!callerAccount || callerAccount.id !== durableOwnerId)) {
      reply.code(404).send({ error: 'session not found' });
      return false;
    }
    return true;
  }

  const SESSION_OWNERSHIP_ROUTE_PATTERNS = new Set([
    '/api/sessions/:id',
    '/api/session/:id',
    '/api/sessions/:id/pause',
    '/api/session/:id/pause',
    '/api/session/pause/:id',
    '/api/sessions/:id/resume',
    '/api/session/:id/resume',
    '/api/session/resume/:id',
    '/api/sessions/:id/recover',
    '/api/sessions/:id/prep',
    '/api/sessions/:id/submit',
    '/api/sessions/:id/reveal',
    '/api/sessions/:id/setup',
    '/api/sessions/:id/grade',
    '/api/sessions/:id/verify-task',
    '/api/sessions/:id/labs/:number/progress',
    '/api/sessions/:id/lab-notes',
  ]);

  app.addHook('preHandler', async (request, reply) => {
    const routeUrl = request.routeOptions?.url;
    if (!routeUrl || !SESSION_OWNERSHIP_ROUTE_PATTERNS.has(routeUrl)) return;
    const id = (request.params as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string' || id.length === 0) return;
    if (!assertCallerOwnsSession(request, reply, id)) {
      return reply;
    }
  });

  async function verifyLocalWsSessionOwnership(
    request: import('node:http').IncomingMessage,
    session: Session,
    rawToken: string | undefined,
  ): Promise<boolean> {
    const check = async (): Promise<boolean> => {
      if (deps.neonStoreSync) {
        try {
          await deps.neonStoreSync.ensureHydrated();
        } catch (err) {
          recordStorageError('neon', 'hydrate');
          throw err;
        }
      }
      const owner = resolveSessionOwnerId(session.id, session);
      if (owner === null) return true;
      if (!deps.store || !rawToken) return false;
      const nowMs = (deps.authNow ?? (() => new Date()))().getTime();
      const resolvedAuth = resolveSessionAuth(request, nowMs);
      const allowed = Boolean(
        resolvedAuth &&
        isAllowedAuthenticatedAccount(request, resolvedAuth.account) &&
        resolvedAuth.account.id === owner,
      );
      if (deps.neonStoreSync?.isDirty()) {
        try {
          await deps.neonStoreSync.flush();
        } catch (err) {
          recordStorageError('neon', 'flush');
          throw err;
        }
      }
      return allowed;
    };
    try {
      return deps.neonStoreSync ? await deps.neonStoreSync.runWithRequest(check) : await check();
    } catch {
      return false;
    }
  }

  function accountStore(accountId: string): Store {
    const base = deps.store!;
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'getLearnerState') return (key: string) => target.getLearnerState(accountStateKey(accountId, key));
        if (prop === 'setLearnerState') return (key: string, value: unknown, at?: string) => target.setLearnerState(accountStateKey(accountId, key), value, at);
        if (prop === 'updateLearnerState') return (key: string, updater: (current: unknown) => unknown, at?: string) =>
          target.updateLearnerState(accountStateKey(accountId, key), updater, at);
        if (prop === 'getAttemptRows') return () => target.getAttemptRows().filter((row) =>
          row.detail !== null && typeof row.detail === 'object' &&
          (row.detail as { accountId?: unknown }).accountId === accountId);
        if (prop === 'getUsageRows') return () => {
          const owned = new Set(target.getAttemptRows().filter((row) =>
            row.detail !== null && typeof row.detail === 'object' &&
            (row.detail as { accountId?: unknown }).accountId === accountId && row.sessionId).map((row) => row.sessionId));
          return target.getUsageRows().filter((row) => row.accountId === accountId || owned.has(row.id));
        };
        if (prop === 'getAllQuestionResults') return () => {
          const ids = new Set(target.getAttemptRows().filter((row) =>
            row.detail !== null && typeof row.detail === 'object' &&
            (row.detail as { accountId?: unknown }).accountId === accountId).map((row) => row.id));
          return target.getAllQuestionResults().filter((row) => ids.has(row.attemptId));
        };
        if (prop === 'listAttempts') return (kind?: 'exam' | 'exercise') => (kind ? target.listAttempts(kind) : target.listAttempts()).filter((row) =>
          row.detail !== null && typeof row.detail === 'object' && (row.detail as { accountId?: unknown }).accountId === accountId);
        if (prop === 'getAttempt') return (id: string) => {
          const row = target.getAttempt(id);
          return row && row.detail !== null && typeof row.detail === 'object' && (row.detail as { accountId?: unknown }).accountId === accountId ? row : null;
        };
        if (prop === 'getQuestionResults') return (id: string) => {
          const row = target.getAttempt(id);
          return row && row.detail !== null && typeof row.detail === 'object' && (row.detail as { accountId?: unknown }).accountId === accountId
            ? target.getQuestionResults(id) : [];
        };
        if (prop === 'listSessions') return (filter?: import('./store.ts').SessionFilter) => target.listSessions(filter).filter((row) => row.accountId === accountId);
        if (prop === 'getSession') return (id: string) => {
          const row = target.getSession(id); return row?.accountId === accountId ? row : null;
        };
        if (prop === 'resetState') return (scope: import('./store.ts').ResetScope | import('./store.ts').ResetScope[]) =>
          target.resetStateForAccount(accountId, scope);
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  // ---- Admin Passphrase Lock Screen ---------------------------------------
  app.get('/api/lockscreen/status', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!lockscreenConfig.enabled) {
      return { enabled: false, unlocked: true };
    }
    if (!lockscreenConfig.configured) {
      return reply.code(503).send({ error: 'LOCKSCREEN_MISCONFIGURED' });
    }
    const unlockCookie = parseCookies(request.headers.cookie)[LOCKSCREEN_COOKIE_NAME];
    const claims = unlockCookie
      ? verifyUnlockToken(unlockCookie, lockscreenConfig, lockscreenNowMs())
      : null;
    if (claims) {
      return {
        enabled: true,
        unlocked: true,
        expiresAt: new Date(claims.exp * 1000).toISOString(),
      };
    }
    return { enabled: true, unlocked: false };
  });

  app.post('/api/lockscreen/lock', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!enforceLocalCsrf(request, reply)) return reply;
    const secure = shouldSetSecureLockscreenCookie(
      request.protocol,
      request.headers,
      lockscreenRuntimeEnv,
    );
    reply.header('set-cookie', buildClearUnlockCookie(secure));
    const ipHash = hashClientIp(resolveClientIp(request, lockscreenRuntimeEnv));
    emitLockscreenAudit(request, 'info', {
      event: 'lockscreen_locked',
      env: lockscreenConfig.environment,
      ipHashPrefix: ipHash.slice(0, 12),
      outcome: 'locked',
    });
    return { unlocked: false };
  });

  app.post<{ Body: { passphrase?: unknown } }>('/api/lockscreen/unlock', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    // 1. CSRF check first (0 KDF, 0 DB/KV)
    if (!enforceLocalCsrf(request, reply)) return reply;

    const nowMs = lockscreenNowMs();
    const secure = shouldSetSecureLockscreenCookie(
      request.protocol,
      request.headers,
      lockscreenRuntimeEnv,
    );
    const ipHash = hashClientIp(resolveClientIp(request, lockscreenRuntimeEnv));
    const ipHashPrefix = ipHash.slice(0, 12);

    // 2. Misconfigured / disabled check & strict JSON body check (0 KDF, 0 DB/KV)
    if (!lockscreenConfig.enabled) {
      return {
        unlocked: true,
        expiresAt: new Date(nowMs + lockscreenConfig.ttlSeconds * 1000).toISOString(),
      };
    }
    if (!lockscreenConfig.configured) {
      metrics.recordLockscreenUnlock('error_503');
      return reply.code(503).send({ error: 'LOCKSCREEN_MISCONFIGURED' });
    }

    const body = request.body as unknown;
    const passphrase =
      body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        typeof (body as { passphrase?: unknown }).passphrase === 'string'
        ? (body as { passphrase: string }).passphrase
        : null;
    const passphraseBytes = passphrase !== null ? Buffer.byteLength(passphrase, 'utf8') : 0;
    if (
      passphrase === null ||
      passphraseBytes < 1 ||
      passphraseBytes > LOCKSCREEN_MAX_PASSPHRASE_BYTES
    ) {
      reply.header('set-cookie', buildClearUnlockCookie(secure));
      metrics.recordLockscreenUnlock('invalid_401');
      emitLockscreenAudit(request, 'warn', {
        event: 'lockscreen_unlock_failed',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'invalid_passphrase',
      });
      return reply.code(401).send({ error: 'INVALID_PASSPHRASE' });
    }

    // 3. In-memory per-IP burst limiter (5 req / 10s, bounded LRU <= 4096; 0 KDF, 0 DB/KV)
    const burst = lockscreenBurstLimiter.consume(ipHash, nowMs);
    if (!burst.allowed) {
      reply.header('retry-after', String(burst.retryAfterSeconds));
      metrics.recordLockscreenUnlock('rate_limited_429');
      emitLockscreenAudit(request, 'warn', {
        event: 'lockscreen_rate_limited',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'burst_limited',
        retryAfterSeconds: burst.retryAfterSeconds,
      });
      return reply.code(429).send({
        error: 'LOCKSCREEN_RATE_LIMITED',
        retryAfterSeconds: burst.retryAfterSeconds,
      });
    }

    // 4. Persistent LockscreenStore pre-KDF check (emergency_freeze, ttl_seconds, lockout)
    let preCheck: LockscreenPreCheckResult;
    try {
      preCheck = await lockscreenStore.checkBeforeUnlock(ipHash, nowMs);
    } catch {
      metrics.recordLockscreenUnlock('error_503');
      recordStorageError(lockscreenStorageAdapter(), 'lockscreen');
      emitLockscreenAudit(request, 'error', {
        event: 'lockscreen_store_error',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'store_precheck_failed',
      });
      return reply.code(503).send({ error: 'LOCKSCREEN_UNAVAILABLE' });
    }

    if (preCheck.emergencyFreeze) {
      metrics.recordLockscreenUnlock('error_503');
      emitLockscreenAudit(request, 'warn', {
        event: 'lockscreen_store_error',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'emergency_freeze',
      });
      return reply.code(503).send({ error: 'LOCKSCREEN_UNAVAILABLE' });
    }

    if (preCheck.lockedUntilMs !== null && preCheck.lockedUntilMs > nowMs) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((preCheck.lockedUntilMs - nowMs) / 1000),
      );
      reply.header('retry-after', String(retryAfterSeconds));
      metrics.recordLockscreenUnlock('rate_limited_429');
      emitLockscreenAudit(request, 'warn', {
        event: 'lockscreen_rate_limited',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'locked_out',
        retryAfterSeconds,
      });
      return reply.code(429).send({
        error: 'LOCKSCREEN_RATE_LIMITED',
        retryAfterSeconds,
      });
    }

    const effectiveTtlSeconds =
      preCheck.ttlSecondsOverride !== null
        ? Math.min(lockscreenConfig.ttlSeconds, preCheck.ttlSecondsOverride)
        : lockscreenConfig.ttlSeconds;

    // 5. Async scrypt guarded by process-wide KDF concurrency semaphore (max = 2)
    const releaseKdf = processKdfSemaphore.tryAcquire();
    if (!releaseKdf) {
      reply.header('retry-after', '1');
      metrics.recordLockscreenUnlock('rate_limited_429');
      emitLockscreenAudit(request, 'warn', {
        event: 'lockscreen_rate_limited',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'kdf_concurrency_limited',
        retryAfterSeconds: 1,
      });
      return reply.code(429).send({
        error: 'LOCKSCREEN_RATE_LIMITED',
        retryAfterSeconds: 1,
      });
    }

    let matched = false;
    try {
      matched = await verifyPassphrase(
        passphrase,
        lockscreenConfig.passphraseHash,
        deps.lockscreenScrypt,
      );
    } catch {
      metrics.recordLockscreenUnlock('error_503');
      emitLockscreenAudit(request, 'error', {
        event: 'lockscreen_store_error',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'kdf_error',
      });
      return reply.code(503).send({ error: 'LOCKSCREEN_UNAVAILABLE' });
    } finally {
      releaseKdf();
    }

    // 6 & 7. Persist failure or clear failures, set/clear cookie, fail closed on store error
    if (!matched) {
      try {
        await lockscreenStore.recordFailure(ipHash, nowMs);
      } catch {
        metrics.recordLockscreenUnlock('error_503');
        recordStorageError(lockscreenStorageAdapter(), 'lockscreen');
        emitLockscreenAudit(request, 'error', {
          event: 'lockscreen_store_error',
          env: lockscreenConfig.environment,
          ipHashPrefix,
          outcome: 'store_write_failed',
        });
        return reply.code(503).send({ error: 'LOCKSCREEN_UNAVAILABLE' });
      }
      reply.header('set-cookie', buildClearUnlockCookie(secure));
      metrics.recordLockscreenUnlock('invalid_401');
      emitLockscreenAudit(request, 'warn', {
        event: 'lockscreen_unlock_failed',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'invalid_passphrase',
      });
      return reply.code(401).send({ error: 'INVALID_PASSPHRASE' });
    }

    try {
      await lockscreenStore.clearFailures(ipHash, nowMs);
    } catch {
      metrics.recordLockscreenUnlock('error_503');
      recordStorageError(lockscreenStorageAdapter(), 'lockscreen');
      emitLockscreenAudit(request, 'error', {
        event: 'lockscreen_store_error',
        env: lockscreenConfig.environment,
        ipHashPrefix,
        outcome: 'store_clear_failed',
      });
      return reply.code(503).send({ error: 'LOCKSCREEN_UNAVAILABLE' });
    }

    const { token, claims } = signUnlockToken(lockscreenConfig, nowMs, effectiveTtlSeconds);
    reply.header('set-cookie', buildUnlockCookie(token, effectiveTtlSeconds, secure));
    metrics.recordLockscreenUnlock('success');
    emitLockscreenAudit(request, 'info', {
      event: 'lockscreen_unlock_succeeded',
      env: lockscreenConfig.environment,
      ipHashPrefix,
      outcome: 'unlocked',
    });
    return {
      unlocked: true,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  });

  // ---- Google Login & Drive Progress Sync ---------------------------------
  registerAuthAndSyncRoutes(app, {
    store: deps.store,
    ensureStoreHydrated: deps.neonStoreSync
      ? async () => {
        try {
          await deps.neonStoreSync!.ensureHydrated();
        } catch (err) {
          recordStorageError('neon', 'hydrate');
          throw err;
        }
      }
      : undefined,
    consumeOAuthStateAtomic: deps.neonStoreSync
      ? (state, nowIso) => deps.neonStoreSync!.consumeOAuthStateAtomic(state, nowIso)
      : undefined,
    authEnv: deps.authEnv,
    fetchFn: deps.fetchFn,
    driveTimeoutMs: deps.driveTimeoutMs,
    now: deps.authNow ?? (() => deps.sessions.now()),
    disableLocalAdoption: Boolean(deps.productionBoundary || deps.previewMockRunner || deps.neonStoreSync),
    productionBoundary: deps.productionBoundary,
    observability: {
      recordAuthLogin: (result) => metrics.recordAuthLogin(result),
      recordDriveSync: (strategy, result) => metrics.recordDriveSync(strategy, result),
      recordDriveCleanupFailure: (kind) => metrics.recordDriveCleanupFailure(kind),
      recordStorageError: (adapter, operation) => metrics.recordStorageError(adapter, operation),
      emitAuditLog: (record) => emitLokiAudit(record),
    },
    neonAuthUserLookup: deps.neonAuthUserLookup,
    workspaceSandbox: terminalSandboxManager,
  });

  // ---- History (store-backed; survives restart) ---------------------------

  /** List attempt summaries, newest first. Optional `?kind=exam|exercise`. */
  app.get<{ Querystring: { kind?: 'exam' | 'exercise' } }>('/api/history', async (request, reply) => {
    if (!deps.store) return [];
    const account = requireStudyAccount(request, reply);
    if (!account) return reply;
    const kind = request.query?.kind === 'exam' || request.query?.kind === 'exercise'
      ? request.query.kind
      : undefined;
    return accountStore(account.id).listAttempts(kind).map((a) => ({
      id: a.id,
      kind: a.kind,
      title: a.title,
      domain: a.domain,
      score: a.score,
      passed: a.passed === 1,
      durationMs: a.durationMs,
      submittedAt: a.submittedAt,
      exerciseNumber: a.exerciseNumber,
    }));
  });

  /** Full attempt detail: parsed `detail` + per-question results for exams. */
  app.get<{ Params: { id: string } }>('/api/history/:id', async (request, reply) => {
    if (!deps.store) return reply.code(404).send({ error: 'store not configured' });
    const account = requireStudyAccount(request, reply);
    if (!account) return reply;
    const scoped = accountStore(account.id);
    const attempt = scoped.getAttempt(request.params.id);
    if (!attempt) return reply.code(404).send({ error: 'attempt not found' });
    const questionResults = attempt.kind === 'exam'
      ? scoped.getQuestionResults(attempt.id)
      : [];
    return {
      id: attempt.id,
      kind: attempt.kind,
      examId: attempt.examId,
      exerciseNumber: attempt.exerciseNumber,
      title: attempt.title,
      domain: attempt.domain,
      score: attempt.score,
      passed: attempt.passed === 1,
      durationMs: attempt.durationMs,
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt,
      detail: attempt.detail,
      questionResults,
    };
  });

  // Legacy alias: the client used to POST attempts; now they are written by
  // the submit path. Kept for any client still calling it.
  app.post<{ Body: Record<string, never> }>('/api/attempts', async (_request, reply) => {
    return reply.code(410).send({ error: 'attempts are recorded automatically on submit' });
  });

  /**
   * Per-lab progress: elapsed time remains session-scoped while the learner's
   * note follows the authenticated account across sessions. Legacy session
   * notes are read as a fallback and promoted on the next write.
   */
  app.get<{ Params: { id: string; number: string } }>('/api/sessions/:id/labs/:number/progress', async (request) => {
    const store = scopedOrLocalStore(request);
    if (!store) return { note: '', elapsedMs: 0 };
    const number = Number(request.params.number);
    const timerKey = `lab:${request.params.id}:${number}`;
    const noteKey = `lab-note:${number}`;
    const legacy = store.getLearnerState<{ note?: string }>(timerKey);
    const noteState = store.getLearnerState<{ note?: string; updatedAt?: string }>(noteKey);
    const state = store.getLearnerState<{ elapsedMs?: number }>(timerKey);
    return {
      note: typeof noteState?.note === 'string' ? noteState.note : (typeof legacy?.note === 'string' ? legacy.note : ''),
      elapsedMs: typeof state?.elapsedMs === 'number' && state.elapsedMs > 0 ? state.elapsedMs : 0,
      noteUpdatedAt: typeof noteState?.updatedAt === 'string' ? noteState.updatedAt : null,
    };
  });

  app.put<{ Params: { id: string; number: string }; Body: { note?: string; elapsedMs?: number } }>(
    '/api/sessions/:id/labs/:number/progress',
    async (request) => {
      const number = Number(request.params.number);
      const timerKey = `lab:${request.params.id}:${number}`;
      const noteKey = `lab-note:${number}`;
      const store = scopedOrLocalStore(request);
      if (!store) return { note: request.body?.note ?? '', elapsedMs: request.body?.elapsedMs ?? 0 };
      // Merge with what is stored so a note-only save does not clobber the timer
      // and a timer heartbeat does not clobber the note.
      const existingTimer = store.getLearnerState<{ note?: string; elapsedMs?: number }>(timerKey);
      const existingNote = store.getLearnerState<{ note?: string; updatedAt?: string }>(noteKey);
      const note = typeof request.body?.note === 'string'
        ? request.body.note
        : (existingNote?.note ?? existingTimer?.note ?? '');
      const elapsedMs =
        typeof request.body?.elapsedMs === 'number' && request.body.elapsedMs >= 0
          ? Math.round(request.body.elapsedMs)
          : (existingTimer?.elapsedMs ?? 0);
      if (typeof request.body?.note === 'string' || existingNote?.note === undefined) {
        store.setLearnerState(noteKey, { note, updatedAt: new Date().toISOString() });
      }
      store.setLearnerState(timerKey, { elapsedMs });
      return { note, elapsedMs, noteUpdatedAt: new Date().toISOString() };
    },
  );

  app.get<{ Params: { id: string } }>('/api/sessions/:id/lab-notes', async (request, reply) => {
    const store = deps.store;
    if (!store) return { notes: [] };
    const account = resolveOptionalStudyAccount(request);
    const prefix = account ? `account:${account.id}:lab-note:` : 'lab-note:';
    const rows = store.labKeyRows(prefix);
    const notes = rows.flatMap((row) => {
      const match = row.key.slice(prefix.length).match(/^([0-9]+)$/);
      if (!match) return [];
      try {
        const value = JSON.parse(row.value) as { note?: unknown; updatedAt?: unknown };
        if (typeof value.note !== 'string' || value.note.length === 0) return [];
        return [{
          exerciseNumber: Number(match[1]),
          note: value.note,
          updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : row.updatedAt,
        }];
      } catch {
        return [];
      }
    });
    return reply.send({ notes: notes.sort((a, b) => a.exerciseNumber - b.exerciseNumber) });
  });

  // ---- Attendance (store-backed; per Asia/Shanghai day) -------------------
  app.get('/api/attendance', async () => {
    if (!deps.store) return { days: [] };
    return { days: deps.store.listActivityDays() };
  });

  // ---- Usage & Settings (SPEC 3) + Insight (SPEC 5) ------------------------

  /** exercise number -> canonical domain id + title, for usage/insight aggregation. */
  const domainOfExercise = new Map<number, import('@cka/content').DomainId>();
  const titleByExercise = new Map<number, string>();
  for (const exercise of deps.content.exercises) {
    domainOfExercise.set(exercise.number, exercise.domain);
    titleByExercise.set(exercise.number, exercise.title);
  }

  /** Usage & Settings aggregate: current/previous sessions, totals, activity. */
  app.get('/api/usage', async (request) => {
    const store = scopedOrLocalStore(request);
    if (!store) {
      return {
        sessions: [],
        totals: {
          sessions: 0,
          activeMinutes: 0,
          attempts: 0,
          examHours: 0,
          practiceHours: 0,
          knowledgeMinutes: 0,
          knowledgeHours: 0,
        },
        activities: [],
      };
    }
    const knowledgeTime = readKnowledgeReadingTime(store);
    return summariseUsage(
      store.getUsageRows(),
      store.getAttemptRows(),
      domainOfExercise,
      knowledgeTime.totalMs,
    );
  });

  /** Insight dashboard: trend, lab ordering, domain breakdown, weak domains. */
  app.get('/api/insight', async (request) => {
    const store = scopedOrLocalStore(request);
    if (!store) {
      return { trend: [], labOrder: [], domainBreakdown: [], weakDomains: [], studyFocus: [], checklist: [] };
    }
    const profile = store.getLearnerState<import('./summary.ts').LearnerProfile>('study:profile') ?? {};
    const progress = store.getLearnerState<StudyProgress>('study:progress') ?? { pathId: null, done: [] };
    const nextLabByDomain: Partial<Record<import('@cka/content').DomainId, number>> = {};
    const paths = deps.content.strategyPlan.paths;
    const chosen = (progress.pathId ? paths.find((p) => p.id === progress.pathId) : undefined)
      ?? pickBestPath(paths, profile).path
      ?? paths[0];
    if (chosen) {
      const laidOut = layoutStudyPath(deps.content.strategyPlan, chosen, deps.content.exercises, profile);
      const doneSet = new Set(progress.done);
      for (const seg of laidOut.segments) {
        if (nextLabByDomain[seg.domain] !== undefined) continue;
        const candidate = seg.exercises.find((n) => !doneSet.has(n)) ?? seg.exercises[0];
        if (candidate !== undefined) nextLabByDomain[seg.domain] = candidate;
      }
    }
    return summariseInsight(store.getAttemptRows(), store.getUsageRows(), profile, {
      nextLabByDomain,
      titleByExercise,
    });
  });

  app.get('/api/study/mapping', async () => {
    const attempts = deps.store ? deps.store.getAttemptRows() : [];
    return summariseMapping(deps.content.exercises, deps.content.mockExams, attempts);
  });

  app.get('/api/changelog', async (_request, reply) => {
    const changelogPath = resolve(REPO_ROOT, 'CHANGELOG.md');
    if (!existsSync(changelogPath)) {
      return reply.code(404).send({ error: 'CHANGELOG.md not found' });
    }
    const content = readFileSync(changelogPath, 'utf8');
    return { content };
  });

  /**
   * Scoped reset. Deletes ONLY the requested scopes; returns a summary plus
   * best-effort cluster-teardown warnings (never throws on a live cluster).
   */
  const normalizeEnvironment = (value: string): 'production' | 'preview' | 'local' => {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'production' || normalized === 'prod') return 'production';
    if (normalized === 'preview' || normalized === 'staging') return 'preview';
    return 'local';
  };
  // The Neon boundary object exists for both preview and production; derive
  // the override environment from its authoritative environment field rather
  // than treating every Neon adapter as production.
  const adminEnvironment = deps.productionBoundary?.environment ?? normalizeEnvironment(terminalRuntimeEnv.CKA_ENVIRONMENT ?? 'local');
  const adminAwsCache = new Map<string, { at: number; value: unknown }>();
  const ADMIN_CONSOLE_OWNER_EMAIL = 'agista.albar1@gmail.com';
  const isAdminConsoleAccount = (account: { email?: string | null; role?: string | null; banned?: boolean }): boolean => {
    if (account.banned === true) return false;
    return account.role === 'CKA_ADMIN' || account.email?.trim().toLowerCase() === ADMIN_CONSOLE_OWNER_EMAIL;
  };

  // Admin Console authorization is intentionally separate from the terminal
  // break-glass guard below. The console owner/role rule must not weaken the
  // CKA_ADMIN_EMAILS + passphrase gates that protect terminal overrides.
  async function requireAdminConsole(request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) {
    if (!deps.store) { reply.code(503).send({ error: 'STORE_UNAVAILABLE' }); return null; }
    const auth = resolveSessionAuth(request);
    if (!auth) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
    const account = deps.store.getAuthAccount(auth.account.id);
    if (!account) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
    if (account.banned === true) { reply.code(403).send({ error: 'FORBIDDEN' }); return null; }
    if (account.provider === 'neon_auth' && !deps.neonAuthUserLookup) {
      reply.code(401).send({ error: 'UNAUTHORIZED' }); return null;
    }
    if (account.provider === 'neon_auth' && deps.neonAuthUserLookup) {
      try {
        const live = await deps.neonAuthUserLookup(account.providerSub, account.email);
        if (!live) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
        if (!isAdminConsoleAccount(live)) { reply.code(403).send({ error: 'FORBIDDEN' }); return null; }
      } catch { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
    } else if (!isAdminConsoleAccount(account)) {
      reply.code(403).send({ error: 'FORBIDDEN' }); return null;
    }
    return account;
  }

  async function requireAdmin(request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) {
    if (!deps.store) { reply.code(503).send({ error: 'STORE_UNAVAILABLE' }); return null; }
    const auth = resolveSessionAuth(request);
    if (!auth) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
    const account = deps.store.getAuthAccount(auth.account.id);
    if (!account) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
    if (account.provider === 'neon_auth' && !deps.neonAuthUserLookup) {
      reply.code(401).send({ error: 'UNAUTHORIZED' }); return null;
    }
    if (account.provider === 'neon_auth' && deps.neonAuthUserLookup) {
      try {
        const live = await deps.neonAuthUserLookup(account.providerSub, account.email);
        if (!live) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
        if (live.banned === true || live.role !== 'admin' || !terminalAdminController.isAdminEmail(live.email)) { reply.code(403).send({ error: 'FORBIDDEN' }); return null; }
      } catch { reply.code(401).send({ error: 'UNAUTHORIZED' }); return null; }
    }
    if (account.banned || account.role !== 'admin' || !terminalAdminController.isAdminEmail(account.email)) {
      reply.code(403).send({ error: 'FORBIDDEN' }); return null;
    }
    return account;
  }
  const auditAdmin = async (account: import('./store.ts').AuthAccountRow, action: string, targetType: string, targetId: string | null, metadata: Record<string, unknown> = {}) => {
    await Promise.resolve(deps.store?.appendAdminAudit?.({ actorAccountId: account.id, action, targetType, targetId, metadata, createdAt: new Date().toISOString() }));
  };
  const deriveOverrideContext = (accountId: string, sessionId: string | undefined) => {
    if (!sessionId || !deps.store) return null;
    const session = deps.store.getSession(sessionId);
    if (!session || (session.accountId && session.accountId !== accountId)) return null;
    // Store one canonical representation for a session without exercise
    // metadata; SQLite/Neon redemption compare this value byte-for-byte.
    return { environment: adminEnvironment, labId: session.exerciseNumber === null ? '' : `exercise:${session.exerciseNumber}`, sessionId };
  };
  const safeMetadata = (value: unknown): Record<string, unknown> => {
    const redact = (input: unknown, key = ''): unknown => {
      if (/(pass|token|secret|credential|command|authorization)/i.test(key)) return '[REDACTED]';
      if (typeof input === 'string') return input.slice(0, 500);
      if (Array.isArray(input)) return input.slice(0, 100).map((item) => redact(item));
      if (!input || typeof input !== 'object') return input;
      const out: Record<string, unknown> = {};
      for (const [childKey, childValue] of Object.entries(input as Record<string, unknown>)) out[childKey] = redact(childValue, childKey);
      return out;
    };
    const result = redact(value);
    return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : {};
  };
  const canonicalOverride = (number: number) => deps.store?.listAdminLabs?.().find((row) => row.sourceLabId === `exercise:${number}`);
  const applyCanonicalOverride = (source: Exercise, row: import('./store.ts').AdminLabRow | undefined): Exercise => {
    if (!row || row.archived || !row.published) return source;
    const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata as Record<string, unknown> : {};
    const content = metadata.content && typeof metadata.content === 'object' ? metadata.content as Record<string, unknown> : metadata;
    const effective = { ...source } as Exercise;
    if (row.title) effective.title = row.title;
    if (row.description) effective.summary = row.description;
    if (row.domain && DOMAIN_IDS.includes(row.domain as typeof DOMAIN_IDS[number])) effective.domain = row.domain as Exercise['domain'];
    for (const key of ['tasks', 'taskText', 'hints', 'solution', 'gotchas', 'keyLearning', 'conventions', 'context', 'setupProse', 'setupBlocks', 'verifyBlocks', 'cleanupBlocks', 'resources', 'requirements', 'actionableChecks', 'commandValidations'] as const) {
      if (content[key] !== undefined) (effective as unknown as Record<string, unknown>)[key] = content[key];
    }
    if (Array.isArray(content.references)) effective.frontMatter = { ...effective.frontMatter, links: content.references.filter((item): item is { label: string; url: string } => !!item && typeof item === 'object' && typeof (item as Record<string, unknown>).label === 'string' && typeof (item as Record<string, unknown>).url === 'string').map((item) => ({ label: item.label, href: item.url })) };
    return effective;
  };
  const effectiveExercise = (number: number): Exercise | undefined => {
    const source = deps.content.byNumber.get(number);
    return source ? applyCanonicalOverride(source, canonicalOverride(number)) : undefined;
  };
  const canonicalPayload = (source: Exercise, row: import('./store.ts').AdminLabRow | undefined) => {
    const effective = applyCanonicalOverride(source, row);
    const projection = projectCanonicalLabs([effective])[0]!;
    if (effective.runnable === 'not-on-kind') projection.actionableChecks = [];
    const commandValidations = projection.verificationRows.map((item) => ({ id: item.id, title: item.title, command: item.command, expectedExitCode: item.expectedExitCode, gradeable: !item.evidenceOnly, ...(item.condition ? { condition: item.condition } : {}) }));
    const actionableChecks = (effective.runnable === 'not-on-kind' ? [] : checkSetFor(effective).checks).map((check) => {
      const normalized = { ...actionableCheckFromCheck(check), expectedExitCode: check.expectedExitCode ?? 0 } as Record<string, unknown>;
      return normalized;
    });
    return { effective: { ...effective, commandValidations, actionableChecks }, projection, override: row ?? null };
  };

  const adminUserView = (u: import('./store.ts').AuthAccountRow, emailVerified?: boolean) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    // Neon Auth uses the built-in `user` role for an authenticated account;
    // the application treats it as pending until lab_approved is assigned.
    role: u.role === 'user' ? null : u.role,
    emailVerified: u.provider === 'neon_auth' ? emailVerified === true : true,
    accessStatus: u.banned ? 'banned' : (u.role === 'lab_approved' || u.role === 'admin' || u.role === 'CKA_ADMIN' ? 'approved' : 'pending'),
    banned: u.banned,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  });

  const sendApprovalNotification = async (target: import('./store.ts').AuthAccountRow) => {
    if (!deps.approvalEmailSender) return { notificationStatus: 'failed' as const, notificationError: 'APPROVAL_EMAIL_NOT_CONFIGURED' };
    try {
      const result = await deps.approvalEmailSender.sendApprovalEmail({
        accountId: target.id,
        email: target.email,
        idempotencyKey: approvalEmailIdempotencyKey(target.id, target.updatedAt),
      });
      return { notificationStatus: 'sent' as const, notificationId: result.id };
    } catch {
      return { notificationStatus: 'failed' as const, notificationError: 'APPROVAL_EMAIL_DELIVERY_FAILED' };
    }
  };

  const getNeonEmailVerified = async (target: import('./store.ts').AuthAccountRow): Promise<boolean | undefined> => {
    if (target.provider !== 'neon_auth' || !deps.neonAuthUserLookup) return undefined;
    const live = await deps.neonAuthUserLookup(target.providerSub, target.email);
    return live?.emailVerified === true;
  };

  const setNeonModerationRole = async (target: import('./store.ts').AuthAccountRow, role: string | null): Promise<boolean | undefined> => {
    if (target.provider !== 'neon_auth') return undefined;
    if (!deps.neonAuthUserRoleUpdater) throw new Error('NEON_AUTH_ROLE_UPDATER_UNAVAILABLE');
    const emailVerified = await getNeonEmailVerified(target);
    if (role === 'lab_approved' && emailVerified !== true) throw new Error(deps.neonAuthUserLookup ? 'NEON_AUTH_EMAIL_NOT_VERIFIED' : 'NEON_AUTH_VERIFICATION_UNAVAILABLE');
    // `user` is Neon Auth's ordinary authenticated role; the application maps
    // it to pending until the custom lab_approved role is assigned.
    await deps.neonAuthUserRoleUpdater(target.providerSub, role === 'lab_approved' ? 'lab_approved' : 'user');
    return emailVerified;
  };

  app.get('/api/admin/users', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    const users = deps.store?.listAuthAccounts?.() ?? [];
    const views = await Promise.all(users.map(async (user) => {
      if (user.provider !== 'neon_auth' || !deps.neonAuthUserLookup) return adminUserView(user, user.provider !== 'neon_auth');
      try {
        const live = await deps.neonAuthUserLookup(user.providerSub, user.email);
        return adminUserView(user, live?.emailVerified === true);
      } catch {
        return adminUserView(user, false);
      }
    }));
    return { users: views };
  });
  app.patch<{ Params: { id: string }; Body?: { role?: string | null; banned?: boolean } }>('/api/admin/users/:id', async (request, reply) => {
    const actor = await requireAdminConsole(request, reply); if (!actor) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const target = deps.store?.getAuthAccount(request.params.id); if (!target) return reply.code(404).send({ error: 'NOT_FOUND' });
    const role = request.body?.role === undefined ? target.role : (typeof request.body.role === 'string' ? request.body.role.slice(0, 64) : null);
    const banned = request.body?.banned === undefined ? target.banned : Boolean(request.body.banned);
    if (role !== null && !['user', 'lab_approved', 'admin', 'CKA_ADMIN'].includes(role)) return reply.code(400).send({ error: 'INVALID_ROLE' });
    const isApproval = role === 'lab_approved' && target.role !== 'lab_approved' && !banned;
    let emailVerified: boolean | undefined;
    try {
      emailVerified = await setNeonModerationRole(target, role);
    } catch (error) {
      if (error instanceof Error && error.message === 'NEON_AUTH_EMAIL_NOT_VERIFIED') return reply.code(409).send({ error: 'EMAIL_NOT_VERIFIED' });
      if (error instanceof Error && error.message === 'NEON_AUTH_USER_NOT_FOUND') return reply.code(404).send({ error: 'NEON_AUTH_USER_NOT_FOUND' });
      if (error instanceof Error && error.message === 'NEON_AUTH_VERIFICATION_UNAVAILABLE') return reply.code(503).send({ error: 'NEON_AUTH_VERIFICATION_UNAVAILABLE' });
      return reply.code(503).send({ error: 'NEON_AUTH_ROLE_UPDATE_UNAVAILABLE' });
    }
    deps.store?.updateAuthAccountModeration(target.id, role === 'user' ? null : role, banned);
    invalidateTerminalCapabilityCache();
    await auditAdmin(actor, 'user_moderation_updated', 'user', target.id, { role, banned });
    const updated = deps.store?.getAuthAccount(target.id) ?? { ...target, role, banned, updatedAt: new Date().toISOString() };
    const notification = isApproval ? await sendApprovalNotification(updated) : { notificationStatus: 'not_requested' as const };
    return { user: adminUserView(updated, emailVerified), ...notification };
  });
  app.post<{ Params: { id: string } }>('/api/admin/users/:id/approval-notification', async (request, reply) => {
    const actor = await requireAdminConsole(request, reply); if (!actor) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const target = deps.store?.getAuthAccount(request.params.id); if (!target) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (target.banned || target.role !== 'lab_approved') return reply.code(409).send({ error: 'ACCOUNT_NOT_APPROVED' });
    const emailVerified = await getNeonEmailVerified(target).catch(() => undefined);
    const notification = await sendApprovalNotification(target);
    await auditAdmin(actor, 'approval_notification_requested', 'user', target.id, { status: notification.notificationStatus });
    return { user: adminUserView(target, emailVerified), ...notification };
  });
  app.post<{ Params: { id: string } }>('/api/admin/users/:id/revoke-sessions', async (request, reply) => {
    const actor = await requireAdminConsole(request, reply); if (!actor) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const revoked = deps.store?.revokeAuthSessions?.(request.params.id) ?? 0; invalidateTerminalCapabilityCache(); await auditAdmin(actor, 'sessions_revoked', 'user', request.params.id, { revoked }); return { revoked };
  });
  app.get('/api/admin/activity', async (request, reply) => { const a = await requireAdminConsole(request, reply); if (!a) return reply; return { activity: deps.store?.listAdminAudit?.(200) ?? [] }; });
  app.get('/api/admin/sessions', async (request, reply) => { const a = await requireAdminConsole(request, reply); if (!a) return reply; return { sessions: deps.store?.listSessions() ?? [] }; });
  app.get('/api/admin/resources', async (request, reply) => { const a = await requireAdminConsole(request, reply); if (!a) return reply; const rows = deps.store?.labKeyRows?.() ?? []; return { resources: rows.map((row) => ({ key: row.key.replace(/^(account:[^:]+:)?/, ''), updatedAt: row.updatedAt })) }; });
  app.get('/api/admin/canonical-labs', async (request, reply) => {
    const a = await requireAdminConsole(request, reply); if (!a) return reply;
    return { labs: deps.content.exercises.map((source) => {
      const override = canonicalOverride(source.number);
      const payload = canonicalPayload(source, override);
      return { ...payload.projection, sourceLabId: `exercise:${source.number}`, source: { ...payload.projection.source, ...exerciseSummary(source) }, effective: payload.effective, override };
    }) };
  });
  app.post<{ Params: { number: string }; Body?: Record<string, unknown> }>('/api/admin/canonical-labs/:number/override', async (request, reply) => {
    const a = await requireAdminConsole(request, reply); if (!a) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const number = Number(request.params.number); const source = deps.content.byNumber.get(number);
    if (!source || !deps.store?.createAdminLab) return reply.code(source ? 503 : 404).send({ error: source ? 'STORE_UNAVAILABLE' : 'LAB_NOT_FOUND' });
    const body = request.body ?? {};
    const content = body.content && typeof body.content === 'object' && !Array.isArray(body.content) ? body.content as Record<string, unknown> : body;
    if (content.references !== undefined && (!Array.isArray(content.references) || content.references.some((item) => !item || typeof item !== 'object' || typeof (item as Record<string, unknown>).label !== 'string' || typeof (item as Record<string, unknown>).url !== 'string'))) return reply.code(400).send({ error: 'INVALID_LAB', message: 'invalid reference' });
    const existing = canonicalOverride(number);
    const metadata = existing?.metadata && typeof existing.metadata === 'object' ? existing.metadata as Record<string, unknown> : {};
    const row = existing && deps.store.updateAdminLab
      ? deps.store.updateAdminLab(existing.id, { title: typeof body.title === 'string' ? body.title.trim() : undefined, description: typeof body.description === 'string' ? body.description : undefined, domain: typeof body.domain === 'string' ? body.domain : undefined, metadata: { ...metadata, content }, published: true, archived: false })
      : deps.store.createAdminLab({ id: `canonical:${number}`, sourceLabId: `exercise:${number}`, title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : source.title, description: typeof body.description === 'string' ? body.description : source.summary, domain: typeof body.domain === 'string' ? body.domain : source.domain, metadata: { content }, published: true, archived: false });
    if (!row) return reply.code(503).send({ error: 'STORE_UNAVAILABLE' });
    await auditAdmin(a, existing ? 'canonical_lab_updated' : 'canonical_lab_override_created', 'canonical_lab', `exercise:${number}`);
    return reply.code(existing ? 200 : 201).send({ lab: row, ...canonicalPayload(source, row) });
  });
  app.get('/api/admin/labs', async (request, reply) => { const a = await requireAdminConsole(request, reply); if (!a) return reply; return { labs: deps.store?.listAdminLabs?.() ?? [] }; });
  app.post<{ Body?: Record<string, unknown> }>('/api/admin/labs', async (request, reply) => {
    const body = request.body ?? {};
    const isStructuredLab = 'taskSteps' in body || 'commandValidations' in body || 'references' in body || 'domainId' in body || 'notes' in body;
    if (isStructuredLab) {
      const account = requireLabAuthorAdmin(request, reply);
      if (!account) return reply;
      let payload: ReturnType<typeof parseLabPayload>;
      try { payload = parseLabPayload(body as LabAuthoringPayload, false); } catch (error) {
        return reply.code(400).send({ error: 'INVALID_LAB', message: error instanceof Error ? error.message : 'Invalid lab payload' });
      }
      const lab = deps.store!.createLab({ ...(payload as Record<string, unknown> as Omit<import('./store.ts').LabRow, 'id' | 'createdAt' | 'updatedAt'>), accountId: account.id });
      emitLokiAudit({ event: 'admin_lab_created', accountId: account.id, labId: lab.id });
      return reply.code(201).send(lab);
    }
    const a = await requireAdminConsole(request, reply); if (!a) return reply; if (!enforceLocalCsrf(request, reply)) return reply;
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : ''; if (!title) return reply.code(400).send({ error: 'INVALID_TITLE' });
    const lab = deps.store?.createAdminLab?.({ title, description: typeof body.description === 'string' ? body.description.slice(0, 2000) : null, domain: typeof body.domain === 'string' ? body.domain.slice(0, 100) : null, metadata: safeMetadata(body.metadata), published: false, archived: false, sourceLabId: null });
    await auditAdmin(a, 'lab_created', 'lab', lab?.id ?? null, { title }); return reply.code(201).send({ lab });
  });
  app.patch<{ Params: { id: string }; Body?: Record<string, unknown> }>('/api/admin/labs/:id', async (request, reply) => {
    const body = request.body ?? {};
    const isStructuredLab = 'taskSteps' in body || 'commandValidations' in body || 'references' in body || 'domainId' in body || 'notes' in body;
    if (isStructuredLab) {
      const account = requireLabAuthorAdmin(request, reply);
      if (!account) return reply;
      let payload: ReturnType<typeof parseLabPayload>;
      try { payload = parseLabPayload(body as LabAuthoringPayload, true); } catch (error) {
        return reply.code(400).send({ error: 'INVALID_LAB', message: error instanceof Error ? error.message : 'Invalid lab payload' });
      }
      const lab = deps.store!.updateLab(request.params.id, account.id, payload as import('./store.ts').UpdateLabInput);
      if (!lab) return reply.code(404).send({ error: 'LAB_NOT_FOUND' });
      emitLokiAudit({ event: 'admin_lab_updated', accountId: account.id, labId: lab.id });
      return reply.send(lab);
    }
    const a = await requireAdminConsole(request, reply); if (!a) return reply; if (!enforceLocalCsrf(request, reply)) return reply;
    const lab = deps.store?.updateAdminLab?.(request.params.id, { ...body, metadata: body.metadata === undefined ? undefined : safeMetadata(body.metadata) } as Parameters<NonNullable<NonNullable<typeof deps.store>['updateAdminLab']>>[1]); if (!lab) return reply.code(404).send({ error: 'NOT_FOUND' }); await auditAdmin(a, 'lab_updated', 'lab', lab.id); return { lab };
  });
  app.post<{ Params: { id: string } }>('/api/admin/labs/:id/publish', async (request, reply) => { const a = await requireAdminConsole(request, reply); if (!a) return reply; if (!enforceLocalCsrf(request, reply)) return reply; const lab = deps.store?.updateAdminLab?.(request.params.id, { published: true }); if (!lab) return reply.code(404).send({ error: 'NOT_FOUND' }); await auditAdmin(a, 'lab_published', 'lab', lab.id); return { lab }; });
  app.get('/api/admin/costs', async (request, reply) => { const a = await requireAdminConsole(request, reply); if (!a) return reply; const cached = adminAwsCache.get('costs'); if (cached && Date.now() - cached.at < 900000) return cached.value; const value = { available: false, reason: 'AWS read-only integration unavailable', cachedForSeconds: 900 }; adminAwsCache.set('costs', { at: Date.now(), value }); return value; });
  app.get('/api/admin/aws-resources', async (request, reply) => { const a = await requireAdminConsole(request, reply); if (!a) return reply; const cached = adminAwsCache.get('resources'); if (cached && Date.now() - cached.at < 900000) return cached.value; const value = { available: false, resources: [], reason: 'AWS read-only integration unavailable', cachedForSeconds: 900 }; adminAwsCache.set('resources', { at: Date.now(), value }); return value; });

  app.post<{ Body?: { environment?: string; labId?: string; sessionId?: string; command?: string; commandHash?: string; blockReason?: string; adminReason?: string } }>('/api/admin/terminal-overrides', async (request, reply) => {
    const a = await requireAdmin(request, reply); if (!a) return reply; if (!enforceLocalCsrf(request, reply)) return reply;
    const b = request.body ?? {}; const context = deriveOverrideContext(a.id, b.sessionId); if (!context) return reply.code(400).send({ error: 'INVALID_SESSION_CONTEXT' });
    const commandHash = typeof b.command === 'string' && b.command.length > 0 ? sha256Hex(b.command) : '';
    if (!commandHash || (b.commandHash !== undefined && b.commandHash.toLowerCase() !== commandHash)) return reply.code(400).send({ error: 'COMMAND_HASH_MISMATCH' });
    if ((b.environment !== undefined && normalizeEnvironment(b.environment) !== context.environment) || (b.labId !== undefined && b.labId !== context.labId)) return reply.code(400).send({ error: 'CONTEXT_MISMATCH' });
    const denied = typeof b.command === 'string' && new RegExp('(credential|docker\\.sock|169\\.254\\.169\\.254|metadata|/dev/(?:sd|nvme)|\\b(?:shutdown|reboot|mkfs|mount)\\b)', 'i').test(b.command);
    if (!commandHash || denied || !b.blockReason || !b.adminReason) return reply.code(400).send({ error: 'INVALID_OVERRIDE_REQUEST' });
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString(); const row = deps.store?.createAdminOverride?.({ actorAccountId: a.id, environment: context.environment, labId: context.labId, sessionId: context.sessionId, commandHash, blockReason: b.blockReason.slice(0, 500), adminReason: b.adminReason.slice(0, 1000), status: 'pending', expiresAt, tokenHash: null, confirmedAt: null });
    if (!row) return reply.code(503).send({ error: 'STORE_UNAVAILABLE' }); await auditAdmin(a, 'terminal_override_requested', 'terminal_override', row.id, { environment: row.environment, labId: row.labId, sessionId: row.sessionId, commandHash }); return reply.code(201).send({ id: row.id, status: row.status, expiresAt });
  });
  app.get<{ Params: { id: string } }>('/api/admin/terminal-overrides/:id', async (request, reply) => { const a = await requireAdmin(request, reply); if (!a) return reply; const row = deps.store?.getAdminOverride?.(request.params.id); if (!row) return reply.code(404).send({ error: 'NOT_FOUND' }); return { ...row, tokenHash: undefined }; });
  app.post<{ Params: { id: string }; Body?: { command?: string } }>('/api/admin/terminal-overrides/:id/confirm', async (request, reply) => {
    const a = await requireAdmin(request, reply); if (!a) return reply; if (!enforceLocalCsrf(request, reply)) return reply; const row = deps.store?.getAdminOverride?.(request.params.id); if (!row || row.actorAccountId !== a.id) return reply.code(404).send({ error: 'NOT_FOUND' });
    const context = deriveOverrideContext(a.id, row.sessionId ?? undefined); if (!context || context.environment !== row.environment || context.labId !== row.labId) return reply.code(409).send({ error: 'CONTEXT_MISMATCH' });
    if (typeof request.body?.command !== 'string' || sha256Hex(request.body.command) !== row.commandHash) return reply.code(400).send({ error: 'COMMAND_HASH_MISMATCH' });
    if (row.status !== 'pending' || Date.parse(row.expiresAt) <= Date.now()) return reply.code(409).send({ error: 'OVERRIDE_EXPIRED' });
    if (!terminalAdminController.isConfigured()) return reply.code(row.environment === 'production' ? 423 : 403).send({ error: 'ADMIN_OVERRIDE_DISABLED' });
    if (row.environment === 'production' && terminalRuntimeEnv.CKA_TERMINAL_ADMIN_BREAK_GLASS !== 'true') return reply.code(423).send({ error: 'PRODUCTION_BREAK_GLASS_DISABLED' });
    const token = randomBytes(32).toString('base64url'); const tokenHash = sha256Hex(token); if (!deps.store?.confirmAdminOverride?.(row.id, tokenHash, new Date().toISOString())) return reply.code(409).send({ error: 'OVERRIDE_NOT_PENDING' });
    await auditAdmin(a, 'terminal_override_confirmed', 'terminal_override', row.id, { environment: row.environment, sessionId: row.sessionId, commandHash: row.commandHash }); return { status: 'confirmed', token, expiresAt: row.expiresAt };
  });

  app.post<{ Body: { scope?: import('./store.ts').ResetScope; scopes?: import('./store.ts').ResetScope[] } }>(
    '/api/admin/reset',
    async (request, reply) => {
      if (!deps.store) return reply.code(503).send({ error: 'store not configured' });
      if (!enforceLocalCsrf(request, reply)) return reply;
      const account = await requireAdminConsole(request, reply);
      if (!account) return reply;
      const body = request.body ?? {};
      const requested: import('./store.ts').ResetScope[] = body.scopes ?? (body.scope ? [body.scope] : ['all']);
      const clearingSessions = requested.includes('sessions') || requested.includes('all');

      // Best-effort teardown of live + persisted non-terminal clusters before resetState deletes their rows.
      const warnings: string[] = [];
      if (clearingSessions) {
        const ownedSessionIds = new Set(deps.store.listSessions({ status: ['paused', 'running', 'preparing'] })
          .filter((row) => row.accountId === account.id).map((row) => row.id));
        const ids = new Set([
          ...deps.sessions.list().filter((s) => ownedSessionIds.has(s.id)).map((s) => s.id),
          ...deps.store.listSessions({ status: ['paused', 'running', 'preparing'] }).filter((s) => ownedSessionIds.has(s.id)).map((s) => s.id),
        ]);
        for (const id of ids) {
          deletingSessions.add(id);
          try {
            terminalAdminController.clearSession(id);
            sessionStrikes.delete(id);
            await closeActiveSessionTerminals(id, 1000, 'SESSION_DELETED');
            await terminalSandboxManager.teardownSessionSandbox(id);
            await deps.sessions.destroy(id);
          } catch (err) {
            warnings.push(`failed to destroy session ${id}: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            sessionOpenSeq.delete(id);
            deletingSessions.delete(id);
          }
        }
      }

      const result = accountStore(account.id).resetState(requested);
      await auditAdmin(account, 'admin_reset', 'account', account.id, { scopes: requested, warnings: warnings.length });
      return { ...result, warnings };
    },
  );

  function requireLabAuthorAdmin(request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply): import('./store.ts').AuthAccountRow | null {
    if (!deps.store) { reply.code(503).send({ error: 'STORE_UNAVAILABLE' }); return null; }
    if (!enforceLocalCsrf(request, reply)) return null;
    const account = requireStudyAccount(request, reply);
    if (!account) return null;
    if (!isAdminConsoleAccount(account)) {
      reply.code(403).send({ error: 'FORBIDDEN', message: 'Administrator access required.' });
      return null;
    }
    return account;
  }

  /** List kind clusters matching prefix (default `cka-`) with session status. */
  app.get<{ Querystring: { prefix?: string } }>('/api/admin/clusters', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    const raw = typeof request.query?.prefix === 'string' ? request.query.prefix.trim() : '';
    const prefix = raw ? raw.replace(/\*+$/, '') : 'cka-';
    const clusters = await deps.sessions.listClustersWithStatus(prefix);
    return { clusters };
  });

  app.post<{ Params: { name: string } }>('/api/admin/clusters/:name/attach', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const owner = account.id;
    const session = await deps.sessions.attachCluster(request.params.name, owner);
    await auditAdmin(account, 'cluster_attached', 'cluster', request.params.name, { sessionId: session.id });
    return sessionView(session, deps.sessions.now().getTime(), currentResourceCapacity());
  });

  app.post<{ Params: { name: string } }>('/api/admin/clusters/:name/stop', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    for (const s of deps.sessions.list()) {
      if (s.cluster?.name === request.params.name) {
        await closeActiveSessionTerminals(s.id, 1000, 'SESSION_PAUSED');
        await terminalSandboxManager.reapSessionContainer(s.id);
      }
    }
    await deps.sessions.stopClusterByName(request.params.name);
    await auditAdmin(account, 'cluster_stopped', 'cluster', request.params.name);
    return { ok: true };
  });

  app.post<{ Params: { name: string } }>('/api/admin/clusters/:name/start', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    await deps.sessions.startClusterByName(request.params.name);
    await auditAdmin(account, 'cluster_started', 'cluster', request.params.name);
    return { ok: true };
  });

  app.post<{ Params: { name: string } }>('/api/admin/clusters/:name/delete', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    for (const s of deps.sessions.list()) {
      if (s.cluster?.name === request.params.name) {
        deletingSessions.add(s.id);
        try {
          terminalAdminController.clearSession(s.id);
          sessionStrikes.delete(s.id);
          await closeActiveSessionTerminals(s.id, 1000, 'SESSION_DELETED');
          await terminalSandboxManager.teardownSessionSandbox(s.id);
        } finally {
          sessionOpenSeq.delete(s.id);
          deletingSessions.delete(s.id);
        }
      }
    }
    const result = await deps.sessions.cleanupOrphanedClusters('', [request.params.name]);
    await auditAdmin(account, 'cluster_deleted', 'cluster', request.params.name);
    return result;
  });

  /** Detect and remove kind clusters matching prefix or explicit names list. */
  app.post<{ Body?: { prefix?: string; names?: string[] } }>('/api/admin/cleanup-clusters', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const raw = typeof request.body?.prefix === 'string' ? request.body.prefix.trim() : '';
    const prefix = raw ? raw.replace(/\*+$/, '') : 'cka-';
    const names = Array.isArray(request.body?.names)
      ? request.body.names.filter((n): n is string => typeof n === 'string' && n.length > 0)
      : undefined;
    if (names) {
      for (const s of deps.sessions.list()) {
        if (s.cluster?.name && names.includes(s.cluster.name)) {
          deletingSessions.add(s.id);
          try {
            terminalAdminController.clearSession(s.id);
            sessionStrikes.delete(s.id);
            await closeActiveSessionTerminals(s.id, 1000, 'SESSION_DELETED');
            await terminalSandboxManager.teardownSessionSandbox(s.id);
          } finally {
            sessionOpenSeq.delete(s.id);
            deletingSessions.delete(s.id);
          }
        }
      }
    }
    const result = await deps.sessions.cleanupOrphanedClusters(prefix, names);
    await auditAdmin(account, 'clusters_cleaned', 'cluster', null, { prefix, count: names?.length ?? null });
    return result;
  });

  /** Pause all active/preparing sessions and stop their Docker containers. */
  app.post('/api/admin/pause-all', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    for (const s of deps.sessions.list()) {
      if (s.status === 'running' || s.status === 'preparing') {
        await closeActiveSessionTerminals(s.id, 1000, 'SESSION_PAUSED');
        await terminalSandboxManager.reapSessionContainer(s.id);
      }
    }
    const result = await deps.sessions.pauseAll();
    await auditAdmin(account, 'clusters_paused', 'cluster', null);
    return result;
  });

  /** Provision a fresh blank kind cluster with optional custom title. */
  app.post<{ Body?: { title?: string } }>('/api/admin/blank-cluster', async (request, reply) => {
    const account = await requireAdminConsole(request, reply); if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const owner = account.id;
    const title = typeof request.body?.title === 'string' ? request.body.title : undefined;
    let cluster: Awaited<ReturnType<SessionManager['createBlankCluster']>>;
    try {
      cluster = await provisionWithMetrics(() => deps.sessions.createBlankCluster(title, owner));
    } catch (error) {
      if (error instanceof SessionCapacityError) {
        return reply.code(429).send({ error: error.code, resourceCapacity: currentResourceCapacity() });
      }
      throw error;
    }
    await auditAdmin(account, 'blank_cluster_created', 'cluster', cluster.id ?? null, { title: title ?? null });
    return reply.code(201).send(cluster);
  });

  // ---- Pre-built study paths (engine-backed; profile + progress in store) -

  /** Estimated minutes for one lab (0 when the lab ships no estimate). */
  const exerciseMinutes = (number: number): number =>
    deps.content.byNumber.get(number)?.estimatedMinutes ?? 0;

  /** All exercise numbers a path recommends, first-seen order, de-duplicated. */
  function pathExercises(path: StudyPath): number[] {
    const out: number[] = [];
    for (const step of path.steps) for (const n of step.exercises) if (!out.includes(n)) out.push(n);
    return out;
  }

  /** Total estimated time for a path: sum of its recommended labs' estimates. */
  function pathTotalMinutes(path: StudyPath): number {
    return pathExercises(path).reduce((sum, n) => sum + exerciseMinutes(n), 0);
  }

  /** Focus domains a path touches, derived from its recommended labs. */
  function pathFocusDomains(path: StudyPath): string[] {
    const out: string[] = [];
    for (const n of pathExercises(path)) {
      const domain = deps.content.byNumber.get(n)?.domain;
      if (domain && !out.includes(domain)) out.push(domain);
    }
    return out;
  }

  /** The 5 pre-built paths with focus domains + total estimated time. */
  app.get('/api/study/paths', async () =>
    deps.content.strategyPlan.paths.map((path) => ({
      id: path.id,
      number: path.number,
      title: path.title,
      condition: path.condition,
      timeline: path.timeline ?? null,
      stepCount: path.steps.length,
      focusDomains: pathFocusDomains(path),
      totalMinutes: pathTotalMinutes(path),
    })),
  );

  /**
   * Lay one pre-built path out for a learner profile using the real engine
   * (`layoutStudyPath` → `computeReadiness`/`prioritySegments`). `?pathId=`
   * picks a path; omit it to let the engine auto-pick the best fit.
   */
  app.get<{ Querystring: { pathId?: string } }>('/api/study/plan', async (request, reply) => {
    // Plan selection/readiness is account-owned just like profile and progress.
    // Never fall back to the ownerless v1 row: it cannot be attributed safely
    // when more than one authenticated account uses this store.
    const account = requireStudyAccount(request, reply); if (!account) return reply;
    const profile = accountStore(account.id).getLearnerState<LearnerProfile>('study:profile') ?? {};
    const paths = deps.content.strategyPlan.paths;
    const requested = request.query?.pathId
      ? paths.find((p) => p.id === request.query!.pathId)
      : undefined;
    if (request.query?.pathId && !requested) {
      return reply.code(404).send({ error: `study path ${request.query.pathId} not found` });
    }
    // No `?pathId=` → let the engine auto-pick the best fit; fall back to the
    // foundations path when none of the doc's conditions match.
    const auto = requested ? { path: requested } : pickBestPath(paths, profile);
    const path = auto.path ?? paths[0];
    if (!path) return reply.code(404).send({ error: 'no study paths available' });
    return layoutStudyPath(deps.content.strategyPlan, path, deps.content.exercises, profile);
  });

  /** The learner profile (domain scores, hours remaining) from `learner_state`. */
  app.get('/api/study/profile', async (request, reply) => {
    const account = requireStudyAccount(request, reply); if (!account) return reply;
    return { profile: accountStore(account.id).getLearnerState<LearnerProfile>('study:profile') ?? {} };
  });

  app.put<{ Body: LearnerProfile }>('/api/study/profile', async (request, reply) => {
    const account = requireStudyAccount(request, reply); if (!account) return reply;
    const body = request.body ?? {};
    const profile: LearnerProfile = {};
    if (body.domainScores && typeof body.domainScores === 'object') profile.domainScores = body.domainScores;
    if (typeof body.hoursRemaining === 'number' && body.hoursRemaining >= 0) {
      profile.hoursRemaining = body.hoursRemaining;
    }
    accountStore(account.id).setLearnerState('study:profile', profile);
    return { profile };
  });

  /** Path progress: the chosen path + which exercises are checked off. */
  app.get('/api/study/progress', async (request, reply) => {
    const account = requireStudyAccount(request, reply); if (!account) return reply;
    return { progress: accountStore(account.id).getLearnerState<StudyProgress>('study:progress') ?? { pathId: null, done: [] } };
  });

  app.put<{ Body: StudyProgress }>('/api/study/progress', async (request, reply) => {
    const account = requireStudyAccount(request, reply); if (!account) return reply;
    const body = request.body ?? {};
    const progress: StudyProgress = {
      pathId: typeof body.pathId === 'string' ? body.pathId : null,
      done: Array.isArray(body.done) ? [...new Set(body.done.map(Number))].sort((a, b) => a - b) : [],
    };
    accountStore(account.id).setLearnerState('study:progress', progress);
    return { progress };
  });

  /** Knowledge reading wiki: list of topic/lab IDs marked as read. */
  app.get('/api/study/knowledge-read', async (request) => {
    const store = scopedOrLocalStore(request);
    return {
      readIds: store?.getLearnerState<string[]>('study:knowledge_read') ?? [],
    };
  });

  app.put<{ Body: { readIds?: unknown } }>('/api/study/knowledge-read', async (request) => {
    const raw = request.body?.readIds;
    const readIds = Array.isArray(raw)
      ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.length > 0))].sort()
      : [];
    const store = scopedOrLocalStore(request);
    if (store) store.setLearnerState('study:knowledge_read', readIds);
    return { readIds };
  });

  // ---- Knowledge Reading Running Timer ------------------------------------

  const knowledgeNow = (): Date => {
    if (deps.authNow) return deps.authNow();
    if (typeof deps.sessions?.now === 'function') return deps.sessions.now();
    return new Date();
  };

  function enforceLocalCsrf(
    request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
  ): boolean {
    const { allowedOrigins } = resolveAuthConfig(deps.authEnv ?? process.env);
    if (!isAllowedRequestCsrf(request, allowedOrigins)) {
      reply.code(403).send({
        error: 'CSRF_FORBIDDEN',
        message: 'Missing or disallowed Origin/Referer header.',
      });
      return false;
    }
    return true;
  }

  function mutateKnowledgeReadingTime(
    store: Store | undefined,
    updater: (current: KnowledgeReadingTime) => KnowledgeReadingTime,
    nowIso: string,
  ): KnowledgeReadingTime {
    if (!store) {
      return updater(defaultKnowledgeReadingTime());
    }
    if (typeof store.updateLearnerState === 'function') {
      return store.updateLearnerState<unknown>(
        KNOWLEDGE_READING_TIME_KEY,
        (raw) => updater(normalizeStoredKnowledgeReadingTime(raw)),
        nowIso,
      ) as KnowledgeReadingTime;
    }
    const next = updater(readKnowledgeReadingTime(store));
    store.setLearnerState(KNOWLEDGE_READING_TIME_KEY, next, nowIso);
    return next;
  }

  app.get('/api/study/knowledge-time', async (request) => {
    const store = scopedOrLocalStore(request);
    const current = readKnowledgeReadingTime(store);
    return toKnowledgeReadingTimeResponse(current, process.env.CKA_KNOWLEDGE_IDLE_MS);
  });

  app.post<{ Body: { deltaMs?: unknown; entryId?: unknown; day?: unknown } }>(
    '/api/study/knowledge-time/tick',
    async (request, reply) => {
      if (!enforceLocalCsrf(request, reply)) return reply;

      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {};

      if (!isValidTickDeltaMs(body.deltaMs)) {
        return reply.code(400).send({
          error: 'INVALID_DELTA',
          message: 'deltaMs must be a finite integer between 1 and 60000.',
        });
      }

      let entryId: string | undefined;
      if (body.entryId !== undefined) {
        if (!isValidKnowledgeEntryId(body.entryId)) {
          return reply.code(400).send({
            error: 'INVALID_ENTRY_ID',
            message: 'entryId must match ^[a-zA-Z0-9._-]{1,128}$ and not be a reserved key.',
          });
        }
        entryId = body.entryId;
      }

      const now = knowledgeNow();
      const nowIso = now.toISOString();

      let day: string;
      if (body.day !== undefined) {
        if (!isValidKnowledgeDay(body.day)) {
          return reply.code(400).send({
            error: 'INVALID_DAY',
            message: 'day must match YYYY-MM-DD.',
          });
        }
        day = body.day;
      } else {
        day = shanghaiDayOf(now);
      }

      try {
        const updated = mutateKnowledgeReadingTime(
          scopedOrLocalStore(request),
          (current) =>
            applyKnowledgeReadingTick(current, {
              deltaMs: body.deltaMs as number,
              entryId,
              day,
              nowIso,
            }),
          nowIso,
        );
        return toKnowledgeReadingTimeResponse(updated, process.env.CKA_KNOWLEDGE_IDLE_MS);
      } catch (err) {
        if (err instanceof KnowledgeTimeCapError) {
          return reply.code(err.statusCode).send({
            error: err.code,
            message: err.message,
          });
        }
        throw err;
      }
    },
  );

  app.patch<{ Body: { idleTimeoutMs?: unknown } }>(
    '/api/study/knowledge-time/settings',
    async (request, reply) => {
      if (!enforceLocalCsrf(request, reply)) return reply;

      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {};

      if (!isValidKnowledgeIdleTimeoutMs(body.idleTimeoutMs)) {
        return reply.code(400).send({
          error: 'INVALID_IDLE_TIMEOUT',
          message: 'idleTimeoutMs must be 300000 or 600000.',
        });
      }

      const idleTimeoutMs = body.idleTimeoutMs;
      const nowIso = knowledgeNow().toISOString();
      const updated = mutateKnowledgeReadingTime(
        scopedOrLocalStore(request),
        (current) => ({
          ...current,
          idleTimeoutMs,
          updatedAt: nowIso,
        }),
        nowIso,
      );
      return toKnowledgeReadingTimeResponse(updated, process.env.CKA_KNOWLEDGE_IDLE_MS);
    },
  );

  // ---- Calendar Planner Exam & Score Prediction ---------------------------

  app.get<{ Querystring: { coverageMode?: unknown } }>(
    '/api/study/calendar-planner',
    async (request, reply) => {
      const account = requireStudyAccount(request, reply);
      if (!account) return reply;
      const scoped = accountStore(account.id);
      const rawMode = request.query?.coverageMode;
      let coverageModeOverride: CoverageMode | undefined;
      if (rawMode !== undefined) {
        if (!isValidCoverageMode(rawMode)) {
          return reply.code(400).send({
            error: 'INVALID_COVERAGE_MODE',
            message: 'coverageMode must be "selected_path" or "all_exercises".',
          });
        }
        coverageModeOverride = rawMode;
      }

      return computeCalendarPlannerFromStore(deps.content, scoped, {
        coverageModeOverride,
        now: knowledgeNow(),
        envToday: process.env.CKA_PLANNER_TODAY,
      });
    },
  );

  app.put<{ Body: unknown }>('/api/study/calendar-planner', async (request, reply) => {
    const account = requireStudyAccount(request, reply);
    if (!account) return reply;
    if (!enforceLocalCsrf(request, reply)) return reply;
    const scoped = accountStore(account.id);

    const now = knowledgeNow();
    const nowIso = now.toISOString();

    try {
      if (!deps.store) {
        const next = applyExamCalendarPatch(defaultExamCalendarConfig(), request.body, nowIso);
        return buildCalendarPlannerReport({
          content: deps.content,
          config: next,
          now,
          envToday: process.env.CKA_PLANNER_TODAY,
        });
      }

      if (typeof scoped.updateLearnerState === 'function') {
        scoped.updateLearnerState<unknown>(
          EXAM_CALENDAR_KEY,
          (raw) => applyExamCalendarPatch(normalizeStoredExamCalendarConfig(raw), request.body, nowIso),
          nowIso,
        );
      } else {
        const current = readExamCalendarConfig(scoped);
        const next: ExamCalendarConfig = applyExamCalendarPatch(current, request.body, nowIso);
        scoped.setLearnerState(EXAM_CALENDAR_KEY, next, nowIso);
      }

      return computeCalendarPlannerFromStore(deps.content, scoped, {
        now,
        envToday: process.env.CKA_PLANNER_TODAY,
      });
    } catch (err) {
      if (err instanceof ExamCalendarValidationError) {
        return reply.code(err.statusCode).send({
          error: err.code,
          message: err.message,
        });
      }
      throw err;
    }
  });

  app.get<{ Querystring: { targetScore?: unknown } }>(
    '/api/study/score-prediction',
    async (request, reply) => {
      const account = requireStudyAccount(request, reply);
      if (!account) return reply;
      const scoped = accountStore(account.id);
      const rawTarget = request.query?.targetScore;
      let targetScore: number | undefined;
      if (rawTarget !== undefined) {
        const parsed = parseTargetScoreQuery(rawTarget);
        if (parsed === null) {
          return reply.code(400).send({
            error: 'INVALID_TARGET_SCORE',
            message: 'targetScore must be an integer between 66 and 100.',
          });
        }
        targetScore = parsed;
      }

      return computeScorePredictionFromStore(deps.content, scoped, {
        targetScore,
        now: knowledgeNow(),
        envToday: process.env.CKA_PLANNER_TODAY,
      });
    },
  );

  const createPty = deps.createPty ?? defaultCreatePty;

  app.get('/health', async () => ({ ok: true, status: 'ok' }));
  app.get('/ready', async () => ({ ok: true, status: 'ready' }));
  app.get('/api/health', async () => ({ ok: true, exercises: deps.content.exercises.length }));
  app.get('/api/ready', async () => ({ ok: true, status: 'ready' }));
  app.get('/api/metrics', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const decision = evaluateMetricsAccess({
      config: metricsConfig,
      authorizationHeader: request.headers.authorization,
      remoteAddress: request.raw.socket?.remoteAddress,
    });
    if (!decision.allowed) {
      if (decision.wwwAuthenticate) {
        reply.header('www-authenticate', decision.wwwAuthenticate);
      }
      return reply.code(decision.statusCode).send({ error: decision.error });
    }
    const upperMethod = request.method.toUpperCase();
    if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      reply.header('allow', 'GET, HEAD');
      return reply.code(405).send({ error: 'METHOD_NOT_ALLOWED' });
    }
    reply.type(PROMETHEUS_CONTENT_TYPE);
    return metrics.renderPrometheusText();
  });

  app.get('/api/release-identity', { exposeHeadRoute: false }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const configuredToken = resolveReleaseIdentityToken(releaseIdentityEnv);
    if (!configuredToken) {
      return reply.code(404).send({ error: 'Not Found' });
    }
    if (!verifyMetricsBearerAuth(request.headers.authorization, configuredToken)) {
      reply.header('www-authenticate', 'Bearer');
      return reply.code(401).send({ error: 'UNAUTHORIZED' });
    }
    const rawFilePath = releaseIdentityEnv.CKA_RELEASE_IDENTITY_FILE;
    const filePath =
      typeof rawFilePath === 'string' && rawFilePath.trim().length > 0
        ? rawFilePath.trim()
        : DEFAULT_RELEASE_IDENTITY_FILE;
    const identity = readReleaseIdentityFile(filePath);
    if (!identity) {
      return reply.code(503).send({ error: 'RELEASE_IDENTITY_UNAVAILABLE' });
    }
    return identity;
  });

  app.get('/api/prerequisites', async () => {
    const cliChecks = await deps.sessions.checkPrerequisites();
    return {
      checks: [
        ...cliChecks,
        {
          id: 'backend',
          label: 'Backend',
          ok: true,
          detail: `${deps.content.exercises.length} labs`,
        },
      ],
      checkedAt: new Date().toISOString(),
    };
  });

  const vendorRoot = resolve(REPO_ROOT, 'vendor', 'CKA-Certified-Kubernetes-Administrator');

  /** Read-only local reference files (cheatsheet, skeletons, domain docs) from vendor/. */
  app.get<{ Params: { '*': string } }>('/api/docs/*', async (request, reply) => {
    const rel = (request.params['*'] ?? '').replace(/^\/+/, '');
    if (!rel) return reply.code(404).send({ error: 'document not found' });
    const target = resolve(vendorRoot, rel);
    if (target !== vendorRoot && !target.startsWith(`${vendorRoot}${sep}`)) {
      return reply.code(404).send({ error: 'document not found' });
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      return reply.code(404).send({ error: 'document not found' });
    }
    return reply.type('text/plain; charset=utf-8').send(readFileSync(target, 'utf8'));
  });

  app.get('/api/exercises', async () =>
    deps.content.exercises.map((source) => {
      const exercise = applyCanonicalOverride(source, canonicalOverride(source.number));
      const gradingFields = learnerGradingFields(exercise);
      return {
        ...exerciseSummary(exercise),
        summary: exercise.summary,
        hints: exercise.hints,
        setupBlocks: exercise.setupBlocks,
        solution: exercise.solution,
        tasks: exercise.tasks,
        taskText: exercise.taskText,
        gotchas: exercise.gotchas,
        keyLearning: exercise.keyLearning,
        conventions: exercise.conventions,
        context: exercise.context,
        setupProse: exercise.setupProse,
        verifyBlocks: exercise.verifyBlocks,
        // Canonical content overrides remain authoritative when supplied, but
        // the published learner API always exposes the effective grader set.
        ...gradingFields,
        cleanupBlocks: exercise.cleanupBlocks,
        resources: exercise.resources,
        runnableReason: exercise.runnableReason,
        taskChecks: exercise.runnable === 'not-on-kind' ? [] : labTaskChecks(exercise).map((task) => task.title),
        taskCheckDetails: exercise.runnable === 'not-on-kind' ? [] : labTaskChecks(exercise).map((task) => actionableCheckFromCheck(task.check)),
        links: resolveExerciseLinks(exercise),
        cheatsheetHref: '/api/docs/cheatsheet/cka-cheatsheet.md',
      };
    }),
  );

  app.get('/api/mock-exams', async () => deps.content.mockExams.map((exam) => examSummary(exam)));

  app.get<{ Params: { id: string }; Querystring: { solutions?: string } }>(
    '/api/mock-exams/:id',
    async (request, reply) => {
      const exam = deps.content.mockById.get(request.params.id);
      if (!exam) return reply.code(404).send({ error: 'mock exam not found' });
      const withSolution = request.query?.solutions === '1';
      return {
        ...examSummary(exam),
        intro: exam.intro,
        questions: exam.questions.map((question) => questionFor(question, withSolution)),
      };
    },
  );

  app.post<{ Body: { examId?: string; durationMinutes?: number; exerciseNumber?: number; resumeOnly?: boolean; planPath?: number[] } }>(
    '/api/sessions',
    async (request, reply) => {
      if (!enforceLabAccess(request, reply)) return reply;
      const callerAccount = resolveOptionalStudyAccount(request);
      const matchesCallerOwnership = (candidateId: string, candidateSession?: Session | null): boolean => {
        const ownerId = resolveSessionOwnerId(candidateId, candidateSession);
        if (callerAccount !== null) {
          return ownerId === callerAccount.id;
        }
        return ownerId === null;
      };
      const body = request.body ?? {};
      let exam: { examId: string; durationMinutes: number } | undefined;
      if (body.examId) {
        const mock = deps.content.mockById.get(body.examId);
        if (!mock) return reply.code(404).send({ error: `mock exam ${body.examId} not found` });
        const override = Number(body.durationMinutes);
        exam = {
          examId: mock.id,
          durationMinutes: Number.isFinite(override) && override > 0 ? override : mock.durationMinutes,
        };
      }

      const planPath =
        !exam && Array.isArray(body.planPath)
          ? body.planPath
            .map((n) => Number(n))
            .filter((n) => Number.isInteger(n) && deps.content.byNumber.has(n))
          : undefined;

      // Plan Path guided session: spawn at most 1 session for the Plan Path
      // sequence; if one is already running/preparing or paused, focus/resume it.
      if (planPath && planPath.length > 0) {
        const existing = deps.sessions
          .list()
          .find(
            (s) =>
              s.planPath &&
              s.planPath.length > 0 &&
              (s.status === 'running' || s.status === 'preparing' || s.status === 'paused') &&
              matchesCallerOwnership(s.id, s),
          );
        if (existing) {
          if (existing.status === 'paused') {
            const resumed = await deps.sessions.resume(existing.id);
            if (resumed) {
              return reply.code(200).send(sessionView(resumed, deps.sessions.now().getTime(), currentResourceCapacity()));
            }
          } else {
            return reply.code(200).send(sessionView(existing, deps.sessions.now().getTime(), currentResourceCapacity()));
          }
        }
        const initialLab =
          body.exerciseNumber !== undefined && deps.content.byNumber.has(Number(body.exerciseNumber))
            ? Number(body.exerciseNumber)
            : planPath[0];
        let session: Session;
        try {
          session = await provisionWithMetrics(() =>
            deps.sessions.create({ exerciseNumber: initialLab, planPath, accountId: callerAccount?.id }),
          );
        } catch (error) {
          if (error instanceof SessionCapacityError) {
            return reply.code(429).send({ error: error.code, resourceCapacity: currentResourceCapacity() });
          }
          throw error;
        }
        return reply.code(201).send(sessionView(session, deps.sessions.now().getTime(), currentResourceCapacity()));
      }

      // A session can start as a single-lab practice attempt instead of a timed
      // exam; the lab panel resumes it on reload via `exerciseNumber`.
      let exerciseNumber: number | undefined;
      if (!exam && body.exerciseNumber !== undefined) {
        const number = Number(body.exerciseNumber);
        if (!deps.content.byNumber.get(number)) {
          return reply.code(404).send({ error: `exercise ${body.exerciseNumber} not found` });
        }
        exerciseNumber = number;
      }

      // Resume-before-spawn: when the client opens a lab for which a paused
      // session already exists, resume the newest surviving one instead of
      // provisioning a second control plane. If `resumeOnly` is set and no
      // paused match exists, respond 404.
      if (!exam && exerciseNumber !== undefined) {
        const pausedIds: string[] = deps.store
          ? deps.store
            .listSessions({ kind: 'exercise', status: ['paused'], exerciseNumber })
            .filter((r) => matchesCallerOwnership(r.id, deps.sessions.get(r.id)))
            .map((r) => r.id)
          : deps.sessions
            .list()
            .filter((s) => s.status === 'paused' && s.exerciseNumber === exerciseNumber && matchesCallerOwnership(s.id, s))
            .map((s) => s.id);
        if (pausedIds.length > 1) {
          request.log.warn(
            { exerciseNumber, pausedIds, chosen: pausedIds[0] },
            'multiple paused sessions found for exercise; resuming newest',
          );
        }
        for (const candidateId of pausedIds) {
          const resumed = await deps.sessions.resume(candidateId);
          if (resumed) {
            return reply.code(200).send(sessionView(resumed, deps.sessions.now().getTime(), currentResourceCapacity()));
          }
        }
        if (body.resumeOnly) {
          return reply.code(404).send({ error: `no paused session for exercise ${exerciseNumber}` });
        }
      }

      let session: Session;
      try {
        session = await provisionWithMetrics(() =>
          deps.sessions.create({ exam, exerciseNumber, accountId: callerAccount?.id }),
        );
      } catch (error) {
        if (error instanceof SessionCapacityError) {
          return reply.code(429).send({ error: error.code, resourceCapacity: currentResourceCapacity() });
        }
        throw error;
      }
      return reply.code(201).send(sessionView(session, deps.sessions.now().getTime(), currentResourceCapacity()));
    },
  );

  // ---- Practice session table (SPEC 2) -------------------------------------

  /** List durable sessions, newest activity first, with optional kind/status/exercise filters. */
  app.get<{ Querystring: { kind?: string; status?: string | string[]; exerciseNumber?: string } }>(
    '/api/sessions',
    async (request) => {
      const q = request.query ?? {};
      const filter: SessionFilter = {};
      if (q.kind === 'exam' || q.kind === 'exercise') {
        filter.kind = q.kind;
      } else if (q.kind !== undefined && q.kind !== '') {
        return { sessions: [] };
      }

      if (q.status !== undefined && q.status !== '') {
        const rawList = Array.isArray(q.status) ? q.status : [q.status];
        const parsed = rawList
          .flatMap((item) => item.split(','))
          .map((item) => item.trim())
          .filter((item): item is SessionStatus => VALID_SESSION_STATUSES.has(item as SessionStatus));
        if (parsed.length === 0) return { sessions: [] };
        filter.status = parsed;
      }

      if (q.exerciseNumber !== undefined && q.exerciseNumber !== '') {
        const ex = Number(q.exerciseNumber);
        if (!Number.isInteger(ex)) return { sessions: [] };
        filter.exerciseNumber = ex;
      }

      const callerAccount = resolveOptionalStudyAccount(request);
      if (deps.store) {
        const durableStore = deps.store;
        const storeForSessions = callerAccount ? accountStore(callerAccount.id) : durableStore;
        const nowMs = deps.sessions.now().getTime();
        const capacity = currentResourceCapacity();
        const rows = callerAccount
          ? storeForSessions.listSessions(filter)
          : deps.store
            .listSessions(filter)
            .filter((row) => resolveSessionOwnerId(row.id, deps.sessions.get(row.id)) === null);
        return {
          sessions: rows.map((row) =>
            sessionSummaryWire(
              row,
              deps.sessions.get(row.id)?.planPath ??
              durableStore.getLearnerState<number[]>(`session:planPath:${row.id}`) ??
              storeForSessions.getLearnerState<number[]>(`session:planPath:${row.id}`) ??
              null,
              deps.sessions.get(row.id)?.title ??
              storeForSessions.getLearnerState<string>(`session:title:${row.id}`) ??
              null,
              nowMs,
              capacity,
            ),
          ),
        };
      }

      const mem = deps.sessions
        .list()
        .filter((s) => {
          const ownerId = resolveSessionOwnerId(s.id, s);
          return callerAccount ? ownerId === callerAccount.id : ownerId === null;
        })
        .map((s): import('./store.ts').SessionRow => ({
          id: s.id,
          kind: s.exam || s.pendingExam ? 'exam' : 'exercise',
          examId: s.exam?.examId ?? s.pendingExam?.examId ?? null,
          exerciseNumber: s.exerciseNumber ?? null,
          status: s.status,
          clusterName: s.cluster.name,
          createdAt: s.createdAt,
          startedAt: s.createdAt,
          finishedAt: null,
          updatedAt: s.createdAt,
        }))
        .filter((row) => (!filter.kind || row.kind === filter.kind))
        .filter((row) => (!filter.status || filter.status.includes(row.status)))
        .filter((row) => (filter.exerciseNumber === undefined || row.exerciseNumber === filter.exerciseNumber))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        sessions: mem.map((row) =>
          sessionSummaryWire(
            row,
            deps.sessions.get(row.id)?.planPath ?? null,
            deps.sessions.get(row.id)?.title ?? null,
            deps.sessions.now().getTime(),
            currentResourceCapacity(),
          ),
        ),
      };
    },
  );

  app.patch<{ Params: { id: string }; Body: { exerciseNumber?: number } }>(
    '/api/sessions/:id',
    async (request, reply) => {
      if (!enforceLabAccess(request, reply)) return reply;
      const exerciseNumber = Number(request.body?.exerciseNumber);
      if (!Number.isInteger(exerciseNumber) || exerciseNumber <= 0) {
        return reply.code(400).send({ error: 'exerciseNumber must be a positive integer' });
      }
      const updated = deps.sessions.setExercise(request.params.id, exerciseNumber);
      if (!updated) return reply.code(404).send({ error: 'session not found' });
      const subpath = resolveSessionWorkspaceSubpath(updated);
      if (subpath) terminalSandboxManager.setWorkspaceSubpath(updated.id, subpath);
      const handles = activePtys.get(updated.id);
      if (handles) {
        for (const handle of handles) {
          handle.switchWorkspace({
            workspaceSubpath: subpath,
            hostWorkspaceDir: updated.workspaceDir,
          });
        }
      }
      return sessionView(updated, deps.sessions.now().getTime(), currentResourceCapacity());
    },
  );

  const handlePause = async (request: { params: { id: string } }, reply: import('fastify').FastifyReply) => {
    if (!enforceLabAccess(request as import('fastify').FastifyRequest, reply)) return reply;
    await closeActiveSessionTerminals(request.params.id, 1000, 'SESSION_PAUSED');
    await terminalSandboxManager.reapSessionContainer(request.params.id);
    const paused = await deps.sessions.pause(request.params.id);
    if (!paused) return reply.code(404).send({ error: 'session not found' });
    return sessionView(paused, deps.sessions.now().getTime(), currentResourceCapacity());
  };

  const handleResume = async (request: import('fastify').FastifyRequest<{ Params: { id: string } }>, reply: import('fastify').FastifyReply) => {
    if (!enforceLabAccess(request, reply)) return reply;
    const resumed = await deps.sessions.resume(request.params.id);
    if (!resumed) return reply.code(404).send({ error: 'session not found' });
    return sessionView(resumed, deps.sessions.now().getTime(), currentResourceCapacity());
  };

  /** Pause a live session: detach, persist `paused`, keep the cluster running. */
  app.post<{ Params: { id: string } }>('/api/sessions/:id/pause', handlePause);
  app.post<{ Params: { id: string } }>('/api/session/:id/pause', handlePause);
  app.post<{ Params: { id: string } }>('/api/session/pause/:id', handlePause);

  /** Resume a paused session: reattach to the same cluster, no new control plane. */
  app.post<{ Params: { id: string } }>('/api/sessions/:id/resume', handleResume);
  app.post<{ Params: { id: string } }>('/api/session/:id/resume', handleResume);
  app.post<{ Params: { id: string } }>('/api/session/resume/:id', handleResume);

  const handleRecoverInterrupted = async (request: import('fastify').FastifyRequest<{ Params: { id: string } }>, reply: import('fastify').FastifyReply) => {
    if (!enforceLabAccess(request, reply)) return reply;
    const active = deps.sessions.get(request.params.id);
    if (!assertCallerOwnsSession(request, reply, request.params.id, active)) return reply;
    const recovered = await deps.sessions.recoverInterrupted(request.params.id);
    if (!recovered) return reply.code(410).send({ error: 'SESSION_UNAVAILABLE', message: 'This session no longer has a surviving cluster. Start a new lab to continue.' });
    return sessionView(recovered, deps.sessions.now().getTime(), currentResourceCapacity());
  };
  app.post<{ Params: { id: string } }>('/api/sessions/:id/recover', handleRecoverInterrupted);

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    if (!enforceLabAccess(request, reply)) return reply;
    const session = await deps.sessions.getOrRehydrate(request.params.id);
    if (session) return sessionView(session, deps.sessions.now().getTime(), currentResourceCapacity());

    // A live session that isn't in memory died in a previous process. Report
    // its durable `interrupted` status so the client can offer a restart rather
    // than treating the id as unknown.
    const row = deps.store?.getSession(request.params.id);
    if (row?.status === 'interrupted') {
      return {
        id: row.id,
        cluster: row.clusterName,
        context: row.clusterName ? `kind-${row.clusterName}` : null,
        createdAt: row.createdAt,
        exam: null,
        prep: null,
        interrupted: true,
      };
    }
    return reply.code(404).send({ error: 'session not found' });
  });

  /**
   * Exam seeding progress plus the exam once the clock has started. Lets the
   * client show "preparing environment" and only begin the timer after the
   * broken cluster is fully seeded.
   */
  app.get<{ Params: { id: string } }>('/api/sessions/:id/prep', async (request, reply) => {
    if (!enforceLabAccess(request, reply)) return reply;
    const session = deps.sessions.get(request.params.id);
    if (!session) return reply.code(404).send({ error: 'session not found' });
    const now = deps.sessions.now().getTime();
    return {
      sessionId: session.id,
      prep: session.prep ?? null,
      exam: session.exam ? examStatus(session.exam, now) : null,
    };
  });

  const handleDelete = async (request: { params: { id: string } }, reply: import('fastify').FastifyReply) => {
    if (!enforceLabAccess(request as import('fastify').FastifyRequest, reply)) return reply;
    const sessionId = request.params.id;
    deletingSessions.add(sessionId);
    try {
      terminalAdminController.clearSession(sessionId);
      sessionStrikes.delete(sessionId);
      await closeActiveSessionTerminals(sessionId, 1000, 'SESSION_DELETED');
      await terminalSandboxManager.teardownSessionSandbox(sessionId);
      const removed = await deps.sessions.destroy(sessionId);
      if (!removed) return reply.code(404).send({ error: 'session not found' });
      return { deleted: true };
    } finally {
      sessionOpenSeq.delete(sessionId);
      deletingSessions.delete(sessionId);
    }
  };
  app.delete<{ Params: { id: string } }>('/api/sessions/:id', handleDelete);
  app.delete<{ Params: { id: string } }>('/api/session/:id', handleDelete);

  // ---- Break-Glass Terminal Admin Override (Layer 3, CWE-798 / TSB-EDGE-05) -

  const checkSessionOwnershipForAdminRoute = (
    sessionId: string,
    callerAccountId: string | null,
  ): boolean => {
    const live = deps.sessions.get(sessionId);
    const durable = deps.store?.getSession(sessionId);
    if (!live && !durable) return false;
    const ownerAccountId = durable?.accountId ?? null;
    if (publicBind || Boolean(boundary)) {
      if (!callerAccountId || !isOwnedSession({ accountId: ownerAccountId }, callerAccountId)) {
        return false;
      }
      return true;
    }
    if (ownerAccountId && callerAccountId && ownerAccountId !== callerAccountId) {
      return false;
    }
    if (ownerAccountId && !callerAccountId) {
      return false;
    }
    return true;
  };

  app.post<{ Params: { id: string }; Body: { overrideId?: unknown; token?: unknown; command?: unknown; commandHash?: unknown } }>(
    '/api/sessions/:id/terminal-admin-unlock',
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!enforceLocalCsrf(request, reply)) return reply;

      const sessionId = request.params.id;
      const authAccount = await requireAdmin(request, reply);
      if (!authAccount) return reply;

      if (!checkSessionOwnershipForAdminRoute(sessionId, authAccount?.id ?? null)) {
        return reply.code(404).send({ error: 'session not found' });
      }
      const body = request.body ?? {};
      if (typeof body.token !== 'string' || typeof body.command !== 'string') return reply.code(400).send({ error: 'TOKEN_AND_COMMAND_REQUIRED' });
      const commandHash = sha256Hex(body.command);
      if (body.commandHash !== undefined && body.commandHash !== commandHash) return reply.code(400).send({ error: 'COMMAND_HASH_MISMATCH' });
      const context = deriveOverrideContext(authAccount.id, sessionId);
      const row = typeof body.overrideId === 'string' ? deps.store?.getAdminOverride?.(body.overrideId) : null;
      if (!context || !row || row.sessionId !== sessionId || row.environment !== context.environment || row.labId !== context.labId || row.commandHash !== commandHash) return reply.code(403).send({ error: 'OVERRIDE_SCOPE_MISMATCH' });
      if (row.status !== 'confirmed' || Date.parse(row.expiresAt) <= Date.now()) return reply.code(401).send({ error: 'INVALID_OR_REPLAYED_OVERRIDE_TOKEN' });
      if (!terminalAdminController.isConfigured()) return reply.code(context.environment === 'production' ? 423 : 403).send({ error: 'ADMIN_OVERRIDE_DISABLED' });
      if (context.environment === 'production' && terminalRuntimeEnv.CKA_TERMINAL_ADMIN_BREAK_GLASS !== 'true') return reply.code(423).send({ error: 'PRODUCTION_BREAK_GLASS_DISABLED' });
      const consumed = deps.store?.consumeAdminOverride?.(row.id, sha256Hex(body.token), { actorAccountId: authAccount.id, environment: context.environment, labId: context.labId ?? '', sessionId, commandHash });
      if (!consumed) return reply.code(401).send({ error: 'INVALID_OR_REPLAYED_OVERRIDE_TOKEN' });
      await auditAdmin(authAccount, 'terminal_override_activated', 'terminal_override', row.id, { actorAccountId: authAccount.id, environment: context.environment, labId: context.labId, sessionId, commandHash, outcome: 'activated', activatedAt: new Date().toISOString() });
      if (deps.neonStoreSync) {
        try {
          await deps.neonStoreSync.flush(requestContexts.get(request));
        } catch {
          return reply.code(503).send({ error: 'ADMIN_OVERRIDE_PERSISTENCE_FAILED' });
        }
      }
      const result = terminalAdminController.activateSession(sessionId, () => broadcastAdminOverride(sessionId));
      emitTerminalAudit({ event: 'terminal_admin_override_unlocked', sessionId, expiresAt: result.expiresAt });
      broadcastAdminOverride(sessionId);
      return reply.code(200).send({
        active: true,
        available: true,
        expiresAt: result.expiresAt,
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/terminal-admin-lock',
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!enforceLocalCsrf(request, reply)) return reply;

      const sessionId = request.params.id;
      const authAccount = await requireAdmin(request, reply);
      if (!authAccount) return reply;

      if (!checkSessionOwnershipForAdminRoute(sessionId, authAccount?.id ?? null)) {
        await auditAdmin(authAccount, 'terminal_override_lock_denied', 'terminal_override', sessionId, { outcome: 'denied', reason: 'ownership_mismatch' });
        return reply.code(404).send({ error: 'session not found' });
      }
      if (!terminalAdminController.isConfigured()) {
        await auditAdmin(authAccount, 'terminal_override_lock_denied', 'terminal_override', sessionId, { outcome: 'denied', reason: 'admin_override_disabled' });
        return reply.code(403).send({ error: 'ADMIN_OVERRIDE_DISABLED' });
      }
      terminalAdminController.lockSession(sessionId);
      await auditAdmin(authAccount, 'terminal_override_locked', 'terminal_override', sessionId, { outcome: 'locked', sessionId });
      emitTerminalAudit({
        event: 'terminal_admin_override_locked',
        sessionId,
      });
      broadcastAdminOverride(sessionId);
      return reply.code(200).send({
        active: false,
        available: true,
        expiresAt: null,
      });
    },
  );

  /**
   * End an exam attempt. The server owns the deadline: a `manual` submit that
   * lands after time is recorded as `timeout`, and a repeat submit returns the
   * first outcome unchanged.
   *
   * Submitting grades **every** question against the live cluster, sums the
   * results into a total score, persists the attempt to history and returns the
   * full breakdown, so the client never has to request each grade separately.
   */
  app.post<{ Params: { id: string }; Body: { reason?: SubmitReason } }>(
    '/api/sessions/:id/submit',
    async (request, reply) => {
      if (!enforceLabAccess(request, reply)) return reply;
      const session = deps.sessions.get(request.params.id);
      if (!session) return reply.code(404).send({ error: 'session not found' });
      if (!session.exam) return reply.code(409).send({ error: 'session has no exam attempt' });

      const now = deps.sessions.now().getTime();
      const reason: SubmitReason = request.body?.reason === 'timeout' ? 'timeout' : 'manual';
      const alreadySubmitted = session.exam.submittedAt !== undefined;
      session.exam = submitExam(session.exam, reason, now);

      // Grade everything now (idempotent: a repeat submit re-grades the same
      // cluster and returns the same result). The breakdown is returned even on
      // a repeat submit so the client can always render the review screen.
      let result: Awaited<ReturnType<typeof gradeExamAttempt>>;
      try {
        result = await gradeExamAttempt(
          deps,
          session,
          now,
          !alreadySubmitted,
          resolveOptionalStudyAccount(request)?.id,
        );
      } catch (err) {
        metrics.recordExamGrade('exam', 'error');
        throw err;
      }
      metrics.recordExamGrade('exam', result.passed ? 'passed' : 'failed');

      // A submitted exam is terminal — persist `completed` + `finished_at` so
      // the session row on disk matches the in-memory attempt.
      deps.sessions.markCompleted(session.id);

      return {
        sessionId: session.id,
        exam: examStatus(session.exam, now),
        alreadySubmitted,
        attemptId: result.attemptId,
        score: result.score,
        passingScore: result.passingScore,
        passed: result.passed,
        questionResults: result.questionResults,
      };
    },
  );

  // The graded review for an already-submitted exam (a reload of the attempt
  // re-grades the same cluster idempotently; it never writes a second row).
  app.get<{ Params: { id: string } }>('/api/sessions/:id/submit', async (request, reply) => {
    if (!enforceLabAccess(request, reply)) return reply;
    const session = deps.sessions.get(request.params.id);
    if (!session) return reply.code(404).send({ error: 'session not found' });
    if (!session.exam || session.exam.submittedAt === undefined) {
      return reply.code(409).send({ error: 'session is not submitted' });
    }
    const now = deps.sessions.now().getTime();
    const result = await gradeExamAttempt(deps, session, now, false);
    return {
      sessionId: session.id,
      exam: examStatus(session.exam, now),
      alreadySubmitted: true,
      attemptId: result.attemptId,
      score: result.score,
      passingScore: result.passingScore,
      passed: result.passed,
      questionResults: result.questionResults,
    };
  });

  /**
   * Reveal a single question's solution mid-exam. Allowed only while the
   * attempt is live; the reveal is recorded so a reload still reports it.
   */
  app.post<{ Params: { id: string }; Body: { questionNumber?: number } }>(
    '/api/sessions/:id/reveal',
    async (request, reply) => {
      if (!enforceLabAccess(request, reply)) return reply;
      const session = deps.sessions.get(request.params.id);
      if (!session) return reply.code(404).send({ error: 'session not found' });
      if (!session.exam) return reply.code(409).send({ error: 'session has no exam attempt' });
      if (session.exam.submittedAt !== undefined) {
        return reply.code(409).send({ error: 'cannot reveal after submit' });
      }

      const questionNumber = Number(request.body?.questionNumber);
      const exam = deps.content.mockById.get(session.exam.examId);
      const question = exam?.questions.find((item) => item.number === questionNumber);
      if (!exam || !question) {
        return reply.code(404).send({ error: `exam question ${questionNumber} not found` });
      }

      const now = deps.sessions.now().getTime();
      session.exam = revealQuestion(session.exam, questionNumber);
      return {
        sessionId: session.id,
        exam: examStatus(session.exam, now),
        questionNumber,
        solution: question.solution ?? null,
      };
    },
  );

  app.post<{ Params: { id: string }; Body: { exerciseNumber?: number } }>(
    '/api/sessions/:id/setup',
    async (request, reply) => {
      if (!enforceLabAccess(request, reply)) return reply;
      const session = deps.sessions.get(request.params.id);
      if (!session) return reply.code(404).send({ error: 'session not found' });

      const number = Number(request.body?.exerciseNumber);
      const exercise = effectiveExercise(number);
      if (!exercise) return reply.code(404).send({ error: `exercise ${number} not found` });

      return setupExercise(exercise, session.client);
    },
  );

  app.post<{ Params: { id: string }; Body: { exerciseNumber?: number; questionNumber?: number } }>(
    '/api/sessions/:id/grade',
    async (request, reply) => {
      if (!enforceLabAccess(request, reply)) return reply;
      const session = deps.sessions.get(request.params.id);
      if (!session) return reply.code(404).send({ error: 'session not found' });

      const questionNumber = Number(request.body?.questionNumber);
      if (Number.isFinite(questionNumber) && questionNumber > 0) {
        const checkSet = authoredExamCheckSet(questionNumber);
        if (!checkSet) return reply.code(404).send({ error: `exam question ${questionNumber} not found` });
        try {
          const report = await gradeCheckSet(checkSet, session.client);
          const passed = report.total > 0 && report.passed === report.total;
          metrics.recordExamGrade('exam', passed ? 'passed' : 'failed');
          return report;
        } catch (err) {
          metrics.recordExamGrade('exam', 'error');
          throw err;
        }
      }

      const number = Number(request.body?.exerciseNumber);
      const exercise = effectiveExercise(number);
      if (!exercise) return reply.code(404).send({ error: `exercise ${number} not found` });
      if (exercise.runnable === 'not-on-kind') {
        return reply.code(409).send({ error: 'LAB_UNSUPPORTED', message: exercise.runnableReason ?? 'This lab is not supported on kind.' });
      }

      let report: import('./grader/types.ts').GradeReport;
      try {
        const checkSet = checkSetFor(exercise);
        const gradingClient = expectedExitClient(session.client, checkSet.checks);
        report = await gradeCheckSet(checkSet, gradingClient, { priorPassed: session.checkVerdicts });
        for (const result of report.results) if (result.passed) {
          const check = checkSet.checks.find((candidate) => candidate.id === result.id);
          if (check?.phase === 'live') (session.checkVerdicts ??= {})[result.id] = true;
        }
      } catch (err) {
        metrics.recordExamGrade('exercise', 'error');
        throw err;
      }
      const passed = report.total > 0 && report.passed === report.total;
      metrics.recordExamGrade('exercise', passed ? 'passed' : 'failed');
      await persistExerciseAttempt(
        deps,
        session,
        exercise,
        report,
        deps.sessions.now().getTime(),
        resolveOptionalStudyAccount(request)?.id,
        () => recordStorageError(deps.neonStoreSync ? 'neon' : 'sqlite', 'other'),
      );
      return report;
    },
  );

  /**
   * Verify a single task of a question or lab against the live cluster.
   *
   * Stateless about gating: it runs exactly the check at `index` and reports
   * its verdict. Precheck (read-only "am I already correct?") and the gated
   * "Check task" button both call this; neither the row order nor which rows
   * are unlocked is decided here — that is client-side.
   */
  app.post<{
    Params: { id: string };
    Body: { questionNumber?: number; exerciseNumber?: number; index?: number };
  }>('/api/sessions/:id/verify-task', async (request, reply) => {
    if (!enforceLabAccess(request, reply)) return reply;
    const session = deps.sessions.get(request.params.id);
    if (!session) return reply.code(404).send({ error: 'session not found' });

    const index = Number(request.body?.index);
    if (!Number.isInteger(index) || index < 0) {
      return reply.code(404).send({ error: `task ${String(request.body?.index)} not found` });
    }

    const questionNumber = Number(request.body?.questionNumber);
    let tasks: TaskCheck[] | undefined;
    if (Number.isFinite(questionNumber) && questionNumber > 0) {
      tasks = examTaskChecks(questionNumber);
      if (!tasks) return reply.code(404).send({ error: `exam question ${questionNumber} not found` });
    } else {
      const number = Number(request.body?.exerciseNumber);
      const exercise = effectiveExercise(number);
      if (!exercise) return reply.code(404).send({ error: `exercise ${number} not found` });
      if (exercise.runnable === 'not-on-kind') {
        return reply.code(409).send({ error: 'LAB_UNSUPPORTED', message: exercise.runnableReason ?? 'This lab is not supported on kind.' });
      }
      tasks = labTaskChecks(exercise);
    }

    const task = tasks[index];
    if (!task) return reply.code(404).send({ error: `task ${index} not found` });

    const verdict = await runSingleCheck(task.check, expectedExitClient(session.client, [task.check]));
    if (verdict.passed && task.check.phase === 'live') (session.checkVerdicts ??= {})[task.check.id] = true;
    const payload: TaskVerifyResult = {
      index,
      title: task.title,
      passed: verdict.passed,
      command: verdict.command,
      observed: verdict.observed,
      expected: verdict.expected,
    };
    if (task.check.hint) payload.hint = task.check.hint;
    return payload;
  });

  const resolveSessionWorkspaceSubpath = (session: Session): string | undefined => {
    if (typeof deps.sessions.resolveWorkspaceSubpath === 'function') {
      return deps.sessions.resolveWorkspaceSubpath(session);
    }
    const ex =
      session.exerciseNumber !== undefined
        ? effectiveExercise(session.exerciseNumber)
        : undefined;
    return deriveWorkspaceSubpath({
      workspaceSubpath: session.workspaceSubpath,
      workspaceDir: session.workspaceDir,
      exerciseNumber: session.exerciseNumber ?? null,
      exerciseTitle: ex?.title ?? null,
      examId: session.exam?.examId ?? session.pendingExam?.examId ?? null,
      createdAt: session.createdAt,
      sessionId: session.id,
    });
  };

  interface ActiveTerminalHandle {
    pty: PtyProcessLike;
    mode: 'container' | 'host' | 'preview';
    isInNodeShell: () => boolean;
    switchWorkspace: (params: { workspaceSubpath?: string; hostWorkspaceDir?: string }) => void;
    closeAndCleanup: (closeCode: number, closeReason: string) => Promise<void>;
  }

  // ---- Terminal WebSocket -------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: TERMINAL_MAX_PAYLOAD_BYTES });
  const activePtys = new Map<string, Set<ActiveTerminalHandle>>();
  const pendingPtyCleanups = new Map<string, Set<Promise<void>>>();
  const sessionOpenSeq = new Map<string, number>();
  const sessionOpenChains = new Map<string, Promise<void>>();
  const deletingSessions = new Set<string>();
  const activeTerminalConnections = new Map<string, number>();
  const sessionStrikes = new Map<string, number>();

  const runSerializedSessionOpen = <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = sessionOpenChains.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    sessionOpenChains.set(sessionId, tail);
    void tail.finally(() => {
      if (sessionOpenChains.get(sessionId) === tail) {
        sessionOpenChains.delete(sessionId);
      }
    });
    return next;
  };

  const drainPendingPtyCleanups = async (sessionId: string): Promise<void> => {
    while (true) {
      const cleanups = pendingPtyCleanups.get(sessionId);
      if (!cleanups || cleanups.size === 0) break;
      const snapshot = [...cleanups];
      await Promise.all(snapshot.map((p) => p.catch(() => { })));
      const remaining = pendingPtyCleanups.get(sessionId);
      if (!remaining || snapshot.every((p) => !remaining.has(p))) {
        if (!remaining || remaining.size === 0) break;
      } else {
        break;
      }
    }
  };

  const closeActiveSessionTerminals = async (
    sessionId: string,
    code: number,
    reason: string,
  ): Promise<void> => {
    // Supersede any in-flight or queued WS open for this sessionId immediately.
    sessionOpenSeq.set(sessionId, (sessionOpenSeq.get(sessionId) ?? 0) + 1);

    const closeAttached = async (): Promise<void> => {
      const handles = activePtys.get(sessionId);
      if (handles) {
        await Promise.all(
          [...handles].map((handle) => handle.closeAndCleanup(code, reason).catch(() => { })),
        );
      }
      const sockets = activeTerminalSockets.get(sessionId);
      if (sockets) {
        for (const entry of [...sockets]) {
          try {
            if (entry.ws.readyState === entry.ws.OPEN || entry.ws.readyState === entry.ws.CONNECTING) {
              entry.ws.close(code, reason);
            }
          } catch {
            // Ignore close errors on already-closing sockets.
          }
        }
      }
      await drainPendingPtyCleanups(sessionId);
    };

    await closeAttached();

    // Serialize teardown against any in-flight `sessionOpenChains` (e.g., an
    // open currently awaiting `prepareLaunch` / `docker create` / `createPty`)
    // so it observes the bumped sequence / deletion state, aborts cleanly, and
    // reaps any container it created BEFORE `teardownSessionSandbox` runs.
    while (true) {
      const inFlightOpen = sessionOpenChains.get(sessionId);
      if (!inFlightOpen) break;
      await inFlightOpen.catch(() => { });
      await closeAttached();
      if (sessionOpenChains.get(sessionId) === inFlightOpen) break;
    }
  };

  interface TrackedTerminalSocket {
    ws: WebSocket;
    accountId: string | null;
    available: boolean;
  }
  const activeTerminalSockets = new Map<string, Set<TrackedTerminalSocket>>();

  const emitTerminalAudit = (record: Record<string, unknown>): void => {
    const rawPayload: Record<string, unknown> = {
      env: metricsConfig.environment,
      level: 'warn',
      ...record,
    };
    const redacted = redactForLoki(rawPayload, extraRedactionSecrets) as Record<string, unknown>;
    deps.terminalPolicyAuditLog?.(redacted);
    if (lokiShipper) {
      lokiShipper.enqueue(redacted);
      lokiShipper.triggerAsyncFlush();
      return;
    }
    // SRE P1-2: On EC2 Production (`lokiShipper === null`, where Grafana Alloy
    // tails systemd `journald` stdout/stderr), emit the redacted JSON audit
    // record so Production terminal policy & admin override events are never dropped.
    if (deps.logger) {
      app.log.info(redacted, String(redacted.event ?? 'terminal_audit'));
      return;
    }
    if (
      deps.terminalAuditStdout ||
      publicBind ||
      Boolean(boundary) ||
      metricsConfig.environment === 'production'
    ) {
      const writeLine = deps.terminalAuditStdout ?? ((line: string) => process.stdout.write(line));
      try {
        writeLine(`${JSON.stringify(redacted)}\n`);
      } catch {
        // Never fail terminal handling on audit sink write error.
      }
    }
  };

  const broadcastAdminOverride = (sessionId: string): void => {
    const entries = activeTerminalSockets.get(sessionId);
    if (!entries) return;
    for (const entry of entries) {
      if (entry.ws.readyState !== entry.ws.OPEN) continue;
      const state = terminalAdminController.getOverrideState(sessionId, entry.available);
      try {
        entry.ws.send(makeTerminalAdminOverrideFrame(state));
      } catch {
        // Ignore send errors on closing sockets.
      }
    }
  };

  const closeTerminalSocketsForLockout = async (
    sessionId: string,
    accountId: string,
  ): Promise<void> => {
    const affectedSessions = new Set<string>([sessionId]);
    for (const [sid, entries] of activeTerminalSockets.entries()) {
      for (const entry of [...entries]) {
        if (sid === sessionId || (accountId && entry.accountId === accountId)) {
          affectedSessions.add(sid);
          try {
            if (entry.ws.readyState === entry.ws.OPEN || entry.ws.readyState === entry.ws.CONNECTING) {
              entry.ws.close(1008, 'ADMIN_UNLOCK_LOCKOUT');
            }
          } catch {
            // Ignore close errors.
          }
        }
      }
    }
    for (const sid of affectedSessions) {
      await terminalSandboxManager.reapSessionContainer(sid);
    }
  };

  const openTerminal = async (
    socket: WebSocket,
    session: Session,
    authInfo: ReturnType<typeof resolveAuthenticatedAccount> = null,
    resolvedOwnerAccountId: string | null = null,
    liveAdminAuthorized = false,
  ): Promise<void> => {
    let socketClosedBeforeAttach = socket.readyState !== socket.OPEN;
    socket.once('close', () => {
      socketClosedBeforeAttach = true;
    });

    const untrack = deps.sessions.attachSocket(session.id, socket);
    socket.on('close', untrack);

    // QA P1-1: Use `resolvedOwnerAccountId` captured inside `neonStoreSync.runWithRequest(...)`
    // during upgrade auth so Production/Preview Neon mode does NOT lose ownership outside
    // the AsyncLocalStorage request context.
    const ownerAccountId =
      resolvedOwnerAccountId ??
      (deps.neonStoreSync ? null : deps.store?.getSession(session.id)?.accountId ?? null);
    const callerAccountId = authInfo?.account.id ?? null;
    const callerEmail = authInfo?.account.email ?? null;
    const ownsSessionForOverride =
      publicBind || Boolean(boundary)
        ? Boolean(callerAccountId && ownerAccountId && ownerAccountId === callerAccountId)
        : Boolean(callerAccountId && (!ownerAccountId || ownerAccountId === callerAccountId));
    const adminAvailable =
      terminalAdminController.isConfigured() &&
      liveAdminAuthorized &&
      ownsSessionForOverride;
    let adminCapabilityValid = liveAdminAuthorized;
    const revokeAdminCapability = (): void => {
      adminCapabilityValid = false;
      // Revocation is idempotent and must happen before the failed lookup is
      // surfaced to the socket. This prevents an already-active override from
      // surviving an authoritative Neon outage until its normal TTL expires.
      terminalAdminController.lockSession(session.id);
    };
    const revalidateTerminalCapability = async (): Promise<boolean> => {
      if (authInfo?.account.provider !== 'neon_auth') return true;
      if (!deps.neonAuthUserLookup) {
        revokeAdminCapability();
        return false;
      }
      const capabilityKey = `${authInfo.account.providerSub}:${authInfo.account.id}`;
      const now = monotonicNowMs();
      const cached = terminalCapabilityCache.get(capabilityKey);
      if (cached && cached.expiresAt > now) {
        if (adminCapabilityValid && !cached.admin) {
          terminalCapabilityCache.delete(capabilityKey);
          revokeAdminCapability();
          return false;
        }
        return cached.allowed;
      }
      try {
        const live = await deps.neonAuthUserLookup(authInfo.account.providerSub, authInfo.account.email);
        if (!live) {
          revokeAdminCapability();
          return false;
        }
        const liveEmail = typeof live.email === 'string' ? live.email.trim().toLowerCase() : '';
        const liveRole = live.role ?? null;
        const liveBanned = live.banned === true;
        const liveAdmin = liveRole === 'admin' && !liveBanned && terminalAdminController.isAdminEmail(liveEmail);
        if (adminCapabilityValid && !liveAdmin) {
          revokeAdminCapability();
          return false;
        }
        const liveAccount = { ...authInfo.account, email: liveEmail || authInfo.account.email, role: liveRole, banned: liveBanned };
        const allowed = isLabApprovedAccount(liveAccount);
        terminalCapabilityCache.set(capabilityKey, {
          expiresAt: now + TERMINAL_CAPABILITY_CACHE_TTL_MS,
          allowed,
          admin: liveAdmin,
        });
        if (!allowed) revokeAdminCapability();
        return allowed;
      } catch {
        terminalCapabilityCache.delete(capabilityKey);
        revokeAdminCapability();
        return false;
      }
    };

    const trackedEntry: TrackedTerminalSocket = {
      ws: socket,
      accountId: callerAccountId,
      available: adminAvailable,
    };
    let trackedSet = activeTerminalSockets.get(session.id);
    if (!trackedSet) {
      trackedSet = new Set();
      activeTerminalSockets.set(session.id, trackedSet);
    }
    trackedSet.add(trackedEntry);
    socket.once('close', () => {
      trackedSet?.delete(trackedEntry);
      if (trackedSet?.size === 0) activeTerminalSockets.delete(session.id);
    });

    const terminalSocket: TerminalSocket = {
      send: (data) => {
        if (socket.readyState === socket.OPEN) {
          socket.send(data);
        }
      },
      close: (code?: number, reason?: string) => {
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
          if (code !== undefined) socket.close(code, reason);
          else socket.close();
        }
      },
      onMessage: (handler) => {
        const rateLimiter = new TerminalWsRateLimiter(wsRateLimitConfig, monotonicNowMs);
        let rateLimitAuditEmitted = false;
        const onWsMessage = async (data: import('ws').RawData) => {
          const payloadByteLength = wsRawDataByteLength(data);
          if (payloadByteLength > TERMINAL_MAX_PAYLOAD_BYTES) {
            socket.off('message', onWsMessage);
            metrics.recordWsRejection('payload_too_large');
            if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
              socket.close(1009, TERMINAL_WS_CLOSE_REASONS.PAYLOAD_TOO_LARGE);
            }
            return;
          }
          const decision = rateLimiter.consume(payloadByteLength);
          if (!decision.allowed) {
            if (!rateLimitAuditEmitted) {
              rateLimitAuditEmitted = true;
              metrics.recordWsRejection('message_limit');
              emitTerminalAudit({
                event: 'terminal_ws_rate_limited',
                reason: 'message_limit',
                limitKind: decision.limitKind,
                sessionId: session.id,
                accountId: callerAccountId,
              });
            }
            return;
          }
          const payload = Buffer.isBuffer(data)
            ? data
            : Array.isArray(data)
              ? Buffer.concat(data)
              : Buffer.from(data);
          if (!(await revalidateTerminalCapability())) {
            metrics.recordWsRejection('unauthorized');
            socket.close(1008, TERMINAL_WS_CLOSE_REASONS.ADMIN_REVALIDATION_REQUIRED);
            return;
          }
          handler(payload.toString());
        };
        socket.on('message', onWsMessage);
      },
      onClose: (handler) => socket.on('close', handler),
    };

    let lastPrefilterBlock: { command: string; at: number } | null = null;

    const handlePolicyEvent = (
      rawCommand: string,
      decision: Extract<TerminalPolicyDecision, { action: 'warning' | 'blocked' }>,
      source: 'prefilter' | 'debug_trap' | 'shim' | 'ssh',
    ): void => {
      const normalizedCmd = rawCommand.trim();
      const now = Date.now();
      if (source === 'prefilter' && decision.severity === 'blocked') {
        lastPrefilterBlock = { command: normalizedCmd, at: now };
      } else if (
        (source === 'debug_trap' || source === 'shim') &&
        lastPrefilterBlock &&
        now - lastPrefilterBlock.at < 1_500 &&
        (lastPrefilterBlock.command === normalizedCmd ||
          lastPrefilterBlock.command.includes(normalizedCmd))
      ) {
        // Avoid double-counting a line already intercepted by the WS input pre-filter.
        return;
      }

      const commandPreview = sanitizeCommandPreview(rawCommand, extraRedactionSecrets);
      metrics.recordTerminalPolicyEvent(decision.severity, decision.code);

      let strikes = sessionStrikes.get(session.id) ?? 0;
      if (decision.severity === 'blocked') {
        strikes = Math.min(TERMINAL_POLICY_MAX_STRIKES, strikes + 1);
        sessionStrikes.set(session.id, strikes);
      }

      const timestamp = (deps.authNow ?? (() => new Date()))().toISOString();
      if (socket.readyState === socket.OPEN) {
        socket.send(
          makeTerminalPolicyNoticeFrame({
            severity: decision.severity,
            code: decision.code,
            commandPreview,
            message: decision.message,
            strikes,
            maxStrikes: TERMINAL_POLICY_MAX_STRIKES,
            timestamp,
          }),
        );
      }

      emitTerminalAudit({
        event: 'terminal_policy_event',
        sessionId: session.id,
        severity: decision.severity,
        policyCode: decision.code,
        commandPreview,
        strikes,
        maxStrikes: TERMINAL_POLICY_MAX_STRIKES,
        source,
      });

      if (decision.severity === 'blocked' && strikes >= TERMINAL_POLICY_MAX_STRIKES) {
        // Reset strikes after disconnect so clicking Reconnect grants a fresh
        // connection while keeping the lab session/cluster alive.
        sessionStrikes.delete(session.id);
        metrics.recordWsRejection('policy_violation');
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
          socket.close(1008, TERMINAL_WS_CLOSE_REASONS.POLICY_VIOLATION);
        }
        void terminalSandboxManager.reapSessionContainer(session.id, activeLaunchGeneration);
      }
    };

    const useManagedSandbox =
      !deps.previewMockRunner &&
      (!deps.createPty ||
        Boolean(deps.terminalSandboxManager) ||
        Boolean(deps.terminalSandboxRunner) ||
        Boolean(deps.terminalEnv) ||
        ((publicBind || Boolean(deps.productionBoundary)) && existsSync(session.cluster.kubeconfig)));

    let activeLaunchGeneration: number | undefined;
    try {
      let currentContext: TerminalPolicyContext = 'workstation';
      let activeChildNodePty: PtyProcessLike | null = null;
      let workstationPty: PtyProcessLike | null = null;
      let terminalMode: 'container' | 'host' | 'preview' = 'host';
      let pendingWorkspaceSwitch: { workspaceSubpath?: string; hostWorkspaceDir?: string } | null = null;
      let latestWorkspaceSwitch: { workspaceSubpath?: string; hostWorkspaceDir?: string } | null = null;
      let workstationReady = false;
      let currentCols = 80;
      let currentRows = 24;
      let lastAppliedCols: number | null = null;
      let lastAppliedRows: number | null = null;
      let lastChildNodePty: PtyProcessLike | null = null;
      let lastChildAppliedCols: number | null = null;
      let lastChildAppliedRows: number | null = null;
      let lastResizeAt: number | null = null;
      let pendingResize: { cols: number; rows: number } | null = null;
      let resizeTimer: ReturnType<typeof setTimeout> | null = null;
      let cleanedUp = false;
      let launchedSandboxCleanup: (() => Promise<void>) | null = null;
      let activeBroker: import('./terminalSandbox.ts').TerminalSessionBroker | null = null;
      let lab17NodeDebugProvenance = false;
      let lab17DebugNodeName: string | null = null;
      let lab17ActiveNodeName: string | null = null;
      let lab17DebugProcessActive = false;
      let lab17PromptTail = '';
      const isLab17ChrootAllowed = (): boolean =>
        session.exerciseNumber === 17 && currentContext === 'node' && !activeChildNodePty && lab17DebugProcessActive && lab17NodeDebugProvenance &&
        lab17DebugNodeName !== null && lab17ActiveNodeName === lab17DebugNodeName;

      const clearLab17DebugProvenance = (): void => {
        lab17PromptTail = '';
        lab17NodeDebugProvenance = false;
        lab17DebugNodeName = null;
        lab17ActiveNodeName = null;
        lab17DebugProcessActive = false;
        if (!activeChildNodePty) currentContext = 'workstation';
      };

      const clearPendingResizeTimer = (): void => {
        if (resizeTimer !== null) {
          clearTimeout(resizeTimer);
          resizeTimer = null;
        }
        pendingResize = null;
      };

      let ptyDataSink: ((data: string) => void) | null = null;
      let ptyExitSink: ((event: { exitCode: number }) => void) | null = null;

      const applyWorkspaceSwitch = (params: {
        workspaceSubpath?: string;
        hostWorkspaceDir?: string;
      }): void => {
        clearLab17DebugProvenance();
        latestWorkspaceSwitch = params;
        if (!workstationPty || !workstationReady) return;
        if (activeChildNodePty) {
          pendingWorkspaceSwitch = params;
          return;
        }
        if (terminalMode === 'container' || terminalMode === 'preview') {
          if (!params.workspaceSubpath) return;
          const safeSubpath = assertValidWorkspaceSubpath(params.workspaceSubpath);
          workstationPty.write(`\x15__cka_switch_lab '${safeSubpath}'\r`);
          latestWorkspaceSwitch = null;
          return;
        }
        const confined = confineHostWorkspacePath(params.hostWorkspaceDir);
        if (confined) {
          const escaped = confined.replace(/'/g, "'\\''");
          workstationPty.write(`cd '${escaped}'\r`);
          latestWorkspaceSwitch = null;
        }
      };

      const attachInteractiveNodePty = async (containerName: string, nodeSuffix?: string): Promise<void> => {
        if (cleanedUp || activeChildNodePty) return;
        // A direct `ssh <node>` PTY is never Lab 17 kubectl-debug provenance.
        // Clear any pending debug state before entering this separate context.
        clearLab17DebugProvenance();
        // SEC-40-01 (b): Provision immutable root-owned `/etc/cka-node-policy/{bashrc,bin}`
        // before spawning interactive `docker exec -it <node> /bin/bash --rcfile /etc/cka-node-policy/bashrc -i`.
        await terminalSandboxManager.provisionNodePolicy(containerName);
        const nodeEnv = buildSanitizedNodeExecEnv();
        const dockerExecArgs = buildInteractiveNodeExecArgs(containerName);
        const childPty = await createPty({
          shell: 'docker',
          args: dockerExecArgs,
          env: {
            PATH: nodeEnv.PATH!,
            HOME: '/tmp',
            TERM: 'xterm-256color',
            LANG: 'C.UTF-8',
            ...(terminalRuntimeEnv.DOCKER_HOST ? { DOCKER_HOST: terminalRuntimeEnv.DOCKER_HOST } : {}),
          },
        });
        if (cleanedUp) {
          try { childPty.kill(); } catch { /* stale attach */ }
          return;
        }
        activeChildNodePty = childPty;
        lab17ActiveNodeName = null;
        lastChildNodePty = childPty;
        currentContext = 'node';
        const initialNodeCols = pendingResize?.cols ?? currentCols;
        const initialNodeRows = pendingResize?.rows ?? currentRows;
        childPty.resize(initialNodeCols, initialNodeRows);
        lastChildAppliedCols = initialNodeCols;
        lastChildAppliedRows = initialNodeRows;
        childPty.onData((chunk) => ptyDataSink?.(chunk));
        childPty.onExit(() => {
          if (activeChildNodePty === childPty) {
            activeChildNodePty = null;
            lastChildNodePty = null;
            lastChildAppliedCols = null;
            lastChildAppliedRows = null;
            currentContext = 'workstation';
            clearLab17DebugProvenance();
            ptyDataSink?.('\r\nConnection to node closed.\r\n');
            if (pendingWorkspaceSwitch || latestWorkspaceSwitch) {
              const pending = pendingWorkspaceSwitch ?? latestWorkspaceSwitch;
              pendingWorkspaceSwitch = null;
              if (pending) applyWorkspaceSwitch(pending);
            } else {
              workstationPty?.write('\r');
            }
          }
        });
      };

      const resolvedWorkspaceSubpath = resolveSessionWorkspaceSubpath(session);

      const attachAndWire = (): void => {
        const rawWorkstationPty = workstationPty!;
        let resolvePtyExited: (() => void) | null = null;
        const ptyExited = new Promise<void>((resolve) => {
          resolvePtyExited = resolve;
        });
        const exitHandlers = new Set<(event: { exitCode: number }) => void>();
        let exitListenerAttached = false;
        const ensureExitListener = (): void => {
          if (exitListenerAttached) return;
          exitListenerAttached = true;
          rawWorkstationPty.onExit((ev) => {
            clearPendingResizeTimer();
            if (activeChildNodePty) {
              try {
                activeChildNodePty.kill();
              } catch {
                // Ignore
              }
              activeChildNodePty = null;
              lastChildNodePty = null;
              lastChildAppliedCols = null;
              lastChildAppliedRows = null;
            }
            resolvePtyExited?.();
            for (const h of [...exitHandlers]) {
              h(ev);
            }
          });
        };

        // Managed shells announce the first prompt asynchronously.  Do not inject
        // a lab switch into startup or a foreground command before that boundary.
        if (terminalMode === 'host') workstationReady = true;
        const markWorkstationReady = (): void => {
          if (cleanedUp || workstationReady) return;
          workstationReady = true;
          if (latestWorkspaceSwitch && !activeChildNodePty) {
            const pending = latestWorkspaceSwitch;
            applyWorkspaceSwitch(pending);
            latestWorkspaceSwitch = null;
          }
        };
        const applyResizeNow = (cols: number, rows: number, atMs: number): void => {
          if (cleanedUp) return;
          currentCols = cols;
          currentRows = rows;
          let resized = false;
          if (lastAppliedCols !== cols || lastAppliedRows !== rows) {
            lastAppliedCols = cols;
            lastAppliedRows = rows;
            rawWorkstationPty.resize(cols, rows);
            resized = true;
          }
          if (
            activeChildNodePty &&
            (activeChildNodePty !== lastChildNodePty ||
              lastChildAppliedCols !== cols ||
              lastChildAppliedRows !== rows)
          ) {
            lastChildNodePty = activeChildNodePty;
            lastChildAppliedCols = cols;
            lastChildAppliedRows = rows;
            activeChildNodePty.resize(cols, rows);
            resized = true;
          }
          if (resized) {
            lastResizeAt = atMs;
          }
        };

        const muxPty: PtyProcessLike = {
          onData(handler) {
            ptyDataSink = handler;
            rawWorkstationPty.onData((chunk) => {
              // A returned workstation prompt is authoritative evidence that
              // kubectl debug exited (including failed/non-interactive starts).
              // Keep this narrow so a debug-shell prompt cannot clear provenance.
              lab17PromptTail = `${lab17PromptTail}${chunk}`.slice(-2048);
              const promptText = lab17PromptTail
                .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
                .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
                .replace(/\x1b[ -/]*[@-~]/g, '');
              if (lab17DebugProcessActive && /(?:^|[\r\n])learner@cka-sandbox:[^\r\n]*[$#] ?$/.test(promptText)) {
                clearLab17DebugProvenance();
              }
              if (!workstationReady && (chunk.includes('learner@cka-sandbox') || chunk.includes('$ '))) {
                markWorkstationReady();
              }
              if (!activeChildNodePty) {
                handler(chunk);
              }
            });
          },
          onExit(handler) {
            ptyExitSink = handler;
            exitHandlers.add(handler);
            ensureExitListener();
          },
          write(data) {
            if (activeChildNodePty) {
              activeChildNodePty.write(data);
            } else {
              rawWorkstationPty.write(data);
            }
          },
          resize(cols, rows) {
            if (cleanedUp) return;
            const dims = validateTerminalDimensions(cols, rows);
            if (!dims) return;
            const childMatches =
              !activeChildNodePty ||
              (activeChildNodePty === lastChildNodePty &&
                lastChildAppliedCols === dims.cols &&
                lastChildAppliedRows === dims.rows);
            if (
              dims.cols === lastAppliedCols &&
              dims.rows === lastAppliedRows &&
              childMatches
            ) {
              clearPendingResizeTimer();
              return;
            }
            const now = monotonicNowMs();
            const elapsed =
              lastResizeAt === null
                ? TERMINAL_RESIZE_MIN_INTERVAL_MS
                : Math.max(0, now - lastResizeAt);
            if (elapsed >= TERMINAL_RESIZE_MIN_INTERVAL_MS) {
              clearPendingResizeTimer();
              applyResizeNow(dims.cols, dims.rows, now);
              return;
            }
            pendingResize = dims;
            if (resizeTimer === null) {
              const delayMs = Math.max(
                TERMINAL_RESIZE_COALESCE_MIN_MS,
                TERMINAL_RESIZE_MIN_INTERVAL_MS - elapsed,
              );
              resizeTimer = setTimeout(() => {
                resizeTimer = null;
                if (cleanedUp || !pendingResize) return;
                const next = pendingResize;
                pendingResize = null;
                applyResizeNow(next.cols, next.rows, monotonicNowMs());
              }, delayMs);
              resizeTimer.unref?.();
            }
          },
          kill() {
            clearPendingResizeTimer();
            if (activeChildNodePty) {
              try {
                activeChildNodePty.kill();
              } catch {
                // Ignore
              }
              activeChildNodePty = null;
              lastChildNodePty = null;
              lastChildAppliedCols = null;
              lastChildAppliedRows = null;
            }
            rawWorkstationPty.kill();
          },
        };

        let cleanupPromise: Promise<void> | null = null;
        const cleanupPty = (): Promise<void> => {
          if (cleanupPromise) return cleanupPromise;
          cleanedUp = true;
          clearLab17DebugProvenance();
          clearPendingResizeTimer();
          try { activeChildNodePty?.kill(); } catch { /* best effort */ }
          activeChildNodePty = null;
          latestWorkspaceSwitch = null;
          pendingWorkspaceSwitch = null;
          set?.delete(activeHandle);
          if (set?.size === 0) activePtys.delete(session.id);
          const pending = (async () => {
            // Capture before reaping the sandbox. The app's final Drive sync
            // follows the terminal close over HTTP, so without this handoff a
            // normal WebSocket close loses the only in-memory workspace view.
            if (session.exerciseNumber !== undefined) {
              const labNumber = session.exerciseNumber;
              await terminalSandboxManager.captureWorkspace(session.id, labNumber).catch(() => {});
            }
            if (terminalMode === 'container' && !deps.createPty) {
              await Promise.race([
                ptyExited,
                new Promise<void>((resolve) => {
                  const t = setTimeout(resolve, 250);
                  t.unref?.();
                }),
              ]);
            }
            if (launchedSandboxCleanup) {
              await launchedSandboxCleanup().catch(() => { });
            }
          })();
          let sessionCleanups = pendingPtyCleanups.get(session.id);
          if (!sessionCleanups) {
            sessionCleanups = new Set();
            pendingPtyCleanups.set(session.id, sessionCleanups);
          }
          sessionCleanups.add(pending);
          void pending.finally(() => {
            sessionCleanups?.delete(pending);
            if (sessionCleanups?.size === 0) {
              pendingPtyCleanups.delete(session.id);
            }
          });
          cleanupPromise = pending;
          return cleanupPromise;
        };

        const activeHandle: ActiveTerminalHandle = {
          pty: muxPty,
          mode: terminalMode,
          isInNodeShell: () => activeChildNodePty !== null,
          switchWorkspace: (switchParams) => applyWorkspaceSwitch(switchParams),
          closeAndCleanup: async (closeCode: number, closeReason: string) => {
            if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
              socket.close(closeCode, closeReason);
            }
            const pendingCleanup = cleanupPty();
            try {
              muxPty.kill();
            } catch {
              // Ignore kill errors
            }
            await pendingCleanup;
          },
        };
        let set = activePtys.get(session.id);
        if (!set) {
          set = new Set();
          activePtys.set(session.id, set);
        }
        set.add(activeHandle);
        if (latestWorkspaceSwitch && workstationReady && !activeChildNodePty) {
          const pending = latestWorkspaceSwitch;
          applyWorkspaceSwitch(pending);
          latestWorkspaceSwitch = null;
        }
        muxPty.onExit(() => {
          void cleanupPty();
        });
        socket.on('close', () => {
          void cleanupPty();
        });

        // macOS Docker Desktop compatibility: VirtioFS does not forward host
        // AF_UNIX sockets into Linux containers, so intercept top-level
        // `ssh <node> [cmd...]` directly on the host broker when needed.
        // QA P2-1a / P2-1b & SEC-40-03: Use quote-aware strict tokenization
        // (`evaluateDirectSshLine`) so quoted remote commands containing `&&`/`|`
        // execute via the host broker, outer unquoted pipelines pass through with
        // 0 docker exec calls, and unbalanced quotes / trailing `\` fail closed.
        const onDirectSshLine =
          activeBroker &&
            (process.platform === 'darwin' || terminalRuntimeEnv.CKA_TERMINAL_DIRECT_SSH === 'true')
            ? (line: string): boolean => {
              if (currentContext !== 'workstation') return false;
              const parsed = evaluateDirectSshLine(line);
              if (parsed.kind === 'passthrough') return false;
              if (parsed.kind === 'reject') {
                ptyDataSink?.(`\r\n${parsed.error}\r\n`);
                rawWorkstationPty.write('\r');
                return true;
              }
              const parts = parsed.args;
              const pinned = parseAndPinSshArgs(parts, session.cluster.name);
              if (!pinned.ok) {
                ptyDataSink?.(`\r\n${pinned.error}\r\n`);
                rawWorkstationPty.write('\r');
                return true;
              }
              if (pinned.remoteCommand === null) {
                void attachInteractiveNodePty(pinned.containerName, pinned.nodeSuffix).catch((err) => {
                  ptyDataSink?.(`\r\nssh: ${(err as Error).message}\r\n`);
                  rawWorkstationPty.write('\r');
                });
                return true;
              }
              void activeBroker!
                .executeSshArgs(parts)
                .then((res) => {
                  const combined = `${res.stdout}${res.stderr}`.replace(/\r?\n/g, '\r\n');
                  if (combined) ptyDataSink?.(`\r\n${combined}`);
                  rawWorkstationPty.write('\r');
                })
                .catch((err) => {
                  ptyDataSink?.(`\r\nssh: ${(err as Error).message}\r\n`);
                  rawWorkstationPty.write('\r');
                });
              return true;
            }
            : undefined;

        attachTerminal(terminalSocket, muxPty, {
          getContext: () => currentContext,
          isAdminOverrideActive: () => terminalAdminController.isOverrideActive(session.id),
          isLab17ChrootAllowed,
          onPolicyDecision: (line, decision) => handlePolicyEvent(line, decision, 'prefilter'),
          onAllowedCommand: (line, context) => {
            if (session.exerciseNumber !== 17) return;
            if (context === 'workstation') {
              const debugNode = lab17InteractiveDebugNodeFromCommand(line);
              const boundNode = debugNode ? resolveLab17AllowlistedDebugNode(debugNode, session.cluster.name) : null;
              if (boundNode) {
                // The line passed the server prefilter and is now being sent to
                // the real workstation PTY with interactive stdin+tty flags.
                lab17PromptTail = '';
                lab17NodeDebugProvenance = true;
                lab17DebugNodeName = boundNode;
                lab17ActiveNodeName = boundNode;
                lab17DebugProcessActive = true;
                currentContext = 'node';
              }
            } else if (/^(?:exit|logout)(?:\s+\d+)?\s*$/.test(line.trim()) || /^(?:ssh|cka_ssh)\s+/.test(line.trim())) {
              clearLab17DebugProvenance();
            }
          },
          onInputData: (data) => {
            if (lab17DebugProcessActive && /[\x03\x04]/.test(data)) clearLab17DebugProvenance();
          },
          onActivity: () => terminalSandboxManager.touchActivity(session.id),
          onDirectSshLine,
        });

        // PTY adapters deliver their initial prompt on the next microtask.  Give
        // that prompt a chance to establish readiness before flushing a switch
        // requested during launch.
        if (!workstationReady) {
          queueMicrotask(() => {
            if (cleanedUp || workstationReady || activeChildNodePty) return;
            markWorkstationReady();
          });
        }

        // Emit initial `admin_override` status frame immediately after handshake
        // (queued as a microtask so any synchronous/microtask initial PTY prompt
        // frame flushes cleanly in the same event-loop tick).
        queueMicrotask(() => {
          if (socket.readyState === socket.OPEN) {
            socket.send(
              makeTerminalAdminOverrideFrame(
                terminalAdminController.getOverrideState(session.id, adminAvailable),
              ),
            );
          }
        });
      };

      if (deps.previewMockRunner) {
        terminalMode = 'preview';
        const shell: TerminalShell = {
          shell: 'preview-mock',
          args: [],
          env: {
            PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            HOME: '/workspace',
            TERM: 'xterm-256color',
            LANG: 'C.UTF-8',
            KUBECONFIG: session.cluster.kubeconfig,
            CKA_CLUSTER: session.cluster.name,
            ETCDCTL_API: '3',
          },
          cwd: session.workspaceDir,
        };
        workstationPty = await createPty(shell, terminalSandboxManager.previewWorkspace(session.id, session.exerciseNumber ?? 1));
        if (socketClosedBeforeAttach || socket.readyState !== socket.OPEN) {
          try { workstationPty.kill(); } catch { /* early close */ }
          return;
        }
        attachAndWire();
      } else if (useManagedSandbox) {
        const isSessionGone = (): boolean =>
          deletingSessions.has(session.id) || deps.sessions.get(session.id) !== session;
        if (isSessionGone()) {
          if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
            socket.close(1000, 'SESSION_DELETED');
          }
          return;
        }
        const myOpenSeq = (sessionOpenSeq.get(session.id) ?? 0) + 1;
        sessionOpenSeq.set(session.id, myOpenSeq);
        const isSuperseded = (): boolean => sessionOpenSeq.get(session.id) !== myOpenSeq;
        const isAbortedOrSuperseded = (): boolean =>
          socketClosedBeforeAttach ||
          socket.readyState !== socket.OPEN ||
          isSuperseded() ||
          isSessionGone();
        const closeIfSupersededOrGone = (): void => {
          if (
            (isSuperseded() || isSessionGone()) &&
            (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING)
          ) {
            socket.close(1000, isSessionGone() ? 'SESSION_DELETED' : 'SESSION_REPLACED');
          }
        };

        await runSerializedSessionOpen(session.id, async () => {
          if (isAbortedOrSuperseded()) {
            closeIfSupersededOrGone();
            return;
          }

          // 1-container-per-session replacement: cleanly close & reap any prior PTY handle
          // and drain any in-flight prior PTY cleanup before launching.
          const priorHandles = activePtys.get(session.id);
          if (priorHandles) {
            await Promise.all(
              [...priorHandles].map((prior) =>
                prior.closeAndCleanup(1000, 'SESSION_REPLACED').catch(() => { }),
              ),
            );
          }
          await drainPendingPtyCleanups(session.id);
          if (isAbortedOrSuperseded()) {
            closeIfSupersededOrGone();
            return;
          }

          const launch = await terminalSandboxManager.prepareLaunch({
            sessionId: session.id,
            clusterName: session.cluster.name,
            kubeconfig: session.cluster.kubeconfig,
            kubectlBinary: deps.kubectlBinary,
            hostWorkspaceDir: session.workspaceDir,
            workspaceSubpath: resolvedWorkspaceSubpath,
            workspaceLabNumber: session.exerciseNumber,
            isAdminOverrideActive: () => terminalAdminController.isOverrideActive(session.id),
            isLab17ChrootAllowed,
            onPolicyEvent: (ev) => handlePolicyEvent(ev.command, ev.decision, ev.source),
            onInteractiveSsh: async (containerName, nodeSuffix) => {
              await attachInteractiveNodePty(containerName, nodeSuffix);
            },
            onForceClose: () => {
              if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
                socket.close(1000, 'SANDBOX_IDLE_TIMEOUT');
              }
            },
          });
          if (isAbortedOrSuperseded()) {
            await launch.cleanupContainerOnly().catch(() => { });
            closeIfSupersededOrGone();
            return;
          }

          terminalMode = launch.mode;
          launchedSandboxCleanup = launch.cleanupContainerOnly;
          activeLaunchGeneration = launch.launchGeneration;
          activeBroker = launch.broker;
          try {
            let ptyShell: TerminalShell;
            if (launch.mode === 'container' && !deps.createPty && launch.createContainer) {
              // Atomically create the container via awaited `docker create --rm ...`
              // BEFORE spawning `docker start -ai <id>` inside the PTY. Because
              // `docker create` is never killed mid-request, `dockerd` cannot finish
              // an orphaned `Status: created` container after teardown or collide
              // with 409 name conflicts on rapid mid-launch tab switching.
              const created = await launch.createContainer();
              if (!created || isAbortedOrSuperseded()) {
                await launch.cleanupContainerOnly().catch(() => { });
                closeIfSupersededOrGone();
                return;
              }
              ptyShell = {
                shell: launch.shell,
                args: created.startArgs,
                env: launch.env,
                cwd: launch.cwd,
              };
            } else {
              ptyShell = {
                shell: launch.shell,
                args: launch.args,
                env: launch.env,
                cwd: launch.cwd,
              };
            }

            const firstPty = await createPty(ptyShell);
            if (
              launch.mode === 'container' &&
              !deps.createPty &&
              process.platform === 'darwin' &&
              !publicBind &&
              !boundary
            ) {
              const DOCKER_ERR_PREFIXES = [
                'docker: Error response from daemon:',
                'Error response from daemon:',
              ];
              const DARWIN_SOCKET_MNT_RACE_RE =
                /failed to fulfil mount request:.*\/socket_mnt\/.*no such file or directory/i;
              let activePty: PtyProcessLike = firstPty;
              let dataHandler: ((data: string) => void) | null = null;
              let exitHandler: ((event: { exitCode: number }) => void) | null = null;
              let pendingExit: { exitCode: number } | null = null;
              let promoted = false;
              let killed = false;
              let attempt = 1;
              let startupBuf = '';
              let lastCols: number | null = null;
              let lastRows: number | null = null;
              let retryTimer: ReturnType<typeof setTimeout> | null = null;
              let cancelRetrySleep: (() => void) | null = null;

              const emitExit = (ev: { exitCode: number }): void => {
                if (startupBuf && dataHandler) {
                  const flush = startupBuf;
                  startupBuf = '';
                  dataHandler(flush);
                }
                if (exitHandler) {
                  exitHandler(ev);
                } else {
                  pendingExit = ev;
                }
              };

              const attachChild = (child: PtyProcessLike): void => {
                child.onData((chunk) => {
                  if (child !== activePty) return;
                  if (promoted) {
                    dataHandler?.(chunk);
                    return;
                  }
                  startupBuf += chunk;
                  const trimmed = startupBuf.trimStart();
                  const couldBeDockerErr =
                    startupBuf.length < 4096 &&
                    (trimmed.length === 0 ||
                      DOCKER_ERR_PREFIXES.some((prefix) =>
                        trimmed.length < prefix.length
                          ? prefix.startsWith(trimmed)
                          : trimmed.startsWith(prefix),
                      ));
                  if (couldBeDockerErr) return;
                  promoted = true;
                  if (dataHandler) {
                    const flush = startupBuf;
                    startupBuf = '';
                    dataHandler(flush);
                  }
                });
                child.onExit((ev) => {
                  if (child !== activePty) return;
                  if (
                    !promoted &&
                    ev.exitCode !== 0 &&
                    DARWIN_SOCKET_MNT_RACE_RE.test(startupBuf) &&
                    attempt < 3 &&
                    !killed &&
                    !isAbortedOrSuperseded()
                  ) {
                    const retryNum = attempt;
                    attempt += 1;
                    startupBuf = '';
                    void (async () => {
                      await launch.clearContainerNameForRetry?.().catch(() => { });
                      if (killed || isAbortedOrSuperseded()) {
                        emitExit(ev);
                        return;
                      }
                      await new Promise<void>((resolve) => {
                        cancelRetrySleep = resolve;
                        retryTimer = setTimeout(() => {
                          retryTimer = null;
                          cancelRetrySleep = null;
                          resolve();
                        }, 100 * retryNum);
                        retryTimer.unref?.();
                      });
                      if (killed || isAbortedOrSuperseded()) {
                        emitExit(ev);
                        return;
                      }
                      let retryShell = ptyShell;
                      if (launch.createContainer) {
                        const recreated = await launch.createContainer().catch(() => null);
                        if (!recreated || killed || isAbortedOrSuperseded()) {
                          if (recreated) {
                            await launch.clearContainerNameForRetry?.().catch(() => { });
                          }
                          emitExit(ev);
                          return;
                        }
                        retryShell = {
                          shell: launch.shell,
                          args: recreated.startArgs,
                          env: launch.env,
                          cwd: launch.cwd,
                        };
                      }
                      let retried: PtyProcessLike;
                      try {
                        retried = await createPty(retryShell);
                      } catch {
                        emitExit(ev);
                        return;
                      }
                      if (killed || isAbortedOrSuperseded()) {
                        try {
                          retried.kill();
                        } catch {
                          // Ignore kill error on aborted retry PTY
                        }
                        emitExit(ev);
                        return;
                      }
                      activePty = retried;
                      if (lastCols !== null && lastRows !== null) {
                        retried.resize(lastCols, lastRows);
                      }
                      attachChild(retried);
                    })();
                    return;
                  }
                  emitExit(ev);
                });
              };

              attachChild(firstPty);
              workstationPty = {
                onData(handler) {
                  dataHandler = handler;
                  if (promoted && startupBuf) {
                    const flush = startupBuf;
                    startupBuf = '';
                    handler(flush);
                  }
                },
                onExit(handler) {
                  exitHandler = handler;
                  if (pendingExit !== null) {
                    const ev = pendingExit;
                    pendingExit = null;
                    handler(ev);
                  }
                },
                write(data) {
                  activePty.write(data);
                },
                resize(cols, rows) {
                  lastCols = cols;
                  lastRows = rows;
                  activePty.resize(cols, rows);
                },
                kill() {
                  killed = true;
                  if (retryTimer !== null) {
                    clearTimeout(retryTimer);
                    retryTimer = null;
                  }
                  if (cancelRetrySleep) {
                    const wake = cancelRetrySleep;
                    cancelRetrySleep = null;
                    wake();
                  }
                  activePty.kill();
                },
              };
            } else {
              workstationPty = firstPty;
            }
          } catch (ptyErr) {
            terminalSandboxManager.invalidateSessionCache(session.id);
            await launch.cleanupContainerOnly().catch(() => { });
            if (isAbortedOrSuperseded()) {
              closeIfSupersededOrGone();
              return;
            }
            throw ptyErr;
          }
          if (isAbortedOrSuperseded()) {
            const earlyExited = new Promise<void>((resolve) => {
              workstationPty!.onExit(() => resolve());
            });
            try {
              workstationPty.kill();
            } catch {
              // Ignore kill errors on aborted PTY
            }
            if (launch.mode === 'container' && !deps.createPty) {
              await Promise.race([
                earlyExited,
                new Promise<void>((resolve) => {
                  const t = setTimeout(resolve, 250);
                  t.unref?.();
                }),
              ]);
            }
            await launch.cleanupContainerOnly().catch(() => { });
            closeIfSupersededOrGone();
            return;
          }

          attachAndWire();
        });
      } else {
        terminalMode = 'host';
        const shell = prepareTerminalShell({
          clusterName: session.cluster.name,
          kubeconfig: session.cluster.kubeconfig,
          kubectlBinary: deps.kubectlBinary,
          cwd: session.workspaceDir,
        });
        workstationPty = await createPty(shell);
        if (socketClosedBeforeAttach || socket.readyState !== socket.OPEN) {
          try { workstationPty.kill(); } catch { /* early close */ }
          return;
        }
        attachAndWire();
      }
    } catch (error) {
      if (error instanceof SandboxCapacityError) {
        metrics.recordWsRejection('sandbox_capacity_exceeded');
        emitTerminalAudit({
          event: 'terminal_sandbox_capacity_exceeded',
          sessionId: session.id,
          maxSandboxes: terminalSandboxManager.maxSandboxes,
        });
        if (socket.readyState === socket.OPEN) {
          socket.send(makeTerminalOutputFrame(`\r\n[terminal error] ${error.message}\r\n`));
        }
        socket.close(1013, 'SANDBOX_CAPACITY_EXCEEDED');
        return;
      }
      if (error instanceof SandboxUnavailableError) {
        metrics.recordWsRejection('sandbox_unavailable');
        emitTerminalAudit({
          event: 'terminal_sandbox_unavailable',
          sessionId: session.id,
          reason: error.message,
        });
        if (socket.readyState === socket.OPEN) {
          socket.send(makeTerminalOutputFrame(`\r\n[terminal error] ${error.message}\r\n`));
        }
        socket.close(1011, 'SANDBOX_UNAVAILABLE');
        return;
      }
      if (socket.readyState === socket.OPEN) {
        socket.send(makeTerminalOutputFrame(`\r\n[terminal error] ${(error as Error).message}\r\n`));
      }
      socket.close();
    }
  };

  app.server.on('upgrade', (request, socket, head) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws/terminal') {
        socket.destroy();
        return;
      }

      // Zero-DB pre-checks before touching Neon: validate Origin, lockscreen,
      // session readiness, cookie presence, and connection cap so unauthenticated/
      // locked/wrong-Origin upgrades execute 0 SQL/KV queries.
      const authEnv = deps.authEnv ?? process.env;
      const config = resolveAuthConfig(authEnv);
      const origin = request.headers.origin;
      const previewOriginOk =
        isPreviewAuthBypassAvailable(request, authEnv, deps.productionBoundary) &&
        isAllowedPreviewBypassOrigin(request.headers, config.allowedOrigins, authEnv);
      const originAllowed =
        !publicBind ||
        (typeof origin === 'string' && origin.startsWith('https://') && config.allowedOrigins.has(origin)) ||
        (previewOriginOk && typeof origin === 'string' && origin.startsWith('https://'));
      const boundaryOriginOk =
        !boundary || isAllowedCsrfOrigin(request.headers, config.allowedOrigins) || previewOriginOk;
      if (!originAllowed || !boundaryOriginOk) {
        metrics.recordWsRejection('origin_forbidden');
        socket.destroy();
        return;
      }

      const cookies = parseCookies(request.headers.cookie);

      if (lockscreenConfig.enabled) {
        const unlockCookie = cookies[LOCKSCREEN_COOKIE_NAME];
        const verified =
          lockscreenConfig.configured && unlockCookie
            ? verifyUnlockToken(unlockCookie, lockscreenConfig, lockscreenNowMs())
            : null;
        if (!verified) {
          metrics.recordWsRejection('lockscreen_locked');
          wss.handleUpgrade(request, socket, head, (ws) => {
            ws.close(1008, 'LOCKSCREEN_REQUIRED');
          });
          return;
        }
      }

      const sessionId = url.searchParams.get('session') ?? '';
      const session = deps.sessions.get(sessionId);
      const statusOk = boundary ? session?.status === 'running' : session?.status !== 'paused';
      if (!session || !statusOk) {
        metrics.recordWsRejection('invalid_session');
        socket.destroy();
        return;
      }

      const requireAuth = publicBind || Boolean(boundary);
      const rawToken = cookies[SESSION_COOKIE_NAME];
      const connectionCount = activeTerminalConnections.get(session.id) ?? 0;
      const revokeUpgradeOverride = (): void => {
        if (terminalAdminController.isOverrideActive(session.id, (deps.authNow ?? (() => new Date()))().getTime())) {
          terminalAdminController.lockSession(session.id);
        }
      };

      if (requireAuth && !rawToken) {
        metrics.recordWsRejection('unauthorized');
        socket.destroy();
        return;
      }
      if (!requireAuth) {
        const localAllowed = await verifyLocalWsSessionOwnership(request, session, rawToken);
        if (socket.destroyed || !localAllowed) {
          if (!localAllowed) {
            metrics.recordWsRejection('unauthorized');
          }
          socket.destroy();
          return;
        }
      }
      if (connectionCount >= TERMINAL_MAX_CONNECTIONS_PER_SESSION) {
        metrics.recordWsRejection('connection_limit');
        socket.destroy();
        return;
      }

      const nowMs = (deps.authNow ?? (() => new Date()))().getTime();
      const verifyUpgradeAuth = async (): Promise<{
        auth: ReturnType<typeof resolveAuthenticatedAccount>;
        authOk: boolean;
        ownerAccountId: string | null;
        adminAuthorized: boolean;
      }> => {
        if (deps.neonStoreSync) {
          try {
            await deps.neonStoreSync.ensureHydrated();
          } catch (err) {
            recordStorageError('neon', 'hydrate');
            revokeUpgradeOverride();
            throw err;
          }
          if (socket.destroyed) {
            revokeUpgradeOverride();
            return { auth: null, authOk: false, ownerAccountId: null, adminAuthorized: false };
          }
        }
        let resolvedAuth = deps.store && rawToken
          ? resolveSessionAuth(request, nowMs)
          : null;
        let liveIdentityValid = true;
        let liveAdminAuthorized = false;
        // WebSocket upgrades bypass Fastify's request hooks, so perform the
        // same authoritative Neon identity check here before exposing the
        // terminal's admin override capability. A locally hydrated admin may
        // have been revoked, banned, or had their email removed from the
        // configured allowlist since the browser session was issued.
        if (resolvedAuth?.account.provider === 'neon_auth') {
          if (!deps.neonAuthUserLookup) {
            liveIdentityValid = false;
            revokeUpgradeOverride();
          } else {
            const localAccount = resolvedAuth.account;
            const liveUser = await deps.neonAuthUserLookup(localAccount.providerSub, localAccount.email);
            if (!liveUser) {
              liveIdentityValid = false;
              revokeUpgradeOverride();
            } else {
              const liveEmail = typeof liveUser.email === 'string' ? liveUser.email.trim().toLowerCase() : '';
              const liveRole = liveUser.role ?? null;
              const liveBanned = liveUser.banned === true;
              liveAdminAuthorized = liveRole === 'admin' && !liveBanned && terminalAdminController.isAdminEmail(liveEmail);
              // Use live values for all subsequent moderation and ownership
              // decisions; never let a stale local email/role authorize WS.
              resolvedAuth = {
                ...resolvedAuth,
                account: {
                  ...localAccount,
                  email: liveEmail || localAccount.email,
                  role: liveRole,
                  banned: liveBanned,
                },
              };
              if (liveRole !== localAccount.role || liveBanned !== localAccount.banned) {
                deps.store?.updateAuthAccountModeration(localAccount.id, liveRole, liveBanned, new Date(nowMs).toISOString());
              }
              if (!liveAdminAuthorized && terminalAdminController.isOverrideActive(session.id, nowMs)) {
                terminalAdminController.lockSession(session.id);
              }
            }
          }
        }
        const owner = deps.store ? (deps.store.getSession(session.id)?.accountId ?? null) : null;
        const moderationOk = !resolvedAuth || isLabApprovedAccount(resolvedAuth.account);
        const ok =
          liveIdentityValid &&
          moderationOk &&
          (!requireAuth ||
            (Boolean(resolvedAuth) &&
              isAllowedAuthenticatedAccount(request, resolvedAuth!.account) &&
              isOwnedSession({ accountId: owner }, resolvedAuth!.account.id)));
        if (deps.neonStoreSync?.isDirty()) {
          try {
            await deps.neonStoreSync.flush();
          } catch (err) {
            recordStorageError('neon', 'flush');
            revokeUpgradeOverride();
            throw err;
          }
        }
        return { auth: resolvedAuth, authOk: ok, ownerAccountId: owner, adminAuthorized: liveAdminAuthorized };
      };

      let upgradeAuth: {
        auth: ReturnType<typeof resolveAuthenticatedAccount>;
        authOk: boolean;
        ownerAccountId: string | null;
        adminAuthorized: boolean;
      };
      try {
        upgradeAuth = deps.neonStoreSync
          ? await deps.neonStoreSync.runWithRequest(verifyUpgradeAuth)
          : await verifyUpgradeAuth();
      } catch {
        metrics.recordWsRejection('unauthorized');
        revokeUpgradeOverride();
        socket.destroy();
        return;
      }

      if (socket.destroyed || !upgradeAuth.authOk) {
        if (!upgradeAuth.authOk) revokeUpgradeOverride();
        if (!upgradeAuth.authOk) {
          const deniedAccount = upgradeAuth.auth?.account;
          if (deniedAccount?.provider === 'neon_auth' && deniedAccount.banned) {
            metrics.recordWsRejection('account_banned');
            metrics.recordLabAccessDenied('banned');
            emitLokiAudit({ event: 'lab_access_denied', level: 'warn', reason: 'banned' });
          } else if (deniedAccount?.provider === 'neon_auth' && !isLabApprovedAccount(deniedAccount)) {
            metrics.recordWsRejection('lab_access_pending');
            metrics.recordLabAccessDenied('pending_approval');
            emitLokiAudit({ event: 'lab_access_denied', level: 'warn', reason: 'pending_approval' });
          } else {
            metrics.recordWsRejection('unauthorized');
          }
        }
        if (upgradeAuth.auth && upgradeAuth.auth.account.provider === 'neon_auth' && !isLabApprovedAccount(upgradeAuth.auth.account)) {
          wss.handleUpgrade(request, socket, head, (ws) => {
            ws.close(1008, upgradeAuth.auth!.account.banned ? 'ACCOUNT_BANNED' : 'LAB_ACCESS_PENDING_APPROVAL');
          });
          return;
        }
        socket.destroy();
        return;
      }
      const auth = upgradeAuth.auth;
      const upgradeOwnerAccountId = upgradeAuth.ownerAccountId;
      const adminAuthorized = auth?.account.provider === 'neon_auth'
        ? upgradeAuth.adminAuthorized
        : Boolean(auth && auth.account.role === 'admin' && !auth.account.banned && terminalAdminController.isAdminEmail(auth.account.email));

      // Re-check connection cap synchronously right before claiming the slot.
      const currentCount = activeTerminalConnections.get(session.id) ?? 0;
      if (currentCount >= TERMINAL_MAX_CONNECTIONS_PER_SESSION) {
        metrics.recordWsRejection('connection_limit');
        socket.destroy();
        return;
      }
      activeTerminalConnections.set(session.id, currentCount + 1);
      metrics.incrementWsConnections();
      let slotReleased = false;
      const releaseConnectionSlot = () => {
        if (slotReleased) return;
        slotReleased = true;
        metrics.decrementWsConnections();
        const count = activeTerminalConnections.get(session.id) ?? 1;
        if (count <= 1) activeTerminalConnections.delete(session.id);
        else activeTerminalConnections.set(session.id, count - 1);
      };
      socket.once('close', releaseConnectionSlot);

      const attachWsErrorGuard = (ws: WebSocket): void => {
        ws.on('error', (err: Error & { code?: string }) => {
          if (err?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
            metrics.recordWsRejection('payload_too_large');
          }
        });
      };

      if (boundary && auth) {
        const authenticatedAccountId = auth.account.id;
        const handshakeTimeoutMs =
          deps.terminalTicketHandshakeTimeoutMs ?? DEFAULT_TERMINAL_TICKET_HANDSHAKE_TIMEOUT_MS;
        wss.handleUpgrade(request, socket, head, (ws) => {
          attachWsErrorGuard(ws);
          let closed = false;
          let handshakeStarted = false;
          let handshakeCompleted = false;
          let handshakeTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
            handshakeTimer = null;
            if (!handshakeCompleted && !closed) {
              metrics.recordWsRejection('ticket_timeout');
              reject(1008, 'terminal ticket timeout');
            }
          }, handshakeTimeoutMs);
          handshakeTimer.unref?.();

          const clearHandshakeTimer = () => {
            if (handshakeTimer !== null) {
              clearTimeout(handshakeTimer);
              handshakeTimer = null;
            }
          };

          ws.once('close', () => {
            closed = true;
            clearHandshakeTimer();
            releaseConnectionSlot();
          });
          const reject = (code = 1008, reason = 'invalid terminal ticket') => {
            clearHandshakeTimer();
            ws.off('message', onMessage);
            releaseConnectionSlot();
            if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
              ws.close(code, reason);
            }
          };
          const onMessage = (data: import('ws').RawData) => {
            const payload = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
            if (payload.byteLength > TERMINAL_MAX_PAYLOAD_BYTES) {
              metrics.recordWsRejection('payload_too_large');
              reject(1009, 'terminal payload too large');
              return;
            }
            // Reject any additional frames arriving while single-use ticket redemption is pending.
            if (handshakeStarted) {
              metrics.recordWsRejection('invalid_ticket');
              reject();
              return;
            }
            handshakeStarted = true;
            let frame: { type?: string; ticket?: string };
            try {
              frame = JSON.parse(payload.toString()) as { type?: string; ticket?: string };
            } catch {
              metrics.recordWsRejection('invalid_ticket');
              reject();
              return;
            }
            if (frame.type !== 'ticket' || typeof frame.ticket !== 'string' || frame.ticket.length === 0) {
              metrics.recordWsRejection('invalid_ticket');
              reject();
              return;
            }
            void (async () => {
              try {
                await boundary.tickets.redeem(
                  frame.ticket!,
                  authenticatedAccountId,
                  sessionId,
                  (deps.authNow ?? (() => new Date()))().getTime(),
                );
              } catch (err) {
                const msg = err instanceof Error ? err.message : '';
                if (msg !== 'invalid_terminal_ticket' && msg !== 'invalid_terminal_ticket_ttl') {
                  recordStorageError(deps.neonStoreSync ? 'neon' : 'sqlite', 'boundary_ticket');
                }
                metrics.recordWsRejection('invalid_ticket');
                reject();
                return;
              }
              if (closed || ws.readyState !== ws.OPEN) return;
              handshakeCompleted = true;
              clearHandshakeTimer();
              ws.off('message', onMessage);
              // Run dual token-bucket rate limiter strictly post-handshake (WSRATE-02).
              void openTerminal(ws, session, auth, upgradeOwnerAccountId, adminAuthorized);
            })();
          };
          ws.on('message', onMessage);
        });
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        attachWsErrorGuard(ws);
        ws.once('close', releaseConnectionSlot);
        void openTerminal(ws, session, auth, upgradeOwnerAccountId, adminAuthorized);
      });
    })();
  });

  // ---- Static SPA serving & fallback (when apps/web/dist/index.html exists) -
  const webDistRoot = resolveWebDistDir(deps.webDistDir);
  if (webDistRoot) {
    const indexHtmlRealPath = realpathSync(resolve(webDistRoot, 'index.html'));

    const sendIndexHtml = (reply: import('fastify').FastifyReply) => {
      let html = readFileSync(indexHtmlRealPath, 'utf8');
      const authEnv = deps.authEnv ?? process.env;
      if (authEnv.CKA_ENVIRONMENT === 'preview') {
        const previewOrigins = resolveSanitizedPreviewOrigins(authEnv);
        if (previewOrigins.length > 0) {
          html = injectPreviewOriginsMeta(html, previewOrigins);
        }
      }
      reply.header('cache-control', 'no-cache');
      return reply.code(200).type('text/html; charset=utf-8').send(html);
    };

    const serveStaticOrSpa = async (
      request: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
    ) => {
      const rawUrl = request.raw.url ?? request.url;
      const rawPathname = rawUrl.split('?', 1)[0] ?? '/';
      const fastifyPathname = request.url.split('?', 1)[0] ?? '/';
      if (hasPathTraversalAttempt(rawPathname) || hasPathTraversalAttempt(fastifyPathname)) {
        return reply.code(404).send({ error: 'Not Found' });
      }

      let decoded: string;
      try {
        decoded = decodeURIComponent(rawPathname);
      } catch {
        return reply.code(404).send({ error: 'Not Found' });
      }

      if (
        decoded.includes('\0') ||
        decoded.includes('\\') ||
        /%2e|%2f|%5c|%00/i.test(decoded) ||
        decoded.split('/').some((seg) => seg === '..' || seg === '.')
      ) {
        return reply.code(404).send({ error: 'Not Found' });
      }

      // Never SPA-fallback API, WebSocket, or health/readiness endpoints.
      if (
        decoded === '/api' ||
        decoded.startsWith('/api/') ||
        decoded === '/ws' ||
        decoded.startsWith('/ws/') ||
        decoded === '/health' ||
        decoded === '/ready'
      ) {
        return reply.code(404).send({ error: 'Not Found' });
      }

      if (decoded === '/' || decoded === '/index.html') {
        return sendIndexHtml(reply);
      }

      // Legal pages are explicit static routes. Never use the SPA fallback or
      // follow a symlink for these policy documents.
      if (decoded === '/ref/policy' || decoded === '/ref/policy/' || decoded === '/ref/terms' || decoded === '/ref/terms/') {
        const section = decoded.startsWith('/ref/policy') ? 'policy' : 'terms';
        const directory = resolve(webDistRoot, 'ref', section);
        const indexPath = resolve(directory, 'index.html');
        try {
          const dirStat = lstatSync(directory);
          const indexStat = lstatSync(indexPath);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || indexStat.isSymbolicLink() || !indexStat.isFile()) {
            return reply.code(404).send({ error: 'Not Found' });
          }
          const realTarget = realpathSync(indexPath);
          if (!realTarget.startsWith(`${webDistRoot}${sep}`)) {
            return reply.code(404).send({ error: 'Not Found' });
          }
          reply.header('cache-control', 'no-cache');
          return reply.code(200).type('text/html; charset=utf-8').send(readFileSync(realTarget));
        } catch {
          return reply.code(404).send({ error: 'Not Found' });
        }
      }

      const rel = decoded.replace(/^\/+/, '');
      const candidate = resolve(webDistRoot, rel);
      if (candidate !== webDistRoot && !candidate.startsWith(`${webDistRoot}${sep}`)) {
        return reply.code(404).send({ error: 'Not Found' });
      }

      // Resolve directory indexes before the SPA fallback. This keeps direct
      // extensionless links to static documents (for example /ref/policy)
      // from being mistaken for client-side application routes.
      let staticCandidate = candidate;
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        const directoryIndex = resolve(candidate, 'index.html');
        if (directoryIndex.startsWith(`${candidate}${sep}`) && existsSync(directoryIndex)) {
          staticCandidate = directoryIndex;
        }
      }

      if (existsSync(staticCandidate)) {
        let realTarget: string;
        try {
          realTarget = realpathSync(staticCandidate);
        } catch {
          return reply.code(404).send({ error: 'Not Found' });
        }
        // Reject symlinks or canonical targets escaping distRoot.
        if (realTarget !== webDistRoot && !realTarget.startsWith(`${webDistRoot}${sep}`)) {
          return reply.code(404).send({ error: 'Not Found' });
        }
        let stat: ReturnType<typeof statSync>;
        try {
          stat = statSync(realTarget);
        } catch {
          return reply.code(404).send({ error: 'Not Found' });
        }
        if (stat.isFile()) {
          if (realTarget === indexHtmlRealPath) {
            return sendIndexHtml(reply);
          }
          const mime = mimeTypeForPath(realTarget);
          const cacheControl = decoded.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : mime.startsWith('text/html')
              ? 'no-cache'
              : 'public, max-age=3600';
          reply.header('cache-control', cacheControl);
          return reply.code(200).type(mime).send(readFileSync(realTarget));
        }
      }

      // Missing files under /assets/* or any path with a file extension return 404.
      const lastSegment = decoded.split('/').filter(Boolean).pop() ?? '';
      if (decoded.startsWith('/assets/') || extname(lastSegment).length > 0) {
        return reply.code(404).send({ error: 'Not Found' });
      }

      // Extensionless UI path outside /api/*, /ws/*, /health, /ready -> SPA fallback.
      return sendIndexHtml(reply);
    };

    app.get('/', serveStaticOrSpa);
    app.get('/*', serveStaticOrSpa);
  }

  // Terminate active WebSocket connections BEFORE `app.server.close()` runs so
  // `app.close()` never deadlocks waiting on lingering upgraded WS sockets.
  app.addHook('preClose', async () => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore errors on already-closing sockets.
      }
    }
    wss.close();
    app.server.closeIdleConnections?.();
  });

  app.addHook('onClose', async () => {
    terminalAdminController.close();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore errors on already-closing sockets.
      }
    }
    wss.close();
    const openChains = [...sessionOpenChains.values()];
    if (openChains.length > 0) {
      await Promise.all(openChains.map((p) => p.catch(() => { })));
    }
    const pendingCleanups = [...pendingPtyCleanups.values()].flatMap((s) => [...s]);
    if (pendingCleanups.length > 0) {
      await Promise.all(pendingCleanups.map((p) => p.catch(() => { })));
    }
    if (ownsSandboxManager) {
      await terminalSandboxManager.close();
    }
    if (ownsMetricsRegistry) {
      metrics.close();
    }
    if (lokiShipper && ownsLokiShipper) {
      await lokiShipper.close();
    } else if (lokiShipper) {
      await lokiShipper.flush();
    }
  });

  return app;
}
