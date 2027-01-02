/**
 * Session registry: one disposable kind cluster + client per session.
 *
 * Sessions are held in memory for now; durable session records (command
 * history, scores, resume) arrive with the SQLite layer in a later step.
 */

import { randomUUID } from 'node:crypto';

import type { ClusterHandle, ClusterManagerLike } from './cluster/kind.ts';
import { sessionClusterName } from './cluster/kind.ts';
import { resolveExerciseNumber, type ContentBundle } from './content.ts';
import { startExam, pauseExam, resumeExam, type ExamState } from './exam.ts';
import type { ClusterClient } from './grader/types.ts';
import type { Store } from './store.ts';
import {
  blankWorkspaceSubpath,
  deriveWorkspaceSubpath,
  ensureBlankWorkspace,
  ensureLabWorkspace,
  ensureMockWorkspace,
  labWorkspaceSubpath,
  mockWorkspaceSubpath,
  resolveWorkspaceRoot,
} from './workspace.ts';
import {
  EXAM_PREP_STEPS,
  prepareExamEnvironment,
  type PrepStep,
  type PrepStepResult,
} from './tasks/exam-setup.ts';
import {
  MAX_CONCURRENT_LEARNER_RESOURCES,
  resourceCapacityFor,
  resourceRetentionFor,
} from './resourceRetention.ts';

export class SessionCapacityError extends Error {
  readonly code = 'RESOURCE_CAPACITY_REACHED';
  readonly limit = MAX_CONCURRENT_LEARNER_RESOURCES;

  constructor() {
    super(`maximum of ${MAX_CONCURRENT_LEARNER_RESOURCES} learner resources reached`);
    this.name = 'SessionCapacityError';
  }
}

export type PrepStepStatus = 'pending' | 'running' | 'ok' | 'failed';

export interface ExamPrepStepState {
  questionNumber: number;
  title: string;
  status: PrepStepStatus;
  /** Failure detail (stderr or exit code) when status === 'failed'. */
  error?: string;
}

export interface ExamPrepState {
  status: 'running' | 'done';
  startedAt: string;
  finishedAt: string | null;
  /** null until the run finishes. */
  ok: boolean | null;
  steps: ExamPrepStepState[];
}

export interface Session {
  id: string;
  /** Owning account ID when created by an authenticated user; absent/null for ownerless local sessions. */
  accountId?: string | null;
  cluster: ClusterHandle;
  client: ClusterClient;
  createdAt: string;
  /** Last lifecycle activity used to calculate paused-resource retention. */
  lastActivityAt?: string;
  /** Present for timed exam attempts; absent for free-form practice. */
  exam?: ExamState;
  /** Seeding progress of the broken exam environment; absent for practice. */
  prep?: ExamPrepState;
  /** Exam queued behind prep; the clock starts only once seeding finishes. */
  pendingExam?: { examId: string; durationMinutes: number };
  /** Exercise this practice session is working on, when started from a lab. */
  exerciseNumber?: number;
  /** Passed live checks are retained when the later cleanup phase is graded. */
  checkVerdicts?: Record<string, boolean>;
  /** Ordered lab numbers when started as a guided Plan Path session. */
  planPath?: number[];
  /** Custom user-assigned title (e.g. for Blank Cluster sessions). */
  title?: string;
  /** Dedicated lab-workspace directory for this session's terminal (local host PTY only). */
  workspaceDir?: string;
  /** Strictly validated relative workspace subpath (e.g. `lab-08-node-drain-and-cordon`). */
  workspaceSubpath?: string;
  /**
   * Lifecycle state mirrored from the durable row. `paused` means the cluster
   * keeps running but the terminal is detached and the session can be resumed
   * later without provisioning a new control plane.
   */
  status: 'preparing' | 'running' | 'paused' | 'grading' | 'completed' | 'failed' | 'interrupted';
}

/** Options accepted when starting an exam or exercise attempt. */
export interface CreateSessionOptions {
  accountId?: string;
  exam?: { examId: string; durationMinutes: number };
  exerciseNumber?: number;
  planPath?: number[];
}

