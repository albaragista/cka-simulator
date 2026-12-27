import WebSocket from 'ws';

import { sha256Hex } from '../../src/crypto.ts';
import type { PgClientLike, PgPoolLike, PgQueryResult } from '../../src/neonBoundary.ts';
import type { Environment, NeonSchema } from '../../src/productionBoundary.ts';
import type { Store } from '../../src/store.ts';
import type { PtyProcessLike } from '../../src/terminal.ts';
import { getSharedTestSandboxRuntimeDir } from '../helpers/sandboxRuntimeDir.ts';

export const PROD_ORIGIN = 'https://cka-simulator.just-abay.com';
export const PROD_API_BASE = 'https://api.cka-simulator.just-abay.com';
export const PROD_WS_BASE = 'wss://ws.cka-simulator.just-abay.com';
export const LEGACY_PROD_ORIGIN = 'https://cka-simulator.duckdns.org';

export const PREVIEW_ORIGIN = 'https://cka-sigma.vercel.app';
export const PREVIEW_ALT_ORIGIN = 'https://v0-cka-simulator.vercel.app';
export const PREVIEW_API_BASE = 'https://preview-api.cka.example';
export const PREVIEW_WS_BASE = 'wss://preview-ws.cka.example';

export const PROD_NEON_URL = 'postgres://ep-prod-topo.ap-southeast-1.aws.neon.tech/cka_prod?sslmode=verify-full';
export const PREVIEW_NEON_URL = 'postgres://ep-preview-topo.ap-southeast-1.aws.neon.tech/cka_preview?sslmode=verify-full';

// Strictly synthetic 32-char test-only signing secrets (distinct across runner/callback and prod/preview).
export const PROD_RUNNER_SECRET = 'a'.repeat(32);
export const PROD_CALLBACK_SECRET = 'b'.repeat(32);
export const PREVIEW_RUNNER_SECRET = 'c'.repeat(32);
export const PREVIEW_CALLBACK_SECRET = 'd'.repeat(32);

export interface FakeSchemaState {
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
  admin_lab_permissions: Map<string, Record<string, unknown>>;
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
    admin_lab_permissions: new Map(),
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
 * Strictly offline, deterministic PostgreSQL pool double implementing Neon
 * schema isolation, parameterized queries, transactions (BEGIN/COMMIT/ROLLBACK),
 * atomic ON CONFLICT DO NOTHING, and atomic DELETE ... RETURNING.
 *
 * When `expectedSchema` is provided, any query touching another schema throws
 * immediately so Production (`cka_production`) and Preview (`cka_preview`)
 * separation is enforced as a hard invariant.
 */
export class TopologyFakeNeonPgPool implements PgPoolLike {
  readonly expectedSchema?: NeonSchema;
  readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  connectCalls = 0;
  endCalls = 0;
  private schemas = new Map<string, FakeSchemaState>();

  constructor(expectedSchema?: NeonSchema) {
    this.expectedSchema = expectedSchema;
  }

  private assertSchema(schemaName: string): NeonSchema {
    if (schemaName !== 'cka_production' && schemaName !== 'cka_preview') {
      throw new Error(`Unexpected schema in SQL: ${schemaName}`);
    }
    if (this.expectedSchema && schemaName !== this.expectedSchema) {
      throw new Error(`Cross-schema access blocked: expected ${this.expectedSchema}, got ${schemaName}`);
    }
    return schemaName;
  }

  private getSchema(name: NeonSchema): FakeSchemaState {
    this.assertSchema(name);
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
    const sql = rawSql.replace(/\s+/g, ' ').trim();

    if (/^CREATE SCHEMA IF NOT EXISTS "(cka_production|cka_preview)"$/i.test(sql)) {
      const schemaName = this.assertSchema(sql.match(/"(cka_production|cka_preview)"/)![1]!);
      if (!target.has(schemaName)) target.set(schemaName, emptySchemaState());
      return { rows: [], rowCount: 0 };
    }
    if (/^CREATE (TABLE|INDEX) IF NOT EXISTS /i.test(sql)) {
      const match = sql.match(/"(cka_production|cka_preview)"/);
      if (match) this.assertSchema(match[1]!);
      return { rows: [], rowCount: 0 };
    }

    const schemaMatch = sql.match(/"(cka_production|cka_preview)"\."([a-z_]+)"/);
    if (!schemaMatch) {
      throw new Error(`Unsupported SQL in TopologyFakeNeonPgPool: ${sql}`);
    }
    const schemaName = this.assertSchema(schemaMatch[1]!);
    const tableName = schemaMatch[2]! as keyof FakeSchemaState;
    let state = target.get(schemaName);
    if (!state) {
      state = emptySchemaState();
      target.set(schemaName, state);
    }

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
      const [id, title, description, domain, metadata, published, createdAt, updatedAt] = params;
      state.admin_labs.set(String(id), { id, title, description, domain, metadata_json: metadata, published, created_at: createdAt, updated_at: updatedAt });
      return { rows: [], rowCount: 1 };
    }
    if (tableName === 'admin_override_requests' && sql.startsWith('INSERT INTO')) {
      const [id, actor, environment, labId, sessionId, commandHash, blockReason, adminReason, status, expiresAt, tokenHash, confirmedAt, createdAt] = params;
      state.admin_override_requests.set(String(id), { id, actor_account_id: actor, environment, lab_id: labId, session_id: sessionId, command_hash: commandHash, block_reason: blockReason, admin_reason: adminReason, status, expires_at: expiresAt, token_hash: tokenHash, confirmed_at: confirmedAt, created_at: createdAt });
      return { rows: [], rowCount: 1 };
    }
    if (tableName === 'admin_override_requests' && sql.startsWith('UPDATE')) {
      const confirming = sql.includes("SET status='confirmed'");
      const id = String(confirming ? params[2] : params[0]);
      const row = state.admin_override_requests.get(id);
      if (!row) return { rows: [], rowCount: 0 };
      if (confirming) {
        const [tokenHash, confirmedAt] = params;
        if (row.status !== 'pending' || Date.parse(String(row.expires_at)) <= Date.parse(String(confirmedAt))) return { rows: [], rowCount: 0 };
        row.status = 'confirmed'; row.token_hash = tokenHash; row.confirmed_at = confirmedAt;
      } else {
        const [, actor, environment, labId, sessionId, commandHash, now, tokenHash] = params;
        if (row.actor_account_id !== actor || row.environment !== environment || row.lab_id !== labId || row.session_id !== sessionId || row.command_hash !== commandHash || row.status !== 'confirmed' || Date.parse(String(row.expires_at)) <= Date.parse(String(now)) || row.token_hash !== tokenHash) return { rows: [], rowCount: 0 };
        row.status = 'consumed'; row.token_hash = null;
      }
      return { rows: [], rowCount: 1 };
    }
    if (tableName === 'admin_labs' && sql.startsWith('UPDATE')) {
      const id = String(params[params.length - 1]);
      const row = state.admin_labs.get(id);
      if (!row) return { rows: [], rowCount: 0 };
      row.title = params[0] ?? row.title; row.description = params[1] ?? row.description; row.domain = params[2] ?? row.domain;
      row.metadata_json = params[3] ?? row.metadata_json; row.published = params[4] ?? row.published; row.updated_at = params[5];
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('SELECT * FROM')) {
      return {
        rows: Array.from(state[tableName].values()).map((r) => ({ ...r })),
        rowCount: state[tableName].size,
      };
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
          updated_at: updatedAt,
          role,
          banned,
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
          role,
          banned,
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
        state.learner_state.clear();
        return { rows: [], rowCount: 0 };
      }
    }

