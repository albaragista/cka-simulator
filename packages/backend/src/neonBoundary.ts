import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';

import { sha256Hex } from './crypto.ts';
import {
  JOB_STATE_TRANSITIONS,
  MAX_TERMINAL_TICKET_TTL_MS,
  neonNamespaces,
  parseNeonDatabaseUrl,
  type Environment,
  type Job,
  type JobState,
  type JobStore,
  type NeonSchema,
  type NonceStore,
  type TerminalTicketAdapter,
} from './productionBoundary.ts';
import {
  openStore,
  type ApplySyncedDataInput,
  type OAuthStateRow,
  type ResetScope,
  type Store,
} from './store.ts';

const { Pool } = pg;

export interface PgQueryResult<R extends Record<string, unknown> = Record<string, unknown>> {
  rows: R[];
  rowCount?: number | null;
}

export interface PgClientLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>>;
  release(err?: Error | boolean): void;
}

export interface PgPoolLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

const ALLOWED_SCHEMAS = new Set<NeonSchema>(['cka_production', 'cka_preview']);

export function assertAllowedNeonSchema(schema: string): NeonSchema {
  if (!ALLOWED_SCHEMAS.has(schema as NeonSchema)) {
    throw new Error(`Disallowed Neon schema: ${schema}`);
  }
  return schema as NeonSchema;
}

export const DEFAULT_PG_POOL_MAX = 5;
export const DEFAULT_PG_IDLE_TIMEOUT_MS = 10_000;
export const MAX_PG_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_PG_CONNECTION_TIMEOUT_MS = 5_000;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export interface NeonPoolConfig {
  connectionString: string;
  min: 0;
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  allowExitOnIdle: true;
  ssl: { rejectUnauthorized: true };
}

const TLS_QUERY_PARAMS_TO_STRIP = new Set(['sslmode', 'ssl', 'uselibpqcompat']);

export function buildNeonPoolConfig(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): NeonPoolConfig {
  // Validate TLS requirements before constructing pg config (rejects sslmode=no-verify,
  // ssl=false, uselibpqcompat=true without verify-full, etc.).
  const parsed = parseNeonDatabaseUrl('NEON_DATABASE_URL', connectionString);

  // Strip sslmode, ssl, and uselibpqcompat from connectionString so pg-connection-string
  // can never override the explicit `ssl: { rejectUnauthorized: true }` option.
  const sanitizedUrl = new URL(parsed.connectionString);
  const keysToDelete: string[] = [];
  for (const key of sanitizedUrl.searchParams.keys()) {
    if (TLS_QUERY_PARAMS_TO_STRIP.has(key.trim().toLowerCase())) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    sanitizedUrl.searchParams.delete(key);
  }

  const requestedIdle = parsePositiveInt(env.CKA_PG_IDLE_TIMEOUT_MS, DEFAULT_PG_IDLE_TIMEOUT_MS);
  return {
    connectionString: sanitizedUrl.toString(),
    min: 0,
    max: parsePositiveInt(env.CKA_PG_POOL_MAX, DEFAULT_PG_POOL_MAX),
    idleTimeoutMillis: Math.min(MAX_PG_IDLE_TIMEOUT_MS, requestedIdle),
    connectionTimeoutMillis: parsePositiveInt(
      env.CKA_PG_CONNECTION_TIMEOUT_MS,
      DEFAULT_PG_CONNECTION_TIMEOUT_MS,
    ),
    allowExitOnIdle: true,
    ssl: { rejectUnauthorized: true },
  };
}

/**
 * Create a pure-JS `pg.Pool` configured for Neon Free auto-suspend:
 * - `min: 0` and short `idleTimeoutMillis` (default 10s, capped <= 30s)
 * - TLS certificate verification strictly enabled (`rejectUnauthorized: true`)
 * - `allowExitOnIdle: true` so idle processes/serverless invocations close cleanly
 */
export function createNeonPool(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): PgPoolLike {
  return new Pool(buildNeonPoolConfig(connectionString, env)) as unknown as PgPoolLike;
}

/**
 * Defers instantiating the underlying `pg.Pool` until the first actual DB operation.
 * Ensures server startup, `/health`, `/ready`, and `/api/health` never instantiate a pool
 * or open any PostgreSQL network socket.
 */
export class LazyPgPool implements PgPoolLike {
  private pool: PgPoolLike | null = null;
  private closed = false;
  private readonly factory: () => PgPoolLike;

  constructor(factory: () => PgPoolLike) {
    this.factory = factory;
  }

  get initialized(): boolean {
    return this.pool !== null;
  }

  isPoolInitialized(): boolean {
    return this.pool !== null;
  }

  private getOrCreate(): PgPoolLike {
    if (this.closed) throw new Error('neon_pool_closed');
    if (!this.pool) {
      this.pool = this.factory();
    }
    return this.pool;
  }

  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>> {
    return this.getOrCreate().query<R>(sql, params);
  }

  connect(): Promise<PgClientLike> {
    return this.getOrCreate().connect();
  }

  async end(): Promise<void> {
    this.closed = true;
    if (this.pool) {
      const active = this.pool;
      this.pool = null;
      await active.end();
    }
  }
}