export interface SessionManagerDeps {
  clusters: ClusterManagerLike;
  content: ContentBundle;
  makeClient: (handle: ClusterHandle) => ClusterClient;
  newId?: () => string;
  now?: () => Date;
  /** Durable store; when absent (tests) sessions stay in-memory only. */
  store?: Store;
  /** When true (Preview mock mode), compute virtual workspace paths without mkdirSync on disk. */
  virtualWorkspace?: boolean;
  /** When true (mandatory container sandbox mode), never create host lab-workspace dirs on disk. */
  sandboxWorkspaceOnly?: boolean;
  /**
   * Optional request-store flush hook (Neon mode) invoked before launching background
   * exam prep so the initial `preparing` row is durable before background updates run.
   */
  flushStore?: () => Promise<void>;
  /**
   * Optional background-task store runner (Neon mode) that wraps background store
   * mutations in a fresh request context and flushes them durably.
   */
  runWithBackgroundStore?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

export class SessionManager {
  private readonly deps: SessionManagerDeps;
  private readonly sessions = new Map<string, Session>();
  private readonly prepTasks = new Map<string, Promise<void>>();
  private readonly sockets = new Map<string, Set<{ close(): void }>>();
  /** Synchronous reservations close the race between concurrent create calls. */
  private pendingResourceReservations = 0;

  constructor(deps: SessionManagerDeps) {
    this.deps = deps;
  }

  private canonicalExerciseNumber(number: number): number {
    return resolveExerciseNumber(number, this.deps.content.aliases);
  }

  /** Capacity metadata intentionally exposes only aggregate server-owned counts. */
  resourceCapacity(): ReturnType<typeof resourceCapacityFor> {
    return resourceCapacityFor(this.retainedResourceCount() + this.pendingResourceReservations);
  }

