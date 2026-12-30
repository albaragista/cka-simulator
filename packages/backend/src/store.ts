/**
 * Durable store: the single SQLite database behind sessions, history,
 * study progress and attendance.
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) — synchronous, file-based,
 * no native addon. Every other module talks to the database through the typed
 * functions here; none issue SQL directly.
 *
 * The schema is created idempotently on open and versioned with
 * `PRAGMA user_version` so future changes can migrate in place.
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { REPO_ROOT } from './content.ts';
import type { GradeReport } from './grader/types.ts';
import { isAllowedLearnerStateKey, mergeLearnerStateRow } from './sync/snapshot.ts';

const CURRENT_VERSION = 4;

export interface LabRow {
  id: string;
  accountId: string;
  title: string;
  taskSteps: string[];
  commandValidations: Array<{ command: string; expectedOutput?: string; pattern?: string; expectedExitCode?: number }>;
  references: Array<{ label: string; url: string }>;
  domainId: string;
  notes: string;
  published: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLabInput extends Omit<LabRow, 'id' | 'createdAt' | 'updatedAt'> {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type UpdateLabInput = Partial<Pick<LabRow, 'title' | 'taskSteps' | 'commandValidations' | 'references' | 'domainId' | 'notes' | 'published'>>;

/** A graded attempt stored in history (exam or exercise). */
export interface AttemptRow {
  /** Optional portable ownership metadata; legacy rows are unowned. */
  accountId?: string | null;
  id: string;
  sessionId: string | null;
  kind: 'exam' | 'exercise';
  examId: string | null;
  exerciseNumber: number | null;
  title: string;
  domain: string | null;
  /** 0-100 for exams (points-weighted); 0-100 normalized for exercises. */
  score: number | null;
  passed: 0 | 1 | null;
  durationMs: number | null;
  startedAt: string | null;
  submittedAt: string;
  /** JSON blob: per-question breakdown for exams, task/notes summary for exercises. */
  detail: unknown;
}

/** One graded question within an exam attempt. */
export interface QuestionResultRow {
  attemptId: string;
  questionNumber: number;
  /** Points awarded out of the question's `points`. */
  awarded: number;
  points: number;
  /** Normalized 0-100 for the question. */
  score: number;
  passed: 0 | 1;
  report: GradeReport;
  suggestion: string | null;
}