export function buildNeonSchemaStatements(rawSchema: NeonSchema): string[] {
  const schema = assertAllowedNeonSchema(rawSchema);
  const s = `"${schema}"`;
  return [
    `CREATE SCHEMA IF NOT EXISTS ${s}`,
    `CREATE TABLE IF NOT EXISTS ${s}."boundary_jobs" (
      id TEXT PRIMARY KEY,
      environment TEXT NOT NULL CHECK (environment IN ('production', 'preview')),
      account_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      created_at_ms BIGINT NOT NULL,
      updated_at_ms BIGINT NOT NULL,
      UNIQUE (environment, account_id, idempotency_key)
    )`,
    `CREATE INDEX IF NOT EXISTS boundary_jobs_account_idx ON ${s}."boundary_jobs" (account_id, updated_at_ms DESC)`,
    `CREATE TABLE IF NOT EXISTS ${s}."boundary_nonces" (
      namespace TEXT NOT NULL,
      nonce TEXT NOT NULL,
      expires_at_ms BIGINT NOT NULL,
      PRIMARY KEY (namespace, nonce)
    )`,
    `CREATE INDEX IF NOT EXISTS boundary_nonces_expires_idx ON ${s}."boundary_nonces" (namespace, expires_at_ms)`,
    `CREATE TABLE IF NOT EXISTS ${s}."boundary_terminal_tickets" (
      ticket_hash TEXT PRIMARY KEY,
      environment TEXT NOT NULL CHECK (environment IN ('production', 'preview')),
      account_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      expires_at_ms BIGINT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS boundary_terminal_tickets_expires_idx ON ${s}."boundary_terminal_tickets" (expires_at_ms)`,
    `CREATE TABLE IF NOT EXISTS ${s}."auth_accounts" (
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
      ,role TEXT
      ,banned BOOLEAN NOT NULL DEFAULT FALSE
    )`,
    `ALTER TABLE ${s}."auth_accounts" ADD COLUMN IF NOT EXISTS role TEXT`,
    `ALTER TABLE ${s}."auth_accounts" ADD COLUMN IF NOT EXISTS banned BOOLEAN NOT NULL DEFAULT FALSE`,
    `CREATE TABLE IF NOT EXISTS ${s}."auth_sessions" (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES ${s}."auth_accounts"(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS auth_sessions_account_idx ON ${s}."auth_sessions" (account_id)`,
    `CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON ${s}."auth_sessions" (expires_at)`,
    `CREATE TABLE IF NOT EXISTS ${s}."oauth_states" (
      state TEXT PRIMARY KEY,
      code_verifier TEXT NOT NULL,
      nonce TEXT NOT NULL,
      requested_scope TEXT NOT NULL,
      return_to TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS oauth_states_expires_idx ON ${s}."oauth_states" (expires_at)`,
    `CREATE TABLE IF NOT EXISTS ${s}."sync_state" (
      account_id TEXT PRIMARY KEY REFERENCES ${s}."auth_accounts"(id) ON DELETE CASCADE,
      drive_enabled INTEGER NOT NULL DEFAULT 0,
      auto_sync INTEGER NOT NULL DEFAULT 1,
      drive_file_id TEXT,
      last_synced_at TEXT,
      last_snapshot_sha256 TEXT,
      last_status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}."sessions" (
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
    )`,
    `CREATE INDEX IF NOT EXISTS sessions_updated_idx ON ${s}."sessions" (updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS sessions_exercise_idx ON ${s}."sessions" (exercise_number)`,
    `CREATE INDEX IF NOT EXISTS sessions_status_idx ON ${s}."sessions" (status)`,
    `CREATE TABLE IF NOT EXISTS ${s}."attempts" (
      id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES ${s}."sessions"(id),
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
    )`,
    `CREATE INDEX IF NOT EXISTS attempts_submitted_idx ON ${s}."attempts" (submitted_at DESC)`,
    `CREATE INDEX IF NOT EXISTS attempts_kind_idx ON ${s}."attempts" (kind)`,
    `CREATE TABLE IF NOT EXISTS ${s}."question_results" (
      attempt_id TEXT NOT NULL REFERENCES ${s}."attempts"(id),
      question_number INTEGER NOT NULL,
      awarded DOUBLE PRECISION NOT NULL,
      points DOUBLE PRECISION NOT NULL,
      score INTEGER NOT NULL,
      passed INTEGER NOT NULL,
      report TEXT NOT NULL,
      suggestion TEXT,
      PRIMARY KEY (attempt_id, question_number)
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}."learner_state" (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}."labs" (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      title TEXT NOT NULL,
      task_steps TEXT NOT NULL,
      command_validations TEXT NOT NULL,
      references_json TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      notes TEXT NOT NULL,
      published BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS labs_account_updated_idx ON ${s}."labs" (account_id, updated_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${s}."lockscreen_attempts" (
      ip_hash TEXT PRIMARY KEY,
      failed_count INTEGER NOT NULL,
      first_failed_at TIMESTAMPTZ NOT NULL,
      locked_until TIMESTAMPTZ
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}."admin_audit_log" (id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT, metadata_json TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON ${s}."admin_audit_log" (created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${s}."admin_labs" (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, domain TEXT, metadata_json TEXT NOT NULL, published BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${s}."admin_lab_permissions" (lab_id TEXT NOT NULL REFERENCES ${s}."admin_labs"(id) ON DELETE CASCADE, domain TEXT NOT NULL, resource TEXT NOT NULL, PRIMARY KEY (lab_id, domain, resource))`,
    `CREATE TABLE IF NOT EXISTS ${s}."admin_override_requests" (id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, environment TEXT NOT NULL, lab_id TEXT, session_id TEXT, command_hash TEXT NOT NULL, block_reason TEXT NOT NULL, admin_reason TEXT NOT NULL, status TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, token_hash TEXT, confirmed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS admin_override_expiry_idx ON ${s}."admin_override_requests" (expires_at)`,
  ];
}

/**
 * Memoized, idempotent schema initializer. Executes DDL lazily on the first
 * actual DB operation and resets on failure so transient errors can retry.
 */
export class NeonSchemaBootstrapper {
  private readonly pool: PgPoolLike;
  readonly schema: NeonSchema;
  private readyPromise: Promise<void> | null = null;

  constructor(pool: PgPoolLike, schema: NeonSchema) {
    this.pool = pool;
    this.schema = assertAllowedNeonSchema(schema);
  }

  ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.runBootstrap().catch((err) => {
        this.readyPromise = null;
        throw err;
      });
    }
    return this.readyPromise;
  }

  private async runBootstrap(): Promise<void> {
    const statements = buildNeonSchemaStatements(this.schema);
    for (const sql of statements) {
      await this.pool.query(sql);
    }
  }
}

interface BoundaryJobRow extends Record<string, unknown> {
  id: string;
  environment: Environment;
  account_id: string;
  session_id: string;
  fingerprint?: string;
  state: JobState;
  created_at_ms: string | number;
  updated_at_ms: string | number;
}

function rowToJob(row: BoundaryJobRow): Job {
  return {
    id: row.id,
    accountId: row.account_id,
    sessionId: row.session_id,
    environment: row.environment,
    state: row.state,
    createdAt: Number(row.created_at_ms),
    updatedAt: Number(row.updated_at_ms),
  };
}

export class NeonJobStore implements JobStore {
  private readonly pool: PgPoolLike;
  private readonly schema: NeonSchema;
  private readonly environment: Environment;
  private readonly bootstrapper: NeonSchemaBootstrapper;

  constructor(
    pool: PgPoolLike,
    environment: Environment,
    schema: NeonSchema = neonNamespaces[environment].schema,
    bootstrapper = new NeonSchemaBootstrapper(pool, schema),
  ) {
    this.pool = pool;
    this.environment = environment;
    this.schema = assertAllowedNeonSchema(schema);
    this.bootstrapper = bootstrapper;
  }

  async create(
    accountId: string,
    sessionId: string,
    environment: Environment,
    idempotencyKey: string,
    now = Date.now(),
    fingerprint = `${sessionId}:${environment}`,
  ): Promise<{ job: Job; created: boolean }> {
    if (environment !== this.environment) {
      throw new Error('environment_mismatch');
    }
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."boundary_jobs"`;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existingRes = await client.query<BoundaryJobRow>(
        `SELECT id, environment, account_id, session_id, fingerprint, state, created_at_ms, updated_at_ms
         FROM ${table}
         WHERE environment = $1 AND account_id = $2 AND idempotency_key = $3
         FOR UPDATE`,
        [environment, accountId, idempotencyKey],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          await client.query('ROLLBACK');
          throw new Error('idempotency_conflict');
        }
        await client.query('COMMIT');
        return { job: rowToJob(existing), created: false };
      }

      const id = randomUUID();
      const inserted = await client.query<BoundaryJobRow>(
        `INSERT INTO ${table}
           (id, environment, account_id, session_id, idempotency_key, fingerprint, state, created_at_ms, updated_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8)
         ON CONFLICT (environment, account_id, idempotency_key) DO NOTHING
         RETURNING id, environment, account_id, session_id, fingerprint, state, created_at_ms, updated_at_ms`,
        [id, environment, accountId, sessionId, idempotencyKey, fingerprint, now, now],
      );
      if (inserted.rows[0]) {
        await client.query('COMMIT');
        return { job: rowToJob(inserted.rows[0]), created: true };
      }

      const racedRes = await client.query<BoundaryJobRow>(
        `SELECT id, environment, account_id, session_id, fingerprint, state, created_at_ms, updated_at_ms
         FROM ${table}
         WHERE environment = $1 AND account_id = $2 AND idempotency_key = $3`,
        [environment, accountId, idempotencyKey],
      );
      const raced = racedRes.rows[0];
      if (!raced) {
        await client.query('ROLLBACK');
        throw new Error('idempotency_conflict');
      }
      if (raced.fingerprint !== fingerprint) {
        await client.query('ROLLBACK');
        throw new Error('idempotency_conflict');
      }
      await client.query('COMMIT');
      return { job: rowToJob(raced), created: false };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore secondary rollback errors.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async get(id: string, accountId: string): Promise<Job | undefined> {
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."boundary_jobs"`;
    const res = await this.pool.query<BoundaryJobRow>(
      `SELECT id, environment, account_id, session_id, state, created_at_ms, updated_at_ms
       FROM ${table}
       WHERE id = $1 AND account_id = $2 AND environment = $3`,
      [id, accountId, this.environment],
    );
    return res.rows[0] ? rowToJob(res.rows[0]) : undefined;
  }

