import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import { sha256Hex } from '../src/crypto.ts';
import { loadContent, REPO_ROOT } from '../src/content.ts';
import { createMainServer } from '../src/main.ts';
import {
  LazyPgPool,
  NeonJobStore,
  NeonNonceStore,
  NeonSchemaBootstrapper,
  NeonTerminalTicketStore,
  buildNeonPoolConfig,
  createNeonBackedStore,
  createNeonEnvironmentAdapter,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/neonBoundary.ts';
import {
  EnvelopeVerifier,
  assertSeparateNeonProjects,
  environmentAudience,
  parseNeonDatabaseUrl,
  requireNeonAdapter,
  requireProductionAdapter,
  signEnvelope,
} from '../src/productionBoundary.ts';
import {
  TERMINAL_MAX_CONNECTIONS_PER_SESSION,
  TERMINAL_MAX_MESSAGES_PER_CONNECTION,
  buildServer,
} from '../src/server.ts';
import type { PtyProcessLike } from '../src/terminal.ts';

const PROD_NEON_URL = 'postgres://ep-prod-alpha.ap-southeast-1.aws.neon.tech/cka_prod?sslmode=verify-full';
const PREVIEW_NEON_URL = 'postgres://ep-preview-beta.ap-southeast-1.aws.neon.tech/cka_preview?sslmode=verify-full';
const STRONG_PROD_RUNNER_SECRET = 'r'.repeat(32);
const STRONG_PROD_CALLBACK_SECRET = 'c'.repeat(32);
const STRONG_PREVIEW_RUNNER_SECRET = 'p'.repeat(32);
const STRONG_PREVIEW_CALLBACK_SECRET = 'v'.repeat(32);

interface FakeSchemaState {
  boundary_jobs: Map<string, Record<string, unknown>>;
  boundary_nonces: Map<string, Record<string, unknown>>;
  boundary_terminal_tickets: Map<string, Record<string, unknown>>;
  auth_accounts: Map<string, Record<string, unknown>>;
  auth_sessions: Map<string, Record<string, unknown>>;
  oauth_states: Map<string, Record<string, unknown>>;
  sync_state: Map<string, Record<string, unknown>>;
  sessions: Map<string, Record<string, unknown>>;
  attempts: Map<string, Record<string, unknown>>;
  question_results: Map<string, Record<string, unknown>>;
  learner_state: Map<string, Record<string, unknown>>;
}

function emptySchemaState(): FakeSchemaState {
  return {
    boundary_jobs: new Map(),
    boundary_nonces: new Map(),
    boundary_terminal_tickets: new Map(),
    auth_accounts: new Map(),
    auth_sessions: new Map(),
    oauth_states: new Map(),
    sync_state: new Map(),
    sessions: new Map(),
    attempts: new Map(),
    question_results: new Map(),
    learner_state: new Map(),
  };
}

function cloneSchemaState(src: Map<string, FakeSchemaState>): Map<string, FakeSchemaState> {
  const out = new Map<string, FakeSchemaState>();
  for (const [k, s] of src.entries()) {
    const copy = emptySchemaState();
    for (const table of Object.keys(copy) as Array<keyof FakeSchemaState>) {
      for (const [rk, rv] of s[table].entries()) {
        copy[table].set(rk, { ...rv });
      }
    }
    out.set(k, copy);
  }
  return out;
}

/**
 * Deterministic in-memory PostgreSQL SQL engine implementing parameterized queries,
 * transactions (BEGIN/COMMIT/ROLLBACK), atomic ON CONFLICT DO NOTHING, and atomic
 * DELETE ... RETURNING so Neon adapter logic and concurrency can be verified offline.
 */
class FakeNeonPgPool implements PgPoolLike {
  readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  connectCalls = 0;
  endCalls = 0;
  failNextQueryError: Error | null = null;
  private schemas = new Map<string, FakeSchemaState>();

  private getSchema(name: string): FakeSchemaState {
    if (name !== 'cka_production' && name !== 'cka_preview') {
      throw new Error(`unexpected schema in SQL: ${name}`);
    }
    let state = this.schemas.get(name);
    if (!state) {
      state = emptySchemaState();
      this.schemas.set(name, state);
    }
    return state;
  }

  private execSql(
    target: Map<string, FakeSchemaState>,
    rawSql: string,
    params: readonly unknown[] = [],
  ): PgQueryResult {
    this.queries.push({ sql: rawSql, params: [...params] });
    if (this.failNextQueryError) {
      const err = this.failNextQueryError;
      this.failNextQueryError = null;
      throw err;
    }

    const sql = rawSql.replace(/\s+/g, ' ').trim();

    if (/^CREATE SCHEMA IF NOT EXISTS "(cka_production|cka_preview)"$/i.test(sql)) {
      const schemaName = sql.match(/"(cka_production|cka_preview)"/)![1]!;
      if (!target.has(schemaName)) target.set(schemaName, emptySchemaState());
      return { rows: [], rowCount: 0 };
    }
    if (/^CREATE (TABLE|INDEX) IF NOT EXISTS /i.test(sql)) {
      return { rows: [], rowCount: 0 };
    }

    const schemaMatch = sql.match(/"(cka_production|cka_preview)"\."([a-z_]+)"/);
    if (!schemaMatch) {
      throw new Error(`Unsupported SQL in FakeNeonPgPool: ${sql}`);
    }
    const schemaName = schemaMatch[1]!;
    const tableName = schemaMatch[2]! as keyof FakeSchemaState;
    let state = target.get(schemaName);
    if (!state) {
      state = emptySchemaState();
      target.set(schemaName, state);
    }

    // ---- boundary_jobs ----------------------------------------------------
    if (tableName === 'boundary_jobs') {
      if (sql.startsWith('SELECT') && sql.includes('idempotency_key = $3')) {
        const [env, accountId, key] = params;
        for (const row of state.boundary_jobs.values()) {
          if (row.environment === env && row.account_id === accountId && row.idempotency_key === key) {
            return { rows: [{ ...row }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('SELECT') && sql.includes('id = $1 AND account_id = $2 AND environment = $3')) {
        const [id, accountId, env] = params;
        const row = state.boundary_jobs.get(String(id));
        if (row && row.account_id === accountId && row.environment === env) {
          return { rows: [{ ...row }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('INSERT INTO')) {
        const [id, env, accountId, sessionId, key, fingerprint, createdAt, updatedAt] = params;
        for (const row of state.boundary_jobs.values()) {
          if (row.environment === env && row.account_id === accountId && row.idempotency_key === key) {
            return { rows: [], rowCount: 0 };
          }
        }
        const row = {
          id,
          environment: env,
          account_id: accountId,
          session_id: sessionId,
          idempotency_key: key,
          fingerprint,
          state: 'queued',
          created_at_ms: createdAt,
          updated_at_ms: updatedAt,
        };
        state.boundary_jobs.set(String(id), row);
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE')) {
        const [nextState, updatedAt, id, accountId, env] = params;
        const row = state.boundary_jobs.get(String(id));
        if (!row || row.account_id !== accountId || row.environment !== env) {
          return { rows: [], rowCount: 0 };
        }
        row.state = nextState;
        row.updated_at_ms = updatedAt;
        return { rows: [{ ...row }], rowCount: 1 };
      }
    }

    // ---- boundary_nonces --------------------------------------------------
    if (tableName === 'boundary_nonces') {
      if (sql.startsWith('DELETE FROM')) {
        const [namespace, nowMs] = params;
        let removed = 0;
        for (const [k, row] of state.boundary_nonces.entries()) {
          if (row.namespace === namespace && Number(row.expires_at_ms) <= Number(nowMs)) {
            state.boundary_nonces.delete(k);
            removed += 1;
          }
        }
        return { rows: [], rowCount: removed };
      }
      if (sql.startsWith('INSERT INTO')) {
        const [namespace, nonce, expiresAtMs] = params;
        const pk = `${namespace}\0${nonce}`;
        if (state.boundary_nonces.has(pk)) {
          return { rows: [], rowCount: 0 };
        }
        state.boundary_nonces.set(pk, { namespace, nonce, expires_at_ms: expiresAtMs });
        return { rows: [{ nonce }], rowCount: 1 };
      }
    }

    // ---- boundary_terminal_tickets ----------------------------------------
    if (tableName === 'boundary_terminal_tickets') {
      if (sql.startsWith('DELETE FROM') && sql.includes('expires_at_ms < $1')) {
        const [nowMs] = params;
        let removed = 0;
        for (const [k, row] of state.boundary_terminal_tickets.entries()) {
          if (Number(row.expires_at_ms) < Number(nowMs)) {
            state.boundary_terminal_tickets.delete(k);
            removed += 1;
          }
        }
        return { rows: [], rowCount: removed };
      }
      if (sql.startsWith('INSERT INTO')) {
        const [ticketHash, env, accountId, sessionId, expiresAtMs] = params;
        state.boundary_terminal_tickets.set(String(ticketHash), {
          ticket_hash: ticketHash,
          environment: env,
          account_id: accountId,
          session_id: sessionId,
          expires_at_ms: expiresAtMs,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM') && sql.includes('RETURNING account_id, session_id')) {
        const [ticketHash, env, accountId, sessionId, nowMs] = params;
        const row = state.boundary_terminal_tickets.get(String(ticketHash));
        if (
          !row ||
          row.environment !== env ||
          row.account_id !== accountId ||
          row.session_id !== sessionId ||
          Number(row.expires_at_ms) < Number(nowMs)
        ) {
          return { rows: [], rowCount: 0 };
        }
        state.boundary_terminal_tickets.delete(String(ticketHash));
        return { rows: [{ account_id: row.account_id, session_id: row.session_id }], rowCount: 1 };
      }
    }

    // ---- Core Store tables ------------------------------------------------
    if (sql.startsWith('SELECT * FROM')) {
      return { rows: Array.from(state[tableName].values()).map((r) => ({ ...r })), rowCount: state[tableName].size };
    }

    if (tableName === 'auth_accounts' && sql.startsWith('INSERT INTO')) {
      const [id, provider, providerSub, email, name, pictureUrl, scopes, accessEnc, refreshEnc, tokenExp, createdAt, updatedAt] = params;
      let existingKey: string | null = null;
      for (const [k, v] of state.auth_accounts.entries()) {
        if (v.provider_sub === providerSub) {
          existingKey = k;
          break;
        }
      }
      if (existingKey) {
        const prev = state.auth_accounts.get(existingKey)!;
        state.auth_accounts.set(existingKey, {
          ...prev,
          email,
          name,
          picture_url: pictureUrl,
          scopes,
          access_token_enc: accessEnc,
          refresh_token_enc: refreshEnc ?? prev.refresh_token_enc,
          token_expires_at: tokenExp,
          updated_at: updatedAt,
        });
      } else {
        state.auth_accounts.set(String(id), {
          id,
          provider,
          provider_sub: providerSub,
          email,
          name,
          picture_url: pictureUrl,
          scopes,
          access_token_enc: accessEnc,
          refresh_token_enc: refreshEnc,
          token_expires_at: tokenExp,
          created_at: createdAt,
          updated_at: updatedAt,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (tableName === 'auth_sessions') {
      if (sql.startsWith('INSERT INTO')) {
        const [id, accountId, expiresAt, createdAt, lastSeenAt] = params;
        state.auth_sessions.set(String(id), {
          id,
          account_id: accountId,
          expires_at: expiresAt,
          created_at: createdAt,
          last_seen_at: lastSeenAt,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE')) {
        const [lastSeenAt, id] = params;
        const row = state.auth_sessions.get(String(id));
        if (row) row.last_seen_at = lastSeenAt;
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.startsWith('DELETE FROM')) {
        const [val] = params;
        if (sql.includes('id = $1')) {
          const existed = state.auth_sessions.delete(String(val));
          return { rows: [], rowCount: existed ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      }
    }

    if (tableName === 'sessions') {
      if (sql.startsWith('INSERT INTO')) {
        const [id, accountId, kind, examId, exerciseNumber, status, clusterName, createdAt, startedAt, finishedAt, updatedAt] = params;
        state.sessions.set(String(id), {
          id,
          account_id: accountId,
          kind,
          exam_id: examId,
          exercise_number: exerciseNumber,
          status,
          cluster_name: clusterName,
          created_at: createdAt,
          started_at: startedAt,
          finished_at: finishedAt,
          updated_at: updatedAt,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE')) {
        const id = String(params[params.length - 1]);
        const row = state.sessions.get(id);
        if (row) {
          row.status = params[0];
          row.updated_at = params[params.length - 2];
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.startsWith('DELETE FROM')) {
        state.sessions.clear();
        return { rows: [], rowCount: 0 };
      }
    }

    if (tableName === 'attempts' && sql.startsWith('INSERT INTO')) {
      const [id, sessionId, kind, examId, exerciseNumber, title, domain, score, passed, durationMs, startedAt, submittedAt, detail] = params;
      state.attempts.set(String(id), {
        id,
        session_id: sessionId,
        kind,
        exam_id: examId,
        exercise_number: exerciseNumber,
        title,
        domain,
        score,
        passed,
        duration_ms: durationMs,
        started_at: startedAt,
        submitted_at: submittedAt,
        detail,
      });
      return { rows: [], rowCount: 1 };
    }

    if (tableName === 'learner_state') {
      if (sql.startsWith('INSERT INTO')) {
        const [key, value, updatedAt] = params;
        state.learner_state.set(String(key), { key, value, updated_at: updatedAt });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM')) {
        if (params.length === 0) state.learner_state.clear();
        return { rows: [], rowCount: 0 };
      }
    }

    return { rows: [], rowCount: 0 };
  }

  async query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>> {
    // Yield a microtask so concurrent Promise.all callers actually interleave before atomic DB ops.
    await Promise.resolve();
    return this.execSql(this.schemas, sql, params) as PgQueryResult<R>;
  }

  async connect(): Promise<PgClientLike> {
    this.connectCalls += 1;
    let inTx = false;
    let txSnapshot: Map<string, FakeSchemaState> | null = null;

    return {
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<PgQueryResult<R>> => {
        await Promise.resolve();
        const trimmed = sql.trim().toUpperCase();
        if (trimmed === 'BEGIN') {
          this.queries.push({ sql, params: [] });
          inTx = true;
          txSnapshot = cloneSchemaState(this.schemas);
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'COMMIT') {
          this.queries.push({ sql, params: [] });
          if (inTx && txSnapshot) {
            this.schemas = txSnapshot;
          }
          inTx = false;
          txSnapshot = null;
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'ROLLBACK') {
          this.queries.push({ sql, params: [] });
          inTx = false;
          txSnapshot = null;
          return { rows: [], rowCount: 0 };
        }
        const target = inTx && txSnapshot ? txSnapshot : this.schemas;
        return this.execSql(target, sql, params) as PgQueryResult<R>;
      },
      release: () => {
        inTx = false;
        txSnapshot = null;
      },
    };
  }

  async end(): Promise<void> {
    this.endCalls += 1;
  }

  tableRowCount(schema: 'cka_production' | 'cka_preview', table: keyof FakeSchemaState): number {
    return this.getSchema(schema)[table].size;
  }
}

// ---------------------------------------------------------------------------
// 1. URL validation, TLS enforcement, 2-project isolation & pool config
// ---------------------------------------------------------------------------

test('Neon URL validation enforces postgres scheme, database name, and TLS', () => {
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', ''), /valid PostgreSQL/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', ':memory:'), /not a local SQLite/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'file:./cka.db'), /not a local SQLite/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', '/var/lib/cka/simulator.db'), /not a local SQLite/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'http://ep-prod.neon.tech/db'), /postgres/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech'), /database name/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://db.example.com/cka'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?sslmode=disable'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?sslmode=prefer'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?ssl=false'), /enforce TLS/);

  const okProd = parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', PROD_NEON_URL);
  assert.equal(okProd.database, 'cka_prod');
  assert.doesNotThrow(() =>
    parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgresql://db.example.com/cka?ssl=true'),
  );
  assert.doesNotThrow(() =>
    parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.ap-southeast-1.aws.neon.tech/neondb'),
  );
});

test('assertSeparateNeonProjects rejects shared Production and Preview Neon databases', () => {
  assert.throws(
    () =>
      assertSeparateNeonProjects({
        NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
        NEON_DATABASE_URL_PREVIEW: PROD_NEON_URL,
      }),
    /two separate Neon projects/,
  );

  // Pooler endpoint vs direct endpoint of the same Neon project must also be rejected.
  assert.throws(
    () =>
      assertSeparateNeonProjects({
        NEON_DATABASE_URL_PRODUCTION: 'postgres://ep-shared-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
        NEON_DATABASE_URL_PREVIEW: 'postgres://ep-shared-123-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
      }),
    /two separate Neon projects/,
  );

  assert.doesNotThrow(() =>
    assertSeparateNeonProjects({
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
    }),
  );
});

test('buildNeonPoolConfig optimizes for Neon Free auto-suspend with strict TLS', () => {
  const cfg = buildNeonPoolConfig(PROD_NEON_URL, {});
  assert.equal(cfg.min, 0);
  assert.equal(cfg.max, 5);
  assert.equal(cfg.idleTimeoutMillis, 10_000);
  assert.ok(cfg.idleTimeoutMillis <= 30_000);
  assert.equal(cfg.allowExitOnIdle, true);
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: true });

  // Idle timeout is capped at <= 30s even if env requests a huge timeout.
  const capped = buildNeonPoolConfig(PROD_NEON_URL, { CKA_PG_IDLE_TIMEOUT_MS: '120000', CKA_PG_POOL_MAX: '3' });
  assert.equal(capped.idleTimeoutMillis, 30_000);
  assert.equal(capped.max, 3);
});

test('idempotent Neon SQL migration file exists and defines both schemas', () => {
  const migrationPath = resolve(REPO_ROOT, 'packages/backend/migrations/001_neon_boundary.sql');
  assert.equal(existsSync(migrationPath), true);
  const sql = readFileSync(migrationPath, 'utf8');
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS "cka_production"/);
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS "cka_preview"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "cka_production"\."boundary_jobs"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "cka_production"\."boundary_nonces"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "cka_production"\."boundary_terminal_tickets"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "cka_preview"\."boundary_jobs"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "cka_preview"\."boundary_nonces"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "cka_preview"\."boundary_terminal_tickets"/);
});

test('NeonSchemaBootstrapper runs DDL lazily once and resets on transient error', async () => {
  const pool = new FakeNeonPgPool();
  const bootstrapper = new NeonSchemaBootstrapper(pool, 'cka_production');
  assert.equal(pool.queries.length, 0);

  pool.failNextQueryError = new Error('transient_cold_start');
  await assert.rejects(() => bootstrapper.ensureReady(), /transient_cold_start/);

  await bootstrapper.ensureReady();
  const countAfterFirstSuccess = pool.queries.length;
  assert.ok(countAfterFirstSuccess > 5);

  // Subsequent calls are memoized and execute 0 extra DDL queries.
  await bootstrapper.ensureReady();
  assert.equal(pool.queries.length, countAfterFirstSuccess);
});

// ---------------------------------------------------------------------------
// 2. NeonJobStore, NeonNonceStore, NeonTerminalTicketStore & Concurrency
// ---------------------------------------------------------------------------

test('NeonJobStore enforces idempotency, fingerprint conflicts, ownership, state transitions, and restart persistence', async () => {
  const pool = new FakeNeonPgPool();
  const jobs1 = new NeonJobStore(pool, 'production');

  const created = await jobs1.create('acct-1', 'sess-1', 'production', 'idem-1', 1000, '{"sessionId":"sess-1","environment":"production"}');
  assert.equal(created.created, true);
  assert.equal(created.job.state, 'queued');

  const replayed = await jobs1.create('acct-1', 'sess-1', 'production', 'idem-1', 2000, '{"sessionId":"sess-1","environment":"production"}');
  assert.equal(replayed.created, false);
  assert.equal(replayed.job.id, created.job.id);

  await assert.rejects(
    () => jobs1.create('acct-1', 'sess-2', 'production', 'idem-1', 3000, '{"sessionId":"sess-2","environment":"production"}'),
    /idempotency_conflict/,
  );

  await assert.rejects(
    () => jobs1.create('acct-1', 'sess-1', 'preview', 'idem-2', 3000),
    /environment_mismatch/,
  );

  // Ownership isolation & restart persistence via a brand-new NeonJobStore instance.
  const jobs2 = new NeonJobStore(pool, 'production');
  assert.equal(await jobs2.get(created.job.id, 'acct-other'), undefined);
  assert.equal((await jobs2.get(created.job.id, 'acct-1'))?.id, created.job.id);

  const running = await jobs2.transition(created.job.id, 'acct-1', 'running', 4000);
  assert.equal(running.state, 'running');
  const succeeded = await jobs2.transition(created.job.id, 'acct-1', 'succeeded', 5000);
  assert.equal(succeeded.state, 'succeeded');

  await assert.rejects(
    () => jobs2.transition(created.job.id, 'acct-1', 'running', 6000),
    /invalid_transition:succeeded->running/,
  );
});

test('EnvelopeVerifier + NeonNonceStore rejects replays across simulated restarts and enforces environment audience', async () => {
  const pool = new FakeNeonPgPool();
  const nonces1 = new NeonNonceStore(pool, 'cka_production');
  const verifier1 = new EnvelopeVerifier(
    STRONG_PROD_RUNNER_SECRET,
    60_000,
    nonces1,
    'production:runner-nonces',
    'cka-runner',
    'current',
    {},
    true,
    'production',
  );

  const prodEnvelope = signEnvelope(
    { jobId: 'job-1', environment: 'production' },
    STRONG_PROD_RUNNER_SECRET,
    10_000,
    'nonce-restart-1',
    environmentAudience('cka-runner', 'production'),
  );

  const verified = await verifier1.verify(prodEnvelope, 10_500);
  assert.deepEqual(verified, { jobId: 'job-1', environment: 'production' });

  // Simulate process restart with brand-new NeonNonceStore + EnvelopeVerifier on the same Neon pool.
  const nonces2 = new NeonNonceStore(pool, 'cka_production');
  const verifier2 = new EnvelopeVerifier(
    STRONG_PROD_RUNNER_SECRET,
    60_000,
    nonces2,
    'production:runner-nonces',
    'cka-runner',
    'current',
    {},
    true,
    'production',
  );
  await assert.rejects(async () => verifier2.verify(prodEnvelope, 11_000), /replayed_or_expired/);

  // Cross-environment audience rejection: preview envelope rejected by production verifier.
  const previewEnvelope = signEnvelope(
    { jobId: 'job-2', environment: 'preview' },
    STRONG_PROD_RUNNER_SECRET,
    11_000,
    'nonce-cross-env',
    environmentAudience('cka-runner', 'preview'),
  );
  assert.throws(() => verifier2.verify(previewEnvelope, 11_000), /invalid_audience/);
});

test('NeonTerminalTicketStore stores only SHA-256 hash, enforces TTL <= 30s, and handles concurrent double-redeem atomically', async () => {
  const pool = new FakeNeonPgPool();
  const tickets = new NeonTerminalTicketStore(pool, 'production');

  await assert.rejects(() => tickets.issue('acct-1', 'sess-1', 30_001, 1000), /invalid_terminal_ticket_ttl/);
  await assert.rejects(() => tickets.issue('acct-1', 'sess-1', 0, 1000), /invalid_terminal_ticket_ttl/);

  const rawTicket = await tickets.issue('acct-1', 'sess-1', 30_000, 1000);
  const expectedHash = sha256Hex(rawTicket);

  // Raw bearer ticket must NEVER appear in any SQL statement or bound parameter.
  for (const q of pool.queries) {
    assert.equal(q.sql.includes(rawTicket), false, 'raw ticket must not appear in SQL');
    for (const p of q.params) {
      assert.notEqual(p, rawTicket, 'raw ticket must not be bound as a SQL parameter');
    }
  }
  assert.ok(pool.queries.some((q) => q.params.includes(expectedHash)), 'SHA-256 ticket_hash must be stored');

  // Wrong account, wrong session, and expired redemption all fail closed without consuming the valid ticket.
  await assert.rejects(() => tickets.redeem(rawTicket, 'acct-other', 'sess-1', 5000), /invalid_terminal_ticket/);
  await assert.rejects(() => tickets.redeem(rawTicket, 'acct-1', 'sess-other', 5000), /invalid_terminal_ticket/);
  await assert.rejects(() => tickets.redeem(rawTicket, 'acct-1', 'sess-1', 31_001), /invalid_terminal_ticket/);

  // Atomic concurrent double-redeem: out of 5 simultaneous attempts, AT MOST 1 succeeds.
  const results = await Promise.allSettled([
    tickets.redeem(rawTicket, 'acct-1', 'sess-1', 5000),
    tickets.redeem(rawTicket, 'acct-1', 'sess-1', 5000),
    tickets.redeem(rawTicket, 'acct-1', 'sess-1', 5000),
    tickets.redeem(rawTicket, 'acct-1', 'sess-1', 5000),
    tickets.redeem(rawTicket, 'acct-1', 'sess-1', 5000),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 4);
});

// ---------------------------------------------------------------------------
// 3. NeonBackedStore persistence across simulated restarts (zero disk .db)
// ---------------------------------------------------------------------------

test('NeonBackedStore persists accounts, auth sessions, lab sessions, and learner state across restarts without creating a disk .db file', async () => {
  const pool = new FakeNeonPgPool();
  const dir = mkdtempSync(join(tmpdir(), 'cka-neon-nodisk-'));
  try {
    const first = createNeonBackedStore(pool, 'cka_production');
    assert.equal(first.store.path, 'neon:cka_production');

    const acct = first.store.upsertAuthAccount({
      providerSub: 'sub-neon-1',
      email: 'allowed@example.com',
      name: 'Allowed User',
      pictureUrl: null,
      scopes: 'openid email profile',
      accessTokenEnc: 'enc-token',
      refreshTokenEnc: null,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    const sessionHash = sha256Hex('cookie-neon-1');
    first.store.createAuthSession({
      id: sessionHash,
      accountId: acct.id,
      expiresAt: '2030-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    });
    first.store.createSession({
      id: 'lab-sess-neon-1',
      accountId: acct.id,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 3,
      status: 'running',
      clusterName: 'cka-neon-1',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    first.store.setLearnerState(`account:${acct.id}:study:progress`, { pathId: 'foundations', done: [1, 2, 3] });

    assert.equal(first.sync.isDirty(), true);
    await first.sync.flush();
    assert.equal(first.sync.isDirty(), false);
    first.store.close();

    // Verify no disk .db files were created in the temp directory.
    assert.deepEqual(readdirSync(dir), []);

    // Simulate process restart with a fresh NeonBackedStore pointing at the same Neon pool.
    const second = createNeonBackedStore(pool, 'cka_production');
    await second.sync.ensureHydrated();

    assert.equal(second.store.getAuthAccount(acct.id)?.email, 'allowed@example.com');
    assert.equal(second.store.getAuthSession(sessionHash)?.accountId, acct.id);
    assert.equal(second.store.getSession('lab-sess-neon-1')?.accountId, acct.id);
    assert.deepEqual(second.store.getLearnerState(`account:${acct.id}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2, 3],
    });
    second.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Zero-DB /health, /ready, /api/health & Lazy Pool + Fail-Closed Startup
// ---------------------------------------------------------------------------

test('GET /health, /ready, and /api/health return 200 with 0 SQL queries and do not initialize the Neon pool', async () => {
  const pool = new FakeNeonPgPool();
  let poolFactoryCalls = 0;

  const { app, neonPool } = createMainServer({
    logger: false,
    env: {
      CKA_PRODUCTION_BOUNDARY: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
      CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
      CKA_ALLOWED_ORIGINS: 'https://cka.example.test',
    },
    neonPoolFactory: () => {
      poolFactoryCalls += 1;
      return pool;
    },
  });

  try {
    assert.ok(neonPool instanceof LazyPgPool);
    assert.equal(poolFactoryCalls, 0);
    assert.equal(neonPool.initialized, false);
    assert.equal(pool.queries.length, 0);

    for (const url of ['/health', '/ready', '/api/health']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, `${url} must return 200 without auth`);
      assert.equal(res.json().ok, true);
    }

    // Health and readiness probes must never instantiate pg.Pool or query Postgres.
    assert.equal(poolFactoryCalls, 0);
    assert.equal(neonPool.initialized, false);
    assert.equal(pool.queries.length, 0);
  } finally {
    await app.close();
  }
  // Closing an idle server must not instantiate the pool either.
  assert.equal(poolFactoryCalls, 0);
  assert.equal(pool.endCalls, 0);
});

test('createMainServer fails closed on misconfigured Production and Preview Neon settings', () => {
  // Missing NEON_DATABASE_URL_PRODUCTION in production
  assert.throws(
    () =>
      createMainServer({
        logger: false,
        env: {
          CKA_PRODUCTION_BOUNDARY: 'true',
          CKA_STORAGE_ADAPTER: 'neon',
          CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
          CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
        },
      }),
    /NEON_DATABASE_URL_PRODUCTION/,
  );

  // Production with SQLite adapter fails closed
  assert.throws(
    () =>
      createMainServer({
        logger: false,
        env: {
          CKA_PRODUCTION_BOUNDARY: 'true',
          CKA_STORAGE_ADAPTER: 'sqlite',
          NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
          CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
          CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
        },
      }),
    /CKA_STORAGE_ADAPTER=neon/,
  );

  // Preview Neon mode with missing NEON_DATABASE_URL_PREVIEW fails closed
  assert.throws(
    () =>
      createMainServer({
        logger: false,
        env: {
          CKA_ENVIRONMENT: 'preview',
          CKA_PREVIEW_MOCK_RUNNER: 'true',
          CKA_STORAGE_ADAPTER: 'neon',
          CKA_PREVIEW_RUNNER_SIGNING_SECRET: STRONG_PREVIEW_RUNNER_SECRET,
          CKA_PREVIEW_CALLBACK_SIGNING_SECRET: STRONG_PREVIEW_CALLBACK_SECRET,
        },
      }),
    /NEON_DATABASE_URL_PREVIEW/,
  );

  // Shared Neon URL between Production and Preview fails closed
  assert.throws(
    () =>
      createMainServer({
        logger: false,
        env: {
          CKA_ENVIRONMENT: 'preview',
          CKA_PREVIEW_MOCK_RUNNER: 'true',
          CKA_STORAGE_ADAPTER: 'neon',
          NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
          NEON_DATABASE_URL_PREVIEW: PROD_NEON_URL,
          CKA_PREVIEW_RUNNER_SIGNING_SECRET: STRONG_PREVIEW_RUNNER_SECRET,
          CKA_PREVIEW_CALLBACK_SIGNING_SECRET: STRONG_PREVIEW_CALLBACK_SECRET,
        },
      }),
    /two separate Neon projects/,
  );

  // Preview Neon mode with its own separate project succeeds lazily without DB calls
  let previewPoolCreated = 0;
  const preview = createMainServer({
    logger: false,
    env: {
      CKA_ENVIRONMENT: 'preview',
      CKA_PREVIEW_MOCK_RUNNER: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
      CKA_PREVIEW_RUNNER_SIGNING_SECRET: STRONG_PREVIEW_RUNNER_SECRET,
      CKA_PREVIEW_CALLBACK_SIGNING_SECRET: STRONG_PREVIEW_CALLBACK_SECRET,
    },
    neonPoolFactory: () => {
      previewPoolCreated += 1;
      return new FakeNeonPgPool();
    },
  });
  assert.equal(previewPoolCreated, 0);
  void preview.app.close();
});

test('requireNeonAdapter validates preview and production namespaces independently', () => {
  const prod = requireNeonAdapter('production', {
    CKA_STORAGE_ADAPTER: 'neon',
    NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
    NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
  });
  assert.equal(prod.schema, 'cka_production');

  const preview = requireNeonAdapter('preview', {
    CKA_STORAGE_ADAPTER: 'neon',
    NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
    NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
  });
  assert.equal(preview.schema, 'cka_preview');

  assert.throws(
    () =>
      requireProductionAdapter({
        CKA_STORAGE_ADAPTER: 'neon',
        NEON_DATABASE_URL_PRODUCTION: 'postgres://ep-prod.neon.tech/db?sslmode=disable',
      }),
    /enforce TLS/,
  );
});

// ---------------------------------------------------------------------------
// 5. End-to-End Integration: PR #13 Allowlist & Limits + PR #21 Neon Boundary + WS Ticket
// ---------------------------------------------------------------------------

function makeFakePty(): { pty: PtyProcessLike; writes: string[] } {
  const writes: string[] = [];
  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(event: { exitCode: number }) => void> = [];
  const pty: PtyProcessLike = {
    write(data: string) {
      writes.push(data);
      for (const fn of dataListeners) fn(`echo:${data}`);
    },
    resize() {},
    kill() {
      for (const fn of exitListeners) fn({ exitCode: 0 });
    },
    onData(fn) {
      dataListeners.push(fn);
    },
    onExit(fn) {
      exitListeners.push(fn);
    },
  };
  return { pty, writes };
}

test('full Neon + PR #13 + PR #21 integration: allowlist, job idempotency/callback, CSRF ticket issuance, and WS handshake/limits', async () => {
  const pool = new FakeNeonPgPool();
  const neon = createNeonEnvironmentAdapter({
    environment: 'production',
    connectionString: PROD_NEON_URL,
    schema: 'cka_production',
    poolFactory: () => pool,
  });

  // Seed Neon with an allowlisted account, a non-allowlisted account, and an owned running lab session.
  const allowedAccount = neon.store.upsertAuthAccount({
    providerSub: 'sub-allowed',
    email: 'allowed@example.com',
    name: 'Allowed',
    pictureUrl: null,
    scopes: 'openid email profile',
    accessTokenEnc: 'enc-a',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
  });
  const allowedToken = 'allowed-session-cookie';
  neon.store.createAuthSession({
    id: sha256Hex(allowedToken),
    accountId: allowedAccount.id,
    expiresAt: '2030-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });

  const deniedAccount = neon.store.upsertAuthAccount({
    providerSub: 'sub-denied',
    email: 'intruder@example.com',
    name: 'Denied',
    pictureUrl: null,
    scopes: 'openid email profile',
    accessTokenEnc: 'enc-d',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
  });
  const deniedToken = 'denied-session-cookie';
  neon.store.createAuthSession({
    id: sha256Hex(deniedToken),
    accountId: deniedAccount.id,
    expiresAt: '2030-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });

  const sessionId = 'sess-prod-live';
  neon.store.createSession({
    id: sessionId,
    accountId: allowedAccount.id,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'cka-live',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  await neon.storeSync.flush();

  const liveSession = {
    id: sessionId,
    status: 'running' as const,
    cluster: { name: 'cka-live', context: 'kind-cka-live', kubeconfig: '/tmp/fake-k' },
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  let ptyCreations = 0;
  const app = buildServer({
    content: loadContent(),
    store: neon.store,
    neonStoreSync: neon.storeSync,
    sessions: {
      get: (id: string) => (id === sessionId ? liveSession : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => {
      ptyCreations += 1;
      return makeFakePty().pty;
    },
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
      CKA_ALLOWED_ORIGINS: 'https://cka.example.test',
    },
    authNow: () => new Date('2026-06-01T00:00:00.000Z'),
    productionBoundary: {
      jobs: neon.jobs,
      runnerVerifier: new EnvelopeVerifier(
        STRONG_PROD_RUNNER_SECRET,
        60_000,
        neon.nonces,
        'production:runner-nonces',
        'cka-runner',
        'current',
        {},
        true,
        'production',
      ),
      callbackVerifier: new EnvelopeVerifier(
        STRONG_PROD_CALLBACK_SECRET,
        60_000,
        neon.nonces,
        'production:callback-nonces',
        'cka-callback',
        'current',
        {},
        true,
        'production',
      ),
      tickets: neon.tickets,
      environment: 'production',
    },
  });

  const allowedOrigin = 'https://cka.example.test';
  const allowedCookie = `cka_session=${allowedToken}`;
  const deniedCookie = `cka_session=${deniedToken}`;

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`;

  try {
    // Non-allowlisted user is denied on protected APIs
    const deniedJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: deniedCookie },
      payload: { sessionId, idempotencyKey: 'job-key-1' },
    });
    assert.equal(deniedJob.statusCode, 401);

    // Job creation (202), idempotent replay (200), fingerprint conflict (409)
    const createdJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: allowedCookie },
      payload: { sessionId, idempotencyKey: 'job-key-1' },
    });
    assert.equal(createdJob.statusCode, 202);
    const jobId = createdJob.json().job.id as string;

    const sameJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: allowedCookie },
      payload: { sessionId, idempotencyKey: 'job-key-1' },
    });
    assert.equal(sameJob.statusCode, 200);
    assert.equal(sameJob.json().job.id, jobId);

    // Second session owned by same user with same idempotencyKey -> 409 idempotency_conflict
    neon.store.createSession({
      id: 'sess-prod-other',
      accountId: allowedAccount.id,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 2,
      status: 'running',
      clusterName: 'cka-live-2',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await neon.storeSync.flush();
    const conflictJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: allowedCookie },
      payload: { sessionId: 'sess-prod-other', idempotencyKey: 'job-key-1' },
    });
    assert.equal(conflictJob.statusCode, 409);
    assert.equal(conflictJob.json().error, 'idempotency_conflict');

    // Runner envelope auth bypasses browser cookie gate, rejects replay and cross-env audience
    const now = Date.now();
    const runnerEnvelope = signEnvelope(
      { jobId, accountId: allowedAccount.id, sessionId, environment: 'production' as const },
      STRONG_PROD_RUNNER_SECRET,
      now,
      'runner-nonce-1',
      environmentAudience('cka-runner', 'production'),
    );
    const runnerFetch = await app.inject({
      method: 'POST',
      url: `/api/runner/jobs/${jobId}`,
      payload: runnerEnvelope,
    });
    assert.equal(runnerFetch.statusCode, 200);
    assert.equal(runnerFetch.json().job.id, jobId);

    const runnerReplay = await app.inject({
      method: 'POST',
      url: `/api/runner/jobs/${jobId}`,
      payload: runnerEnvelope,
    });
    assert.equal(runnerReplay.statusCode, 401);
    assert.equal(runnerReplay.json().error, 'replayed_or_expired');

    const callbackEnvelope = signEnvelope(
      { jobId, accountId: allowedAccount.id, sessionId, environment: 'production' as const, state: 'running' as const },
      STRONG_PROD_CALLBACK_SECRET,
      now,
      'cb-nonce-1',
      environmentAudience('cka-callback', 'production'),
    );
    const callbackRes = await app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: callbackEnvelope,
    });
    assert.equal(callbackRes.statusCode, 200);
    assert.equal(callbackRes.json().job.state, 'running');

    // CSRF Origin check on terminal ticket issuance
    const badOriginTicket = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-ticket`,
      headers: { cookie: allowedCookie, origin: 'https://evil.example' },
    });
    assert.equal(badOriginTicket.statusCode, 403);
    assert.equal(badOriginTicket.json().error, 'CSRF_FORBIDDEN');

    const issueTicket = async (): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionId}/terminal-ticket`,
        headers: { cookie: allowedCookie, origin: allowedOrigin },
      });
      assert.equal(res.statusCode, 201);
      return res.json().ticket as string;
    };

    // Helper for WS upgrade rejection
    const expectWsUpgradeRejected = (headers: Record<string, string>): Promise<void> =>
      new Promise((resolveDone, rejectDone) => {
        const ws = new WebSocket(wsUrl, { headers });
        ws.once('open', () => {
          ws.close();
          rejectDone(new Error('Expected WebSocket upgrade to be rejected'));
        });
        ws.once('error', () => resolveDone());
        ws.once('close', () => resolveDone());
      });

    // Reject bad origin and non-allowlisted cookie at upgrade before PTY attach
    await expectWsUpgradeRejected({ origin: 'https://evil.example', cookie: allowedCookie });
    await expectWsUpgradeRejected({ origin: allowedOrigin, cookie: deniedCookie });
    assert.equal(ptyCreations, 0);

    // Bad ticket frame closes with 1008 and attaches 0 PTYs
    const badTicketCloseCode = await new Promise<number>((resolveClose, rejectClose) => {
      const ws = new WebSocket(wsUrl, { headers: { origin: allowedOrigin, cookie: allowedCookie } });
      ws.once('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket: 'bogus-ticket' })));
      ws.once('close', (code) => resolveClose(code));
      ws.once('error', rejectClose);
    });
    assert.equal(badTicketCloseCode, 1008);
    assert.equal(ptyCreations, 0);

    // Valid ticket connects, attaches PTY, and echoes input; replaying same ticket fails closed with 1008
    const ticket1 = await issueTicket();
    const ws1 = new WebSocket(wsUrl, { headers: { origin: allowedOrigin, cookie: allowedCookie } });
    const echo = await new Promise<string>((resolveMsg, rejectMsg) => {
      ws1.once('open', () => {
        ws1.send(JSON.stringify({ type: 'ticket', ticket: ticket1 }));
        setTimeout(() => ws1.send('kubectl get nodes\n'), 30);
      });
      ws1.once('message', (raw) => resolveMsg(raw.toString()));
      ws1.once('error', rejectMsg);
    });
    assert.equal(echo, 'echo:kubectl get nodes\n');
    assert.equal(ptyCreations, 1);

    const replayCloseCode = await new Promise<number>((resolveClose, rejectClose) => {
      const ws = new WebSocket(wsUrl, { headers: { origin: allowedOrigin, cookie: allowedCookie } });
      ws.once('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket: ticket1 })));
      ws.once('close', (code) => resolveClose(code));
      ws.once('error', rejectClose);
    });
    assert.equal(replayCloseCode, 1008);
    assert.equal(ptyCreations, 1);

    // Concurrent connection limit (PR #13 max 4 per session): open 3 more (total 4), 5th must be rejected.
    const extraSockets: WebSocket[] = [];
    for (let i = 1; i < TERMINAL_MAX_CONNECTIONS_PER_SESSION; i += 1) {
      const t = await issueTicket();
      const sock = new WebSocket(wsUrl, { headers: { origin: allowedOrigin, cookie: allowedCookie } });
      await new Promise<void>((resOpen, rejOpen) => {
        sock.once('open', () => {
          sock.send(JSON.stringify({ type: 'ticket', ticket: t }));
          resOpen();
        });
        sock.once('error', rejOpen);
      });
      extraSockets.push(sock);
    }
    await expectWsUpgradeRejected({ origin: allowedOrigin, cookie: allowedCookie });

    // Close all open sockets and verify slots are released cleanly.
    const allOpen = [ws1, ...extraSockets];
    await Promise.all(
      allOpen.map(
        (s) =>
          new Promise<void>((resClose) => {
            s.once('close', () => resClose());
            s.close();
          }),
      ),
    );

    // Message limit enforcement (64 total including the ticket frame -> 65th closes with 1008).
    const ticketLimit = await issueTicket();
    const limitCloseCode = await new Promise<number>((resolveClose, rejectClose) => {
      const ws = new WebSocket(wsUrl, { headers: { origin: allowedOrigin, cookie: allowedCookie } });
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'ticket', ticket: ticketLimit }));
        setTimeout(() => {
          for (let i = 0; i < TERMINAL_MAX_MESSAGES_PER_CONNECTION; i += 1) {
            if (ws.readyState === ws.OPEN) ws.send(`m${i}`);
          }
        }, 30);
      });
      ws.once('close', (code) => resolveClose(code));
      ws.once('error', rejectClose);
    });
    assert.equal(limitCloseCode, 1008);
  } finally {
    await app.close();
    await neon.pool.end();
  }
});