export interface SessionRow {
  id: string;
  accountId?: string | null;
  kind: 'exam' | 'exercise';
  examId: string | null;
  exerciseNumber: number | null;
  status: SessionStatus;
  clusterName: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

/** Every lifecycle status a session row may carry (the column is free-form). */
export type SessionStatus =
  | 'preparing'
  | 'running'
  | 'paused'
  | 'grading'
  | 'completed'
  | 'failed'
  | 'interrupted';

/** Filter accepted by `Store.listSessions`. */
export interface SessionFilter {
  kind?: 'exam' | 'exercise';
  status?: SessionStatus[];
  exerciseNumber?: number;
}

/** One `learner_state` row; `value` is the raw JSON string. */
export interface LearnerStateRow {
  accountId?: string | null;
  key: string;
  value: string;
  updatedAt: string;
}

/** Reset scopes accepted by `Store.resetState`. */
export type ResetScope = 'all' | 'plan' | 'history' | 'sessions';

/** Result of a scoped reset: what was applied plus deleted-row counts. */
export interface ResetStateResult {
  applied: ResetScope[];
  counts: Record<string, number>;
}

/** OAuth account row (tokens stored encrypted at rest). */
export interface AuthAccountRow {
  id: string;
  provider: string;
  providerSub: string;
  email: string;
  name: string | null;
  pictureUrl: string | null;
  scopes: string;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: string;
  createdAt: string;
  updatedAt: string;
  role: string | null;
  banned: boolean;
}

/** Browser session row; `id` is the SHA-256 hash of the opaque cookie token. */
export interface AuthSessionRow {
  id: string;
  accountId: string;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
}

/** Short-lived OAuth PKCE + OIDC state row (10-minute TTL, single-use). */
export interface OAuthStateRow {
  state: string;
  codeVerifier: string;
  nonce: string;
  requestedScope: string;
  returnTo: string;
  expiresAt: string;
}

/** Per-account Google Drive sync configuration and status. */
export interface SyncStateRow {
  accountId: string;
  driveEnabled: 0 | 1;
  autoSync: 0 | 1;
  driveFileId: string | null;
  lastSyncedAt: string | null;
  lastSnapshotSha256: string | null;
  lastStatus: string;
  lastError: string | null;
  updatedAt: string;
}

export interface AdminAuditRow { id: string; actorAccountId: string; action: string; targetType: string; targetId: string | null; metadata: unknown; createdAt: string; }
export interface AdminLabRow { id: string; title: string; description: string | null; domain: string | null; metadata: unknown; published: boolean; archived: boolean; sourceLabId: string | null; createdAt: string; updatedAt: string; }
export interface AdminOverrideRow { id: string; actorAccountId: string; environment: string; labId: string | null; sessionId: string | null; commandHash: string; blockReason: string; adminReason: string; status: 'pending' | 'confirmed' | 'consumed' | 'expired' | 'denied'; expiresAt: string; tokenHash: string | null; confirmedAt: string | null; createdAt: string; }
export interface AdminOverrideImportResult { overridesInserted: number; auditsInserted: number; conflicts: string[]; }

/** Upsert input for an OAuth account. */
export interface UpsertAuthAccountInput {
  provider?: string;
  providerSub: string;
  email: string;
  name: string | null;
  pictureUrl: string | null;
  scopes: string;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: string;
  nowIso?: string;
  role?: string | null;
  banned?: boolean;
}

/** Payload for transactional snapshot restore/merge into local SQLite. */
export interface ApplySyncedDataInput {
  mode: 'replace' | 'merge';
  accountId?: string;
  /**
   * When true (ONLY permitted on single-user local SQLite with zero other
   * `auth_accounts` rows), reconciles colliding ownerless (`account_id IS NULL`)
   * rows instead of failing with a primary-key constraint collision.
   */
  adoptUnownedLocal?: boolean;
  sessions: Array<Omit<SessionRow, 'clusterName'>>;
  attempts: AttemptRow[];
  questionResults: QuestionResultRow[];
  learnerState: LearnerStateRow[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  kind TEXT NOT NULL,
  exam_id TEXT,
  exercise_number INTEGER,
  status TEXT NOT NULL,
  cluster_name TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
  ,role TEXT
  ,banned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES sessions(id),
  kind TEXT NOT NULL,
  exam_id TEXT,
  exercise_number INTEGER,
  title TEXT NOT NULL,
  domain TEXT,
  score INTEGER,
  passed INTEGER,
  duration_ms INTEGER,
  started_at TEXT,
  submitted_at TEXT NOT NULL,
  detail TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS question_results (
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  question_number INTEGER NOT NULL,
  awarded REAL NOT NULL,
  points REAL NOT NULL,
  score INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  report TEXT NOT NULL,
  suggestion TEXT,
  PRIMARY KEY (attempt_id, question_number)
);

CREATE TABLE IF NOT EXISTS learner_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS attempts_submitted_idx ON attempts(submitted_at DESC);
CREATE INDEX IF NOT EXISTS attempts_kind_idx ON attempts(kind);
-- Practice list ordering + the paused-resume lookup + reset scans.
CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions(updated_at DESC);
CREATE INDEX IF NOT EXISTS sessions_exercise_idx ON sessions(exercise_number);
CREATE INDEX IF NOT EXISTS sessions_status_idx ON sessions(status);
CREATE INDEX IF NOT EXISTS learner_state_key_idx ON learner_state(key);
`;

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS auth_accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'google',
  provider_sub TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  name TEXT,
  picture_url TEXT,
  scopes TEXT NOT NULL,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  requested_scope TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_state (
  account_id TEXT PRIMARY KEY REFERENCES auth_accounts(id) ON DELETE CASCADE,
  drive_enabled INTEGER NOT NULL DEFAULT 0,
  auto_sync INTEGER NOT NULL DEFAULT 1,
  drive_file_id TEXT,
  last_synced_at TEXT,
  last_snapshot_sha256 TEXT,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_sessions_account_idx ON auth_sessions(account_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON auth_sessions(expires_at);
CREATE INDEX IF NOT EXISTS oauth_states_expires_idx ON oauth_states(expires_at);
`;

const SCHEMA_V4 = `
CREATE TABLE IF NOT EXISTS labs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL,
  task_steps TEXT NOT NULL,
  command_validations TEXT NOT NULL,
  references_json TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  notes TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS labs_account_updated_idx ON labs(account_id, updated_at DESC);
`;

const SCHEMA_ADMIN = `
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id TEXT PRIMARY KEY,
  actor_account_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit_log(created_at DESC);

CREATE TABLE IF NOT EXISTS admin_labs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  domain TEXT,
  metadata_json TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  source_lab_id TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_lab_permissions (
  lab_id TEXT NOT NULL REFERENCES admin_labs(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  resource TEXT NOT NULL,
  PRIMARY KEY (lab_id, domain, resource)
);

CREATE TABLE IF NOT EXISTS admin_override_requests (
  id TEXT PRIMARY KEY,
  actor_account_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  lab_id TEXT,
  session_id TEXT,
  command_hash TEXT NOT NULL,
  block_reason TEXT NOT NULL,
  admin_reason TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  token_hash TEXT,
  confirmed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_override_expiry_idx ON admin_override_requests(expires_at);
`;

export interface Store {
  /** Raw handle, exposed only for tests. */
  readonly db: DatabaseSync;
  readonly path: string;

  // ---- admin lab authoring -----------------------------------------------
  createLab(input: CreateLabInput): LabRow;
  getLab(id: string): LabRow | null;
  listLabs(accountId?: string): LabRow[];
  updateLab(id: string, accountId: string, patch: UpdateLabInput, updatedAt?: string): LabRow | null;

  // ---- sessions -----------------------------------------------------------
  /** Nullable columns may be omitted; they are stored as NULL. */
  createSession(row: Omit<SessionRow, 'updatedAt' | 'accountId' | 'examId' | 'exerciseNumber' | 'clusterName' | 'startedAt' | 'finishedAt'> & Partial<Pick<SessionRow, 'accountId' | 'examId' | 'exerciseNumber' | 'clusterName' | 'startedAt' | 'finishedAt'>> & { updatedAt?: string }): void;
  updateSessionStatus(id: string, status: SessionStatus, when?: string): void;
  updateSessionExercise(id: string, exerciseNumber: number, when?: string): void;
  /** Mark a session finished (completed|failed|interrupted) and stamp `finished_at`. */
  markSessionFinished(id: string, status: 'completed' | 'failed' | 'interrupted', when?: string): void;
  /** Remove a dead machine-local cluster binding while preserving the session row. */
  clearSessionCluster(id: string, when?: string): void;
  getSession(id: string): SessionRow | null;
  /**
   * Every session row, newest activity first. With no filter this is `DESC
   * updated_at` ordering — the order the Practice table renders.
   */
  listSessions(filter?: SessionFilter): SessionRow[];
  /** Newest paused row for an exercise number, or null when it has none. */
  sessionExistsPaused(exerciseNumber: number): SessionRow | null;
  /** Count of rows currently in `paused`. */
  countPaused(): number;
  /** Mark any still-running/preparing session as interrupted. Returns ids changed. */
  sweepInterrupted(when: string): string[];

  // ---- usage / reset helpers ---------------------------------------------
  /** Every session row (all kinds, no ordering guarantees beyond updated_at DESC). */
  getUsageRows(): SessionRow[];
  /** Every attempt row (exams and practice alike). */
  getAttemptRows(): AttemptRow[];

  // ---- attempts -----------------------------------------------------------
  /** Nullable columns may be omitted; they are stored as NULL. */
  insertAttempt(row: Omit<AttemptRow, 'id' | 'sessionId' | 'examId' | 'exerciseNumber' | 'domain' | 'score' | 'passed' | 'durationMs' | 'startedAt'> & Partial<Pick<AttemptRow, 'sessionId' | 'examId' | 'exerciseNumber' | 'domain' | 'score' | 'passed' | 'durationMs' | 'startedAt'>> & { id?: string }): string;
  insertQuestionResults(attemptId: string, results: QuestionResultRow[]): void;
  listAttempts(kind?: 'exam' | 'exercise'): AttemptRow[];
  getAttempt(id: string): AttemptRow | null;
  getQuestionResults(attemptId: string): QuestionResultRow[];
  /** Every question_results row across all attempts, ordered deterministically. */
  getAllQuestionResults(): QuestionResultRow[];

  // ---- learner_state ------------------------------------------------------
  getLearnerState<T>(key: string): T | null;
  setLearnerState(key: string, value: unknown, updatedAt?: string): void;
  /**
   * Atomically read, transform, and persist a `learner_state` JSON entry inside
   * a SQLite `BEGIN IMMEDIATE ... COMMIT` transaction.
   */
  updateLearnerState<T>(
    key: string,
    updater: (current: T | null) => T,
    updatedAt?: string,
  ): T;
  /** Rows whose key starts with `prefix` (all rows when omitted). */
  labKeyRows(prefix?: string): LearnerStateRow[];
  /** Delete learner_state rows whose key starts with `prefix`. */
  deleteLabKeys(prefix: string): void;

  // ---- auth & sync (user_version = 2) -------------------------------------
  createOAuthState(row: OAuthStateRow): void;
  /** Atomically delete and return the matching oauth_states row if unexpired; prunes expired rows. */
  consumeOAuthState(state: string, nowIso: string): OAuthStateRow | null;
  pruneExpiredOAuthStates(nowIso: string): number;

  upsertAuthAccount(input: UpsertAuthAccountInput): AuthAccountRow;
  getAuthAccount(id: string): AuthAccountRow | null;
  updateAuthAccountTokens(
    id: string,
    tokens: {
      accessTokenEnc: string;
      refreshTokenEnc?: string | null;
      tokenExpiresAt: string;
      scopes?: string;
      updatedAt?: string;
    },
  ): void;
  updateAuthAccountModeration(id: string, role: string | null, banned: boolean, updatedAt?: string): void;
  listAuthAccounts?(): AuthAccountRow[];
  listAuthSessions?(): AuthSessionRow[];
  revokeAuthSessions?(accountId: string): number;
  appendAdminAudit?(row: Omit<AdminAuditRow, 'id'> & { id?: string }): AdminAuditRow;
  listAdminAudit?(limit?: number): AdminAuditRow[];
  listAdminOverrides?(): AdminOverrideRow[];
  importAdminOverrides?(overrides: AdminOverrideRow[], audits: AdminAuditRow[]): AdminOverrideImportResult;
  listAdminLabs?(): AdminLabRow[];
  createAdminLab?(input: Omit<AdminLabRow, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): AdminLabRow;
  updateAdminLab?(id: string, patch: Partial<Pick<AdminLabRow, 'title' | 'description' | 'domain' | 'metadata' | 'published' | 'archived'>>): AdminLabRow | null;
  createAdminOverride?(row: Omit<AdminOverrideRow, 'id' | 'createdAt'> & { id?: string }): AdminOverrideRow;
  getAdminOverride?(id: string): AdminOverrideRow | null;
  confirmAdminOverride?(id: string, tokenHash: string, confirmedAt: string): boolean;
  consumeAdminOverride?(id: string, tokenHash: string, context: { actorAccountId: string; environment: string; labId: string; sessionId: string; commandHash: string }): boolean;

  createAuthSession(row: AuthSessionRow): void;
  getAuthSession(idHash: string): AuthSessionRow | null;
  touchAuthSession(idHash: string, lastSeenAt: string): void;
  deleteAuthSession(idHash: string): boolean;
  pruneExpiredAuthSessions(nowIso: string): number;

  getSyncState(accountId: string): SyncStateRow | null;
  ensureSyncState(accountId: string, nowIso?: string): SyncStateRow;
  upsertSyncState(
    accountId: string,
    patch: Partial<Omit<SyncStateRow, 'accountId'>> & { updatedAt?: string },
  ): SyncStateRow;

  /**
   * Atomically adopt pre-login ownerless (`account_id IS NULL` / unprefixed
   * allowlisted `learner_state`) rows on a single-user local SQLite store.
   * Refuses to modify anything if another `auth_accounts` row exists.
   * Optional so Neon/cloud Store adapters intentionally omit it.
   */
  adoptUnownedLocalData?(accountId: string): boolean;

  /**
   * Apply restored or merged progress data to local SQLite inside a single
   * `BEGIN IMMEDIATE ... COMMIT` transaction (full rollback on failure).
   * Never touches `auth_accounts`, `auth_sessions`, `oauth_states`, or `sync_state`.
   */
  applySyncedData(input: ApplySyncedDataInput): void;

  // ---- reset --------------------------------------------------------------
  /**
   * Delete only the selected scopes and return `{ applied, counts }`. `all`
   * covers plan + history + sessions + lab keys; exam content/config is never
   * touched (it lives in static files).
   */
  resetState<T extends ResetScope>(scope: T | T[]): ResetStateResult;
  /** Reset only rows owned by one authenticated account. */
  resetStateForAccount(accountId: string, scope: ResetScope | ResetScope[]): ResetStateResult;
  /**
   * One calendar day (Asia/Shanghai) with the total tracked minutes the learner
   * was active. A day is "active" only when an attempt was graded on it.
   */
  listActivityDays(): ActivityDay[];

  close(): void;
}

/** Aggregate study minutes for one Asia/Shanghai calendar day. */
export interface ActivityDay {
  /** `YYYY-MM-DD` in Asia/Shanghai. */
  date: string;
  /** Total tracked minutes (sum of attempt durations, rounded). */
  minutes: number;
}

export function defaultDbPath(): string {
  return process.env.CKA_DB_PATH ?? resolve(REPO_ROOT, '.cka', 'simulator.db');
}

/** Open (creating if needed) and migrate the store. */
export function openStore(path: string = defaultDbPath()): Store {
  const isMemory = path === ':memory:';
  if (!isMemory) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  if (!isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  return makeStore(db, path);
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  let version = row.user_version;

  if (version < 1) {
    db.exec(SCHEMA);
    version = 1;
  } else {
    // Ensure base tables exist idempotently.
    db.exec(SCHEMA);
  }

  if (version < 2) {
    db.exec(SCHEMA_V2);
    version = 2;
  } else {
    // Ensure V2 tables exist idempotently.
    db.exec(SCHEMA_V2);
  }

  if (version < 3) {
    try { db.exec('ALTER TABLE sessions ADD COLUMN account_id TEXT'); } catch { /* already migrated */ }
    version = 3;
  }

  if (version < 4) {
    db.exec(SCHEMA_V4);
    version = 4;
  } else {
    db.exec(SCHEMA_V4);
  }

  // Account moderation columns are additive and intentionally do not bump the
  // public store version used by existing migration tests.
  try { db.exec('ALTER TABLE auth_accounts ADD COLUMN role TEXT'); } catch { /* already migrated */ }
  try { db.exec('ALTER TABLE auth_accounts ADD COLUMN banned INTEGER NOT NULL DEFAULT 0'); } catch { /* already migrated */ }
  db.exec(SCHEMA_ADMIN);
  try { db.exec('ALTER TABLE admin_labs ADD COLUMN archived INTEGER NOT NULL DEFAULT 0'); } catch { /* already migrated */ }
  try { db.exec('ALTER TABLE admin_labs ADD COLUMN source_lab_id TEXT'); } catch { /* already migrated */ }

  if (row.user_version < CURRENT_VERSION) {
    db.exec(`PRAGMA user_version = ${CURRENT_VERSION};`);
  }
}

function makeStore(db: DatabaseSync, path: string): Store {
  const nowIso = () => new Date().toISOString();

  // `node:sqlite` rejects `undefined` bindings — it wants explicit `null`.
  function val<T>(v: T | null | undefined): T | null {
    return v === undefined || v === null ? null : (v as T);
  }

  // Prepared up front; `node:sqlite` caches by SQL text.
  const q = {
    insertLab: db.prepare(
      `INSERT INTO labs (id, account_id, title, task_steps, command_validations, references_json, domain_id, notes, published, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    ),
    getLab: db.prepare('SELECT * FROM labs WHERE id = ?'),
    listLabs: db.prepare('SELECT * FROM labs WHERE (? IS NULL OR account_id = ?) ORDER BY updated_at DESC'),
    updateLab: db.prepare(
      `UPDATE labs SET title = ?, task_steps = ?, command_validations = ?, references_json = ?, domain_id = ?, notes = ?, published = ?, updated_at = ?
       WHERE id = ? AND account_id = ? RETURNING *`,
    ),
    insertSession: db.prepare(
      `INSERT INTO sessions (id, account_id, kind, exam_id, exercise_number, status, cluster_name, created_at, started_at, finished_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    updateStatus: db.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?'),
    updateExercise: db.prepare('UPDATE sessions SET exercise_number = ?, updated_at = ? WHERE id = ?'),
    updateStatusRunning: db.prepare(
      'UPDATE sessions SET status = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?',
    ),
    markFinished: db.prepare(
      'UPDATE sessions SET status = ?, finished_at = ?, updated_at = ? WHERE id = ?',
    ),
    clearSessionCluster: db.prepare('UPDATE sessions SET cluster_name = NULL, updated_at = ? WHERE id = ?'),
    getSession: db.prepare('SELECT * FROM sessions WHERE id = ?'),
    allSessions: db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC'),
    listSessions: db.prepare(
      `SELECT * FROM sessions
       WHERE (? IS NULL OR kind = ?)
         AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))
         AND (? IS NULL OR exercise_number = ?)
       ORDER BY updated_at DESC`,
    ),
    pausedForExercise: db.prepare(
      `SELECT * FROM sessions WHERE exercise_number = ? AND status = 'paused'
       ORDER BY updated_at DESC LIMIT 1`,
    ),
    countPaused: db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE status = 'paused'`),
    listAuthAccounts: db.prepare('SELECT * FROM auth_accounts ORDER BY updated_at DESC'),
    listAuthSessions: db.prepare('SELECT * FROM auth_sessions ORDER BY last_seen_at DESC'),
    revokeAuthSessions: db.prepare('DELETE FROM auth_sessions WHERE account_id = ?'),
    insertAdminAudit: db.prepare('INSERT INTO admin_audit_log (id, actor_account_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    getAdminAudit: db.prepare('SELECT * FROM admin_audit_log WHERE id = ?'),
    listAdminAudit: db.prepare('SELECT * FROM admin_audit_log ORDER BY created_at DESC LIMIT ?'),
    listAdminOverrides: db.prepare('SELECT * FROM admin_override_requests ORDER BY created_at ASC, id ASC'),
    listAdminLabs: db.prepare('SELECT * FROM admin_labs ORDER BY updated_at DESC'),
    insertAdminLab: db.prepare('INSERT INTO admin_labs (id, title, description, domain, metadata_json, published, archived, source_lab_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    updateAdminLab: db.prepare('UPDATE admin_labs SET title = COALESCE(?, title), description = COALESCE(?, description), domain = COALESCE(?, domain), metadata_json = COALESCE(?, metadata_json), published = COALESCE(?, published), archived = COALESCE(?, archived), updated_at = ? WHERE id = ?'),
    getAdminLab: db.prepare('SELECT * FROM admin_labs WHERE id = ?'),
    insertAdminOverride: db.prepare('INSERT INTO admin_override_requests (id, actor_account_id, environment, lab_id, session_id, command_hash, block_reason, admin_reason, status, expires_at, token_hash, confirmed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    getAdminOverride: db.prepare('SELECT * FROM admin_override_requests WHERE id = ?'),
    confirmAdminOverride: db.prepare("UPDATE admin_override_requests SET status = 'confirmed', token_hash = ?, confirmed_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?"),
    consumeAdminOverride: db.prepare("UPDATE admin_override_requests SET status = 'consumed', token_hash = NULL WHERE id = ? AND actor_account_id = ? AND environment = ? AND lab_id = ? AND session_id = ? AND command_hash = ? AND status = 'confirmed' AND expires_at > ? AND token_hash = ?"),
    sweep: db.prepare(
      `UPDATE sessions SET status = 'interrupted', updated_at = ?
       WHERE status IN ('running', 'preparing') RETURNING id`,
    ),
    allAttempts: db.prepare('SELECT * FROM attempts ORDER BY submitted_at DESC'),
    labKeys: db.prepare('SELECT key, value, updated_at FROM learner_state WHERE key LIKE ? ORDER BY key'),
    deleteLabKeys: db.prepare('DELETE FROM learner_state WHERE key LIKE ?'),
    insertAttempt: db.prepare(
      `INSERT INTO attempts (id, session_id, kind, exam_id, exercise_number, title, domain, score, passed, duration_ms, started_at, submitted_at, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertQuestion: db.prepare(
      `INSERT INTO question_results (attempt_id, question_number, awarded, points, score, passed, report, suggestion)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    listAttempts: db.prepare('SELECT * FROM attempts ORDER BY submitted_at DESC'),
    listAttemptsByKind: db.prepare('SELECT * FROM attempts WHERE kind = ? ORDER BY submitted_at DESC'),
    getAttempt: db.prepare('SELECT * FROM attempts WHERE id = ?'),
    getQuestionResults: db.prepare('SELECT * FROM question_results WHERE attempt_id = ? ORDER BY question_number'),
    allQuestionResults: db.prepare('SELECT * FROM question_results ORDER BY attempt_id, question_number'),
    getLearnerState: db.prepare('SELECT value FROM learner_state WHERE key = ?'),
    setLearnerState: db.prepare(
      `INSERT INTO learner_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ),
    // Auth & sync queries (V2)
    insertOAuthState: db.prepare(
      `INSERT INTO oauth_states (state, code_verifier, nonce, requested_scope, return_to, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    consumeOAuthState: db.prepare(
      `DELETE FROM oauth_states WHERE state = ? RETURNING state, code_verifier, nonce, requested_scope, return_to, expires_at`,
    ),
    pruneOAuthStates: db.prepare('DELETE FROM oauth_states WHERE expires_at <= ?'),
    upsertAuthAccount: db.prepare(
      `INSERT INTO auth_accounts (id, provider, provider_sub, email, name, picture_url, scopes, access_token_enc, refresh_token_enc, token_expires_at, created_at, updated_at, role, banned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider_sub) DO UPDATE SET
         provider = excluded.provider,
         email = excluded.email,
         name = excluded.name,
         picture_url = excluded.picture_url,
         scopes = excluded.scopes,
         access_token_enc = excluded.access_token_enc,
         refresh_token_enc = COALESCE(excluded.refresh_token_enc, auth_accounts.refresh_token_enc),
         token_expires_at = excluded.token_expires_at,
         -- Login/token refresh payloads do not carry moderation authority.
         -- Keep role and banned state until updateAuthAccountModeration changes it.
         role = COALESCE(excluded.role, auth_accounts.role),
         banned = auth_accounts.banned,
         updated_at = excluded.updated_at
       RETURNING *`,
    ),
    getAuthAccount: db.prepare('SELECT * FROM auth_accounts WHERE id = ?'),
    updateAuthAccountTokens: db.prepare(
      `UPDATE auth_accounts
       SET access_token_enc = ?,
           refresh_token_enc = COALESCE(?, refresh_token_enc),
           token_expires_at = ?,
           scopes = COALESCE(?, scopes),
           updated_at = ?
       WHERE id = ?`,
    ),
    updateAuthAccountModeration: db.prepare(
      `UPDATE auth_accounts SET role = ?, banned = ?, updated_at = ? WHERE id = ?`,
    ),
    insertAuthSession: db.prepare(
      `INSERT INTO auth_sessions (id, account_id, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?)`,
    ),
    getAuthSession: db.prepare('SELECT * FROM auth_sessions WHERE id = ?'),
    touchAuthSession: db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?'),
    deleteAuthSession: db.prepare('DELETE FROM auth_sessions WHERE id = ?'),
    pruneAuthSessions: db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?'),
    getSyncState: db.prepare('SELECT * FROM sync_state WHERE account_id = ?'),
    insertDefaultSyncState: db.prepare(
      `INSERT OR IGNORE INTO sync_state (account_id, drive_enabled, auto_sync, drive_file_id, last_synced_at, last_snapshot_sha256, last_status, last_error, updated_at)
       VALUES (?, 0, 1, NULL, NULL, NULL, 'idle', NULL, ?)`,
    ),
    upsertSyncState: db.prepare(
      `INSERT INTO sync_state (account_id, drive_enabled, auto_sync, drive_file_id, last_synced_at, last_snapshot_sha256, last_status, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         drive_enabled = excluded.drive_enabled,
         auto_sync = excluded.auto_sync,
         drive_file_id = excluded.drive_file_id,
         last_synced_at = excluded.last_synced_at,
         last_snapshot_sha256 = excluded.last_snapshot_sha256,
         last_status = excluded.last_status,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at
       RETURNING *`,
    ),
    // Buckets graded attempts into Asia/Shanghai calendar days. UTC+8 has no DST,
    // so a fixed offset is exact — SQLite's `+8 hours` matches Intl's Asia/Shanghai.
    activityDays: db.prepare(
      `SELECT date(submitted_at, '+8 hours') AS date,
              CAST(ROUND(SUM(COALESCE(duration_ms, 0)) / 60000.0) AS INTEGER) AS minutes
       FROM attempts
       GROUP BY date
       ORDER BY date`,
    ),
  };

  function labFromRow(row: Record<string, unknown>): LabRow {
    const parse = <T>(value: unknown, fallback: T): T => {
      if (typeof value !== 'string') return fallback;
      try { return JSON.parse(value) as T; } catch { return fallback; }
    };
    return {
      id: String(row.id), accountId: String(row.account_id), title: String(row.title),
      taskSteps: parse<string[]>(row.task_steps, []),
      commandValidations: parse<LabRow['commandValidations']>(row.command_validations, []),
      references: parse<LabRow['references']>(row.references_json, []),
      domainId: String(row.domain_id), notes: String(row.notes ?? ''),
      published: row.published === true || row.published === 1,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  function rowToSession(r: Record<string, unknown>): SessionRow {
    return {
      id: r.id as string,
      accountId: (r.account_id as string | null) ?? null,
      kind: r.kind as SessionRow['kind'],
      examId: (r.exam_id as string | null) ?? null,
      exerciseNumber: (r.exercise_number as number | null) ?? null,
      status: r.status as SessionRow['status'],
      clusterName: (r.cluster_name as string | null) ?? null,
      createdAt: r.created_at as string,
      startedAt: (r.started_at as string | null) ?? null,
      finishedAt: (r.finished_at as string | null) ?? null,
      updatedAt: r.updated_at as string,
    };
  }

  function rowToAttempt(r: Record<string, unknown>): AttemptRow {
    return {
      id: r.id as string,
      sessionId: (r.session_id as string | null) ?? null,
      kind: r.kind as AttemptRow['kind'],
      examId: (r.exam_id as string | null) ?? null,
      exerciseNumber: (r.exercise_number as number | null) ?? null,
      title: r.title as string,
      domain: (r.domain as string | null) ?? null,
      score: (r.score as number | null) ?? null,
      passed: (r.passed as number | null) as AttemptRow['passed'],
      durationMs: (r.duration_ms as number | null) ?? null,
      startedAt: (r.started_at as string | null) ?? null,
      submittedAt: r.submitted_at as string,
      detail: JSON.parse(r.detail as string),
    };
  }

  function rowToQuestion(r: Record<string, unknown>): QuestionResultRow {
    return {
      attemptId: r.attempt_id as string,
      questionNumber: r.question_number as number,
      awarded: r.awarded as number,
      points: r.points as number,
      score: r.score as number,
      passed: r.passed as 0 | 1,
      report: JSON.parse(r.report as string),
      suggestion: (r.suggestion as string | null) ?? null,
    };
  }

  function rowToOAuthState(r: Record<string, unknown>): OAuthStateRow {
    return {
      state: r.state as string,
      codeVerifier: r.code_verifier as string,
      nonce: r.nonce as string,
      requestedScope: r.requested_scope as string,
      returnTo: r.return_to as string,
      expiresAt: r.expires_at as string,
    };
  }

  function rowToAuthAccount(r: Record<string, unknown>): AuthAccountRow {
    return {
      id: r.id as string,
      provider: r.provider as string,
      providerSub: r.provider_sub as string,
      email: r.email as string,
      name: (r.name as string | null) ?? null,
      pictureUrl: (r.picture_url as string | null) ?? null,
      scopes: r.scopes as string,
      accessTokenEnc: r.access_token_enc as string,
      refreshTokenEnc: (r.refresh_token_enc as string | null) ?? null,
      tokenExpiresAt: r.token_expires_at as string,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
      role: (r.role as string | null) ?? null,
      banned: r.banned === 1 || r.banned === true,
    };
  }

  function rowToAuthSession(r: Record<string, unknown>): AuthSessionRow {
    return {
      id: r.id as string,
      accountId: r.account_id as string,
      expiresAt: r.expires_at as string,
      createdAt: r.created_at as string,
      lastSeenAt: r.last_seen_at as string,
    };
  }

  function rowToSyncState(r: Record<string, unknown>): SyncStateRow {
    return {
      accountId: r.account_id as string,
      driveEnabled: (r.drive_enabled as number) ? 1 : 0,
      autoSync: (r.auto_sync as number) ? 1 : 0,
      driveFileId: (r.drive_file_id as string | null) ?? null,
      lastSyncedAt: (r.last_synced_at as string | null) ?? null,
      lastSnapshotSha256: (r.last_snapshot_sha256 as string | null) ?? null,
      lastStatus: r.last_status as string,
      lastError: (r.last_error as string | null) ?? null,
      updatedAt: r.updated_at as string,
    };
  }

  return {
    db,
    path,

    createLab(input) {
      const id = input.id ?? randomUUID();
      const now = input.createdAt ?? nowIso();
      const updatedAt = input.updatedAt ?? now;
      const row = q.insertLab.get(
        id, input.accountId, input.title, JSON.stringify(input.taskSteps),
        JSON.stringify(input.commandValidations), JSON.stringify(input.references),
        input.domainId, input.notes, input.published ? 1 : 0, now, updatedAt,
      ) as Record<string, unknown>;
      return labFromRow(row);
    },
    getLab(id) {
      const row = q.getLab.get(id) as Record<string, unknown> | undefined;
      return row ? labFromRow(row) : null;
    },
    listLabs(accountId) {
      const value = accountId ?? null;
      return (q.listLabs.all(value, value) as Record<string, unknown>[]).map(labFromRow);
    },
    updateLab(id, accountId, patch, updatedAt = nowIso()) {
      const current = this.getLab(id);
      if (!current || current.accountId !== accountId) return null;
      const next = { ...current, ...patch, updatedAt };
      const row = q.updateLab.get(
        next.title, JSON.stringify(next.taskSteps), JSON.stringify(next.commandValidations),
        JSON.stringify(next.references), next.domainId, next.notes, next.published ? 1 : 0,
        updatedAt, id, accountId,
      ) as Record<string, unknown> | undefined;
      return row ? labFromRow(row) : null;
    },

    createSession(row) {
      const now = row.updatedAt ?? nowIso();
      q.insertSession.run(
        row.id,
        val(row.accountId),
        row.kind,
        val(row.examId),
        val(row.exerciseNumber),
        row.status,
        val(row.clusterName),
        row.createdAt,
        val(row.startedAt),
        val(row.finishedAt),
        now,
      );
    },

    updateSessionStatus(id, status, when) {
      const at = when ?? nowIso();
      if (status === 'running') {
        q.updateStatusRunning.run(status, at, at, id);
      } else {
        q.updateStatus.run(status, at, id);
      }
    },

    updateSessionExercise(id, exerciseNumber, when) {
      q.updateExercise.run(exerciseNumber, when ?? nowIso(), id);
    },

    markSessionFinished(id, status, when) {
      const at = when ?? nowIso();
      q.markFinished.run(status, at, at, id);
    },

    clearSessionCluster(id, when) {
      q.clearSessionCluster.run(when ?? nowIso(), id);
    },

    getSession(id) {
      const r = q.getSession.get(id) as Record<string, unknown> | undefined;
      return r ? rowToSession(r) : null;
    },

    listSessions(filter) {
      const kind = filter?.kind ?? null;
      const exerciseNumber = filter?.exerciseNumber ?? null;
      const statuses = filter?.status ? JSON.stringify(filter.status) : null;
      const rows = q.listSessions.all(
        val(kind),
        val(kind),
        val(statuses),
        val(statuses),
        exerciseNumber,
        val(exerciseNumber),
      ) as Record<string, unknown>[];
      return rows.map(rowToSession);
    },

    getUsageRows() {
      const rows = q.allSessions.all() as Record<string, unknown>[];
      return rows.map(rowToSession);
    },

    sessionExistsPaused(exerciseNumber) {
      const row = q.pausedForExercise.get(exerciseNumber) as Record<string, unknown> | undefined;
      return row ? rowToSession(row) : null;
    },

    countPaused() {
      const row = q.countPaused.get() as { n: number };
      return row.n;
    },

    sweepInterrupted(when) {
      const rows = q.sweep.all(when) as { id: string }[];
      return rows.map((r) => r.id);
    },

    getAttemptRows() {
      const rows = q.allAttempts.all() as Record<string, unknown>[];
      return rows.map(rowToAttempt);
    },

    insertAttempt(row) {
      const id = row.id ?? randomUUID();
      q.insertAttempt.run(
        id,
        val(row.sessionId),
        row.kind,
        val(row.examId),
        val(row.exerciseNumber),
        row.title,
        val(row.domain),
        val(row.score),
        val(row.passed),
        val(row.durationMs),
        val(row.startedAt),
        row.submittedAt,
        JSON.stringify(row.detail),
      );
      return id;
    },

    insertQuestionResults(attemptId, results) {
      for (const r of results) {
        q.insertQuestion.run(
          attemptId,
          r.questionNumber,
          r.awarded,
          r.points,
          r.score,
          r.passed,
          JSON.stringify(r.report),
          val(r.suggestion),
        );
      }
    },

    listAttempts(kind) {
      const rows = (kind ? q.listAttemptsByKind.all(kind) : q.listAttempts.all()) as Record<string, unknown>[];
      return rows.map(rowToAttempt);
    },

    getAttempt(id) {
      const r = q.getAttempt.get(id) as Record<string, unknown> | undefined;
      return r ? rowToAttempt(r) : null;
    },

    getQuestionResults(attemptId) {
      const rows = q.getQuestionResults.all(attemptId) as Record<string, unknown>[];
      return rows.map(rowToQuestion);
    },

    getAllQuestionResults() {
      const rows = q.allQuestionResults.all() as Record<string, unknown>[];
      return rows.map(rowToQuestion);
    },

    getLearnerState<T>(key: string) {
      const r = q.getLearnerState.get(key) as { value: string } | undefined;
      return r ? (JSON.parse(r.value) as T) : null;
    },

    setLearnerState(key, value, updatedAt) {
      q.setLearnerState.run(key, JSON.stringify(value), updatedAt ?? nowIso());
    },

    updateLearnerState<T>(key: string, updater: (current: T | null) => T, updatedAt?: string): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = q.getLearnerState.get(key) as { value: string } | undefined;
        const current = r ? (JSON.parse(r.value) as T) : null;
        const next = updater(current);
        q.setLearnerState.run(key, JSON.stringify(next), updatedAt ?? nowIso());
        db.exec('COMMIT');
        return next;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if transaction was already aborted.
        }
        throw err;
      }
    },

    labKeyRows(prefix) {
      const pattern = prefix ? `${prefix}%` : '%';
      const rows = q.labKeys.all(pattern) as { key: string; value: string; updated_at: string }[];
      return rows.map((r) => ({ key: r.key, value: r.value, updatedAt: r.updated_at }));
    },

    deleteLabKeys(prefix) {
      q.deleteLabKeys.run(`${prefix}%`);
    },

    // ---- auth & sync (user_version = 2) -----------------------------------

    createOAuthState(row) {
      q.insertOAuthState.run(
        row.state,
        row.codeVerifier,
        row.nonce,
        row.requestedScope,
        row.returnTo,
        row.expiresAt,
      );
    },

    consumeOAuthState(state, now) {
      // Atomically remove the state row first, then prune expired rows.
      const row = q.consumeOAuthState.get(state) as Record<string, unknown> | undefined;
      q.pruneOAuthStates.run(now);
      if (!row) return null;
      const parsed = rowToOAuthState(row);
      const expMs = Date.parse(parsed.expiresAt);
      const nowMs = Date.parse(now);
      if (!Number.isFinite(expMs) || expMs <= nowMs) return null;
      return parsed;
    },

    pruneExpiredOAuthStates(now) {
      const res = q.pruneOAuthStates.run(now);
      return Number(res.changes ?? 0);
    },

    upsertAuthAccount(input) {
      const now = input.nowIso ?? nowIso();
      const id = randomUUID();
      const row = q.upsertAuthAccount.get(
        id,
        input.provider ?? 'google',
        input.providerSub,
        input.email,
        val(input.name),
        val(input.pictureUrl),
        input.scopes,
        input.accessTokenEnc,
        val(input.refreshTokenEnc),
        input.tokenExpiresAt,
        now,
        now,
        val(input.role),
        input.banned ? 1 : 0,
      ) as Record<string, unknown>;
      return rowToAuthAccount(row);
    },

    getAuthAccount(id) {
      const row = q.getAuthAccount.get(id) as Record<string, unknown> | undefined;
      return row ? rowToAuthAccount(row) : null;
    },

    updateAuthAccountTokens(id, tokens) {
      q.updateAuthAccountTokens.run(
        tokens.accessTokenEnc,
        val(tokens.refreshTokenEnc),
        tokens.tokenExpiresAt,
        val(tokens.scopes),
        tokens.updatedAt ?? nowIso(),
        id,
      );
    },

    updateAuthAccountModeration(id, role, banned, updatedAt = nowIso()) {
      q.updateAuthAccountModeration.run(val(role), banned ? 1 : 0, updatedAt, id);
    },

    listAuthAccounts() {
      return (q.listAuthAccounts.all() as Record<string, unknown>[]).map(rowToAuthAccount);
    },
    listAuthSessions() {
      return (q.listAuthSessions.all() as Record<string, unknown>[]).map(rowToAuthSession);
    },
    revokeAuthSessions(accountId) {
      return Number(q.revokeAuthSessions.run(accountId).changes ?? 0);
    },
    appendAdminAudit(input) {
      const row: AdminAuditRow = { id: input.id ?? randomUUID(), ...input };
      q.insertAdminAudit.run(row.id, row.actorAccountId, row.action, row.targetType, val(row.targetId), JSON.stringify(row.metadata ?? {}), row.createdAt);
      return row;
    },
    listAdminAudit(limit = 100) {
      return (q.listAdminAudit.all(Math.max(1, Math.min(1000, limit))) as Record<string, unknown>[]).map((r) => ({
        id: r.id as string, actorAccountId: r.actor_account_id as string, action: r.action as string,
        targetType: r.target_type as string, targetId: (r.target_id as string | null) ?? null,
        metadata: JSON.parse(r.metadata_json as string), createdAt: r.created_at as string,
      }));
    },
    listAdminOverrides() {
      return (q.listAdminOverrides.all() as Record<string, unknown>[]).map((r) => ({
        id: r.id as string, actorAccountId: r.actor_account_id as string, environment: r.environment as string,
        labId: (r.lab_id as string | null) ?? null, sessionId: (r.session_id as string | null) ?? null,
        commandHash: r.command_hash as string, blockReason: r.block_reason as string, adminReason: r.admin_reason as string,
        status: r.status as AdminOverrideRow['status'], expiresAt: r.expires_at as string,
        tokenHash: (r.token_hash as string | null) ?? null, confirmedAt: (r.confirmed_at as string | null) ?? null,
        createdAt: r.created_at as string,
      }));
    },
    importAdminOverrides(overrides, audits) {
      const conflicts: string[] = [];
      let overridesInserted = 0;
      let auditsInserted = 0;
      const same = (a: Record<string, unknown>, b: AdminOverrideRow) =>
        a.actor_account_id === b.actorAccountId && a.environment === b.environment && (a.lab_id ?? null) === b.labId &&
        (a.session_id ?? null) === b.sessionId && a.command_hash === b.commandHash && a.block_reason === b.blockReason &&
        a.admin_reason === b.adminReason && a.status === b.status && a.expires_at === b.expiresAt &&
        (a.token_hash ?? null) === b.tokenHash && (a.confirmed_at ?? null) === b.confirmedAt && a.created_at === b.createdAt;
      const sameAudit = (a: Record<string, unknown>, b: AdminAuditRow) =>
        a.actor_account_id === b.actorAccountId && a.action === b.action && a.target_type === b.targetType &&
        (a.target_id ?? null) === b.targetId && a.metadata_json === JSON.stringify(b.metadata ?? {}) && a.created_at === b.createdAt;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of overrides) {
          const existing = q.getAdminOverride.get(row.id) as Record<string, unknown> | undefined;
          if (existing) { if (!same(existing, row)) conflicts.push(`override:${row.id}`); continue; }
          q.insertAdminOverride.run(row.id, row.actorAccountId, row.environment, val(row.labId), val(row.sessionId), row.commandHash, row.blockReason, row.adminReason, row.status, row.expiresAt, val(row.tokenHash), val(row.confirmedAt), row.createdAt);
          overridesInserted++;
        }
        for (const row of audits) {
          const existing = q.getAdminAudit.get(row.id) as Record<string, unknown> | undefined;
          if (existing) { if (!sameAudit(existing, row)) conflicts.push(`audit:${row.id}`); continue; }
          q.insertAdminAudit.run(row.id, row.actorAccountId, row.action, row.targetType, val(row.targetId), JSON.stringify(row.metadata ?? {}), row.createdAt);
          auditsInserted++;
        }
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
      return { overridesInserted, auditsInserted, conflicts };
    },
    listAdminLabs() {
      return (q.listAdminLabs.all() as Record<string, unknown>[]).map((r) => ({
        id: r.id as string, title: r.title as string, description: (r.description as string | null) ?? null,
        domain: (r.domain as string | null) ?? null, metadata: JSON.parse(r.metadata_json as string),
        published: r.published === 1, archived: r.archived === 1, sourceLabId: (r.source_lab_id as string | null) ?? null,
        createdAt: r.created_at as string, updatedAt: r.updated_at as string,
      }));
    },
    createAdminLab(input) {
      const now = nowIso(); const row: AdminLabRow = { id: input.id ?? randomUUID(), title: input.title, description: input.description ?? null, domain: input.domain ?? null, metadata: input.metadata ?? {}, published: Boolean(input.published), archived: Boolean(input.archived), sourceLabId: input.sourceLabId ?? null, createdAt: now, updatedAt: now };
      q.insertAdminLab.run(row.id, row.title, val(row.description), val(row.domain), JSON.stringify(row.metadata), row.published ? 1 : 0, row.archived ? 1 : 0, val(row.sourceLabId), now, now); return row;
    },
    updateAdminLab(id, patch) {
      const current = q.getAdminLab.get(id) as Record<string, unknown> | undefined; if (!current) return null;
      const metadata = patch.metadata === undefined ? null : JSON.stringify(patch.metadata);
      q.updateAdminLab.run(val(patch.title), val(patch.description), val(patch.domain), metadata, patch.published === undefined ? null : (patch.published ? 1 : 0), patch.archived === undefined ? null : (patch.archived ? 1 : 0), nowIso(), id);
      const r = q.getAdminLab.get(id) as Record<string, unknown>; return { id: r.id as string, title: r.title as string, description: (r.description as string | null) ?? null, domain: (r.domain as string | null) ?? null, metadata: JSON.parse(r.metadata_json as string), published: r.published === 1, archived: r.archived === 1, sourceLabId: (r.source_lab_id as string | null) ?? null, createdAt: r.created_at as string, updatedAt: r.updated_at as string };
    },
    createAdminOverride(input) {
      const row: AdminOverrideRow = { id: input.id ?? randomUUID(), ...input, createdAt: nowIso() };
      q.insertAdminOverride.run(row.id, row.actorAccountId, row.environment, val(row.labId), val(row.sessionId), row.commandHash, row.blockReason, row.adminReason, row.status, row.expiresAt, val(row.tokenHash), val(row.confirmedAt), row.createdAt); return row;
    },
    getAdminOverride(id) {
      const r = q.getAdminOverride.get(id) as Record<string, unknown> | undefined; if (!r) return null;
      return { id: r.id as string, actorAccountId: r.actor_account_id as string, environment: r.environment as string, labId: (r.lab_id as string | null) ?? null, sessionId: (r.session_id as string | null) ?? null, commandHash: r.command_hash as string, blockReason: r.block_reason as string, adminReason: r.admin_reason as string, status: r.status as AdminOverrideRow['status'], expiresAt: r.expires_at as string, tokenHash: (r.token_hash as string | null) ?? null, confirmedAt: (r.confirmed_at as string | null) ?? null, createdAt: r.created_at as string };
    },
    confirmAdminOverride(id, tokenHash, confirmedAt) {
      return Number(q.confirmAdminOverride.run(tokenHash, confirmedAt, id, confirmedAt).changes ?? 0) === 1;
    },
    consumeAdminOverride(id, tokenHash, context) {
      return Number(q.consumeAdminOverride.run(id, context.actorAccountId, context.environment, context.labId, context.sessionId, context.commandHash, new Date().toISOString(), tokenHash).changes ?? 0) === 1;
    },

    createAuthSession(row) {
      q.insertAuthSession.run(row.id, row.accountId, row.expiresAt, row.createdAt, row.lastSeenAt);
    },

    getAuthSession(idHash) {
      const row = q.getAuthSession.get(idHash) as Record<string, unknown> | undefined;
      return row ? rowToAuthSession(row) : null;
    },

    touchAuthSession(idHash, lastSeenAt) {
      q.touchAuthSession.run(lastSeenAt, idHash);
    },

    deleteAuthSession(idHash) {
      const res = q.deleteAuthSession.run(idHash);
      return Number(res.changes ?? 0) > 0;
    },

    pruneExpiredAuthSessions(now) {
      const res = q.pruneAuthSessions.run(now);
      return Number(res.changes ?? 0);
    },

    getSyncState(accountId) {
      const row = q.getSyncState.get(accountId) as Record<string, unknown> | undefined;
      return row ? rowToSyncState(row) : null;
    },

    ensureSyncState(accountId, now) {
      q.insertDefaultSyncState.run(accountId, now ?? nowIso());
      return rowToSyncState(q.getSyncState.get(accountId) as Record<string, unknown>);
    },

    upsertSyncState(accountId, patch) {
      const now = patch.updatedAt ?? nowIso();
      const existing = q.getSyncState.get(accountId) as Record<string, unknown> | undefined;
      const base: SyncStateRow = existing
        ? rowToSyncState(existing)
        : {
            accountId,
            driveEnabled: 0,
            autoSync: 1,
            driveFileId: null,
            lastSyncedAt: null,
            lastSnapshotSha256: null,
            lastStatus: 'idle',
            lastError: null,
            updatedAt: now,
          };
      const merged: SyncStateRow = {
        accountId,
        driveEnabled: patch.driveEnabled !== undefined ? patch.driveEnabled : base.driveEnabled,
        autoSync: patch.autoSync !== undefined ? patch.autoSync : base.autoSync,
        driveFileId: patch.driveFileId !== undefined ? patch.driveFileId : base.driveFileId,
        lastSyncedAt: patch.lastSyncedAt !== undefined ? patch.lastSyncedAt : base.lastSyncedAt,
        lastSnapshotSha256:
          patch.lastSnapshotSha256 !== undefined ? patch.lastSnapshotSha256 : base.lastSnapshotSha256,
        lastStatus: patch.lastStatus !== undefined ? patch.lastStatus : base.lastStatus,
        lastError: patch.lastError !== undefined ? patch.lastError : base.lastError,
        updatedAt: now,
      };
      const row = q.upsertSyncState.get(
        merged.accountId,
        merged.driveEnabled,
        merged.autoSync,
        val(merged.driveFileId),
        val(merged.lastSyncedAt),
        val(merged.lastSnapshotSha256),
        merged.lastStatus,
        val(merged.lastError),
        merged.updatedAt,
      ) as Record<string, unknown>;
      return rowToSyncState(row);
    },

    adoptUnownedLocalData(accountId) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Synthetic preview-bypass accounts must never adopt unowned local data.
        const target = db
          .prepare('SELECT provider FROM auth_accounts WHERE id = ?')
          .get(accountId) as { provider: string } | undefined;
        if (!target || target.provider !== 'google') {
          db.exec('ROLLBACK');
          return false;
        }
        // Single-account SQLite guard: never auto-claim ownerless rows when >= 2 real accounts exist.
        // Ignore the isolated synthetic preview-bypass row so it never blocks a real single-user owner.
        const other = db
          .prepare(
            `SELECT COUNT(*) AS n FROM auth_accounts WHERE id != ? AND NOT (provider = 'preview' AND provider_sub = 'preview-local-learner')`,
          )
          .get(accountId) as { n: number };
        if (other.n > 0) {
          db.exec('ROLLBACK');
          return false;
        }

        let changed = false;

        // 1. Claim pre-login ownerless sessions.
        const sessRes = db
          .prepare('UPDATE sessions SET account_id = ? WHERE account_id IS NULL')
          .run(accountId);
        if (Number(sessRes.changes ?? 0) > 0) changed = true;

        // 2. Claim pre-login ownerless attempts by stamping accountId into JSON detail.
        const unownedAttempts = db
          .prepare(`SELECT id, detail FROM attempts WHERE json_extract(detail, '$.accountId') IS NULL`)
          .all() as { id: string; detail: string }[];
        if (unownedAttempts.length > 0) {
          const updateAttemptDetail = db.prepare('UPDATE attempts SET detail = ? WHERE id = ?');
          for (const row of unownedAttempts) {
            let parsed: unknown = {};
            try {
              parsed = JSON.parse(row.detail);
            } catch {
              parsed = {};
            }
            const nextDetail =
              parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
                ? { ...(parsed as Record<string, unknown>), accountId }
                : { value: parsed, accountId };
            updateAttemptDetail.run(JSON.stringify(nextDetail), row.id);
          }
          changed = true;
        }

        // 3. Detach any dangling local attempts.session_id whose referenced session no longer exists.
        const detachRes = db
          .prepare(
            `UPDATE attempts SET session_id = NULL
             WHERE session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM sessions)`,
          )
          .run();
        if (Number(detachRes.changes ?? 0) > 0) changed = true;

        // 4. Migrate unprefixed allowlisted learner_state rows (study:*, lab:*, session:title:*).
        const allState = db
          .prepare('SELECT key, value, updated_at FROM learner_state ORDER BY key')
          .all() as { key: string; value: string; updated_at: string }[];
        const stateByKey = new Map(allState.map((r) => [r.key, r]));
        const deleteState = db.prepare('DELETE FROM learner_state WHERE key = ?');

        for (const row of allState) {
          if (!isAllowedLearnerStateKey(row.key)) continue;
          const scopedKey = `account:${accountId}:${row.key}`;
          const existing = stateByKey.get(scopedKey);
          if (!existing) {
            q.setLearnerState.run(scopedKey, row.value, row.updated_at);
          } else {
            const merged = mergeLearnerStateRow(
              { key: row.key, value: existing.value, updatedAt: existing.updated_at },
              { key: row.key, value: row.value, updatedAt: row.updated_at },
            );
            q.setLearnerState.run(scopedKey, merged.value, merged.updatedAt);
          }
          deleteState.run(row.key);
          changed = true;
        }

        db.exec('COMMIT');
        return changed;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if transaction was already aborted.
        }
        throw err;
      }
    },

    applySyncedData(input) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Reconciling colliding ownerless (account_id IS NULL) rows requires explicit caller
        // opt-in, a real Google account, AND zero other non-preview auth_accounts rows in SQLite.
        let canAdoptUnowned = false;
        if (input.accountId && input.adoptUnownedLocal === true) {
          const target = db
            .prepare('SELECT provider FROM auth_accounts WHERE id = ?')
            .get(input.accountId) as { provider: string } | undefined;
          if (target?.provider === 'google') {
            const other = db
              .prepare(
                `SELECT COUNT(*) AS n FROM auth_accounts WHERE id != ? AND NOT (provider = 'preview' AND provider_sub = 'preview-local-learner')`,
              )
              .get(input.accountId) as { n: number };
            canAdoptUnowned = other.n === 0;
          }
        }

        // Referential integrity check (ALWAYS enforced before any mutation):
        // every attempt.sessionId and questionResult.attemptId must belong to the incoming snapshot
        // so crafted snapshots cannot reference foreign-owned sessions or attempts in shared DBs.
        const incomingSessionIds = new Set(input.sessions.map((s) => s.id));
        const incomingAttemptIds = new Set(input.attempts.map((a) => a.id));
        for (const a of input.attempts) {
          if (a.sessionId !== null && a.sessionId !== undefined && !incomingSessionIds.has(a.sessionId)) {
            throw new Error('SNAPSHOT_INTEGRITY_CONFLICT: attempt references session outside snapshot');
          }
        }
        for (const qr of input.questionResults) {
          if (!incomingAttemptIds.has(qr.attemptId)) {
            throw new Error('SNAPSHOT_INTEGRITY_CONFLICT: question_result references attempt outside snapshot');
          }
        }

        // Cross-account security check (ALWAYS fail closed when input.accountId is provided):
        // reject any incoming session or attempt ID owned by another account (or colliding with
        // an ownerless row when local adoption is disabled).
        if (input.accountId) {
          const getSessionOwner = db.prepare('SELECT account_id FROM sessions WHERE id = ?');
          for (const s of input.sessions) {
            const existing = getSessionOwner.get(s.id) as { account_id: string | null } | undefined;
            if (existing) {
              if (existing.account_id !== null && existing.account_id !== input.accountId) {
                throw new Error('FOREIGN_ACCOUNT_CONFLICT: session owned by another account');
              }
              if (existing.account_id === null && !canAdoptUnowned) {
                throw new Error('FOREIGN_ACCOUNT_CONFLICT: session collides with ownerless row');
              }
            }
          }
          const getAttemptOwner = db.prepare(
            `SELECT json_extract(detail, '$.accountId') AS account_id FROM attempts WHERE id = ?`,
          );
          for (const a of input.attempts) {
            const existing = getAttemptOwner.get(a.id) as { account_id: string | null } | undefined;
            if (existing) {
              if (existing.account_id !== null && existing.account_id !== input.accountId) {
                throw new Error('FOREIGN_ACCOUNT_CONFLICT: attempt owned by another account');
              }
              if (existing.account_id === null && !canAdoptUnowned) {
                throw new Error('FOREIGN_ACCOUNT_CONFLICT: attempt collides with ownerless row');
              }
            }
          }
        }

        // In merge mode, preserve local machine-specific cluster_name for matching local session IDs
        // (never exported to Drive). In replace mode, all restored sessions get NULL cluster_name.
        const localClusterNames = new Map<string, string>();
        if (input.mode === 'merge') {
          const rows = input.accountId
            ? (canAdoptUnowned
                ? (db
                    .prepare(
                      'SELECT id, cluster_name FROM sessions WHERE cluster_name IS NOT NULL AND (account_id = ? OR account_id IS NULL)',
                    )
                    .all(input.accountId) as { id: string; cluster_name: string }[])
                : (db
                    .prepare(
                      'SELECT id, cluster_name FROM sessions WHERE cluster_name IS NOT NULL AND account_id = ?',
                    )
                    .all(input.accountId) as { id: string; cluster_name: string }[]))
            : (db
                .prepare('SELECT id, cluster_name FROM sessions WHERE cluster_name IS NOT NULL')
                .all() as { id: string; cluster_name: string }[]);
          for (const r of rows) {
            localClusterNames.set(r.id, r.cluster_name);
          }
        }

        // Clear synced tables in FK-safe order. Auth/sync tables are never touched.
        if (input.accountId) {
          db.prepare(
            `DELETE FROM question_results WHERE attempt_id IN
             (SELECT id FROM attempts WHERE json_extract(detail, '$.accountId') = ?)`,
          ).run(input.accountId);
          db.prepare(`DELETE FROM attempts WHERE json_extract(detail, '$.accountId') = ?`).run(input.accountId);

          if (canAdoptUnowned) {
            if (input.mode === 'replace') {
              db.prepare(
                `DELETE FROM question_results WHERE attempt_id IN
                 (SELECT id FROM attempts WHERE json_extract(detail, '$.accountId') IS NULL)`,
              ).run();
              db.prepare(`DELETE FROM attempts WHERE json_extract(detail, '$.accountId') IS NULL`).run();
              db.prepare('DELETE FROM sessions WHERE account_id = ? OR account_id IS NULL').run(input.accountId);
              db.prepare(
                `DELETE FROM learner_state
                 WHERE key LIKE ? OR key LIKE 'study:%' OR key LIKE 'lab:%' OR key LIKE 'session:title:%'`,
              ).run(`account:${input.accountId}:%`);
            } else {
              const delUnownedQr = db.prepare(
                `DELETE FROM question_results
                 WHERE attempt_id = ?
                   AND attempt_id IN (SELECT id FROM attempts WHERE json_extract(detail, '$.accountId') IS NULL)`,
              );
              const delUnownedAttempt = db.prepare(
                `DELETE FROM attempts WHERE id = ? AND json_extract(detail, '$.accountId') IS NULL`,
              );
              for (const a of input.attempts) {
                delUnownedQr.run(a.id);
                delUnownedAttempt.run(a.id);
              }
              db.prepare(
                `UPDATE attempts SET session_id = NULL
                 WHERE json_extract(detail, '$.accountId') IS NULL
                   AND session_id IN (SELECT id FROM sessions WHERE account_id = ?)`,
              ).run(input.accountId);
              const detachUnownedBySession = db.prepare(
                `UPDATE attempts SET session_id = NULL
                 WHERE session_id = ? AND json_extract(detail, '$.accountId') IS NULL`,
              );
              const delUnownedSession = db.prepare(
                'DELETE FROM sessions WHERE id = ? AND account_id IS NULL',
              );
              for (const s of input.sessions) {
                detachUnownedBySession.run(s.id);
                delUnownedSession.run(s.id);
              }
              db.prepare('DELETE FROM sessions WHERE account_id = ?').run(input.accountId);
              db.prepare(`DELETE FROM learner_state WHERE key LIKE ?`).run(`account:${input.accountId}:%`);
            }
          } else {
            db.prepare(
              `UPDATE attempts SET session_id = NULL
               WHERE session_id IN (SELECT id FROM sessions WHERE account_id = ?)`,
            ).run(input.accountId);
            db.prepare('DELETE FROM sessions WHERE account_id = ?').run(input.accountId);
            db.prepare(`DELETE FROM learner_state WHERE key LIKE ?`).run(`account:${input.accountId}:%`);
          }
        } else {
          db.exec('DELETE FROM question_results');
          db.exec('DELETE FROM attempts');
          db.exec('DELETE FROM sessions');
          db.exec(`DELETE FROM learner_state WHERE key LIKE 'study:%' OR key LIKE 'lab:%' OR key LIKE 'session:title:%'`);
        }

        for (const s of input.sessions) {
          q.insertSession.run(
            s.id,
            input.accountId ?? s.accountId ?? null,
            s.kind,
            val(s.examId),
            val(s.exerciseNumber),
            s.status,
            input.mode === 'merge' ? (localClusterNames.get(s.id) ?? null) : null,
            s.createdAt,
            val(s.startedAt),
            val(s.finishedAt),
            s.updatedAt,
          );
        }

        for (const a of input.attempts) {
          const detailObj =
            a.detail !== null && typeof a.detail === 'object' && !Array.isArray(a.detail)
              ? (a.detail as Record<string, unknown>)
              : { value: a.detail };
          q.insertAttempt.run(
            a.id,
            val(a.sessionId),
            a.kind,
            val(a.examId),
            val(a.exerciseNumber),
            a.title,
            val(a.domain),
            val(a.score),
            val(a.passed),
            val(a.durationMs),
            val(a.startedAt),
            a.submittedAt,
            JSON.stringify(input.accountId ? { ...detailObj, accountId: input.accountId } : a.detail),
          );
        }

        for (const qr of input.questionResults) {
          q.insertQuestion.run(
            qr.attemptId,
            qr.questionNumber,
            qr.awarded,
            qr.points,
            qr.score,
            qr.passed,
            JSON.stringify(qr.report),
            val(qr.suggestion),
          );
        }

        for (const ls of input.learnerState) {
          // Imported snapshots are always namespaced to the authenticated account.
          // This also binds v1 (ownerless) learner_state rows without making an
          // ambiguous legacy row appear globally owned.
          const key = input.accountId && !ls.key.startsWith(`account:${input.accountId}:`)
            ? `account:${input.accountId}:${ls.key}` : ls.key;
          q.setLearnerState.run(key, ls.value, ls.updatedAt);
        }

        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if transaction was already aborted.
        }
        throw err;
      }
    },

    resetState(scope) {
      const scopes: ResetScope[] = scope === 'all' ? ['all'] : Array.isArray(scope) ? [...scope] : [scope];

      const counts: Record<string, number> = {};
      // Count + delete matching rows so the summary always reports real deletions.
      const remove = (table: string, where?: string): void => {
        const pattern = where ? `WHERE ${where}` : '';
        const removed = (db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${pattern}`).get() as { n: number }).n;
        db.prepare(`DELETE FROM ${table} ${pattern}`).run();
        counts[table] = (counts[table] ?? 0) + removed;
      };

      for (const next of scopes) {
        if (next === 'plan') {
          remove('learner_state', `key LIKE 'study:%'`);
        } else if (next === 'history') {
          // question_results reference attempts; clear it first so the FK holds.
          remove('question_results', `attempt_id IN (SELECT id FROM attempts)`);
          remove('attempts');
        } else if (next === 'sessions') {
          // Detach kept attempt history from session rows before deleting sessions so FK holds.
          db.prepare('UPDATE attempts SET session_id = NULL WHERE session_id IS NOT NULL').run();
          remove('sessions');
        } else if (next === 'all') {
          remove('learner_state', `key LIKE 'study:%'`);
          remove('learner_state', `key LIKE 'lab:%'`);
          // Any residual learner_state (unrelated keys) is wiped for a full
          // reset, but is not added to the reported count — the count reflects
          // the plan + lab scopes the user asked about.
          db.prepare('DELETE FROM learner_state').run();
          remove('question_results', `attempt_id IN (SELECT id FROM attempts)`);
          remove('attempts');
          remove('sessions');
        }
      }
      // Callers want scope names; re-derive them (kept stable for `all`).
      const applied = scope === 'all' ? (['all'] as ResetScope[]) : (Array.isArray(scope) ? [...scope] : [scope]);
      return { applied: Array.from(new Set(applied)), counts };
    },

    resetStateForAccount(accountId, scope) {
      const scopes: ResetScope[] = scope === 'all' ? ['all'] : Array.isArray(scope) ? [...scope] : [scope];
      const prefix = `account:${accountId}:`;
      const counts: Record<string, number> = {};
      const remove = (table: string, where: string): void => {
        const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
        db.prepare(`DELETE FROM ${table} WHERE ${where}`).run();
        counts[table] = (counts[table] ?? 0) + n;
      };
      for (const next of scopes) {
        if (next === 'plan') remove('learner_state', `key LIKE '${prefix}study:%'`);
        else if (next === 'history') {
          remove('question_results', `attempt_id IN (SELECT id FROM attempts WHERE json_extract(detail, '$.accountId') = '${accountId}')`);
          remove('attempts', `json_extract(detail, '$.accountId') = '${accountId}'`);
        } else if (next === 'sessions') {
          db.prepare(`UPDATE attempts SET session_id = NULL WHERE session_id IN (SELECT id FROM sessions WHERE account_id = '${accountId}')`).run();
          remove('sessions', `account_id = '${accountId}'`);
          remove('learner_state', `key LIKE '${prefix}lab:%'`);
        } else if (next === 'all') {
          remove('learner_state', `key LIKE '${prefix}%'`);
          db.prepare(`UPDATE attempts SET session_id = NULL WHERE session_id IN (SELECT id FROM sessions WHERE account_id = '${accountId}')`).run();
          remove('sessions', `account_id = '${accountId}'`);
          remove('question_results', `attempt_id IN (SELECT id FROM attempts WHERE json_extract(detail, '$.accountId') = '${accountId}')`);
          remove('attempts', `json_extract(detail, '$.accountId') = '${accountId}'`);
        }
      }
      return { applied: Array.from(new Set(scopes)), counts };
    },

    listActivityDays(): ActivityDay[] {
      const rows = q.activityDays.all() as { date: string; minutes: number }[];
      return rows
        .filter((r) => r.minutes > 0)
        .map((r) => ({ date: r.date, minutes: r.minutes }));
    },

    close() {
      db.close();
    },
  };
}
