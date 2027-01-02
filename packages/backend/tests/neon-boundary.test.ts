import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import WebSocket from 'ws';

import { createCliServer } from '../src/cli.ts';
import { sha256Hex } from '../src/crypto.ts';
import { loadContent, REPO_ROOT } from '../src/content.ts';
import { createMainServer } from '../src/main.ts';
import { SessionManager } from '../src/sessions.ts';
import { getSharedTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';
import {
  LazyPgPool,
  NeonJobStore,
  NeonNonceStore,
  NeonSchemaBootstrapper,
  NeonTerminalTicketStore,
  buildNeonPoolConfig,
  createNeonBackedStore,
  createNeonEnvironmentAdapter,
  createNeonAuthUserRoleUpdater,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/neonBoundary.ts';
import {
  EnvelopeVerifier,
  assertDistinctSigningSecrets,
  assertSeparateNeonProjects,
  environmentAudience,
  isOwnedSession,
  parseNeonDatabaseUrl,
  requireNeonAdapter,
  requireProductionAdapter,
  signEnvelope,
} from '../src/productionBoundary.ts';
import { MetricsRegistry } from '../src/observability.ts';
import {
  TERMINAL_MAX_CONNECTIONS_PER_SESSION,
  TERMINAL_WS_MESSAGE_BURST,
  buildServer,
} from '../src/server.ts';
import type { PtyProcessLike } from '../src/terminal.ts';

const PROD_NEON_URL = 'postgres://ep-prod-alpha.ap-southeast-1.aws.neon.tech/cka_prod?sslmode=verify-full';
const PREVIEW_NEON_URL = 'postgres://ep-preview-beta.ap-southeast-1.aws.neon.tech/cka_preview?sslmode=verify-full';
const STRONG_PROD_RUNNER_SECRET = 'r'.repeat(32);
const STRONG_PROD_CALLBACK_SECRET = 'c'.repeat(32);
const STRONG_PREVIEW_RUNNER_SECRET = 'p'.repeat(32);
const STRONG_PREVIEW_CALLBACK_SECRET = 'v'.repeat(32);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  labs: Map<string, Record<string, unknown>>;
  admin_audit_log: Map<string, Record<string, unknown>>;
  admin_labs: Map<string, Record<string, unknown>>;
  admin_override_requests: Map<string, Record<string, unknown>>;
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
    labs: new Map(),
    admin_audit_log: new Map(),
    admin_labs: new Map(),
    admin_override_requests: new Map(),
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

    if (tableName === 'admin_audit_log' && sql.startsWith('INSERT INTO')) {
      const [id, actor, action, targetType, targetId, metadata, createdAt] = params;
      state.admin_audit_log.set(String(id), { id, actor_account_id: actor, action, target_type: targetType, target_id: targetId, metadata_json: metadata, created_at: createdAt });
      return { rows: [], rowCount: 1 };
    }
    if (tableName === 'admin_labs' && sql.startsWith('INSERT INTO')) {
      const [id, title, description, domain, metadata, published] = params;
      const isLegacyInsert = params.length === 8;
      const archived = isLegacyInsert ? false : params[6];
      const sourceLabId = isLegacyInsert ? null : params[7];
      const createdAt = isLegacyInsert ? params[6] : params[8];
      const updatedAt = isLegacyInsert ? params[7] : params[9];
      state.admin_labs.set(String(id), { id, title, description, domain, metadata_json: metadata, published, archived: archived ?? false, source_lab_id: sourceLabId ?? null, created_at: createdAt, updated_at: updatedAt });
      return { rows: [], rowCount: 1 };
    }
    if (tableName === 'admin_override_requests' && sql.startsWith('INSERT INTO')) {
      const [id, actor, environment, labId, sessionId, commandHash, blockReason, adminReason, status, expiresAt, tokenHash, confirmedAt, createdAt] = params;
      state.admin_override_requests.set(String(id), { id, actor_account_id: actor, environment, lab_id: labId, session_id: sessionId, command_hash: commandHash, block_reason: blockReason, admin_reason: adminReason, status, expires_at: expiresAt, token_hash: tokenHash, confirmed_at: confirmedAt, created_at: createdAt });
      return { rows: [], rowCount: 1 };
    }
    if (tableName === 'admin_override_requests' && sql.startsWith('UPDATE')) {
      if (sql.includes("SET status='confirmed'")) {
        const [tokenHash, confirmedAt, id] = params; const row = state.admin_override_requests.get(String(id));
        if (!row || row.status !== 'pending' || String(row.expires_at) <= String(confirmedAt)) return { rows: [], rowCount: 0 };
        row.status = 'confirmed'; row.token_hash = tokenHash; row.confirmed_at = confirmedAt; return { rows: [], rowCount: 1 };
      }
      const [id, actor, environment, labId, sessionId, commandHash, expiresAt, tokenHash] = params; const row = state.admin_override_requests.get(String(id));
      if (!row || row.status !== 'confirmed' || String(row.expires_at) <= String(expiresAt) || row.actor_account_id !== actor || row.environment !== environment || row.lab_id !== labId || row.session_id !== sessionId || row.command_hash !== commandHash || row.token_hash !== tokenHash) return { rows: [], rowCount: 0 };
      row.status = 'consumed'; row.token_hash = null; return { rows: [], rowCount: 1 };
    }

    // ---- Core Store tables ------------------------------------------------
    if (sql.startsWith('SELECT * FROM')) {
      return { rows: Array.from(state[tableName].values()).map((r) => ({ ...r })), rowCount: state[tableName].size };
    }

    if (tableName === 'auth_accounts' && sql.startsWith('INSERT INTO')) {
      const [id, provider, providerSub, email, name, pictureUrl, scopes, accessEnc, refreshEnc, tokenExp, createdAt, updatedAt, role, banned] = params;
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
          role: sql.includes('role = COALESCE(EXCLUDED.role') ? (role ?? prev.role ?? null) : role,
          banned: sql.includes('banned = "cka_') ? prev.banned : banned,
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
          role: role ?? null,
          banned: banned ?? false,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (tableName === 'auth_accounts' && sql.startsWith('UPDATE')) {
      const [role, banned, updatedAt, id] = params;
      const row = state.auth_accounts.get(String(id));
      if (!row) return { rows: [], rowCount: 0 };
      row.role = role; row.banned = banned; row.updated_at = updatedAt;
      return { rows: [], rowCount: 1 };
    }

    if (tableName === 'auth_accounts' && sql.startsWith('UPDATE')) {
      const [role, banned, updatedAt, id] = params;
      const row = state.auth_accounts.get(String(id));
      if (row) {
        row.role = role;
        row.banned = banned;
        row.updated_at = updatedAt;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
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
        if (sql.includes('expires_at <= $1')) {
          let removed = 0;
          for (const [k, row] of state.auth_sessions.entries()) {
            if (String(row.expires_at) <= String(val)) {
              state.auth_sessions.delete(k);
              removed += 1;
            }
          }
          return { rows: [], rowCount: removed };
        }
        return { rows: [], rowCount: 0 };
      }
    }

    if (tableName === 'oauth_states') {
      if (sql.startsWith('INSERT INTO')) {
        const [st, codeVerifier, nonce, requestedScope, returnTo, expiresAt] = params;
        state.oauth_states.set(String(st), {
          state: st,
          code_verifier: codeVerifier,
          nonce,
          requested_scope: requestedScope,
          return_to: returnTo,
          expires_at: expiresAt,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM') && sql.includes('state = $1 AND expires_at > $2 RETURNING')) {
        const [st, nowIso] = params;
        const row = state.oauth_states.get(String(st));
        if (!row || String(row.expires_at) <= String(nowIso)) {
          return { rows: [], rowCount: 0 };
        }
        state.oauth_states.delete(String(st));
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM') && sql.includes('expires_at <= $1')) {
        const [nowIso] = params;
        let removed = 0;
        for (const [k, row] of state.oauth_states.entries()) {
          if (String(row.expires_at) <= String(nowIso)) {
            state.oauth_states.delete(k);
            removed += 1;
          }
        }
        return { rows: [], rowCount: removed };
      }
    }

    if (tableName === 'sync_state' && sql.startsWith('INSERT INTO')) {
      if (sql.includes('DO NOTHING')) {
        const [accountId, updatedAt] = params;
        if (!state.sync_state.has(String(accountId))) {
          state.sync_state.set(String(accountId), {
            account_id: accountId,
            drive_enabled: 0,
            auto_sync: 1,
            drive_file_id: null,
            last_synced_at: null,
            last_snapshot_sha256: null,
            last_status: 'idle',
            last_error: null,
            updated_at: updatedAt,
          });
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      const [accountId, driveEnabled, autoSync, driveFileId, lastSyncedAt, lastSnapshotSha, lastStatus, lastError, updatedAt] = params;
      state.sync_state.set(String(accountId), {
        account_id: accountId,
        drive_enabled: driveEnabled,
        auto_sync: autoSync,
        drive_file_id: driveFileId,
        last_synced_at: lastSyncedAt,
        last_snapshot_sha256: lastSnapshotSha,
        last_status: lastStatus,
        last_error: lastError,
        updated_at: updatedAt,
      });
      return { rows: [], rowCount: 1 };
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
        if (sql.includes('WHERE account_id = $1')) {
          const [accountId] = params;
          let removed = 0;
          for (const [k, row] of state.sessions.entries()) {
            if (row.account_id === accountId) {
              state.sessions.delete(k);
              removed += 1;
            }
          }
          return { rows: [], rowCount: removed };
        }
        const removed = state.sessions.size;
        state.sessions.clear();
        return { rows: [], rowCount: removed };
      }
    }

    if (tableName === 'attempts') {
      if (sql.startsWith('INSERT INTO')) {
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
      if (sql.startsWith('DELETE FROM')) {
        if (sql.includes("(detail::jsonb ->> 'accountId') = $1")) {
          const [accountId] = params;
          let removed = 0;
          for (const [k, row] of state.attempts.entries()) {
            const parsed = JSON.parse(String(row.detail)) as { accountId?: unknown };
            if (parsed.accountId === accountId) {
              state.attempts.delete(k);
              removed += 1;
            }
          }
          return { rows: [], rowCount: removed };
        }
        const removed = state.attempts.size;
        state.attempts.clear();
        return { rows: [], rowCount: removed };
      }
    }

    if (tableName === 'question_results') {
      if (sql.startsWith('INSERT INTO')) {
        const [attemptId, questionNumber, awarded, points, score, passed, report, suggestion] = params;
        state.question_results.set(`${attemptId}\0${questionNumber}`, {
          attempt_id: attemptId,
          question_number: questionNumber,
          awarded,
          points,
          score,
          passed,
          report,
          suggestion,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM')) {
        if (sql.includes("(detail::jsonb ->> 'accountId') = $1")) {
          const [accountId] = params;
          const matchingAttemptIds = new Set<string>();
          for (const row of state.attempts.values()) {
            const parsed = JSON.parse(String(row.detail)) as { accountId?: unknown };
            if (parsed.accountId === accountId) {
              matchingAttemptIds.add(String(row.id));
            }
          }
          let removed = 0;
          for (const [k, row] of state.question_results.entries()) {
            if (matchingAttemptIds.has(String(row.attempt_id))) {
              state.question_results.delete(k);
              removed += 1;
            }
          }
          return { rows: [], rowCount: removed };
        }
        const removed = state.question_results.size;
        state.question_results.clear();
        return { rows: [], rowCount: removed };
      }
    }

    if (tableName === 'learner_state') {
      if (sql.startsWith('INSERT INTO')) {
        const [key, value, updatedAt] = params;
        state.learner_state.set(String(key), { key, value, updated_at: updatedAt });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM')) {
        if (sql.includes('key LIKE $1')) {
          const pattern = String(params[0] ?? '');
          const prefix = pattern.endsWith('%') ? pattern.slice(0, -1) : pattern;
          let removed = 0;
          for (const k of Array.from(state.learner_state.keys())) {
            if (k.startsWith(prefix)) {
              state.learner_state.delete(k);
              removed += 1;
            }
          }
          return { rows: [], rowCount: removed };
        }
        if (params.length === 0) {
          if (sql.includes("key LIKE 'study:%'")) {
            let removed = 0;
            for (const k of Array.from(state.learner_state.keys())) {
              if (k.startsWith('study:') || k.startsWith('lab:') || k.startsWith('session:title:')) {
                state.learner_state.delete(k);
                removed += 1;
              }
            }
            return { rows: [], rowCount: removed };
          }
          state.learner_state.clear();
        }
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

test('FakeNeonPgPool enforces admin override expiry predicates for confirm and consume', async () => {
  const pool = new FakeNeonPgPool();
  const insert = `INSERT INTO "cka_production"."admin_override_requests" (id,actor_account_id,environment,lab_id,session_id,command_hash,block_reason,admin_reason,status,expires_at,token_hash,confirmed_at,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`;
  const expiredAt = '2020-01-01T00:00:00.000Z';
  const now = '2026-12-26T00:00:00.000Z';
  await pool.query(insert, ['expired-confirm', 'admin', 'production', 'exercise:3', 's3', 'h'.repeat(64), 'blocked', 'review', 'pending', expiredAt, null, null, now]);
  const confirm = await pool.query(
    `UPDATE "cka_production"."admin_override_requests" SET status='confirmed', token_hash=$1, confirmed_at=$2 WHERE id=$3 AND status='pending' AND expires_at>$2`,
    ['t'.repeat(64), now, 'expired-confirm'],
  );
  assert.equal(confirm.rowCount, 0);

  await pool.query(insert, ['expired-consume', 'admin', 'production', 'exercise:3', 's3', 'h'.repeat(64), 'blocked', 'review', 'confirmed', expiredAt, 't'.repeat(64), now, now]);
  const consume = await pool.query(
    `UPDATE "cka_production"."admin_override_requests" SET status='consumed', token_hash=NULL WHERE id=$1 AND actor_account_id=$2 AND environment=$3 AND lab_id=$4 AND session_id=$5 AND command_hash=$6 AND status='confirmed' AND expires_at>$7 AND token_hash=$8`,
    ['expired-consume', 'admin', 'production', 'exercise:3', 's3', 'h'.repeat(64), now, 't'.repeat(64)],
  );
  assert.equal(consume.rowCount, 0);
});

test('Neon URL validation enforces postgres scheme, database name, and strict TLS (rejecting no-verify and uselibpqcompat downgrade)', () => {
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', ''), /valid PostgreSQL/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', ':memory:'), /not a local SQLite/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'file:./cka.db'), /not a local SQLite/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', '/var/lib/cka/simulator.db'), /not a local SQLite/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'http://ep-prod.neon.tech/db'), /postgres/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech'), /database name/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://db.example.com/cka'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?sslmode=disable'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?sslmode=prefer'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?sslmode=no-verify'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?sslmode=require&uselibpqcompat=true'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?ssl=false'), /enforce TLS/);
  assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.neon.tech/cka?ssl=no-verify'), /enforce TLS/);

  const okProd = parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', PROD_NEON_URL);
  assert.equal(okProd.database, 'cka_prod');
  assert.doesNotThrow(() =>
    parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgresql://db.example.com/cka?ssl=true'),
  );
  assert.doesNotThrow(() =>
    parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.ap-southeast-1.aws.neon.tech/neondb'),
  );
  assert.doesNotThrow(() =>
    parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', 'postgres://ep-prod.ap-southeast-1.aws.neon.tech/neondb?uselibpqcompat=true&sslmode=verify-full'),
  );
});

test('assertSeparateNeonProjects rejects shared Production and Preview Neon compute hosts regardless of database name', () => {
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

  // Two different databases on the SAME Neon compute host (including pooler vs direct) must also be rejected.
  assert.throws(
    () =>
      assertSeparateNeonProjects({
        NEON_DATABASE_URL_PRODUCTION: 'postgres://ep-shared-123.ap-southeast-1.aws.neon.tech/db_prod?sslmode=require',
        NEON_DATABASE_URL_PREVIEW: 'postgres://ep-shared-123-pooler.ap-southeast-1.aws.neon.tech/db_preview?sslmode=require',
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

test('buildNeonPoolConfig strips TLS query overrides so pg.Client preserves rejectUnauthorized: true', () => {
  const cfg = buildNeonPoolConfig('postgres://user:pass@ep-test.ap-southeast-2.aws.neon.tech/neondb?sslmode=require', {});
  assert.equal(cfg.min, 0);
  assert.equal(cfg.max, 5);
  assert.equal(cfg.idleTimeoutMillis, 10_000);
  assert.ok(cfg.idleTimeoutMillis <= 30_000);
  assert.equal(cfg.allowExitOnIdle, true);
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: true });
  assert.equal(cfg.connectionString.includes('sslmode='), false);
  assert.equal(cfg.connectionString.includes('uselibpqcompat='), false);

  // Verify real pg.Client preserves rejectUnauthorized: true instead of letting pg-connection-string downgrade it.
  const client = new pg.Client(cfg);
  const resolvedSsl = (client as unknown as { ssl?: { rejectUnauthorized?: boolean } }).ssl;
  assert.equal(resolvedSsl?.rejectUnauthorized, true);

  // TLS downgrade params must throw inside buildNeonPoolConfig as well.
  assert.throws(
    () => buildNeonPoolConfig('postgres://user:pass@ep-test.ap-southeast-2.aws.neon.tech/neondb?sslmode=no-verify'),
    /enforce TLS/,
  );
  assert.throws(
    () => buildNeonPoolConfig('postgres://user:pass@ep-test.ap-southeast-2.aws.neon.tech/neondb?uselibpqcompat=true&sslmode=require'),
    /enforce TLS/,
  );

  // Idle timeout is capped at <= 30s even if env requests a huge timeout.
  const capped = buildNeonPoolConfig(PROD_NEON_URL, { CKA_PG_IDLE_TIMEOUT_MS: '120000', CKA_PG_POOL_MAX: '3' });
  assert.equal(capped.idleTimeoutMillis, 30_000);
  assert.equal(capped.max, 3);
});

test('split single-schema Neon SQL migration files exist and strictly isolate cka_preview and cka_production', () => {
  const combinedPath = resolve(REPO_ROOT, 'packages/backend/migrations/001_neon_boundary.sql');
  const previewPath = resolve(REPO_ROOT, 'packages/backend/migrations/001_neon_preview.sql');
  const productionPath = resolve(REPO_ROOT, 'packages/backend/migrations/001_neon_production.sql');

  assert.equal(existsSync(combinedPath), false, 'combined dual-schema migration file must be removed');
  assert.equal(existsSync(previewPath), true);
  assert.equal(existsSync(productionPath), true);

  const previewSql = readFileSync(previewPath, 'utf8');
  assert.match(previewSql, /CREATE SCHEMA IF NOT EXISTS "cka_preview"/);
  assert.match(previewSql, /CREATE TABLE IF NOT EXISTS "cka_preview"\."boundary_jobs"/);
  assert.match(previewSql, /CREATE TABLE IF NOT EXISTS "cka_preview"\."boundary_nonces"/);
  assert.match(previewSql, /CREATE TABLE IF NOT EXISTS "cka_preview"\."boundary_terminal_tickets"/);
  assert.match(previewSql, /ALTER TABLE "cka_preview"\."auth_accounts"\s+ADD COLUMN IF NOT EXISTS role TEXT/);
  assert.match(previewSql, /ALTER TABLE "cka_preview"\."auth_accounts"\s+ADD COLUMN IF NOT EXISTS banned BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.equal(previewSql.includes('cka_production'), false, '001_neon_preview.sql must contain zero cka_production references');

  const productionSql = readFileSync(productionPath, 'utf8');
  assert.match(productionSql, /CREATE SCHEMA IF NOT EXISTS "cka_production"/);
  assert.match(productionSql, /CREATE TABLE IF NOT EXISTS "cka_production"\."boundary_jobs"/);
  assert.match(productionSql, /CREATE TABLE IF NOT EXISTS "cka_production"\."boundary_nonces"/);
  assert.match(productionSql, /CREATE TABLE IF NOT EXISTS "cka_production"\."boundary_terminal_tickets"/);
  assert.equal(productionSql.includes('cka_preview'), false, '001_neon_production.sql must contain zero cka_preview references');
});

test('admin migration creates durable tables in both runtime Neon namespaces', () => {
  const sql = readFileSync(resolve(REPO_ROOT, 'packages/backend/migrations/002_admin_console.sql'), 'utf8');
  assert.match(sql, /ARRAY\['cka_preview', 'cka_production'\]/);
  for (const table of ['admin_audit_log', 'admin_labs', 'admin_lab_permissions', 'admin_override_requests']) {
    assert.match(sql, new RegExp(`%I\\.${table}`));
  }
  assert.equal(/CREATE TABLE IF NOT EXISTS admin_(?:audit_log|labs|lab_permissions|override_requests)/.test(sql), false, 'admin tables must never be created in public');
});

test('Neon Auth role updater writes the authoritative user row and fails closed when absent', async () => {
  const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: readonly unknown[]) => {
      calls.push({ sql, params });
      return { rows: [{ id: 'neon-user-1' }], rowCount: 1 };
    },
  } as unknown as PgPoolLike;
  const updateRole = createNeonAuthUserRoleUpdater(pool);
  await updateRole('neon-user-1', 'lab_approved');
  assert.deepEqual(calls, [{
    sql: 'UPDATE neon_auth."user" SET role = $1 WHERE id = $2 RETURNING id',
    params: ['lab_approved', 'neon-user-1'],
  }]);

  const missing = {
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as PgPoolLike;
  await assert.rejects(() => createNeonAuthUserRoleUpdater(missing)('missing', 'user'), /NEON_AUTH_USER_NOT_FOUND/);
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

test('NeonBackedStore persists admin audit and one-time override lifecycle', async () => {
  const pool = new FakeNeonPgPool();
  const first = createNeonBackedStore(pool, 'cka_production');
  const now = new Date().toISOString();
  const override = first.store.createAdminOverride!({ actorAccountId: 'admin', environment: 'production', labId: 'exercise:3', sessionId: 's3', commandHash: 'h'.repeat(64), blockReason: 'blocked', adminReason: 'review', status: 'pending', expiresAt: new Date(Date.now() + 60_000).toISOString(), tokenHash: null, confirmedAt: null });
  first.store.appendAdminAudit!({ actorAccountId: 'admin', action: 'terminal_override_requested', targetType: 'terminal_override', targetId: override.id, metadata: { environment: 'production' }, createdAt: now });
  await first.sync.flush(); first.store.close();
  const second = createNeonBackedStore(pool, 'cka_production'); await second.sync.ensureHydrated();
  assert.equal(second.store.listAdminAudit!(10).length, 1);
  assert.equal(second.store.confirmAdminOverride!(override.id, 't'.repeat(64), now), true); await second.sync.flush();
  assert.equal(second.store.consumeAdminOverride!(override.id, 't'.repeat(64), { actorAccountId: 'admin', environment: 'production', labId: 'exercise:3', sessionId: 's3', commandHash: 'h'.repeat(64) }), true); await second.sync.flush();
  assert.equal(second.store.consumeAdminOverride!(override.id, 't'.repeat(64), { actorAccountId: 'admin', environment: 'production', labId: 'exercise:3', sessionId: 's3', commandHash: 'h'.repeat(64) }), false);
  second.store.close();
});

test('Neon admin activity hydrates Date-valued audit timestamps for authenticated reads', async () => {
  const pool = new FakeNeonPgPool();
  const token = 'neon-admin-date-token';
  const now = '2026-12-27T00:00:00.000Z';
  const auditCreatedAt = new Date('2026-12-26T23:59:00.000Z');
  await pool.query(`INSERT INTO "cka_production"."auth_accounts" (id, provider, provider_sub, email, name, picture_url, scopes, access_token_enc, refresh_token_enc, token_expires_at, created_at, updated_at, role, banned) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [
    'neon-admin-date', 'google', 'neon-admin-date-sub', 'admin@example.test', 'Admin', null, 'profile', 'enc', null, '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', false,
  ]);
  await pool.query(`INSERT INTO "cka_production"."auth_sessions" (id, account_id, expires_at, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5)`, [
    sha256Hex(token), 'neon-admin-date', '2099-01-01T00:00:00.000Z', now, now,
  ]);
  await pool.query(`INSERT INTO "cka_production"."admin_audit_log" (id, actor_account_id, action, target_type, target_id, metadata_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
    'date-audit-row', 'neon-admin-date', 'lab_created', 'lab', 'lab-1', '{}', auditCreatedAt,
  ]);

  const { store, sync } = createNeonBackedStore(pool, 'cka_production');
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'admin@example.test' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    const first = await sync.runWithRequest(async () => {
      await sync.ensureHydrated();
      return app.inject({ method: 'GET', url: '/api/admin/activity', headers: { cookie: `cka_session=${token}` } });
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().activity[0].createdAt, auditCreatedAt.toISOString());

    const second = await sync.runWithRequest(async () => {
      await sync.ensureHydrated();
      return app.inject({ method: 'GET', url: '/api/admin/activity', headers: { cookie: `cka_session=${token}` } });
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().activity[0].createdAt, auditCreatedAt.toISOString());
  } finally {
    await app.close();
    store.close();
  }
});

test('Neon auth routes hydrate Date-valued admin rows without leaking a generic 500', async () => {
  const pool = new FakeNeonPgPool();
  const token = 'neon-auth-date-token';
  const now = '2026-12-27T00:00:00.000Z';
  await pool.query(`INSERT INTO "cka_production"."auth_accounts" (id, provider, provider_sub, email, name, picture_url, scopes, access_token_enc, refresh_token_enc, token_expires_at, created_at, updated_at, role, banned) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [
    'neon-auth-date', 'google', 'neon-auth-date-sub', 'allowed@example.test', 'Learner', null, 'profile', 'enc', null, '2099-01-01T00:00:00.000Z', now, now, null, false,
  ]);
  await pool.query(`INSERT INTO "cka_production"."auth_sessions" (id, account_id, expires_at, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5)`, [
    sha256Hex(token), 'neon-auth-date', '2099-01-01T00:00:00.000Z', now, now,
  ]);
  const date = new Date('2026-12-26T23:59:00.000Z');
  await pool.query(`INSERT INTO "cka_production"."admin_labs" (id, title, description, domain, metadata_json, published, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
    'date-lab', 'Date Lab', null, null, '{}', false, date, date,
  ]);
  await pool.query(`INSERT INTO "cka_production"."admin_override_requests" (id, actor_account_id, environment, lab_id, session_id, command_hash, block_reason, admin_reason, status, expires_at, token_hash, confirmed_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [
    'date-override', 'neon-auth-date', 'production', 'date-lab', null, 'h'.repeat(64), 'blocked', 'review', 'pending', date, null, date, date,
  ]);

  const { store, sync } = createNeonBackedStore(pool, 'cka_production');
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({
    content,
    sessions,
    store,
    neonStoreSync: sync,
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_ALLOWED_ORIGINS: 'http://localhost:5173',
      CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.test',
      GOOGLE_CLIENT_ID: 'client-id',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
      CKA_TOKEN_ENCRYPTION_KEY: '1'.repeat(64),
    },
  });
  try {
    const session = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: `cka_session=${token}` } });
    assert.equal(session.statusCode, 200);
    assert.equal(session.json().authenticated, true);

    const start = await app.inject({ method: 'GET', url: '/api/auth/google/start?scope=profile' });
    assert.equal(start.statusCode, 302);
    assert.match(String(start.headers.location), /^https:\/\/accounts\.google\.com\//);

    // A transient Neon failure remains opaque and fail-closed on both auth
    // entry points; it must not become Fastify's generic internal_server_error.
    pool.failNextQueryError = new Error('simulated Neon hydration failure');
    const failedSession = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: `cka_session=${token}` } });
    assert.equal(failedSession.statusCode, 503);
    assert.deepEqual(failedSession.json(), { error: 'AUTH_STORAGE_UNAVAILABLE' });
    pool.failNextQueryError = new Error('simulated Neon hydration failure');
    const failedStart = await app.inject({ method: 'GET', url: '/api/auth/google/start?scope=profile' });
    assert.equal(failedStart.statusCode, 503);
    assert.deepEqual(failedStart.json(), { error: 'AUTH_STORAGE_UNAVAILABLE' });
  } finally {
    await app.close();
    store.close();
  }
});

test('CBB-50: Neon hydration preserves canonical admin lab source identity for override POST', async () => {
  const pool = new FakeNeonPgPool();
  const token = 'cbb-50-admin-token';
  const now = '2026-12-27T00:00:00.000Z';
  await pool.query(`INSERT INTO "cka_production"."auth_accounts" (id, provider, provider_sub, email, name, picture_url, scopes, access_token_enc, refresh_token_enc, token_expires_at, created_at, updated_at, role, banned) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [
    'cbb-50-admin', 'google', 'cbb-50-admin-sub', 'cbb-50-admin@example.test', 'Admin', null, 'profile', 'enc', null, '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', false,
  ]);
  await pool.query(`INSERT INTO "cka_production"."auth_sessions" (id, account_id, expires_at, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5)`, [
    sha256Hex(token), 'cbb-50-admin', '2099-01-01T00:00:00.000Z', now, now,
  ]);
  await pool.query(`INSERT INTO "cka_production"."admin_labs" (id, title, description, domain, metadata_json, published, archived, source_lab_id, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
    'canonical:1', 'Existing Pod Basics', 'Existing description', 'core', JSON.stringify({ content: {} }), true, false, 'exercise:1', now, now,
  ]);

  const { store, sync } = createNeonBackedStore(pool, 'cka_production');
  await sync.ensureHydrated();
  assert.equal(store.listAdminLabs!()[0]!.sourceLabId, 'exercise:1');
  assert.equal(store.listAdminLabs!()[0]!.archived, false);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, neonStoreSync: sync, terminalEnv: { CKA_ADMIN_EMAILS: 'cbb-50-admin@example.test' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    const response = await sync.runWithRequest(async () => app.inject({
      method: 'POST',
      url: '/api/admin/canonical-labs/1/override',
      headers: { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' },
      payload: { title: 'Updated Pod Basics', content: { verifyBlocks: [{ lang: 'bash', content: 'kubectl get pods' }] } },
    }));
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().lab.id, 'canonical:1');
  } finally {
    await app.close();
    store.close();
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
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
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
    resize() { },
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
  const metricsRegistry = new MetricsRegistry({ environment: 'production' });
  let wsMonotonicMs = 1_000;
  const app = buildServer({
    content: loadContent(),
    store: neon.store,
    neonStoreSync: neon.storeSync,
    sessions: {
      get: (id: string) => (id === sessionId ? liveSession : null),
      attachSocket: () => () => { },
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
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    authNow: () => new Date('2026-06-01T00:00:00.000Z'),
    metricsRegistry,
    monotonicNowMs: () => wsMonotonicMs,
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
    // CSRF Origin check on POST /api/production/jobs (missing & disallowed -> 403 CSRF_FORBIDDEN)
    const missingOriginJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: allowedCookie },
      payload: { sessionId, idempotencyKey: 'job-key-csrf' },
    });
    assert.equal(missingOriginJob.statusCode, 403);
    assert.equal(missingOriginJob.json().error, 'CSRF_FORBIDDEN');

    const evilOriginJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: allowedCookie, origin: 'https://evil.example' },
      payload: { sessionId, idempotencyKey: 'job-key-csrf' },
    });
    assert.equal(evilOriginJob.statusCode, 403);
    assert.equal(evilOriginJob.json().error, 'CSRF_FORBIDDEN');

    // Non-allowlisted user is denied on protected APIs
    const deniedJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: deniedCookie, origin: allowedOrigin },
      payload: { sessionId, idempotencyKey: 'job-key-1' },
    });
    assert.equal(deniedJob.statusCode, 401);

    // Job creation (202), idempotent replay (200), fingerprint conflict (409)
    const createdJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: allowedCookie, origin: allowedOrigin },
      payload: { sessionId, idempotencyKey: 'job-key-1' },
    });
    assert.equal(createdJob.statusCode, 202);
    const jobId = createdJob.json().job.id as string;

    const sameJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: allowedCookie, origin: allowedOrigin },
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
      headers: { cookie: allowedCookie, origin: allowedOrigin },
      payload: { sessionId: 'sess-prod-other', idempotencyKey: 'job-key-1' },
    });
    assert.equal(conflictJob.statusCode, 409);
    assert.equal(conflictJob.json().error, 'idempotency_conflict');

    // CSRF Origin check on POST /api/production/terminal-ticket/redeem
    const missingOriginRedeem = await app.inject({
      method: 'POST',
      url: '/api/production/terminal-ticket/redeem',
      headers: { cookie: allowedCookie },
      payload: { sessionId, ticket: 'any-ticket' },
    });
    assert.equal(missingOriginRedeem.statusCode, 403);
    assert.equal(missingOriginRedeem.json().error, 'CSRF_FORBIDDEN');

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
      ws1.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string; data?: string };
        if (frame.type === 'output' && typeof frame.data === 'string') {
          resolveMsg(frame.data);
        }
      });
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

    // WSRATE-01: Per-connection token-bucket burst enforcement is non-fatal.
    const ticketLimit = await issueTicket();
    const limitSocket = await new Promise<WebSocket>((resolveSocket, rejectSocket) => {
      const ws = new WebSocket(wsUrl, { headers: { origin: allowedOrigin, cookie: allowedCookie } });
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'ticket', ticket: ticketLimit }));
        setTimeout(() => {
          for (let i = 0; i < TERMINAL_WS_MESSAGE_BURST + 1; i += 1) {
            if (ws.readyState === ws.OPEN) ws.send(`m${i}`);
          }
        }, 30);
      });
      ws.once('message', () => resolveSocket(ws));
      ws.once('error', rejectSocket);
    });
    await delay(100);
    assert.equal(limitSocket.readyState, WebSocket.OPEN);
    assert.match(
      metricsRegistry.renderPrometheusText(),
      /cka_ws_terminal_rejections_total\{reason="message_limit"\}\s+1\b/,
    );
    const limitClosed = new Promise<number>((resolveClose) => limitSocket.once('close', resolveClose));
    limitSocket.close(1000, 'test_teardown');
    assert.equal(await limitClosed, 1000);
    wsMonotonicMs += 1_000;
  } finally {
    await app.close();
    await neon.pool.end();
  }
});

// ---------------------------------------------------------------------------
// 6. SEC-21-01 & QA #3: cli.ts serve unified fail-closed bootstrap & zero-DB startup
// ---------------------------------------------------------------------------

test('SEC-21-01: cli.ts serve boots local SQLite (including Docker NODE_ENV=production), Preview Neon, and fail-closed Production Neon', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-cli-serve-'));
  try {
    // (a) Local Docker smoke compatibility: NODE_ENV=production without public/boundary/neon env boots cleanly on local SQLite
    const localDb = join(dir, 'local.db');
    const local = await createCliServer({
      skipKubectlDetection: true,
      dbPath: localDb,
      workDir: join(dir, 'kubeconfigs'),
      env: {
        NODE_ENV: 'production',
        CKA_DB_PATH: localDb,
      },
    });
    try {
      const health = await local.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().ok, true);
      assert.equal(local.neonPool, undefined);
      assert.equal(local.productionBoundary, undefined);
    } finally {
      await local.app.close();
    }

    // (b) Preview Neon mode via cli.ts serve: 0 pool init and 0 SQL queries at startup + /health, /ready, /api/health
    const previewPool = new FakeNeonPgPool();
    let previewFactoryCalls = 0;
    const preview = await createCliServer({
      skipKubectlDetection: true,
      env: {
        CKA_ENVIRONMENT: 'preview',
        CKA_PREVIEW_MOCK_RUNNER: 'true',
        CKA_STORAGE_ADAPTER: 'neon',
        NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
        CKA_PREVIEW_RUNNER_SIGNING_SECRET: STRONG_PREVIEW_RUNNER_SECRET,
        CKA_PREVIEW_CALLBACK_SIGNING_SECRET: STRONG_PREVIEW_CALLBACK_SECRET,
      },
      neonPoolFactory: () => {
        previewFactoryCalls += 1;
        return previewPool;
      },
    });
    try {
      assert.equal(previewFactoryCalls, 0);
      assert.equal(preview.neonPool?.initialized, false);
      assert.equal(previewPool.queries.length, 0);
      for (const url of ['/health', '/ready', '/api/health', '/api/ready']) {
        const res = await preview.app.inject({ method: 'GET', url });
        assert.equal(res.statusCode, 200);
      }
      assert.equal(previewFactoryCalls, 0);
      assert.equal(previewPool.queries.length, 0);
    } finally {
      await preview.app.close();
    }

    // (c) Production Neon fail-closed checks via cli.ts serve
    await assert.rejects(
      () =>
        createCliServer({
          skipKubectlDetection: true,
          env: {
            NODE_ENV: 'production',
            CKA_PUBLIC_MODE: 'true',
            CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
          },
        }),
      /CKA_PRODUCTION_BOUNDARY=true/,
    );
    await assert.rejects(
      () =>
        createCliServer({
          skipKubectlDetection: true,
          env: {
            CKA_ENVIRONMENT: 'production',
          },
        }),
      /CKA_PRODUCTION_BOUNDARY=true/,
    );
    await assert.rejects(
      () =>
        createCliServer({
          skipKubectlDetection: true,
          env: {
            CKA_STORAGE_ADAPTER: 'neon',
          },
        }),
      /CKA_STORAGE_ADAPTER=neon requires/,
    );
    await assert.rejects(
      () =>
        createCliServer({
          skipKubectlDetection: true,
          env: {
            CKA_PRODUCTION_BOUNDARY: 'true',
            CKA_STORAGE_ADAPTER: 'neon',
            CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
            CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
          },
        }),
      /NEON_DATABASE_URL_PRODUCTION/,
    );

    // Valid Production Neon via cli.ts serve: 0 queries at boot + /health, and enforces single-use terminal tickets
    const prodPool = new FakeNeonPgPool();
    let prodFactoryCalls = 0;
    const prod = await createCliServer({
      skipKubectlDetection: true,
      env: {
        NODE_ENV: 'production',
        CKA_PUBLIC_MODE: 'true',
        CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
        CKA_ALLOWED_ORIGINS: 'https://cka.example.test',
        CKA_PRODUCTION_BOUNDARY: 'true',
        CKA_STORAGE_ADAPTER: 'neon',
        NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
        CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
        CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
        CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
      },
      neonPoolFactory: () => {
        prodFactoryCalls += 1;
        return prodPool;
      },
    });
    try {
      assert.equal(prodFactoryCalls, 0);
      assert.equal(prod.neonPool?.initialized, false);
      assert.equal(prodPool.queries.length, 0);
      assert.ok(prod.productionBoundary, 'cli.ts serve must wire productionBoundary');
      assert.ok(prod.neonStoreSync, 'cli.ts serve must wire neonStoreSync');
      for (const url of ['/health', '/ready', '/api/health', '/api/ready']) {
        const res = await prod.app.inject({ method: 'GET', url });
        assert.equal(res.statusCode, 200);
      }
      assert.equal(prodFactoryCalls, 0);
      assert.equal(prodPool.queries.length, 0);

      // Seed an account & running session into Neon and verify terminal-ticket issuance is wired
      const acct = prod.store.upsertAuthAccount({
        providerSub: 'sub-cli-prod',
        email: 'allowed@example.com',
        name: 'CLI Prod',
        pictureUrl: null,
        scopes: 'openid email profile',
        accessTokenEnc: 'enc-cli',
        refreshTokenEnc: null,
        tokenExpiresAt: '2030-01-01T00:00:00.000Z',
      });
      const token = 'cli-prod-token';
      prod.store.createAuthSession({
        id: sha256Hex(token),
        accountId: acct.id,
        expiresAt: '2030-01-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      });
      prod.store.createSession({
        id: 'cli-sess-1',
        accountId: acct.id,
        kind: 'exercise',
        examId: null,
        exerciseNumber: 1,
        status: 'running',
        clusterName: 'cka-cli',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      await prod.neonStoreSync!.flush();

      const ticketRes = await prod.app.inject({
        method: 'POST',
        url: '/api/sessions/cli-sess-1/terminal-ticket',
        headers: { cookie: `cka_session=${token}`, origin: 'https://cka.example.test' },
      });
      assert.equal(ticketRes.statusCode, 201);
      assert.equal(typeof ticketRes.json().ticket, 'string');
    } finally {
      await prod.app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. SEC-21-02: Two-account Drive sync isolation & ownership preservation
// ---------------------------------------------------------------------------

test('SEC-21-02: applySyncedData in Neon strictly isolates tenants in merge and replace modes and preserves ownership', async () => {
  const pool = new FakeNeonPgPool();
  const s1 = createNeonBackedStore(pool, 'cka_production');

  const userA = s1.store.upsertAuthAccount({
    providerSub: 'sub-user-a',
    email: 'a@example.com',
    name: 'User A',
    pictureUrl: null,
    scopes: 'openid email profile',
    accessTokenEnc: 'enc-a',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
  });
  const userB = s1.store.upsertAuthAccount({
    providerSub: 'sub-user-b',
    email: 'b@example.com',
    name: 'User B',
    pictureUrl: null,
    scopes: 'openid email profile',
    accessTokenEnc: 'enc-b',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
  });

  // Seed initial data for BOTH User A and User B
  s1.store.createSession({
    id: 'sess-a-1',
    accountId: userA.id,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'local-cluster-a',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const attemptA = s1.store.insertAttempt({
    id: 'att-a-1',
    sessionId: 'sess-a-1',
    kind: 'exam',
    examId: 'mock-1',
    exerciseNumber: null,
    title: 'User A Exam',
    domain: null,
    score: 80,
    passed: 1,
    durationMs: 1000,
    startedAt: '2026-01-01T00:00:00.000Z',
    submittedAt: '2026-01-01T00:10:00.000Z',
    detail: { accountId: userA.id, note: 'old-a' },
  });
  const sampleReport = { exerciseNumber: 1, source: 'authored' as const, score: 100, passed: 1, total: 1, results: [] };
  s1.store.insertQuestionResults(attemptA, [
    { attemptId: attemptA, questionNumber: 1, awarded: 5, points: 5, score: 100, passed: 1, report: sampleReport, suggestion: null },
  ]);
  s1.store.setLearnerState(`account:${userA.id}:study:progress`, { pathId: 'foundations', done: [1] });

  s1.store.createSession({
    id: 'sess-b-1',
    accountId: userB.id,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 2,
    status: 'running',
    clusterName: 'local-cluster-b',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const attemptB = s1.store.insertAttempt({
    id: 'att-b-1',
    sessionId: 'sess-b-1',
    kind: 'exam',
    examId: 'mock-1',
    exerciseNumber: null,
    title: 'User B Exam',
    domain: null,
    score: 95,
    passed: 1,
    durationMs: 2000,
    startedAt: '2026-01-01T00:00:00.000Z',
    submittedAt: '2026-01-01T00:20:00.000Z',
    detail: { accountId: userB.id, note: 'keep-b' },
  });
  s1.store.insertQuestionResults(attemptB, [
    { attemptId: attemptB, questionNumber: 1, awarded: 10, points: 10, score: 100, passed: 1, report: sampleReport, suggestion: null },
  ]);
  s1.store.setLearnerState(`account:${userB.id}:study:progress`, { pathId: 'intensive', done: [2, 3] });
  await s1.sync.flush();

  // 1) User A runs applySyncedData in MERGE mode
  s1.store.applySyncedData({
    mode: 'merge',
    accountId: userA.id,
    sessions: [
      {
        id: 'sess-a-1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 1,
        status: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: null,
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'sess-a-merged',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 5,
        status: 'completed',
        createdAt: '2026-01-02T00:00:00.000Z',
        startedAt: '2026-01-02T00:00:00.000Z',
        finishedAt: '2026-01-02T01:00:00.000Z',
        updatedAt: '2026-01-02T01:00:00.000Z',
      },
    ],
    attempts: [
      {
        id: 'att-a-merged',
        sessionId: 'sess-a-merged',
        kind: 'exam',
        examId: 'mock-2',
        exerciseNumber: null,
        title: 'User A Merged Exam',
        domain: null,
        score: 88,
        passed: 1,
        durationMs: 1500,
        startedAt: '2026-01-02T00:00:00.000Z',
        submittedAt: '2026-01-02T01:00:00.000Z',
        detail: { note: 'merged-a' },
      },
    ],
    questionResults: [
      { attemptId: 'att-a-merged', questionNumber: 1, awarded: 8, points: 10, score: 80, passed: 1, report: sampleReport, suggestion: null },
    ],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'foundations', done: [1, 5] }), updatedAt: '2026-01-02T01:00:00.000Z' },
    ],
  });
  await s1.sync.flush();
  s1.store.close();

  // Verify from a brand-new restarted store hydrated from Neon
  const s2 = createNeonBackedStore(pool, 'cka_production');
  await s2.sync.ensureHydrated();

  // User B is completely untouched
  assert.equal(isOwnedSession(s2.store.getSession('sess-b-1'), userB.id), true);
  assert.equal(s2.store.getSession('sess-b-1')?.clusterName, 'local-cluster-b');
  assert.equal(s2.store.getAttempt('att-b-1')?.title, 'User B Exam');
  assert.equal(s2.store.getQuestionResults('att-b-1').length, 1);
  assert.deepEqual(s2.store.getLearnerState(`account:${userB.id}:study:progress`), { pathId: 'intensive', done: [2, 3] });

  // User A's synced rows have proper ownership, preserved cluster_name in merge mode, and namespaced learner_state
  const mergedSessA = s2.store.getSession('sess-a-1');
  assert.equal(isOwnedSession(mergedSessA, userA.id), true);
  assert.equal(mergedSessA?.clusterName, 'local-cluster-a', 'merge mode must preserve local cluster_name');
  assert.equal(isOwnedSession(s2.store.getSession('sess-a-merged'), userA.id), true);
  assert.equal((s2.store.getAttempt('att-a-merged')?.detail as { accountId?: string }).accountId, userA.id);
  assert.equal(s2.store.getQuestionResults('att-a-merged').length, 1);
  assert.deepEqual(s2.store.getLearnerState(`account:${userA.id}:study:progress`), { pathId: 'foundations', done: [1, 5] });

  // 2) User A runs applySyncedData in REPLACE mode
  s2.store.applySyncedData({
    mode: 'replace',
    accountId: userA.id,
    sessions: [
      {
        id: 'sess-a-1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 1,
        status: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: null,
        updatedAt: '2026-01-03T00:00:00.000Z',
      },
    ],
    attempts: [],
    questionResults: [],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'fast', done: [9] }), updatedAt: '2026-01-03T00:00:00.000Z' },
    ],
  });
  await s2.sync.flush();
  s2.store.close();

  const s3 = createNeonBackedStore(pool, 'cka_production');
  await s3.sync.ensureHydrated();
  // User B is STILL completely untouched
  assert.equal(isOwnedSession(s3.store.getSession('sess-b-1'), userB.id), true);
  assert.equal(s3.store.getAttempt('att-b-1')?.title, 'User B Exam');
  assert.equal(s3.store.getQuestionResults('att-b-1').length, 1);
  assert.deepEqual(s3.store.getLearnerState(`account:${userB.id}:study:progress`), { pathId: 'intensive', done: [2, 3] });

  // User A's replace cleared old A rows and nulled cluster_name while keeping ownership
  assert.equal(isOwnedSession(s3.store.getSession('sess-a-1'), userA.id), true);
  assert.equal(s3.store.getSession('sess-a-1')?.clusterName, null);
  assert.equal(s3.store.getSession('sess-a-merged'), null);
  assert.equal(s3.store.getAttempt('att-a-merged'), null);
  assert.deepEqual(s3.store.getLearnerState(`account:${userA.id}:study:progress`), { pathId: 'fast', done: [9] });
  s3.store.close();
});

// ---------------------------------------------------------------------------
// 8. SEC-21-03 & QA #1: Two warm instances sharing Neon — logout revocation,
//    stateless cross-instance ticket issuance, atomic PKCE race, zero poisoning
// ---------------------------------------------------------------------------

function makeMockGoogleFetch(email: string, sub: string, clientId: string, nowMs: number) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'test-kid-1', alg: 'RS256', use: 'sig' };
  const signIdToken = (nonce: string) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' })).toString('base64url');
    const iat = Math.floor(nowMs / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: clientId,
        sub,
        email,
        email_verified: true,
        name: 'Multi Instance User',
        nonce,
        iat,
        exp: iat + 3600,
      }),
    ).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
    return `${header}.${payload}.${sig}`;
  };

  let latestNonce = '';
  return {
    setExpectedNonce(nonce: string) {
      latestNonce = nonce;
    },
    fetchFn: async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('oauth2/v3/certs')) {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' },
        });
      }
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'mock-access-token',
            expires_in: 3600,
            scope: 'openid email profile',
            id_token: signIdToken(latestNonce),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
}

test('SEC-21-03 & QA #1: two warm instances sharing Neon enforce immediate logout revocation, stateless ticket minting, atomic PKCE race, and zero pendingOps poisoning', async () => {
  const pool = new FakeNeonPgPool();
  const fixedNow = new Date('2026-06-01T00:00:00.000Z');
  const clientId = 'test-google-client-id';
  const authEnv = {
    CKA_PUBLIC_MODE: 'true',
    CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
    CKA_ALLOWED_ORIGINS: 'https://cka.example.test',
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_REDIRECT_URI: 'https://cka.example.test/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: '0'.repeat(64),
    CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
  };
  const google = makeMockGoogleFetch('allowed@example.com', 'sub-multi-1', clientId, fixedNow.getTime());

  const makeInstance = (localRunningSessionId?: string) => {
    const neon = createNeonEnvironmentAdapter({
      environment: 'production',
      connectionString: PROD_NEON_URL,
      schema: 'cka_production',
      poolFactory: () => pool,
    });
    const app = buildServer({
      content: loadContent(),
      store: neon.store,
      neonStoreSync: neon.storeSync,
      sessions: {
        get: (id: string) =>
          localRunningSessionId && id === localRunningSessionId
            ? ({ id, status: 'running', cluster: { name: 'cka-a', context: 'kind-cka-a', kubeconfig: '/tmp/k' }, createdAt: fixedNow.toISOString() } as never)
            : null,
        attachSocket: () => () => { },
        now: () => fixedNow,
      } as never,
      authEnv,
      authNow: () => fixedNow,
      fetchFn: google.fetchFn as unknown as typeof fetch,
      productionBoundary: {
        jobs: neon.jobs,
        runnerVerifier: new EnvelopeVerifier(STRONG_PROD_RUNNER_SECRET, 60_000, neon.nonces, 'production:runner-nonces', 'cka-runner', 'current', {}, true, 'production'),
        callbackVerifier: new EnvelopeVerifier(STRONG_PROD_CALLBACK_SECRET, 60_000, neon.nonces, 'production:callback-nonces', 'cka-callback', 'current', {}, true, 'production'),
        tickets: neon.tickets,
        environment: 'production',
      },
    });
    return { neon, app };
  };

  // appA has local in-memory session; appB is a completely stateless second instance (sessions.get returns null!)
  const instA = makeInstance('sess-shared-1');
  const instB = makeInstance(undefined);
  const origin = 'https://cka.example.test';

  try {
    // 1) Atomic single-use PKCE callback race across warm appA and appB
    const startRes = await instA.app.inject({ method: 'GET', url: '/api/auth/google/start?scope=profile' });
    assert.equal(startRes.statusCode, 302);
    const authUrl = new URL(String(startRes.headers.location));
    const state = authUrl.searchParams.get('state')!;
    const nonce = authUrl.searchParams.get('nonce')!;
    google.setExpectedNonce(nonce);

    const [cbA, cbB] = await Promise.all([
      instA.app.inject({ method: 'GET', url: `/api/auth/google/callback?code=auth-code-1&state=${encodeURIComponent(state)}` }),
      instB.app.inject({ method: 'GET', url: `/api/auth/google/callback?code=auth-code-1&state=${encodeURIComponent(state)}` }),
    ]);
    const winners = [cbA, cbB].filter((r) => String(r.headers.location).includes('auth=ok'));
    const losers = [cbA, cbB].filter((r) => String(r.headers.location).includes('reason=invalid_state'));
    assert.equal(winners.length, 1, 'exactly one concurrent OAuth callback must succeed');
    assert.equal(losers.length, 1, 'concurrent OAuth replay on second instance must fail closed');
    assert.equal(losers[0]!.headers['set-cookie'], undefined);

    const setCookie = String(winners[0]!.headers['set-cookie']);
    const cookie = setCookie.split(';')[0]!;

    // Warm BOTH appA and appB with authenticated requests
    const meA = await instA.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } });
    const meB = await instB.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } });
    assert.equal(meA.json().authenticated, true);
    assert.equal(meB.json().authenticated, true);
    const accountId = meA.json().user.id as string;

    // 2) QA #1: Running session persisted on appA can submit a job AND mint a terminal ticket on warm stateless appB
    instA.neon.store.createSession({
      id: 'sess-shared-1',
      accountId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 1,
      status: 'running',
      clusterName: 'cka-a',
      createdAt: fixedNow.toISOString(),
    });
    instA.neon.store.createSession({
      id: 'sess-paused-1',
      accountId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 2,
      status: 'paused',
      clusterName: 'cka-paused',
      createdAt: fixedNow.toISOString(),
    });
    await instA.neon.storeSync.flush();

    const jobOnB = await instB.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie, origin },
      payload: { sessionId: 'sess-shared-1', idempotencyKey: 'cross-instance-job-1' },
    });
    assert.equal(jobOnB.statusCode, 202);

    const ticketOnB = await instB.app.inject({
      method: 'POST',
      url: '/api/sessions/sess-shared-1/terminal-ticket',
      headers: { cookie, origin },
    });
    assert.equal(ticketOnB.statusCode, 201, 'stateless warm appB must mint terminal ticket for Neon-persisted running session');
    assert.equal(typeof ticketOnB.json().ticket, 'string');

    // Non-running (paused) session in Neon must still be rejected with 404 on appB
    const pausedTicketOnB = await instB.app.inject({
      method: 'POST',
      url: '/api/sessions/sess-paused-1/terminal-ticket',
      headers: { cookie, origin },
    });
    assert.equal(pausedTicketOnB.statusCode, 404);

    // 3) Simulated Postgres write error on one request in appA returns redacted 500 and NEVER poisons next request
    pool.failNextQueryError = new Error('DETAIL: secret postgres connection error on ep-internal.neon.tech');
    const failedWrite = await instA.app.inject({
      method: 'PUT',
      url: '/api/study/profile',
      headers: { cookie, origin },
      payload: { hoursRemaining: 10 },
    });
    assert.equal(failedWrite.statusCode, 500);
    assert.equal(failedWrite.body.includes('ep-internal.neon.tech'), false, 'raw DB error must not leak');
    assert.equal(failedWrite.body.includes('secret postgres'), false, 'raw DB error must not leak');

    // Immediately following valid request on appA succeeds cleanly (no poisoned pendingOps!)
    const recoveredWrite = await instA.app.inject({
      method: 'PUT',
      url: '/api/study/profile',
      headers: { cookie, origin },
      payload: { hoursRemaining: 25 },
    });
    assert.equal(recoveredWrite.statusCode, 200);
    assert.equal(recoveredWrite.json().profile.hoursRemaining, 25);

    // 4) Logout on appA immediately revokes cookie on warm appB (zero stale :memory: cache)
    const logoutOnA = await instA.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, origin },
    });
    assert.equal(logoutOnA.statusCode, 200);

    const revokedOnB = await instB.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie },
    });
    assert.equal(revokedOnB.statusCode, 401, 'warm appB must immediately reject cookie revoked on appA');

    const meAfterLogoutB = await instB.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie },
    });
    assert.equal(meAfterLogoutB.json().authenticated, false);
  } finally {
    await instA.app.close();
    await instB.app.close();
    await instA.neon.pool.end();
    await instB.neon.pool.end();
  }
});

// ---------------------------------------------------------------------------
// 9. SEC-21-04: Distinct signing secrets (within env & across Prod/Preview)
// ---------------------------------------------------------------------------

test('SEC-21-04: createMainServer and assertDistinctSigningSecrets reject identical runner/callback or cross-environment signing secrets', () => {
  const same = 'x'.repeat(32);

  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_RUNNER_SIGNING_SECRET: same,
        CKA_CALLBACK_SIGNING_SECRET: same,
      }),
    /must be distinct/,
  );

  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_PREVIEW_RUNNER_SIGNING_SECRET: same,
        CKA_PREVIEW_CALLBACK_SIGNING_SECRET: same,
      }),
    /must be distinct/,
  );

  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
        CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
        CKA_PREVIEW_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
        CKA_PREVIEW_CALLBACK_SIGNING_SECRET: STRONG_PREVIEW_CALLBACK_SECRET,
      }),
    /Production and Preview signing secrets must be distinct/,
  );

  assert.throws(
    () =>
      createMainServer({
        logger: false,
        env: {
          CKA_PRODUCTION_BOUNDARY: 'true',
          CKA_STORAGE_ADAPTER: 'neon',
          NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
          CKA_RUNNER_SIGNING_SECRET: same,
          CKA_CALLBACK_SIGNING_SECRET: same,
        },
      }),
    /must be distinct/,
  );

  assert.throws(
    () =>
      createMainServer({
        logger: false,
        env: {
          CKA_ENVIRONMENT: 'preview',
          CKA_PREVIEW_MOCK_RUNNER: 'true',
          CKA_PREVIEW_RUNNER_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
          CKA_PREVIEW_CALLBACK_SIGNING_SECRET: STRONG_PREVIEW_CALLBACK_SECRET,
          CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
          CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
        },
      }),
    /Production and Preview signing secrets must be distinct/,
  );
});

// ---------------------------------------------------------------------------
// 10. SEC-21-05: Zero-DB unauthenticated pre-checks & WS ticket handshake timeout
// ---------------------------------------------------------------------------

test('SEC-21-05: unauthenticated HTTP, static, bad-HMAC runner, missing-Origin, and bad WS traffic execute 0 SQL queries and do not wake Neon', async () => {
  const pool = new FakeNeonPgPool();
  let poolFactoryCalls = 0;

  const { app, neonPool } = createMainServer({
    logger: false,
    env: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
      CKA_ALLOWED_ORIGINS: 'https://cka.example.test',
      CKA_PRODUCTION_BOUNDARY: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      CKA_RUNNER_SIGNING_SECRET: STRONG_PROD_RUNNER_SECRET,
      CKA_CALLBACK_SIGNING_SECRET: STRONG_PROD_CALLBACK_SECRET,
      GOOGLE_CLIENT_ID: 'client-id',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      GOOGLE_REDIRECT_URI: 'https://cka.example.test/api/auth/google/callback',
      CKA_TOKEN_ENCRYPTION_KEY: '1'.repeat(64),
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
    },
    neonPoolFactory: () => {
      poolFactoryCalls += 1;
      return pool;
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    // 1. Unauthenticated /api/exercises (no cookie) -> 401, 0 SQL
    const unauthExercises = await app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(unauthExercises.statusCode, 200);

    // 2. Static/non-API scanner path /robots.txt -> 404, 0 SQL
    const robots = await app.inject({ method: 'GET', url: '/robots.txt' });
    assert.equal(robots.statusCode, 404);

    // 3. /api/auth/session without cookie -> 200 { authenticated: false }, 0 SQL
    const noCookieSession = await app.inject({ method: 'GET', url: '/api/auth/session' });
    assert.equal(noCookieSession.statusCode, 200);
    assert.equal(noCookieSession.json().authenticated, false);

    // 4. /api/auth/google/callback without code or state in public mode -> 302, 0 SQL
    const noStateCb = await app.inject({ method: 'GET', url: '/api/auth/google/callback' });
    assert.equal(noStateCb.statusCode, 302);
    const noCodeCb = await app.inject({ method: 'GET', url: '/api/auth/google/callback?state=scanner' });
    assert.equal(noCodeCb.statusCode, 302);

    // 5. Bad-HMAC POST /api/runner/callback -> 401, 0 SQL
    const badHmac = await app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: {
        payload: { jobId: 'j', accountId: 'a', sessionId: 's', environment: 'production', state: 'running' },
        timestamp: Date.now(),
        nonce: 'scanner-nonce-1',
        audience: 'cka-callback:production',
        keyId: 'current',
        signature: '0'.repeat(64),
      },
    });
    assert.equal(badHmac.statusCode, 401);
    assert.equal(badHmac.json().error, 'invalid_signature');

    // 6. Missing-Origin POST /api/production/jobs -> 403, 0 SQL
    const noOriginJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      payload: { sessionId: 's', idempotencyKey: 'k' },
    });
    assert.equal(noOriginJob.statusCode, 403);
    assert.equal(noOriginJob.json().error, 'CSRF_FORBIDDEN');

    // 7. Wrong-Origin and no-cookie /ws/terminal upgrades against a live running session -> rejected, 0 SQL
    const livePool = new FakeNeonPgPool();
    let liveFactoryCalls = 0;
    const liveNeon = createNeonEnvironmentAdapter({
      environment: 'production',
      connectionString: PROD_NEON_URL,
      schema: 'cka_production',
      poolFactory: () => {
        liveFactoryCalls += 1;
        return livePool;
      },
    });
    const liveApp = buildServer({
      content: loadContent(),
      store: liveNeon.store,
      neonStoreSync: liveNeon.storeSync,
      sessions: {
        get: (id: string) =>
          id === 'live-running-sess'
            ? ({
              id,
              status: 'running',
              cluster: { name: 'cka-live', context: 'kind-cka-live', kubeconfig: '/tmp/k' },
              createdAt: '2026-01-01T00:00:00.000Z',
            } as never)
            : null,
        attachSocket: () => () => { },
        now: () => new Date('2026-06-01T00:00:00.000Z'),
      } as never,
      authEnv: {
        CKA_PUBLIC_MODE: 'true',
        CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
        CKA_ALLOWED_ORIGINS: 'https://cka.example.test',
      },
      sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
      productionBoundary: {
        jobs: liveNeon.jobs,
        runnerVerifier: new EnvelopeVerifier(STRONG_PROD_RUNNER_SECRET, 60_000, liveNeon.nonces, 'production:runner-nonces', 'cka-runner', 'current', {}, true, 'production'),
        callbackVerifier: new EnvelopeVerifier(STRONG_PROD_CALLBACK_SECRET, 60_000, liveNeon.nonces, 'production:callback-nonces', 'cka-callback', 'current', {}, true, 'production'),
        tickets: liveNeon.tickets,
        environment: 'production',
      },
    });
    await liveApp.listen({ port: 0, host: '127.0.0.1' });
    const liveAddr = liveApp.server.address();
    assert.ok(liveAddr && typeof liveAddr !== 'string');
    try {
      const wsUrl = `ws://127.0.0.1:${liveAddr.port}/ws/terminal?session=live-running-sess`;
      for (const headers of [
        { origin: 'https://evil.example', cookie: 'cka_session=abc' },
        { origin: 'https://cka.example.test' },
      ]) {
        await new Promise<void>((res) => {
          const ws = new WebSocket(wsUrl, { headers });
          ws.once('error', () => res());
          ws.once('close', () => res());
        });
      }
      assert.equal(liveFactoryCalls, 0, 'Wrong-Origin or no-cookie WS upgrade on a running session must NOT initialize Neon pool');
      assert.equal(livePool.queries.length, 0, 'Wrong-Origin or no-cookie WS upgrade on a running session must execute 0 SQL queries');
    } finally {
      await liveApp.close();
      await liveNeon.pool.end();
    }

    // 8. Logout without Origin (403) or without cookie (200) -> 0 SQL
    const logoutNoOrigin = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    assert.equal(logoutNoOrigin.statusCode, 403);
    const logoutNoCookie = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: 'https://cka.example.test' },
    });
    assert.equal(logoutNoCookie.statusCode, 200);

    assert.equal(poolFactoryCalls, 0, 'Neon pool factory must NEVER be called for rejected unauthenticated traffic');
    assert.equal(neonPool?.initialized, false);
    assert.equal(pool.queries.length, 0, '0 SQL queries must execute for rejected unauthenticated traffic');
  } finally {
    await app.close();
  }
});

test('SEC-21-05: /ws/terminal ticket handshake times out idle sockets with 1008 and releases all 4 connection slots', async () => {
  const pool = new FakeNeonPgPool();
  const neon = createNeonEnvironmentAdapter({
    environment: 'production',
    connectionString: PROD_NEON_URL,
    schema: 'cka_production',
    poolFactory: () => pool,
  });

  const acct = neon.store.upsertAuthAccount({
    providerSub: 'sub-ws-timeout',
    email: 'allowed@example.com',
    name: 'WS Timeout',
    pictureUrl: null,
    scopes: 'openid email profile',
    accessTokenEnc: 'enc-ws',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
  });
  const token = 'ws-timeout-cookie';
  neon.store.createAuthSession({
    id: sha256Hex(token),
    accountId: acct.id,
    expiresAt: '2030-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });
  const sessionId = 'sess-ws-timeout';
  neon.store.createSession({
    id: sessionId,
    accountId: acct.id,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'cka-ws-timeout',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  await neon.storeSync.flush();

  const liveSession = {
    id: sessionId,
    status: 'running' as const,
    cluster: { name: 'cka-ws-timeout', context: 'kind-cka-ws-timeout', kubeconfig: '/tmp/fake-k' },
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  let ptyCreations = 0;
  const app = buildServer({
    content: loadContent(),
    store: neon.store,
    neonStoreSync: neon.storeSync,
    terminalTicketHandshakeTimeoutMs: 40,
    sessions: {
      get: (id: string) => (id === sessionId ? liveSession : null),
      attachSocket: () => () => { },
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
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    authNow: () => new Date('2026-06-01T00:00:00.000Z'),
    productionBoundary: {
      jobs: neon.jobs,
      runnerVerifier: new EnvelopeVerifier(STRONG_PROD_RUNNER_SECRET, 60_000, neon.nonces, 'production:runner-nonces', 'cka-runner', 'current', {}, true, 'production'),
      callbackVerifier: new EnvelopeVerifier(STRONG_PROD_CALLBACK_SECRET, 60_000, neon.nonces, 'production:callback-nonces', 'cka-callback', 'current', {}, true, 'production'),
      tickets: neon.tickets,
      environment: 'production',
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`;
  const origin = 'https://cka.example.test';
  const cookie = `cka_session=${token}`;

  try {
    // Open 4 idle upgraded sockets that never send a ticket frame
    const closeCodes = await Promise.all(
      Array.from({ length: TERMINAL_MAX_CONNECTIONS_PER_SESSION }, () =>
        new Promise<number>((resolveClose, rejectClose) => {
          const ws = new WebSocket(wsUrl, { headers: { origin, cookie } });
          ws.once('close', (code) => resolveClose(code));
          ws.once('error', rejectClose);
        }),
      ),
    );
    assert.deepEqual(closeCodes, [1008, 1008, 1008, 1008]);
    assert.equal(ptyCreations, 0);

    // All 4 connection slots were released -> a valid ticketed connection now succeeds
    const ticketRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-ticket`,
      headers: { cookie, origin },
    });
    assert.equal(ticketRes.statusCode, 201);
    const ticket = ticketRes.json().ticket as string;

    const wsValid = new WebSocket(wsUrl, { headers: { origin, cookie } });
    const echo = await new Promise<string>((resolveMsg, rejectMsg) => {
      wsValid.once('open', () => {
        wsValid.send(JSON.stringify({ type: 'ticket', ticket }));
        setTimeout(() => wsValid.send('id\n'), 20);
      });
      wsValid.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string; data?: string };
        if (frame.type === 'output' && typeof frame.data === 'string') {
          resolveMsg(frame.data);
        }
      });
      wsValid.once('error', rejectMsg);
    });
    assert.equal(echo, 'echo:id\n');
    assert.equal(ptyCreations, 1);
    wsValid.close();
  } finally {
    await app.close();
    await neon.pool.end();
  }
});

// ---------------------------------------------------------------------------
// 11. SEC-21-06: EnvelopeVerifier input validation & raw DB error redaction
// ---------------------------------------------------------------------------

test('SEC-21-06: EnvelopeVerifier validates structural fields upfront and boundaryError redacts raw DB errors to 500 boundary_internal_error', async () => {
  const pool = new FakeNeonPgPool();
  const nonces = new NeonNonceStore(pool, 'cka_production');
  const verifier = new EnvelopeVerifier(
    STRONG_PROD_RUNNER_SECRET,
    60_000,
    nonces,
    'production:runner-nonces',
    'cka-runner',
    'current',
    {},
    true,
    'production',
  );

  const valid = signEnvelope(
    { jobId: 'j1', accountId: 'a1', sessionId: 's1', environment: 'production' },
    STRONG_PROD_RUNNER_SECRET,
    10_000,
    'nonce_ok_1',
    environmentAudience('cka-runner', 'production'),
  );

  const invalidEnvelopes: unknown[] = [
    null,
    'not-an-object',
    { ...valid, timestamp: undefined },
    { ...valid, timestamp: Number.NaN },
    { ...valid, timestamp: Number.POSITIVE_INFINITY },
    { ...valid, nonce: '' },
    { ...valid, nonce: 'bad.delimiter' },
    { ...valid, keyId: 'bad.key' },
    { ...valid, audience: 'cka-runner.evil' },
    { ...valid, signature: 'not-hex!' },
    { ...valid, signature: 'abcd' },
    { ...valid, payload: undefined },
  ];

  for (const bad of invalidEnvelopes) {
    assert.throws(() => verifier.verify(bad as never, 10_000), /invalid_envelope/);
  }
  // Structural failures must never hit the nonce store / Neon
  assert.equal(pool.queries.length, 0);

  // Verify HTTP redaction of raw pg errors from jobs, nonces, and tickets
  const neon = createNeonEnvironmentAdapter({
    environment: 'production',
    connectionString: PROD_NEON_URL,
    schema: 'cka_production',
    poolFactory: () => pool,
  });
  const acct = neon.store.upsertAuthAccount({
    providerSub: 'sub-redact',
    email: 'allowed@example.com',
    name: 'Redact',
    pictureUrl: null,
    scopes: 'openid email profile',
    accessTokenEnc: 'enc-r',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
  });
  const token = 'redact-cookie';
  neon.store.createAuthSession({
    id: sha256Hex(token),
    accountId: acct.id,
    expiresAt: '2030-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });
  neon.store.createSession({
    id: 'sess-redact',
    accountId: acct.id,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'cka-redact',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  await neon.storeSync.flush();

  const rawPgLeak = new Error('password authentication failed for user "neondb_owner" at ep-secret.neon.tech');
  const app = buildServer({
    content: loadContent(),
    store: neon.store,
    neonStoreSync: neon.storeSync,
    sessions: { get: () => null, attachSocket: () => () => { }, now: () => new Date('2026-06-01T00:00:00.000Z') } as never,
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'allowed@example.com',
      CKA_ALLOWED_ORIGINS: 'https://cka.example.test',
    },
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    authNow: () => new Date('2026-06-01T00:00:00.000Z'),
    productionBoundary: {
      jobs: {
        create: async () => { throw rawPgLeak; },
        get: async () => { throw rawPgLeak; },
        transition: async () => { throw rawPgLeak; },
      },
      runnerVerifier: new EnvelopeVerifier(
        STRONG_PROD_RUNNER_SECRET,
        60_000,
        { consume: async () => { throw rawPgLeak; } },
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
        { consume: async () => { throw rawPgLeak; } },
        'production:callback-nonces',
        'cka-callback',
        'current',
        {},
        true,
        'production',
      ),
      tickets: {
        issue: async () => { throw rawPgLeak; },
        redeem: async () => { throw rawPgLeak; },
      },
      environment: 'production',
    },
  });

  const origin = 'https://cka.example.test';
  const cookie = `cka_session=${token}`;
  try {
    // 1. jobs.create raw pg error -> 500 { error: 'boundary_internal_error' }
    const jobErr = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie, origin },
      payload: { sessionId: 'sess-redact', idempotencyKey: 'k1' },
    });
    assert.equal(jobErr.statusCode, 500);
    assert.deepEqual(jobErr.json(), { error: 'boundary_internal_error' });

    // 2. tickets.issue raw pg error -> 500 { error: 'boundary_internal_error' }
    const issueErr = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess-redact/terminal-ticket',
      headers: { cookie, origin },
    });
    assert.equal(issueErr.statusCode, 500);
    assert.deepEqual(issueErr.json(), { error: 'boundary_internal_error' });

    // 3. tickets.redeem raw pg error -> 500 { error: 'boundary_internal_error' }
    const redeemErr = await app.inject({
      method: 'POST',
      url: '/api/production/terminal-ticket/redeem',
      headers: { cookie, origin },
      payload: { sessionId: 'sess-redact', ticket: 't1' },
    });
    assert.equal(redeemErr.statusCode, 500);
    assert.deepEqual(redeemErr.json(), { error: 'boundary_internal_error' });

    // 4. nonces.consume raw pg error on valid signed envelope -> 500 { error: 'boundary_internal_error' }
    const signedCb = signEnvelope(
      { jobId: 'j1', accountId: acct.id, sessionId: 'sess-redact', environment: 'production' as const, state: 'running' as const },
      STRONG_PROD_CALLBACK_SECRET,
      Date.now(),
      'nonce-db-fail',
      environmentAudience('cka-callback', 'production'),
    );
    const cbErr = await app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: signedCb,
    });
    assert.equal(cbErr.statusCode, 500);
    assert.deepEqual(cbErr.json(), { error: 'boundary_internal_error' });

    // 5. Malformed envelope over HTTP -> 401 { error: 'invalid_envelope' }
    const malformedCb = await app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: { ...signedCb, nonce: 'bad.nonce' },
    });
    assert.equal(malformedCb.statusCode, 401);
    assert.deepEqual(malformedCb.json(), { error: 'invalid_envelope' });
  } finally {
    await app.close();
    await neon.pool.end();
  }
});