  async transition(id: string, accountId: string, next: JobState, now = Date.now()): Promise<Job> {
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."boundary_jobs"`;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const foundRes = await client.query<BoundaryJobRow>(
        `SELECT id, environment, account_id, session_id, state, created_at_ms, updated_at_ms
         FROM ${table}
         WHERE id = $1 AND account_id = $2 AND environment = $3
         FOR UPDATE`,
        [id, accountId, this.environment],
      );
      const current = foundRes.rows[0];
      if (!current) {
        await client.query('ROLLBACK');
        throw new Error('job_not_found');
      }
      if (!JOB_STATE_TRANSITIONS[current.state].includes(next)) {
        await client.query('ROLLBACK');
        throw new Error(`invalid_transition:${current.state}->${next}`);
      }
      const updated = await client.query<BoundaryJobRow>(
        `UPDATE ${table}
         SET state = $1, updated_at_ms = $2
         WHERE id = $3 AND account_id = $4 AND environment = $5
         RETURNING id, environment, account_id, session_id, state, created_at_ms, updated_at_ms`,
        [next, now, id, accountId, this.environment],
      );
      await client.query('COMMIT');
      return rowToJob(updated.rows[0]!);
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore secondary rollback errors.
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export class NeonNonceStore implements NonceStore {
  private readonly pool: PgPoolLike;
  private readonly schema: NeonSchema;
  private readonly bootstrapper: NeonSchemaBootstrapper;

  constructor(
    pool: PgPoolLike,
    schema: NeonSchema,
    bootstrapper = new NeonSchemaBootstrapper(pool, schema),
  ) {
    this.pool = pool;
    this.schema = assertAllowedNeonSchema(schema);
    this.bootstrapper = bootstrapper;
  }

  async consume(namespace: string, nonce: string, expiresAtMs: number, nowMs: number): Promise<void> {
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."boundary_nonces"`;
    // Opportunistic expired cleanup — zero background timers so Neon auto-suspends cleanly.
    await this.pool.query(
      `DELETE FROM ${table} WHERE namespace = $1 AND expires_at_ms <= $2`,
      [namespace, nowMs],
    );
    const inserted = await this.pool.query<{ nonce: string }>(
      `INSERT INTO ${table} (namespace, nonce, expires_at_ms)
       VALUES ($1, $2, $3)
       ON CONFLICT (namespace, nonce) DO NOTHING
       RETURNING nonce`,
      [namespace, nonce, expiresAtMs],
    );
    if (inserted.rows.length === 0) {
      throw new Error('replayed_or_expired');
    }
  }
}

export class NeonTerminalTicketStore implements TerminalTicketAdapter {
  private readonly pool: PgPoolLike;
  private readonly schema: NeonSchema;
  private readonly environment: Environment;
  private readonly bootstrapper: NeonSchemaBootstrapper;

  constructor(
    pool: PgPoolLike,
    environment: Environment,
    schema: NeonSchema = neonNamespaces[environment].schema,
    bootstrapper = new NeonSchemaBootstrapper(pool, schema),
  ) {
    this.pool = pool;
    this.environment = environment;
    this.schema = assertAllowedNeonSchema(schema);
    this.bootstrapper = bootstrapper;
  }

  async issue(
    accountId: string,
    sessionId: string,
    ttlMs = MAX_TERMINAL_TICKET_TTL_MS,
    now = Date.now(),
  ): Promise<string> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TERMINAL_TICKET_TTL_MS) {
      throw new Error('invalid_terminal_ticket_ttl');
    }
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."boundary_terminal_tickets"`;
    const ticket = randomBytes(32).toString('base64url');
    const ticketHash = sha256Hex(ticket);

    // Opportunistic expired cleanup — zero background timers so Neon auto-suspends cleanly.
    await this.pool.query(`DELETE FROM ${table} WHERE expires_at_ms < $1`, [now]);
    await this.pool.query(
      `INSERT INTO ${table} (ticket_hash, environment, account_id, session_id, expires_at_ms)
       VALUES ($1, $2, $3, $4, $5)`,
      [ticketHash, this.environment, accountId, sessionId, now + ttlMs],
    );
    return ticket;
  }

  async redeem(
    ticket: string,
    accountId: string,
    sessionId: string,
    now = Date.now(),
  ): Promise<{ accountId: string; sessionId: string }> {
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."boundary_terminal_tickets"`;
    const ticketHash = sha256Hex(ticket);
    const deleted = await this.pool.query<{ account_id: string; session_id: string }>(
      `DELETE FROM ${table}
       WHERE ticket_hash = $1
         AND environment = $2
         AND account_id = $3
         AND session_id = $4
         AND expires_at_ms >= $5
       RETURNING account_id, session_id`,
      [ticketHash, this.environment, accountId, sessionId, now],
    );
    if (deleted.rows.length === 0) {
      throw new Error('invalid_terminal_ticket');
    }
    return { accountId, sessionId };
  }
}

interface SqlWriteOp {
  sql: string;
  params: unknown[];
  requireRowCount?: number;
}

export interface NeonRequestContext {
  inner: Store | null;
  ops: SqlWriteOp[];
  hydrated: boolean;
  hydratingPromise: Promise<void> | null;
  closed: boolean;
}

export interface NeonStoreSync {
  createRequestContext(): NeonRequestContext;
  runWithContext<T>(ctx: NeonRequestContext, fn: () => T): T;
  runWithRequest<T>(fn: () => Promise<T>): Promise<T>;
  ensureHydrated(ctx?: NeonRequestContext): Promise<void>;
  isDirty(ctx?: NeonRequestContext): boolean;
  flush(ctx?: NeonRequestContext): Promise<void>;
  disposeContext(ctx: NeonRequestContext): void;
  consumeOAuthStateAtomic(state: string, nowIso: string): Promise<OAuthStateRow | null>;
}

/** Read the live Neon Auth user record from the same verified Postgres pool. */
export function createNeonAuthUserLookup(pool: PgPoolLike): (subject: string, email: string) => Promise<{ email?: string | null; role?: string | null; banned?: boolean; emailVerified?: boolean } | null> {
  return async (subject, email) => {
    const result = await pool.query<{ email?: unknown; role?: unknown; banned?: unknown; email_verified?: unknown }>(
      // The verified Neon subject is the stable identity binding. Never fall
      // back to an email match: a stale local email must not authorize a
      // different Neon user after an account change or session revocation.
      'SELECT email, role, banned, email_verified FROM neon_auth."user" WHERE id = $1 LIMIT 1',
      [subject],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      email: typeof row.email === 'string' ? row.email : null,
      role: typeof row.role === 'string' ? row.role : null,
      banned: row.banned === true,
      emailVerified: row.email_verified === true,
    };
  };
}

/** Update the authoritative Neon Auth role for a verified user. */
export function createNeonAuthUserRoleUpdater(pool: PgPoolLike): (subject: string, role: string) => Promise<void> {
  return async (subject, role) => {
    const result = await pool.query(
      'UPDATE neon_auth."user" SET role = $1 WHERE id = $2 RETURNING id',
      [role, subject],
    );
    if (!result.rows[0]) throw new Error('NEON_AUTH_USER_NOT_FOUND');
  };
}

/**
 * Neon-backed `Store`: binds every HTTP request / WS upgrade via `AsyncLocalStorage` to an
 * isolated per-request ephemeral `:memory:` SQLite snapshot (zero disk `.db` files, zero
 * cross-request stale caching, and zero shared `pendingOps` poisoning) and commits mutations
 * transactionally to Neon PostgreSQL via parameterized SQL statements.
 */