  private retainedResourceCount(): number {
    const ids = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.status === 'completed' || session.status === 'failed') continue;
      if ((session.status === 'paused' || session.status === 'interrupted') && resourceRetentionFor({
        status: session.status,
        planPath: session.planPath,
        lastActivityAt: session.lastActivityAt ?? session.createdAt,
      }).status === 'recycled') continue;
      ids.add(session.id);
    }
    for (const row of this.deps.store?.listSessions() ?? []) {
      if (row.status === 'completed' || row.status === 'failed') continue;
      if ((row.status === 'paused' || row.status === 'interrupted') && resourceRetentionFor({
        status: row.status,
        planPath: this.deps.store?.getLearnerState<number[]>(`session:planPath:${row.id}`),
        lastActivityAt: row.updatedAt,
      }).status === 'recycled') continue;
      if (!row.clusterName) continue;
      ids.add(row.id);
    }
    return ids.size;
  }

  private reserveResourceSlot(): () => void {
    if (this.retainedResourceCount() + this.pendingResourceReservations >= MAX_CONCURRENT_LEARNER_RESOURCES) {
      throw new SessionCapacityError();
    }
    this.pendingResourceReservations += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pendingResourceReservations -= 1;
    };
  }

  /**
   * Remove expired retention rows and durable rows whose cluster disappeared
   * while this process was offline before admitting another resource.
   */
  private async reconcileCapacityResources(): Promise<void> {
    if (!this.deps.store) return;
    await this.recycleExpired(this.now());
    for (const row of this.deps.store.listSessions()) {
      if (row.status === 'completed' || row.status === 'failed' || this.sessions.has(row.id)) continue;
      if (!row.clusterName || !(await this.deps.clusters.exists(row.clusterName).catch(() => false))) {
        // A resource that disappeared while the backend was offline is an
        // interrupted learner session, not a failed submission. Keeping this
        // lifecycle state preserves retention visibility and makes the row
        // eligible for the normal interrupted-session recovery/recycle flow.
        const at = this.now().toISOString();
        this.deps.store.markSessionFinished(row.id, 'interrupted', at);
        // The cluster binding is machine-local and no longer points to a live
        // resource. Preserve the interrupted learner row without consuming a
        // capacity slot or attempting a dead reattach later.
        this.deps.store.clearSessionCluster(row.id, at);
      }
    }
  }

  /** Track a live terminal socket for `sessionId`; returns an untrack cleanup callback. */
  attachSocket(sessionId: string, socket: { close(): void }): () => void {
    let set = this.sockets.get(sessionId);
    if (!set) {
      set = new Set();
      this.sockets.set(sessionId, set);
    }
    set.add(socket);
    return () => {
      const current = this.sockets.get(sessionId);
      if (!current) return;
      current.delete(socket);
      if (current.size === 0) this.sockets.delete(sessionId);
    };
  }

  /** Close and untrack all live terminal sockets attached to `sessionId`. */
  detachSockets(sessionId: string): number {
    const set = this.sockets.get(sessionId);
    if (!set) return 0;
    this.sockets.delete(sessionId);
    let closed = 0;
    for (const socket of set) {
      try {
        socket.close();
        closed += 1;
      } catch {
        // Socket may already be closing; ignore.
      }
    }
    return closed;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /** Return an in-memory session, or rehydrate a durable paused session whose cluster survived restart. */
  async getOrRehydrate(id: string): Promise<Session | undefined> {
    return this.sessions.get(id) ?? (await this.rehydratePaused(id)) ?? undefined;
  }

  list(): Session[] {
    return [...this.sessions.values()];
  }

  /** Current time; injectable so exam deadlines are deterministic in tests. */
  now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  /** Persist a session's status transition and mirror it in memory. */
  private persist(
    session: Session,
    status: 'preparing' | 'running' | 'paused' | 'grading' | 'completed' | 'failed' | 'interrupted',
  ): void {
    session.status = status;
    const when = this.now().toISOString();
    session.lastActivityAt = when;
    this.deps.store?.updateSessionStatus(session.id, status, when);
  }

  /**
   * Persist a session status transition from an asynchronous background task (such as
   * `runPrep`) inside a fresh store context + flush when `runWithBackgroundStore` is
   * provided. Never throws so background tasks cannot emit unhandled rejections.
   */
  private async persistBackground(
    session: Session,
    status: 'preparing' | 'running' | 'paused' | 'grading' | 'completed' | 'failed' | 'interrupted',
  ): Promise<void> {
    session.status = status;
    const when = this.now().toISOString();
    session.lastActivityAt = when;
    if (!this.deps.store) return;
    try {
      if (this.deps.runWithBackgroundStore) {
        await this.deps.runWithBackgroundStore(() => {
          this.deps.store?.updateSessionStatus(session.id, status, when);
        });
      } else {
        this.deps.store.updateSessionStatus(session.id, status, when);
      }
    } catch {
      // Background persistence failure must never trigger an unhandled promise rejection.
    }
  }

  /** Stamp a session as terminal (`completed`) on disk after a submit. */
  markCompleted(id: string): void {
    const session = this.sessions.get(id);
    if (session) session.status = 'completed';
    this.deps.store?.markSessionFinished(id, 'completed', this.now().toISOString());
  }

  /**
   * Provision a fresh cluster for a new session. For an exam, the broken
   * environment is seeded in the background and the exam clock starts only
   * after seeding finishes. Writes the session through to the store.
   */
  async create(options: CreateSessionOptions = {}): Promise<Session> {
    await this.reconcileCapacityResources();
    const releaseReservation = this.reserveResourceSlot();
    const id = (this.deps.newId ?? randomUUID)();
    let handle: ClusterHandle;
    try {
      handle = await this.deps.clusters.create(sessionClusterName(id));
    } catch (error) {
      releaseReservation();
      throw error;
    }
    const startedAt = this.now();
    const initialStatus = options.exam ? 'preparing' : 'running';
    const session: Session = {
      id,
      accountId: options.accountId ?? null,
      cluster: handle,
      client: this.deps.makeClient(handle),
      createdAt: startedAt.toISOString(),
      lastActivityAt: startedAt.toISOString(),
      status: initialStatus,
    };
    if (options.exam) {
      session.pendingExam = { ...options.exam };
      session.workspaceSubpath = this.subpathForMock(options.exam.examId, startedAt);
      session.workspaceDir = this.workspaceForMock(options.exam.examId, startedAt);
      session.prep = {
        status: 'running',
        startedAt: this.now().toISOString(),
        finishedAt: null,
        ok: null,
        steps: EXAM_PREP_STEPS.map((step) => ({
          questionNumber: step.questionNumber,
          title: step.title,
          status: 'pending',
        })),
      };
    }
    if (options.exerciseNumber !== undefined) {
      const exerciseNumber = this.canonicalExerciseNumber(options.exerciseNumber);
      session.exerciseNumber = exerciseNumber;
      session.workspaceSubpath = this.subpathForExercise(exerciseNumber);
      session.workspaceDir = this.workspaceForExercise(exerciseNumber);
    } else if (!options.exam) {
      session.workspaceSubpath = this.subpathForBlank(id);
      session.workspaceDir = this.workspaceForBlank(id);
    }
    if (options.planPath && options.planPath.length > 0) {
      session.planPath = [...options.planPath];
      this.deps.store?.setLearnerState(`session:planPath:${id}`, session.planPath);
    }
    // Store before starting prep so reads work while seeding runs.
    this.sessions.set(id, session);
    this.deps.store?.createSession({
      id,
      accountId: options.accountId ?? null,
      kind: options.exam ? 'exam' : 'exercise',
      examId: options.exam?.examId ?? null,
      exerciseNumber: session.exerciseNumber ?? null,
      status: session.prep ? 'preparing' : 'running',
      clusterName: handle.name,
      createdAt: session.createdAt,
      startedAt: session.prep ? null : session.createdAt,
      updatedAt: session.createdAt,
    });
    releaseReservation();
    if (session.prep) {
      if (this.deps.flushStore) {
        await this.deps.flushStore();
      }
      const task = this.runPrep(session);
      this.prepTasks.set(id, task);
      void task;
    }
    return session;
  }

  /** Seed the exam environment, then start the exam clock. Never rejects. */
  private async runPrep(session: Session): Promise<void> {
    const prep = session.prep;
    if (!prep) return;
    try {
      // Yield to the event loop before seeding: the create response must still
      // report every step as `pending`, so prep may not advance synchronously.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await this.persistBackground(session, 'running');
      try {
        await prepareExamEnvironment(session.client, EXAM_PREP_STEPS, {
          now: () => this.now(),
          onStepStart: (_step: PrepStep, index: number) => {
            const state = prep.steps[index];
            if (state) state.status = 'running';
          },
          onStepDone: (result: PrepStepResult, index: number) => {
            const state = prep.steps[index];
            if (!state) return;
            if (result.ok) {
              state.status = 'ok';
              delete state.error;
            } else {
              state.status = 'failed';
              state.error = result.result.stderr.trim() || `exit code ${result.result.code}`;
            }
          },
        });
      } catch {
        // A throwing `shell` must not leave prep stuck in `running`.
        for (const state of prep.steps) {
          if (state.status === 'pending' || state.status === 'running') {
            state.status = 'failed';
            state.error = 'preparation aborted';
          }
        }
      } finally {
        const finishedAt = this.now();
        // Flush `running` status before flipping `prep.status = 'done'` so callers
        // that poll `/prep` and immediately request a terminal ticket always observe
        // the durable `running` row in Neon.
        await this.persistBackground(session, 'running');
        prep.status = 'done';
        prep.finishedAt = finishedAt.toISOString();
        prep.ok = prep.steps.every((step) => step.status === 'ok');
        // The exam runs whether or not every prep step succeeded (a failed step is
        // surfaced via `prep`), so the session is live either way.
        if (session.pendingExam) {
          session.exam = startExam({ ...session.pendingExam, now: finishedAt.getTime() });
          session.pendingExam = undefined;
        }
      }
    } catch {
      // Belt-and-suspenders guard: background prep must never emit an unhandled rejection.
    }
  }

  /** Await an in-flight prep run (tests only); no-op when none is running. */
  async waitForPrep(id: string): Promise<void> {
    const task = this.prepTasks.get(id);
    if (!task) return;
    try {
      await task;
    } finally {
      this.prepTasks.delete(id);
    }
  }

  /**
   * Re-attach a persisted `paused` session after a backend restart when its
   * kind cluster still exists. If the cluster is gone, marks the stale row
   * `interrupted` so it no longer masquerades as resumable.
   */
  private async rehydratePaused(id: string): Promise<Session | null> {
    const row = this.deps.store?.getSession(id);
    if (!row || row.status !== 'paused' || !row.clusterName) return null;
    const alive = await this.deps.clusters.exists(row.clusterName).catch(() => false);
    if (!alive) {
      this.deps.store?.markSessionFinished(id, 'interrupted', this.now().toISOString());
      return null;
    }
    const handle: ClusterHandle = {
      name: row.clusterName,
      context: this.deps.clusters.contextFor(row.clusterName),
      kubeconfig: this.deps.clusters.kubeconfigFor(row.clusterName),
    };
    const rehydratedSubpath =
      row.kind === 'exam' && row.examId
        ? this.subpathForMock(row.examId, new Date(row.createdAt))
        : row.exerciseNumber !== null
          ? this.subpathForExercise(row.exerciseNumber)
          : this.subpathForBlank(row.id);
    const session: Session = {
      id: row.id,
      accountId: row.accountId ?? null,
      cluster: handle,
      client: this.deps.makeClient(handle),
      createdAt: row.createdAt,
      lastActivityAt: row.updatedAt,
      title: this.deps.store?.getLearnerState<string>(`session:title:${row.id}`) ?? undefined,
      planPath: this.deps.store?.getLearnerState<number[]>(`session:planPath:${row.id}`) ?? undefined,
      status: 'paused',
      workspaceSubpath: rehydratedSubpath,
      workspaceDir:
        row.kind === 'exam' && row.examId
          ? this.workspaceForMock(row.examId, new Date(row.createdAt))
          : row.exerciseNumber !== null
            ? this.workspaceForExercise(row.exerciseNumber)
            : this.workspaceForBlank(row.id),
      ...(row.exerciseNumber !== null ? { exerciseNumber: row.exerciseNumber } : {}),
    };
    this.sessions.set(row.id, session);
    return session;
  }

  /**
   * Pause a session: detach its terminal, persist `paused`, and keep the kind
   * cluster running so the work is preserved and resumable later. Idempotent —
   * pausing an already-paused session returns it unchanged. Returns null when
   * the id is unknown.
   */
  private subpathForExercise(exerciseNumber: number): string {
    exerciseNumber = this.canonicalExerciseNumber(exerciseNumber);
    const ex = this.deps.content?.exercises?.find((e) => e.number === exerciseNumber);
    return labWorkspaceSubpath(exerciseNumber, ex?.title ?? `lab-${exerciseNumber}`);
  }

  private subpathForMock(examId: string, startedAt: Date): string {
    return mockWorkspaceSubpath(examId, startedAt);
  }

  private subpathForBlank(id: string): string {
    return blankWorkspaceSubpath(id);
  }

  /**
   * Resolve (and backfill) the validated `workspaceSubpath` for a live or
   * SQLite/Neon-hydrated session.
   */
  resolveWorkspaceSubpath(session: Session): string | undefined {
    const ex =
      session.exerciseNumber !== undefined
        ? this.deps.content?.exercises?.find((e) => e.number === this.canonicalExerciseNumber(session.exerciseNumber!))
        : undefined;
    const derived = deriveWorkspaceSubpath({
      workspaceSubpath: session.workspaceSubpath,
      workspaceDir: session.workspaceDir,
      exerciseNumber: session.exerciseNumber ?? null,
      exerciseTitle: ex?.title ?? null,
      examId: session.exam?.examId ?? session.pendingExam?.examId ?? null,
      createdAt: session.createdAt,
      sessionId: session.id,
    });
    if (derived) {
      session.workspaceSubpath = derived;
    }
    return derived;
  }

  private workspaceForExercise(exerciseNumber: number): string | undefined {
    exerciseNumber = this.canonicalExerciseNumber(exerciseNumber);
    if (this.deps.sandboxWorkspaceOnly) {
      return undefined;
    }
    const ex = this.deps.content?.exercises?.find((e) => e.number === exerciseNumber);
    if (this.deps.virtualWorkspace) {
      return `/preview-workspace/${this.subpathForExercise(exerciseNumber)}`;
    }
    return ensureLabWorkspace(resolveWorkspaceRoot(), exerciseNumber, ex?.title ?? `lab-${exerciseNumber}`);
  }

  private workspaceForMock(examId: string, startedAt: Date): string | undefined {
    if (this.deps.sandboxWorkspaceOnly) {
      return undefined;
    }
    if (this.deps.virtualWorkspace) {
      return `/preview-workspace/${this.subpathForMock(examId, startedAt)}`;
    }
    return ensureMockWorkspace(resolveWorkspaceRoot(), examId, startedAt);
  }

  private workspaceForBlank(id: string): string | undefined {
    if (this.deps.sandboxWorkspaceOnly) {
      return undefined;
    }
    if (this.deps.virtualWorkspace) {
      return `/preview-workspace/${this.subpathForBlank(id)}`;
    }
    return ensureBlankWorkspace(resolveWorkspaceRoot(), id);
  }

  setExercise(id: string, exerciseNumber: number): Session | null {
    exerciseNumber = this.canonicalExerciseNumber(exerciseNumber);
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.exam || s.pendingExam) return s;
    s.exerciseNumber = exerciseNumber;
    s.workspaceSubpath = this.subpathForExercise(exerciseNumber);
    s.workspaceDir = this.workspaceForExercise(exerciseNumber);
    try {
      this.deps.store?.updateSessionExercise(id, exerciseNumber);
    } catch {
      // Best effort persistence
    }
    return s;
  }

  async pause(id: string): Promise<Session | null> {
    const session = this.sessions.get(id) ?? (await this.rehydratePaused(id));
    if (!session) return null;
    this.detachSockets(id);
    if (session.status === 'paused') return session;
    if (session.exam) {
      session.exam = pauseExam(session.exam, this.now().getTime());
    }
    await this.deps.clusters.stop?.(session.cluster.name);
    this.persist(session, 'paused');
    return session;
  }

  /** Pause all currently running/preparing sessions and stop their Docker containers. */
  async pauseAll(): Promise<{ pausedIds: string[] }> {
    const pausedIds: string[] = [];
    for (const s of [...this.sessions.values()]) {
      if (s.status === 'running' || s.status === 'preparing') {
        const res = await this.pause(s.id);
        if (res) pausedIds.push(res.id);
      }
    }
    return { pausedIds };
  }

  /**
   * Resume a paused session: reattach to the SAME Session object and cluster —
   * never provisions a new control plane — and flip the row back to `running`.
   * Idempotent: resuming a running session is a no-op. Returns null when the id
   * is unknown.
   */
  async resume(id: string): Promise<Session | null> {
    const session = this.sessions.get(id) ?? (await this.rehydratePaused(id));
    if (!session) return null;
    if (session.status !== 'paused') return session;
    try {
      await this.deps.clusters.start?.(session.cluster.name, session.cluster.kubeconfig);
    } catch (err) {
      const alive = await this.deps.clusters.exists(session.cluster.name).catch(() => false);
      if (!alive) {
        this.sessions.delete(id);
        this.deps.store?.markSessionFinished(id, 'interrupted', this.now().toISOString());
        return null;
      }
      throw err;
    }
    if (session.exam) {
      session.exam = resumeExam(session.exam, this.now().getTime());
    }
    this.persist(session, 'running');
    return session;
  }

  /** Recycle paused/interrupted resources whose server-owned retention deadline has passed. */
  async recycleExpired(now = this.now()): Promise<string[]> {
    if (!this.deps.store) return [];
    const recycled: string[] = [];
    const rows = this.deps.store.listSessions({ status: ['paused', 'interrupted'] });
    for (const row of rows) {
      const planPath = this.deps.store.getLearnerState<number[]>(`session:planPath:${row.id}`);
      const retention = resourceRetentionFor({
        status: row.status,
        planPath,
        lastActivityAt: row.updatedAt,
        nowMs: now.getTime(),
      });
      if (retention.status !== 'recycled') continue;
      const live = this.sessions.get(row.id);
      if (live) {
        this.detachSockets(row.id);
        await this.deps.clusters.delete(live.cluster.name).catch(() => {});
        this.sessions.delete(row.id);
      } else if (row.clusterName) {
        await this.deps.clusters.delete(row.clusterName).catch(() => {});
      }
      this.deps.store.markSessionFinished(row.id, 'interrupted', now.toISOString());
      recycled.push(row.id);
    }
    return recycled;
  }

  /** Recover a boot-interrupted session only when its original cluster survives. */
  async recoverInterrupted(id: string): Promise<Session | null> {
    const current = this.sessions.get(id);
    if (current) {
      if (current.status === 'interrupted') this.persist(current, 'running');
      return current.status === 'running' ? current : null;
    }
    const row = this.deps.store?.getSession(id);
    if (!row || row.status !== 'interrupted' || !row.clusterName) return null;
    const alive = await this.deps.clusters.exists(row.clusterName).catch(() => false);
    if (!alive) return null;
    const handle: ClusterHandle = {
      name: row.clusterName,
      context: this.deps.clusters.contextFor(row.clusterName),
      kubeconfig: this.deps.clusters.kubeconfigFor(row.clusterName),
    };
    const workspaceSubpath = row.exerciseNumber !== null
      ? this.subpathForExercise(row.exerciseNumber)
      : row.kind === 'exam' && row.examId
        ? this.subpathForMock(row.examId, new Date(row.createdAt))
        : this.subpathForBlank(row.id);
    const session: Session = {
      id: row.id,
      accountId: row.accountId ?? null,
      cluster: handle,
      client: this.deps.makeClient(handle),
      createdAt: row.createdAt,
      title: this.deps.store?.getLearnerState<string>(`session:title:${row.id}`) ?? undefined,
      status: 'interrupted',
      workspaceSubpath,
      workspaceDir: row.exerciseNumber !== null
        ? this.workspaceForExercise(row.exerciseNumber)
        : row.kind === 'exam' && row.examId
          ? this.workspaceForMock(row.examId, new Date(row.createdAt))
          : this.workspaceForBlank(row.id),
      ...(row.exerciseNumber !== null ? { exerciseNumber: row.exerciseNumber } : {}),
    };
    this.sessions.set(row.id, session);
    this.persist(session, 'running');
    return session;
  }

  /**
   * Tear down a session and its cluster. Marks the durable row `interrupted`
   * (never `completed`, which is reserved for graded submissions). Idempotent —
   * a second call on an unknown id returns false. Returns true when it actually
   * destroyed the session.
   */
  async destroy(id: string): Promise<boolean> {
    this.detachSockets(id);
    const session = this.sessions.get(id);
    if (session) {
      this.sessions.delete(id);
      this.deps.store?.markSessionFinished(id, 'interrupted', this.now().toISOString());
      session.status = 'interrupted';
      await this.deps.clusters.delete(session.cluster.name);
      return true;
    }
    const row = this.deps.store?.getSession(id);
    if (row && (row.status === 'paused' || row.status === 'running' || row.status === 'preparing')) {
      this.deps.store?.markSessionFinished(id, 'interrupted', this.now().toISOString());
      if (row.clusterName) {
        await this.deps.clusters.delete(row.clusterName);
      }
      return true;
    }
    return false;
  }

  /**
   * Detect and delete orphaned `cka-*` kind clusters that do not belong to any
   * active or paused session.
   */
  /** List kind clusters matching prefix, annotated with session status and Docker state. */
  async listClustersWithStatus(
    prefix = 'cka-',
  ): Promise<{ name: string; sessionId: string | null; status: string; dockerState: string }[]> {
    const clusters = await this.deps.clusters.list();
    const byCluster = new Map<string, { id: string; status: string }>();
    for (const s of this.sessions.values()) {
      if (s.cluster?.name) byCluster.set(s.cluster.name, { id: s.id, status: s.status });
    }
    if (this.deps.store) {
      for (const row of this.deps.store.listSessions({ status: ['paused', 'running', 'preparing'] })) {
        if (row.clusterName && !byCluster.has(row.clusterName)) {
          byCluster.set(row.clusterName, { id: row.id, status: row.status });
        }
      }
    }
    const matching = clusters.filter((name) => !prefix || name.startsWith(prefix));
    return Promise.all(
      matching.map(async (name) => {
        const hit = byCluster.get(name);
        const dockerState = (await this.deps.clusters.containerState?.(name).catch(() => 'unknown')) ?? 'unknown';
        return {
          name,
          sessionId: hit?.id ?? null,
          status: hit ? hit.status : 'orphaned',
          dockerState,
        };
      }),
    );
  }

  /** Stop Docker containers for a cluster by name. */
  async stopClusterByName(name: string): Promise<void> {
    await this.deps.clusters.stop?.(name);
  }

  /** Start Docker containers for a cluster by name. */
  async startClusterByName(name: string): Promise<void> {
    await this.deps.clusters.start?.(name, this.deps.clusters.kubeconfigFor(name));
  }

  /** Check Docker, kind, and kubectl prerequisites. */
  async checkPrerequisites(): Promise<{ id: string; label: string; ok: boolean; detail: string }[]> {
    return (await this.deps.clusters.checkPrerequisites?.()) ?? [];
  }

  /** Re-attach an existing Docker/kind cluster as an active Session. */
  async attachCluster(clusterName: string, accountId?: string): Promise<Session> {
    for (const s of this.sessions.values()) {
      if (s.cluster?.name === clusterName && (s.status === 'running' || s.status === 'paused')) {
        if (s.status === 'paused') {
          const resumed = await this.resume(s.id);
          if (resumed) return resumed;
        }
        return s;
      }
    }
    const handle: ClusterHandle = {
      name: clusterName,
      context: this.deps.clusters.contextFor(clusterName),
      kubeconfig: this.deps.clusters.kubeconfigFor(clusterName),
    };
    const state = await this.deps.clusters.containerState?.(clusterName).catch(() => 'running');
    if (state === 'stopped') {
      await this.deps.clusters.start?.(clusterName, handle.kubeconfig);
    }
    const id = randomUUID();
    const createdAt = this.now().toISOString();
    const title = clusterName.startsWith('cka-blank-') ? 'Blank Cluster' : `Attached (${clusterName})`;
    const session: Session = {
      id,
      accountId: accountId ?? null,
      status: 'running',
      createdAt,
      cluster: handle,
      client: this.deps.makeClient(handle),
      title,
      workspaceSubpath: this.subpathForBlank(id),
      workspaceDir: this.workspaceForBlank(id),
    };
    this.sessions.set(id, session);
    this.deps.store?.createSession({
      id,
      accountId: accountId ?? null,
      kind: 'exercise',
      examId: null,
      exerciseNumber: null,
      status: 'running',
      clusterName,
      createdAt,
      startedAt: createdAt,
      updatedAt: createdAt,
    });
    this.deps.store?.setLearnerState(
      accountId ? `account:${accountId}:session:title:${id}` : `session:title:${id}`,
      title,
    );
    return session;
  }

  /**
   * Detect and delete kind clusters matching `prefix` (or explicit `names` list),
   * marking any associated active/paused sessions as `interrupted`.
   */
  async cleanupOrphanedClusters(
    prefix = 'cka-',
    names?: string[],
  ): Promise<{ removed: string[]; warnings: string[] }> {
    const removed: string[] = [];
    const warnings: string[] = [];

    const activeByCluster = new Map<string, string>();
    for (const s of this.sessions.values()) {
      if (s.cluster?.name) activeByCluster.set(s.cluster.name, s.id);
    }
    if (this.deps.store) {
      for (const row of this.deps.store.listSessions({ status: ['paused', 'running', 'preparing'] })) {
        if (row.clusterName && !activeByCluster.has(row.clusterName)) {
          activeByCluster.set(row.clusterName, row.id);
        }
      }
    }

    let targets: string[] = [];
    if (Array.isArray(names) && names.length > 0) {
      targets = names;
    } else {
      let clusters: string[] = [];
      try {
        clusters = await this.deps.clusters.list();
      } catch (err) {
        warnings.push(`failed to list kind clusters: ${err instanceof Error ? err.message : String(err)}`);
        return { removed, warnings };
      }
      targets = clusters.filter((name) => (!prefix || name.startsWith(prefix)) && !activeByCluster.has(name));
    }

    for (const name of targets) {
      try {
        await this.deps.clusters.delete(name);
        removed.push(name);
        const sid = activeByCluster.get(name);
        if (sid) {
          this.detachSockets(sid);
          this.sessions.delete(sid);
          this.deps.store?.markSessionFinished(sid, 'interrupted', this.now().toISOString());
        }
      } catch (err) {
        warnings.push(`failed to delete cluster ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { removed, warnings };
  }

  /** Provision a fresh blank kind cluster and register it as an active session. */
  async createBlankCluster(
    customTitle?: string,
    accountId?: string,
  ): Promise<{ id: string; name: string; context: string; kubeconfig: string; title: string }> {
    await this.reconcileCapacityResources();
    const releaseReservation = this.reserveResourceSlot();
    const id = randomUUID();
    const name = `cka-blank-${id.slice(0, 8)}`;
    let cluster: ClusterHandle;
    try {
      cluster = await this.deps.clusters.create(name);
    } catch (error) {
      releaseReservation();
      throw error;
    }
    const createdAt = this.now().toISOString();
    const title = customTitle?.trim() || 'Blank Cluster';
    const session: Session = {
      id,
      accountId: accountId ?? null,
      status: 'running',
      createdAt,
      cluster,
      client: this.deps.makeClient(cluster),
      title,
      workspaceSubpath: this.subpathForBlank(id),
      workspaceDir: this.workspaceForBlank(id),
    };
    this.sessions.set(id, session);
    this.deps.store?.createSession({
      id,
      accountId: accountId ?? null,
      kind: 'exercise',
      examId: null,
      exerciseNumber: null,
      status: 'running',
      clusterName: cluster.name,
      createdAt,
      startedAt: createdAt,
      updatedAt: createdAt,
    });
    this.deps.store?.setLearnerState(
      accountId ? `account:${accountId}:session:title:${id}` : `session:title:${id}`,
      title,
    );
    releaseReservation();
    return { id, ...cluster, title };
  }
}