    return { rows: [], rowCount: 0 };
  }

  async query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>> {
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

  tableRows(schema: NeonSchema, table: keyof FakeSchemaState): Array<Record<string, unknown>> {
    return Array.from(this.getSchema(schema)[table].values()).map((r) => ({ ...r }));
  }

  tableRowCount(schema: NeonSchema, table: keyof FakeSchemaState): number {
    return this.getSchema(schema)[table].size;
  }
}

export interface FakePtyController {
  pty: PtyProcessLike;
  writes: string[];
  resizes: Array<{ cols: number; rows: number }>;
  killed: boolean;
}

export function makeFakePty(options: { initialPrompt?: string } = {}): FakePtyController {
  const writes: string[] = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  let dataHandler: ((data: string) => void) | null = null;
  let exitHandler: ((event: { exitCode: number }) => void) | null = null;
  const controller: FakePtyController = {
    writes,
    resizes,
    killed: false,
    pty: {
      onData(handler) {
        dataHandler = handler;
        if (options.initialPrompt) {
          queueMicrotask(() => {
            if (!controller.killed) dataHandler?.(options.initialPrompt!);
          });
        }
      },
      onExit(handler) {
        exitHandler = handler;
      },
      write(data) {
        writes.push(data);
        dataHandler?.(`echo:${data}`);
      },
      resize(cols, rows) {
        resizes.push({ cols, rows });
      },
      kill() {
        controller.killed = true;
        exitHandler?.({ exitCode: 0 });
      },
    },
  };
  return controller;
}

export function seedAccountSession(
  store: Store,
  input: { providerSub: string; email: string; name: string; rawToken: string },
): { accountId: string; cookie: string } {
  const account = store.upsertAuthAccount({
    providerSub: input.providerSub,
    email: input.email,
    name: input.name,
    pictureUrl: null,
    scopes: 'openid email profile',
    accessTokenEnc: 'enc-access-placeholder',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
  });
  store.createAuthSession({
    id: sha256Hex(input.rawToken),
    accountId: account.id,
    expiresAt: '2030-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });
  return { accountId: account.id, cookie: `cka_session=${input.rawToken}` };
}

export function buildBoundaryEnv(environment: Environment): NodeJS.ProcessEnv {
  if (environment === 'production') {
    return {
      NODE_ENV: 'production',
      CKA_ENVIRONMENT: 'production',
      CKA_PRODUCTION_BOUNDARY: 'true',
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com,peer@example.com',
      CKA_ALLOWED_ORIGINS: PROD_ORIGIN,
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
      CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
    };
  }
  return {
    NODE_ENV: 'production',
    CKA_ENVIRONMENT: 'preview',
    CKA_PREVIEW_MOCK_RUNNER: 'true',
    CKA_PUBLIC_MODE: 'true',
    CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com,peer@example.com',
    CKA_ALLOWED_ORIGINS: `${PREVIEW_ORIGIN},${PREVIEW_ALT_ORIGIN}`,
    CKA_STORAGE_ADAPTER: 'neon',
    NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
    CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
    CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
  };
}

export function expectWsUpgradeRejected(url: string, headers: Record<string, string>): Promise<void> {
  return new Promise((resolveDone, rejectDone) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) rejectDone(err);
      else resolveDone();
    };
    ws.once('open', () => {
      ws.close();
      finish(new Error('Expected WebSocket upgrade to be rejected'));
    });
    ws.once('error', () => finish());
    ws.once('close', () => finish());
  });
}

export function expectWsCloseCode(
  url: string,
  headers: Record<string, string>,
  onOpen?: (ws: WebSocket) => void,
): Promise<number> {
  return new Promise((resolveClose, rejectClose) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => onOpen?.(ws));
    ws.once('close', (code) => resolveClose(code));
    ws.once('error', rejectClose);
  });
}