export function createNeonBackedStore(
  pool: PgPoolLike,
  rawSchema: NeonSchema,
  bootstrapper = new NeonSchemaBootstrapper(pool, rawSchema),
): { store: Store; sync: NeonStoreSync } {
  const schema = assertAllowedNeonSchema(rawSchema);
  const s = `"${schema}"`;
  const als = new AsyncLocalStorage<NeonRequestContext>();
  let fallbackCtx: NeonRequestContext | null = null;

  const createRequestContext = (): NeonRequestContext => ({
    inner: null,
    ops: [],
    hydrated: false,
    hydratingPromise: null,
    closed: false,
  });

  const getActiveContext = (): NeonRequestContext => {
    const scoped = als.getStore();
    if (scoped) return scoped;
    if (!fallbackCtx || fallbackCtx.closed) {
      fallbackCtx = createRequestContext();
    }
    return fallbackCtx;
  };

  const getInner = (ctx: NeonRequestContext = getActiveContext()): Store => {
    if (ctx.closed) {
      throw new Error('neon_store_context_closed');
    }
    if (!ctx.inner) {
      ctx.inner = openStore(':memory:');
    }
    return ctx.inner;
  };

  const disposeContext = (ctx: NeonRequestContext): void => {
    ctx.closed = true;
    ctx.ops = [];
    ctx.hydrated = false;
    ctx.hydratingPromise = null;
    if (ctx.inner) {
      const innerToClose = ctx.inner;
      ctx.inner = null;
      innerToClose.close();
    }
  };

  const enqueue = (sql: string, params: unknown[] = [], opts?: { requireRowCount?: number }): void => {
    const ctx = getActiveContext();
    ctx.ops.push({ sql, params, requireRowCount: opts?.requireRowCount });
  };

  const val = <T>(v: T | null | undefined): T | null => (v === undefined || v === null ? null : v);
  const normalizeTimestamp = (value: unknown): string => value instanceof Date ? value.toISOString() : value as string;

  const hydrateContextFromNeon = async (ctx: NeonRequestContext): Promise<void> => {
    await bootstrapper.ensureReady();
    const [
      authAccounts,
      authSessions,
      oauthStates,
      syncStates,
      sessions,
      attempts,
      questionResults,
      learnerState,
      adminAudit,
      adminLabs,
      adminOverrides,
      labs,
    ] = await Promise.all([
      pool.query(`SELECT * FROM ${s}."auth_accounts"`),
      pool.query(`SELECT * FROM ${s}."auth_sessions"`),
      pool.query(`SELECT * FROM ${s}."oauth_states"`),
      pool.query(`SELECT * FROM ${s}."sync_state"`),
      pool.query(`SELECT * FROM ${s}."sessions"`),
      pool.query(`SELECT * FROM ${s}."attempts"`),
      pool.query(`SELECT * FROM ${s}."question_results"`),
      pool.query(`SELECT * FROM ${s}."learner_state"`),
      pool.query(`SELECT * FROM ${s}."admin_audit_log"`),
      pool.query(`SELECT * FROM ${s}."admin_labs"`),
      pool.query(`SELECT * FROM ${s}."admin_override_requests"`),
      pool.query(`SELECT * FROM ${s}."labs"`),
    ]);

    if (ctx.closed) return;

    const fresh = openStore(':memory:');
    const db = fresh.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const upsertAuthAccount = db.prepare(
        `INSERT OR REPLACE INTO auth_accounts (id, provider, provider_sub, email, name, picture_url, scopes, access_token_enc, refresh_token_enc, token_expires_at, created_at, updated_at, role, banned)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of authAccounts.rows) {
        upsertAuthAccount.run(
          r.id as string,
          (r.provider as string) ?? 'google',
          r.provider_sub as string,
          r.email as string,
          val(r.name as string | null),
          val(r.picture_url as string | null),
          r.scopes as string,
          r.access_token_enc as string,
          val(r.refresh_token_enc as string | null),
          r.token_expires_at as string,
          r.created_at as string,
          r.updated_at as string,
          val(r.role as string | null),
          r.banned === true || r.banned === 1 ? 1 : 0,
        );
      }

      const upsertAuthSession = db.prepare(
        `INSERT OR REPLACE INTO auth_sessions (id, account_id, expires_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const r of authSessions.rows) {
        upsertAuthSession.run(
          r.id as string,
          r.account_id as string,
          r.expires_at as string,
          r.created_at as string,
          r.last_seen_at as string,
        );
      }

      const upsertOAuthState = db.prepare(
        `INSERT OR REPLACE INTO oauth_states (state, code_verifier, nonce, requested_scope, return_to, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const r of oauthStates.rows) {
        upsertOAuthState.run(
          r.state as string,
          r.code_verifier as string,
          r.nonce as string,
          r.requested_scope as string,
          r.return_to as string,
          r.expires_at as string,
        );
      }

      const upsertSyncState = db.prepare(
        `INSERT OR REPLACE INTO sync_state (account_id, drive_enabled, auto_sync, drive_file_id, last_synced_at, last_snapshot_sha256, last_status, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of syncStates.rows) {
        upsertSyncState.run(
          r.account_id as string,
          Number(r.drive_enabled ?? 0),
          Number(r.auto_sync ?? 1),
          val(r.drive_file_id as string | null),
          val(r.last_synced_at as string | null),
          val(r.last_snapshot_sha256 as string | null),
          (r.last_status as string) ?? 'idle',
          val(r.last_error as string | null),
          r.updated_at as string,
        );
      }

      const upsertSession = db.prepare(
        `INSERT OR REPLACE INTO sessions (id, account_id, kind, exam_id, exercise_number, status, cluster_name, created_at, started_at, finished_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of sessions.rows) {
        upsertSession.run(
          r.id as string,
          val(r.account_id as string | null),
          r.kind as string,
          val(r.exam_id as string | null),
          r.exercise_number === null || r.exercise_number === undefined ? null : Number(r.exercise_number),
          r.status as string,
          val(r.cluster_name as string | null),
          r.created_at as string,
          val(r.started_at as string | null),
          val(r.finished_at as string | null),
          r.updated_at as string,
        );
      }

      const upsertAttempt = db.prepare(
        `INSERT OR REPLACE INTO attempts (id, session_id, kind, exam_id, exercise_number, title, domain, score, passed, duration_ms, started_at, submitted_at, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of attempts.rows) {
        upsertAttempt.run(
          r.id as string,
          val(r.session_id as string | null),
          r.kind as string,
          val(r.exam_id as string | null),
          r.exercise_number === null || r.exercise_number === undefined ? null : Number(r.exercise_number),
          r.title as string,
          val(r.domain as string | null),
          r.score === null || r.score === undefined ? null : Number(r.score),
          r.passed === null || r.passed === undefined ? null : Number(r.passed),
          r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
          val(r.started_at as string | null),
          r.submitted_at as string,
          r.detail as string,
        );
      }

      const upsertQuestion = db.prepare(
        `INSERT OR REPLACE INTO question_results (attempt_id, question_number, awarded, points, score, passed, report, suggestion)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of questionResults.rows) {
        upsertQuestion.run(
          r.attempt_id as string,
          Number(r.question_number),
          Number(r.awarded),
          Number(r.points),
          Number(r.score),
          Number(r.passed),
          r.report as string,
          val(r.suggestion as string | null),
        );
      }

      const upsertLearner = db.prepare(
        `INSERT OR REPLACE INTO learner_state (key, value, updated_at)
         VALUES (?, ?, ?)`,
      );
      for (const r of learnerState.rows) {
        upsertLearner.run(r.key as string, r.value as string, r.updated_at as string);
      }
      const insertAudit = db.prepare('INSERT OR REPLACE INTO admin_audit_log (id, actor_account_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const r of adminAudit.rows) insertAudit.run(r.id as string, r.actor_account_id as string, r.action as string, r.target_type as string, val(r.target_id as string | null), r.metadata_json as string, normalizeTimestamp(r.created_at));
      const insertLab = db.prepare('INSERT OR REPLACE INTO admin_labs (id, title, description, domain, metadata_json, published, archived, source_lab_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const r of adminLabs.rows) insertLab.run(
        r.id as string,
        r.title as string,
        val(r.description as string | null),
        val(r.domain as string | null),
        r.metadata_json as string,
        r.published === true ? 1 : 0,
        r.archived === true || r.archived === 1 ? 1 : 0,
        val(r.source_lab_id as string | null),
        normalizeTimestamp(r.created_at),
        normalizeTimestamp(r.updated_at),
      );
      const insertOverride = db.prepare('INSERT OR REPLACE INTO admin_override_requests (id, actor_account_id, environment, lab_id, session_id, command_hash, block_reason, admin_reason, status, expires_at, token_hash, confirmed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const r of adminOverrides.rows) insertOverride.run(
        r.id as string,
        r.actor_account_id as string,
        r.environment as string,
        val(r.lab_id as string | null),
        val(r.session_id as string | null),
        r.command_hash as string,
        r.block_reason as string,
        r.admin_reason as string,
        r.status as string,
        normalizeTimestamp(r.expires_at),
        val(r.token_hash as string | null),
        r.confirmed_at === null || r.confirmed_at === undefined ? null : normalizeTimestamp(r.confirmed_at),
        normalizeTimestamp(r.created_at),
      );

      const upsertLab = db.prepare(
        `INSERT OR REPLACE INTO labs (id, account_id, title, task_steps, command_validations, references_json, domain_id, notes, published, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of labs.rows) {
        upsertLab.run(r.id as string, r.account_id as string, r.title as string, r.task_steps as string,
          r.command_validations as string, r.references_json as string, r.domain_id as string,
          r.notes as string, r.published === true || r.published === 1 ? 1 : 0,
          r.created_at as string, r.updated_at as string);
      }

      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      fresh.close();
      throw err;
    }

    if (ctx.closed) {
      fresh.close();
      return;
    }

    const previous = ctx.inner;
    ctx.inner = fresh;
    ctx.hydrated = true;
    if (previous) {
      previous.close();
    }
  };

  const flushContext = async (ctx: NeonRequestContext): Promise<void> => {
    if (ctx.ops.length === 0) return;
    // Drain ops before executing so a failed transaction never poisons subsequent requests.
    const ops = ctx.ops;
    ctx.ops = [];
    await bootstrapper.ensureReady();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const op of ops) {
        const res = await client.query(op.sql, op.params);
        if (op.requireRowCount !== undefined) {
          const affected = res.rowCount ?? res.rows.length;
          if (affected !== op.requireRowCount) {
            throw new Error('neon_atomic_conflict');
          }
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    } finally {
      client.release();
    }
  };

  const sync: NeonStoreSync = {
    createRequestContext,
    runWithContext<T>(ctx: NeonRequestContext, fn: () => T): T {
      return als.run(ctx, fn);
    },
    async runWithRequest<T>(fn: () => Promise<T>): Promise<T> {
      const ctx = createRequestContext();
      return als.run(ctx, async () => {
        try {
          return await fn();
        } finally {
          disposeContext(ctx);
        }
      });
    },
    async ensureHydrated(explicitCtx?: NeonRequestContext): Promise<void> {
      const scoped = explicitCtx ?? als.getStore();
      if (scoped) {
        if (scoped.hydrated) return;
        if (!scoped.hydratingPromise) {
          scoped.hydratingPromise = hydrateContextFromNeon(scoped).finally(() => {
            scoped.hydratingPromise = null;
          });
        }
        await scoped.hydratingPromise;
        return;
      }
      // Outside an HTTP/WS request scope, always reload fresh state from Neon so direct
      // test/CLI reads never observe stale cached rows across sync boundaries.
      const ctx = getActiveContext();
      await hydrateContextFromNeon(ctx);
    },
    isDirty(explicitCtx?: NeonRequestContext): boolean {
      const ctx = explicitCtx ?? als.getStore() ?? fallbackCtx;
      return ctx !== null && ctx.ops.length > 0;
    },
    async flush(explicitCtx?: NeonRequestContext): Promise<void> {
      const ctx = explicitCtx ?? als.getStore() ?? fallbackCtx;
      if (!ctx) return;
      await flushContext(ctx);
    },
    disposeContext,
    async consumeOAuthStateAtomic(state: string, nowIso: string): Promise<OAuthStateRow | null> {
      await bootstrapper.ensureReady();
      const res = await pool.query<{
        state: string;
        code_verifier: string;
        nonce: string;
        requested_scope: string;
        return_to: string;
        expires_at: string;
      }>(
        `DELETE FROM ${s}."oauth_states"
         WHERE state = $1 AND expires_at > $2
         RETURNING state, code_verifier, nonce, requested_scope, return_to, expires_at`,
        [state, nowIso],
      );
      await pool.query(`DELETE FROM ${s}."oauth_states" WHERE expires_at <= $1`, [nowIso]);
      const row = res.rows[0];
      if (!row) return null;
      const scoped = als.getStore();
      if (scoped?.inner) {
        scoped.inner.consumeOAuthState(state, nowIso);
      }
      return {
        state: row.state,
        codeVerifier: row.code_verifier,
        nonce: row.nonce,
        requestedScope: row.requested_scope === 'drive' ? 'drive' : 'profile',
        returnTo: row.return_to,
        expiresAt: row.expires_at,
      };
    },
  };

  const store: Store = {
    get db() {
      return getInner().db;
    },
    path: `neon:${schema}`,

    createLab(input) {
      const row = getInner().createLab(input);
      enqueue(
        `INSERT INTO ${s}."labs" (id, account_id, title, task_steps, command_validations, references_json, domain_id, notes, published, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, task_steps = EXCLUDED.task_steps,
           command_validations = EXCLUDED.command_validations, references_json = EXCLUDED.references_json,
           domain_id = EXCLUDED.domain_id, notes = EXCLUDED.notes, published = EXCLUDED.published, updated_at = EXCLUDED.updated_at`,
        [row.id, row.accountId, row.title, JSON.stringify(row.taskSteps), JSON.stringify(row.commandValidations),
          JSON.stringify(row.references), row.domainId, row.notes, row.published, row.createdAt, row.updatedAt],
      );
      return row;
    },
    getLab: (id) => getInner().getLab(id),
    listLabs: (accountId) => getInner().listLabs(accountId),
    updateLab(id, accountId, patch, updatedAt) {
      const row = getInner().updateLab(id, accountId, patch, updatedAt);
      if (row) {
        enqueue(
          `UPDATE ${s}."labs" SET title = $1, task_steps = $2, command_validations = $3, references_json = $4,
             domain_id = $5, notes = $6, published = $7, updated_at = $8 WHERE id = $9 AND account_id = $10`,
          [row.title, JSON.stringify(row.taskSteps), JSON.stringify(row.commandValidations), JSON.stringify(row.references),
            row.domainId, row.notes, row.published, row.updatedAt, id, accountId],
        );
      }
      return row;
    },

    createSession(row) {
      const updatedAt = row.updatedAt ?? new Date().toISOString();
      getInner().createSession({ ...row, updatedAt });
      enqueue(
        `INSERT INTO ${s}."sessions" (id, account_id, kind, exam_id, exercise_number, status, cluster_name, created_at, started_at, finished_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           kind = EXCLUDED.kind,
           exam_id = EXCLUDED.exam_id,
           exercise_number = EXCLUDED.exercise_number,
           status = EXCLUDED.status,
           cluster_name = EXCLUDED.cluster_name,
           started_at = EXCLUDED.started_at,
           finished_at = EXCLUDED.finished_at,
           updated_at = EXCLUDED.updated_at`,
        [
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
          updatedAt,
        ],
      );
    },

    updateSessionStatus(id, status, when) {
      const at = when ?? new Date().toISOString();
      getInner().updateSessionStatus(id, status, at);
      if (status === 'running') {
        enqueue(
          `UPDATE ${s}."sessions" SET status = $1, started_at = COALESCE(started_at, $2), updated_at = $3 WHERE id = $4`,
          [status, at, at, id],
        );
      } else {
        enqueue(
          `UPDATE ${s}."sessions" SET status = $1, updated_at = $2 WHERE id = $3`,
          [status, at, id],
        );
      }
    },

    updateSessionExercise(id, exerciseNumber, when) {
      const at = when ?? new Date().toISOString();
      getInner().updateSessionExercise(id, exerciseNumber, at);
      enqueue(
        `UPDATE ${s}."sessions" SET exercise_number = $1, updated_at = $2 WHERE id = $3`,
        [exerciseNumber, at, id],
      );
    },

    markSessionFinished(id, status, when) {
      const at = when ?? new Date().toISOString();
      getInner().markSessionFinished(id, status, at);
      enqueue(
        `UPDATE ${s}."sessions" SET status = $1, finished_at = $2, updated_at = $3 WHERE id = $4`,
        [status, at, at, id],
      );
    },

    clearSessionCluster(id, when) {
      const at = when ?? new Date().toISOString();
      getInner().clearSessionCluster(id, at);
      enqueue(
        `UPDATE ${s}."sessions" SET cluster_name = NULL, updated_at = $1 WHERE id = $2`,
        [at, id],
      );
    },

    getSession: (id) => getInner().getSession(id),
    listSessions: (filter) => getInner().listSessions(filter),
    sessionExistsPaused: (exerciseNumber) => getInner().sessionExistsPaused(exerciseNumber),
    countPaused: () => getInner().countPaused(),

    sweepInterrupted(when) {
      const ids = getInner().sweepInterrupted(when);
      if (ids.length > 0) {
        enqueue(
          `UPDATE ${s}."sessions" SET status = 'interrupted', updated_at = $1 WHERE status IN ('running', 'preparing')`,
          [when],
        );
      }
      return ids;
    },

    getUsageRows: () => getInner().getUsageRows(),
    getAttemptRows: () => getInner().getAttemptRows(),

    insertAttempt(row) {
      const id = getInner().insertAttempt(row);
      enqueue(
        `INSERT INTO ${s}."attempts" (id, session_id, kind, exam_id, exercise_number, title, domain, score, passed, duration_ms, started_at, submitted_at, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (id) DO NOTHING`,
        [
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
        ],
      );
      return id;
    },

    insertQuestionResults(attemptId, results) {
      getInner().insertQuestionResults(attemptId, results);
      for (const r of results) {
        enqueue(
          `INSERT INTO ${s}."question_results" (attempt_id, question_number, awarded, points, score, passed, report, suggestion)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (attempt_id, question_number) DO UPDATE SET
             awarded = EXCLUDED.awarded,
             points = EXCLUDED.points,
             score = EXCLUDED.score,
             passed = EXCLUDED.passed,
             report = EXCLUDED.report,
             suggestion = EXCLUDED.suggestion`,
          [
            attemptId,
            r.questionNumber,
            r.awarded,
            r.points,
            r.score,
            r.passed,
            JSON.stringify(r.report),
            val(r.suggestion),
          ],
        );
      }
    },

    listAttempts: (kind) => getInner().listAttempts(kind),
    getAttempt: (id) => getInner().getAttempt(id),
    getQuestionResults: (attemptId) => getInner().getQuestionResults(attemptId),
    getAllQuestionResults: () => getInner().getAllQuestionResults(),

    getLearnerState: <T>(key: string) => getInner().getLearnerState<T>(key),

    setLearnerState(key, value, updatedAt) {
      const at = updatedAt ?? new Date().toISOString();
      getInner().setLearnerState(key, value, at);
      enqueue(
        `INSERT INTO ${s}."learner_state" (key, value, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [key, JSON.stringify(value), at],
      );
    },

    updateLearnerState<T>(key: string, updater: (current: T | null) => T, updatedAt?: string): T {
      const at = updatedAt ?? new Date().toISOString();
      const next = getInner().updateLearnerState(key, updater, at);
      enqueue(
        `INSERT INTO ${s}."learner_state" (key, value, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [key, JSON.stringify(next), at],
      );
      return next;
    },

    labKeyRows: (prefix) => getInner().labKeyRows(prefix),

    deleteLabKeys(prefix) {
      getInner().deleteLabKeys(prefix);
      enqueue(`DELETE FROM ${s}."learner_state" WHERE key LIKE $1`, [`${prefix}%`]);
    },

    createOAuthState(row) {
      getInner().createOAuthState(row);
      enqueue(
        `INSERT INTO ${s}."oauth_states" (state, code_verifier, nonce, requested_scope, return_to, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (state) DO UPDATE SET
           code_verifier = EXCLUDED.code_verifier,
           nonce = EXCLUDED.nonce,
           requested_scope = EXCLUDED.requested_scope,
           return_to = EXCLUDED.return_to,
           expires_at = EXCLUDED.expires_at`,
        [row.state, row.codeVerifier, row.nonce, row.requestedScope, row.returnTo, row.expiresAt],
      );
    },

    consumeOAuthState(state, nowIso) {
      const res = getInner().consumeOAuthState(state, nowIso);
      if (res) {
        enqueue(
          `DELETE FROM ${s}."oauth_states" WHERE state = $1 AND expires_at > $2 RETURNING state`,
          [state, nowIso],
          { requireRowCount: 1 },
        );
      }
      enqueue(`DELETE FROM ${s}."oauth_states" WHERE expires_at <= $1`, [nowIso]);
      return res;
    },

    pruneExpiredOAuthStates(nowIso) {
      const n = getInner().pruneExpiredOAuthStates(nowIso);
      enqueue(`DELETE FROM ${s}."oauth_states" WHERE expires_at <= $1`, [nowIso]);
      return n;
    },

    upsertAuthAccount(input) {
      const row = getInner().upsertAuthAccount(input);
      enqueue(
        `INSERT INTO ${s}."auth_accounts" (id, provider, provider_sub, email, name, picture_url, scopes, access_token_enc, refresh_token_enc, token_expires_at, created_at, updated_at, role, banned)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (provider_sub) DO UPDATE SET
           provider = EXCLUDED.provider,
           email = EXCLUDED.email,
           name = EXCLUDED.name,
           picture_url = EXCLUDED.picture_url,
           scopes = EXCLUDED.scopes,
           access_token_enc = EXCLUDED.access_token_enc,
           refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, ${s}."auth_accounts".refresh_token_enc),
           token_expires_at = EXCLUDED.token_expires_at,
           -- Login/token refresh payloads do not carry moderation authority.
           -- Keep role and banned state until updateAuthAccountModeration changes it.
           role = COALESCE(EXCLUDED.role, ${s}."auth_accounts".role),
           banned = ${s}."auth_accounts".banned,
           updated_at = EXCLUDED.updated_at`,
        [
          row.id,
          row.provider,
          row.providerSub,
          row.email,
          val(row.name),
          val(row.pictureUrl),
          row.scopes,
          row.accessTokenEnc,
          val(row.refreshTokenEnc),
          row.tokenExpiresAt,
          row.createdAt,
          row.updatedAt,
          row.role,
          row.banned,
        ],
      );
      return row;
    },

    getAuthAccount: (id) => getInner().getAuthAccount(id),

    updateAuthAccountTokens(id, tokens) {
      const at = tokens.updatedAt ?? new Date().toISOString();
      getInner().updateAuthAccountTokens(id, { ...tokens, updatedAt: at });
      enqueue(
        `UPDATE ${s}."auth_accounts"
         SET access_token_enc = $1,
             refresh_token_enc = COALESCE($2, refresh_token_enc),
             token_expires_at = $3,
             scopes = COALESCE($4, scopes),
             updated_at = $5
         WHERE id = $6`,
        [tokens.accessTokenEnc, val(tokens.refreshTokenEnc), tokens.tokenExpiresAt, val(tokens.scopes), at, id],
      );
    },

    updateAuthAccountModeration(id, role, banned, updatedAt = new Date().toISOString()) {
      getInner().updateAuthAccountModeration(id, role, banned, updatedAt);
      enqueue(
        `UPDATE ${s}."auth_accounts" SET role = $1, banned = $2, updated_at = $3 WHERE id = $4`,
        [role, banned, updatedAt, id],
      );
    },

    listAuthAccounts: () => getInner().listAuthAccounts?.() ?? [],
    listAuthSessions: () => getInner().listAuthSessions?.() ?? [],
    revokeAuthSessions(accountId) {
      const n = getInner().revokeAuthSessions?.(accountId) ?? 0;
      enqueue(`DELETE FROM ${s}."auth_sessions" WHERE account_id = $1`, [accountId]);
      return n;
    },
    appendAdminAudit(input) {
      const row = getInner().appendAdminAudit!(input);
      enqueue(`INSERT INTO ${s}."admin_audit_log" (id, actor_account_id, action, target_type, target_id, metadata_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [row.id, row.actorAccountId, row.action, row.targetType, val(row.targetId), JSON.stringify(row.metadata ?? {}), row.createdAt]);
      return row;
    },
    listAdminAudit: (limit) => getInner().listAdminAudit?.(limit) ?? [],
    listAdminLabs: () => getInner().listAdminLabs?.() ?? [],
    createAdminLab(input) {
      const row = getInner().createAdminLab!(input);
      enqueue(`INSERT INTO ${s}."admin_labs" (id,title,description,domain,metadata_json,published,archived,source_lab_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [row.id, row.title, val(row.description), val(row.domain), JSON.stringify(row.metadata ?? {}), row.published, row.archived, val(row.sourceLabId), row.createdAt, row.updatedAt]);
      return row;
    },
    updateAdminLab(id, patch) {
      const row = getInner().updateAdminLab!(id, patch); if (!row) return null;
      enqueue(`UPDATE ${s}."admin_labs" SET title=COALESCE($1,title), description=COALESCE($2,description), domain=COALESCE($3,domain), metadata_json=COALESCE($4,metadata_json), published=COALESCE($5,published), archived=COALESCE($6,archived), updated_at=$7 WHERE id=$8`, [val(patch.title), val(patch.description), val(patch.domain), patch.metadata === undefined ? null : JSON.stringify(patch.metadata), patch.published === undefined ? null : patch.published, patch.archived === undefined ? null : patch.archived, row.updatedAt, id]);
      return row;
    },
    createAdminOverride(input) {
      const row = getInner().createAdminOverride!(input);
      enqueue(`INSERT INTO ${s}."admin_override_requests" (id,actor_account_id,environment,lab_id,session_id,command_hash,block_reason,admin_reason,status,expires_at,token_hash,confirmed_at,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [row.id,row.actorAccountId,row.environment,val(row.labId),val(row.sessionId),row.commandHash,row.blockReason,row.adminReason,row.status,row.expiresAt,val(row.tokenHash),val(row.confirmedAt),row.createdAt]);
      return row;
    },
    getAdminOverride: (id) => getInner().getAdminOverride?.(id) ?? null,
    confirmAdminOverride(id, tokenHash, confirmedAt) {
      const ok = getInner().confirmAdminOverride!(id, tokenHash, confirmedAt); if (ok) enqueue(`UPDATE ${s}."admin_override_requests" SET status='confirmed', token_hash=$1, confirmed_at=$2 WHERE id=$3 AND status='pending' AND expires_at>$2`, [tokenHash, confirmedAt, id], { requireRowCount: 1 }); return ok;
    },
    consumeAdminOverride(id, tokenHash, context) {
      const ok = getInner().consumeAdminOverride!(id, tokenHash, context); if (ok) enqueue(`UPDATE ${s}."admin_override_requests" SET status='consumed', token_hash=NULL WHERE id=$1 AND actor_account_id=$2 AND environment=$3 AND lab_id=$4 AND session_id=$5 AND command_hash=$6 AND status='confirmed' AND expires_at>$7 AND token_hash=$8`, [id,context.actorAccountId,context.environment,context.labId,context.sessionId,context.commandHash,new Date().toISOString(),tokenHash], { requireRowCount: 1 }); return ok;
    },

    createAuthSession(row) {
      getInner().createAuthSession(row);
      enqueue(
        `INSERT INTO ${s}."auth_sessions" (id, account_id, expires_at, created_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           expires_at = EXCLUDED.expires_at,
           last_seen_at = EXCLUDED.last_seen_at`,
        [row.id, row.accountId, row.expiresAt, row.createdAt, row.lastSeenAt],
      );
    },

    getAuthSession: (idHash) => getInner().getAuthSession(idHash),

    touchAuthSession(idHash, lastSeenAt) {
      getInner().touchAuthSession(idHash, lastSeenAt);
      enqueue(`UPDATE ${s}."auth_sessions" SET last_seen_at = $1 WHERE id = $2`, [lastSeenAt, idHash]);
    },

    deleteAuthSession(idHash) {
      const deleted = getInner().deleteAuthSession(idHash);
      if (deleted) {
        enqueue(`DELETE FROM ${s}."auth_sessions" WHERE id = $1`, [idHash]);
      }
      return deleted;
    },

    pruneExpiredAuthSessions(nowIso) {
      const n = getInner().pruneExpiredAuthSessions(nowIso);
      enqueue(`DELETE FROM ${s}."auth_sessions" WHERE expires_at <= $1`, [nowIso]);
      return n;
    },

    getSyncState: (accountId) => getInner().getSyncState(accountId),

    ensureSyncState(accountId, nowIso) {
      const at = nowIso ?? new Date().toISOString();
      const row = getInner().ensureSyncState(accountId, at);
      enqueue(
        `INSERT INTO ${s}."sync_state" (account_id, drive_enabled, auto_sync, drive_file_id, last_synced_at, last_snapshot_sha256, last_status, last_error, updated_at)
         VALUES ($1, 0, 1, NULL, NULL, NULL, 'idle', NULL, $2)
         ON CONFLICT (account_id) DO NOTHING`,
        [accountId, at],
      );
      return row;
    },

    upsertSyncState(accountId, patch) {
      const row = getInner().upsertSyncState(accountId, patch);
      enqueue(
        `INSERT INTO ${s}."sync_state" (account_id, drive_enabled, auto_sync, drive_file_id, last_synced_at, last_snapshot_sha256, last_status, last_error, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (account_id) DO UPDATE SET
           drive_enabled = EXCLUDED.drive_enabled,
           auto_sync = EXCLUDED.auto_sync,
           drive_file_id = EXCLUDED.drive_file_id,
           last_synced_at = EXCLUDED.last_synced_at,
           last_snapshot_sha256 = EXCLUDED.last_snapshot_sha256,
           last_status = EXCLUDED.last_status,
           last_error = EXCLUDED.last_error,
           updated_at = EXCLUDED.updated_at`,
        [
          row.accountId,
          row.driveEnabled,
          row.autoSync,
          val(row.driveFileId),
          val(row.lastSyncedAt),
          val(row.lastSnapshotSha256),
          row.lastStatus,
          val(row.lastError),
          row.updatedAt,
        ],
      );
      return row;
    },

    applySyncedData(input: ApplySyncedDataInput) {
      const currentInner = getInner();
      // Preserve local machine-specific cluster_name in merge mode (scoped to input.accountId when provided).
      const localClusterNames = new Map<string, string>();
      if (input.mode === 'merge') {
        for (const existing of currentInner.listSessions()) {
          if (existing.clusterName !== null && (!input.accountId || existing.accountId === input.accountId)) {
            localClusterNames.set(existing.id, existing.clusterName);
          }
        }
      }

      // Execute local SQLite transaction first so any constraint/FK failure rolls back before queuing Postgres ops.
      // Neon is multi-tenant by design; never allow inner SQLite to adopt ownerless rows.
      currentInner.applySyncedData({ ...input, adoptUnownedLocal: false });

      if (input.accountId) {
        enqueue(
          `DELETE FROM ${s}."question_results" WHERE attempt_id IN (SELECT id FROM ${s}."attempts" WHERE (detail::jsonb ->> 'accountId') = $1)`,
          [input.accountId],
        );
        enqueue(
          `DELETE FROM ${s}."attempts" WHERE (detail::jsonb ->> 'accountId') = $1`,
          [input.accountId],
        );
        enqueue(
          `UPDATE ${s}."attempts" SET session_id = NULL WHERE session_id IN (SELECT id FROM ${s}."sessions" WHERE account_id = $1)`,
          [input.accountId],
        );
        enqueue(`DELETE FROM ${s}."sessions" WHERE account_id = $1`, [input.accountId]);
        enqueue(`DELETE FROM ${s}."learner_state" WHERE key LIKE $1`, [`account:${input.accountId}:%`]);
      } else {
        enqueue(`DELETE FROM ${s}."question_results"`);
        enqueue(`DELETE FROM ${s}."attempts"`);
        enqueue(`DELETE FROM ${s}."sessions"`);
        enqueue(
          `DELETE FROM ${s}."learner_state" WHERE key LIKE 'study:%' OR key LIKE 'lab:%' OR key LIKE 'session:title:%'`,
        );
      }

      for (const sess of input.sessions) {
        const accountId = input.accountId ?? sess.accountId ?? null;
        const clusterName = input.mode === 'merge' ? (localClusterNames.get(sess.id) ?? null) : null;
        enqueue(
          `INSERT INTO ${s}."sessions" (id, account_id, kind, exam_id, exercise_number, status, cluster_name, created_at, started_at, finished_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            sess.id,
            val(accountId),
            sess.kind,
            val(sess.examId),
            val(sess.exerciseNumber),
            sess.status,
            val(clusterName),
            sess.createdAt,
            val(sess.startedAt),
            val(sess.finishedAt),
            sess.updatedAt,
          ],
        );
      }

      for (const a of input.attempts) {
        const detailObj =
          a.detail !== null && typeof a.detail === 'object' && !Array.isArray(a.detail)
            ? (a.detail as Record<string, unknown>)
            : { value: a.detail };
        const detail = input.accountId ? { ...detailObj, accountId: input.accountId } : a.detail;
        enqueue(
          `INSERT INTO ${s}."attempts" (id, session_id, kind, exam_id, exercise_number, title, domain, score, passed, duration_ms, started_at, submitted_at, detail)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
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
            JSON.stringify(detail),
          ],
        );
      }

      for (const qr of input.questionResults) {
        enqueue(
          `INSERT INTO ${s}."question_results" (attempt_id, question_number, awarded, points, score, passed, report, suggestion)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            qr.attemptId,
            qr.questionNumber,
            qr.awarded,
            qr.points,
            qr.score,
            qr.passed,
            JSON.stringify(qr.report),
            val(qr.suggestion),
          ],
        );
      }

      for (const ls of input.learnerState) {
        const key =
          input.accountId && !ls.key.startsWith(`account:${input.accountId}:`)
            ? `account:${input.accountId}:${ls.key}`
            : ls.key;
        enqueue(
          `INSERT INTO ${s}."learner_state" (key, value, updated_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
          [key, ls.value, ls.updatedAt],
        );
      }
    },

    resetState<T extends ResetScope>(scope: T | T[]) {
      const result = getInner().resetState(scope);
      const scopes: ResetScope[] = scope === 'all' ? ['all'] : Array.isArray(scope) ? [...scope] : [scope];
      for (const next of scopes) {
        if (next === 'plan') {
          enqueue(`DELETE FROM ${s}."learner_state" WHERE key LIKE 'study:%'`);
        } else if (next === 'history') {
          enqueue(`DELETE FROM ${s}."question_results"`);
          enqueue(`DELETE FROM ${s}."attempts"`);
        } else if (next === 'sessions') {
          enqueue(`UPDATE ${s}."attempts" SET session_id = NULL WHERE session_id IS NOT NULL`);
          enqueue(`DELETE FROM ${s}."sessions"`);
        } else if (next === 'all') {
          enqueue(`DELETE FROM ${s}."learner_state"`);
          enqueue(`DELETE FROM ${s}."question_results"`);
          enqueue(`DELETE FROM ${s}."attempts"`);
          enqueue(`DELETE FROM ${s}."sessions"`);
        }
      }
      return result;
    },

    resetStateForAccount(accountId, scope) {
      const result = getInner().resetStateForAccount(accountId, scope);
      const scopes: ResetScope[] = scope === 'all' ? ['all'] : Array.isArray(scope) ? [...scope] : [scope];
      const prefix = `account:${accountId}:`;
      for (const next of scopes) {
        if (next === 'plan') {
          enqueue(`DELETE FROM ${s}."learner_state" WHERE key LIKE $1`, [`${prefix}study:%`]);
        } else if (next === 'history') {
          enqueue(
            `DELETE FROM ${s}."question_results" WHERE attempt_id IN (SELECT id FROM ${s}."attempts" WHERE (detail::jsonb ->> 'accountId') = $1)`,
            [accountId],
          );
          enqueue(`DELETE FROM ${s}."attempts" WHERE (detail::jsonb ->> 'accountId') = $1`, [accountId]);
        } else if (next === 'sessions') {
          enqueue(
            `UPDATE ${s}."attempts" SET session_id = NULL WHERE session_id IN (SELECT id FROM ${s}."sessions" WHERE account_id = $1)`,
            [accountId],
          );
          enqueue(`DELETE FROM ${s}."sessions" WHERE account_id = $1`, [accountId]);
          enqueue(`DELETE FROM ${s}."learner_state" WHERE key LIKE $1`, [`${prefix}lab:%`]);
        } else if (next === 'all') {
          enqueue(`DELETE FROM ${s}."learner_state" WHERE key LIKE $1`, [`${prefix}%`]);
          enqueue(
            `UPDATE ${s}."attempts" SET session_id = NULL WHERE session_id IN (SELECT id FROM ${s}."sessions" WHERE account_id = $1)`,
            [accountId],
          );
          enqueue(`DELETE FROM ${s}."sessions" WHERE account_id = $1`, [accountId]);
          enqueue(
            `DELETE FROM ${s}."question_results" WHERE attempt_id IN (SELECT id FROM ${s}."attempts" WHERE (detail::jsonb ->> 'accountId') = $1)`,
            [accountId],
          );
          enqueue(`DELETE FROM ${s}."attempts" WHERE (detail::jsonb ->> 'accountId') = $1`, [accountId]);
        }
      }
      return result;
    },

    listActivityDays: () => getInner().listActivityDays(),
    close() {
      const active = als.getStore();
      if (active) {
        disposeContext(active);
        return;
      }
      if (fallbackCtx) {
        disposeContext(fallbackCtx);
        fallbackCtx = null;
      }
    },
  };

  return { store, sync };
}

export interface NeonEnvironmentAdapter {
  pool: LazyPgPool;
  schema: NeonSchema;
  bootstrapper: NeonSchemaBootstrapper;
  store: Store;
  storeSync: NeonStoreSync;
  jobs: NeonJobStore;
  nonces: NeonNonceStore;
  tickets: NeonTerminalTicketStore;
  isPoolInitialized(): boolean;
}

export function createNeonEnvironmentAdapter(options: {
  environment: Environment;
  connectionString: string;
  schema?: NeonSchema;
  env?: NodeJS.ProcessEnv;
  poolFactory?: () => PgPoolLike;
}): NeonEnvironmentAdapter {
  const schema = assertAllowedNeonSchema(
    options.schema ?? neonNamespaces[options.environment].schema,
  );
  const pool = new LazyPgPool(
    options.poolFactory ?? (() => createNeonPool(options.connectionString, options.env)),
  );
  const bootstrapper = new NeonSchemaBootstrapper(pool, schema);
  const { store, sync: storeSync } = createNeonBackedStore(pool, schema, bootstrapper);
  const jobs = new NeonJobStore(pool, options.environment, schema, bootstrapper);
  const nonces = new NeonNonceStore(pool, schema, bootstrapper);
  const tickets = new NeonTerminalTicketStore(pool, options.environment, schema, bootstrapper);
  return {
    pool,
    schema,
    bootstrapper,
    store,
    storeSync,
    jobs,
    nonces,
    tickets,
    isPoolInitialized: () => pool.isPoolInitialized(),
  };
}
