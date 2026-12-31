/**
 * Regression & security tests for Item 132 (`fix/backend-drive-sync-hardening`):
 * 1.1 Single-user local SQLite adoption at Google OAuth callback + stale disabled-Drive error clearing
 *     + SEC-27-01 negative adoption guards (public/neon/preview/production/boundary/>1 accounts).
 * 1.2 Scoped `POST /api/sessions` paused-session resume, consistent `attempt.detail.accountId`
 *     stamping (exam & exercise), and FK-safe `attempts.session_id` detachment in `applySyncedData`
 *     (both SQLite `Store` and `NeonBackedStore` with FK-enforcing Postgres simulation).
 * 1.3 `PATCH /api/sync/drive/settings` (`clearError` & `enabled: false`) + CSRF/Auth/validation.
 * 1.4 Structured non-secret `409 SNAPSHOT_CORRUPT` `reason` enum + audit logs + `push` / `upload_local`
 *     overwrite recovery against corrupt JSON, dangling-FK, and legacy foreign-UUID remote snapshots.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadContent } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { getSharedTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';
import { SessionManager } from '../src/sessions.ts';
import { openStore } from '../src/store.ts';
import {
  createNeonBackedStore,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/neonBoundary.ts';
import { registerAuthAndSyncRoutes } from '../src/auth/routes.ts';
import { sha256Base64Url, sha256Hex } from '../src/crypto.ts';
import {
  DRIVE_APPDATA_SCOPE,
  PROFILE_SCOPES,
  type AuthEnvInput,
  type FetchLike,
} from '../src/auth/google.ts';
import {
  buildSnapshot,
  computeSnapshotChecksum,
  DRIVE_SNAPSHOT_FILENAME,
  parseAndVerifySnapshot,
  type SyncSnapshotData,
} from '../src/sync/snapshot.ts';
import type { ClusterClient, GradeReport } from '../src/grader/types.ts';
import type { ClusterHandle, ClusterManagerLike } from '../src/cluster/kind.ts';
import type { PtyProcessLike } from '../src/terminal.ts';
import Fastify from 'fastify';
import WebSocket from 'ws';

const CONTENT = loadContent();
const LOCAL_ORIGIN = 'http://localhost:5173';

const sampleReport: GradeReport = {
  exerciseNumber: 1,
  source: 'authored',
  score: 100,
  passed: 1,
  total: 1,
  results: [
    {
      id: 'c1',
      title: 'pod ready',
      passed: true,
      weight: 1,
      command: 'kubectl get pod web',
      observed: 'Ready',
      expected: 'Ready',
    },
  ],
};

interface MockDriveFile {
  id: string;
  name: string;
  content: string;
  modifiedTime: string;
}

function createMockGoogleCloud(opts: { initialFiles?: Map<string, MockDriveFile> } = {}) {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'hardening-kid-1', use: 'sig', alg: 'RS256' };
  const clientId = 'hardening-test-client.apps.googleusercontent.com';
  const pendingCodes = new Map<string, { nonce: string; codeChallenge: string; scope: string; sub: string; email: string }>();
  const driveFiles = opts.initialFiles ?? new Map<string, MockDriveFile>();
  let fileSeq = 1;
  let mediaDownloadCount = 0;

  function signIdToken(params: { nonce: string; sub: string; email: string; nowMs: number }): string {
    const nowSec = Math.floor(params.nowMs / 1000);
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'hardening-kid-1' })).toString('base64url');
    const p = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: clientId,
        sub: params.sub,
        email: params.email,
        email_verified: true,
        name: 'Hardening Tester',
        picture: 'https://lh3.googleusercontent.com/tester.png',
        nonce: params.nonce,
        iat: nowSec - 5,
        exp: nowSec + 3600,
      }),
    ).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), rsa.privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  }

  function makeFetch(getNowMs: () => number): FetchLike {
    return async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (urlStr === 'https://www.googleapis.com/oauth2/v3/certs') {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' },
        });
      }

      if (urlStr === 'https://oauth2.googleapis.com/token' && method === 'POST') {
        const form = new URLSearchParams(String(init?.body ?? ''));
        if (form.get('grant_type') === 'authorization_code') {
          const code = form.get('code') ?? '';
          const verifier = form.get('code_verifier') ?? '';
          const pending = pendingCodes.get(code);
          assert.ok(pending, `unexpected auth code ${code}`);
          assert.equal(sha256Base64Url(verifier), pending.codeChallenge);
          const grantedScope = pending.scope.includes(DRIVE_APPDATA_SCOPE)
            ? `${PROFILE_SCOPES} ${DRIVE_APPDATA_SCOPE}`
            : PROFILE_SCOPES;
          return new Response(
            JSON.stringify({
              access_token: `ya29.hardening-${randomBytes(6).toString('hex')}`,
              refresh_token: '1//refresh-hardening',
              expires_in: 3600,
              scope: grantedScope,
              token_type: 'Bearer',
              id_token: signIdToken({
                nonce: pending.nonce,
                sub: pending.sub,
                email: pending.email,
                nowMs: getNowMs(),
              }),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('unsupported grant', { status: 400 });
      }

      if (
        url.hostname === 'www.googleapis.com' &&
        (url.pathname.startsWith('/drive/v3/') || url.pathname.startsWith('/upload/drive/v3/'))
      ) {
        if (url.pathname === '/drive/v3/files' && method === 'GET') {
          const files = [...driveFiles.values()].map((f) => ({
            id: f.id,
            name: f.name,
            modifiedTime: f.modifiedTime,
            size: String(Buffer.byteLength(f.content)),
          }));
          return new Response(JSON.stringify({ files }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
          const ct = (init?.headers as Record<string, string>)['content-type'] ?? '';
          const boundary = /boundary=([^\s;]+)/.exec(ct)?.[1];
          assert.ok(boundary);
          const parts = String(init?.body ?? '').split(`--${boundary}`);
          const metaPart = parts[1] ?? '';
          const mediaPart = parts[2] ?? '';
          const metaJson = JSON.parse(metaPart.slice(metaPart.indexOf('\r\n\r\n') + 4).trim());
          const mediaJson = mediaPart.slice(mediaPart.indexOf('\r\n\r\n') + 4).trim();
          const id = `drive-file-${fileSeq++}`;
          const modifiedTime = new Date(getNowMs()).toISOString();
          driveFiles.set(id, { id, name: metaJson.name, content: mediaJson, modifiedTime });
          return new Response(JSON.stringify({ id, name: metaJson.name, modifiedTime }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const patchMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
        if (patchMatch && method === 'PATCH') {
          const id = decodeURIComponent(patchMatch[1]!);
          const existing = driveFiles.get(id);
          if (!existing) return new Response('not found', { status: 404 });
          existing.content = String(init?.body ?? '');
          existing.modifiedTime = new Date(getNowMs()).toISOString();
          return new Response(JSON.stringify({ id, name: existing.name, modifiedTime: existing.modifiedTime }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
        if (fileMatch) {
          const id = decodeURIComponent(fileMatch[1]!);
          const existing = driveFiles.get(id);
          if (!existing) return new Response('not found', { status: 404 });
          if (method === 'GET' && url.searchParams.get('alt') === 'media') {
            mediaDownloadCount += 1;
            return new Response(existing.content, { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (method === 'GET') {
            return new Response(
              JSON.stringify({
                id: existing.id,
                name: existing.name,
                modifiedTime: existing.modifiedTime,
                size: String(Buffer.byteLength(existing.content)),
                trashed: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
        }
      }

      throw new Error(`Unexpected fetch: ${method} ${urlStr}`);
    };
  }

  return {
    clientId,
    pendingCodes,
    driveFiles,
    makeFetch,
    getMediaDownloadCount: () => mediaDownloadCount,
    resetMediaDownloadCount: () => {
      mediaDownloadCount = 0;
    },
  };
}

function createFakeClusterManager(): ClusterManagerLike {
  const clusters = new Set<string>();
  return {
    async create(name: string): Promise<ClusterHandle> {
      clusters.add(name);
      return { name, context: `kind-${name}`, kubeconfig: `/tmp/${name}.kubeconfig` };
    },
    async delete(name: string): Promise<void> {
      clusters.delete(name);
    },
    async list(): Promise<string[]> {
      return [...clusters];
    },
    async exists(name: string): Promise<boolean> {
      return clusters.has(name);
    },
    contextFor: (name: string) => `kind-${name}`,
    kubeconfigFor: (name: string) => `/tmp/${name}.kubeconfig`,
  };
}

function createFakeClusterClient(): ClusterClient {
  return {
    async kubectl() {
      return { code: 0, stdout: 'Ready\n', stderr: '' };
    },
    async shell() {
      return { code: 0, stdout: 'Ready\n', stderr: '' };
    },
  };
}

function createLocalServer(
  cloud: ReturnType<typeof createMockGoogleCloud>,
  opts: {
    authEnvOverrides?: Record<string, string | undefined>;
    initialNow?: string;
    realSessions?: boolean;
    createPty?: () => Promise<PtyProcessLike>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'cka-hardening-'));
  const store = openStore(join(dir, 'simulator.db'));
  const encKey = randomBytes(32).toString('hex');
  const authEnv: AuthEnvInput & Record<string, string | undefined> = {
    GOOGLE_CLIENT_ID: cloud.clientId,
    GOOGLE_CLIENT_SECRET: 'hardening-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: encKey,
    ...opts.authEnvOverrides,
  };
  let nowMs = Date.parse(opts.initialNow ?? '2026-06-15T10:00:00.000Z');
  const fetchFn = cloud.makeFetch(() => nowMs);
  const sessions = opts.realSessions
    ? new SessionManager({
        clusters: createFakeClusterManager(),
        content: CONTENT,
        makeClient: () => createFakeClusterClient(),
        now: () => new Date(nowMs),
        store,
      })
    : ({
        list: () => [],
        get: () => null,
        now: () => new Date(nowMs),
      } as unknown as Parameters<typeof buildServer>[0]['sessions']);

  const app = buildServer({
    content: CONTENT,
    sessions,
    store,
    authEnv,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    fetchFn,
    authNow: () => new Date(nowMs),
    webDistDir: null,
    ...(opts.createPty ? { createPty: opts.createPty } : {}),
  });

  async function loginAs(sub: string, email: string, scope: 'profile' | 'drive' = 'drive') {
    const startRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/start?scope=${scope}&returnTo=/settings`,
    });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(String(startRes.headers.location));
    const state = loc.searchParams.get('state')!;
    const nonce = loc.searchParams.get('nonce')!;
    const codeChallenge = loc.searchParams.get('code_challenge')!;
    const requestedScope = loc.searchParams.get('scope')!;
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, { nonce, codeChallenge, scope: requestedScope, sub, email });

    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    });
    assert.equal(cbRes.statusCode, 302);
    const setCookie = String(cbRes.headers['set-cookie'] ?? '');
    const cookie = setCookie.split(';')[0] ?? '';
    const rawToken = cookie.replace('cka_session=', '');
    const session = store.getAuthSession(sha256Hex(rawToken));
    assert.ok(session, `expected auth session after login for ${email}`);
    return { cookie, accountId: session.accountId, cbRes };
  }

  return {
    app,
    store,
    sessions,
    loginAs,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    async close() {
      await app.close();
      store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// FK-enforcing in-memory Postgres mock for NeonBackedStore detachment tests
// ---------------------------------------------------------------------------

interface FakePgSchema {
  sessions: Map<string, Record<string, unknown>>;
  attempts: Map<string, Record<string, unknown>>;
  question_results: Map<string, Record<string, unknown>>;
  learner_state: Map<string, Record<string, unknown>>;
  oauth_states: Map<string, Record<string, unknown>>;
  auth_accounts: Map<string, Record<string, unknown>>;
  auth_sessions: Map<string, Record<string, unknown>>;
  sync_state: Map<string, Record<string, unknown>>;
  labs: Map<string, Record<string, unknown>>;
  admin_audit_log: Map<string, Record<string, unknown>>;
  admin_labs: Map<string, Record<string, unknown>>;
  admin_override_requests: Map<string, Record<string, unknown>>;
}

function emptyFakePgSchema(): FakePgSchema {
  return {
    sessions: new Map(),
    attempts: new Map(),
    question_results: new Map(),
    learner_state: new Map(),
    oauth_states: new Map(),
    auth_accounts: new Map(),
    auth_sessions: new Map(),
    sync_state: new Map(),
    labs: new Map(),
    admin_audit_log: new Map(),
    admin_labs: new Map(),
    admin_override_requests: new Map(),
  };
}

function cloneFakePgSchemas(src: Map<string, FakePgSchema>): Map<string, FakePgSchema> {
  const out = new Map<string, FakePgSchema>();
  for (const [k, s] of src.entries()) {
    const copy = emptyFakePgSchema();
    for (const table of Object.keys(copy) as Array<keyof FakePgSchema>) {
      for (const [rk, rv] of s[table].entries()) {
        copy[table].set(rk, { ...rv });
      }
    }
    out.set(k, copy);
  }
  return out;
}

class FkEnforcingFakeNeonPgPool implements PgPoolLike {
  readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  private schemas = new Map<string, FakePgSchema>();

  private execSql(
    target: Map<string, FakePgSchema>,
    rawSql: string,
    params: readonly unknown[] = [],
  ): PgQueryResult {
    this.queries.push({ sql: rawSql, params: [...params] });
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    if (/^CREATE (SCHEMA|TABLE|INDEX) IF NOT EXISTS /i.test(sql)) {
      const m = sql.match(/"(cka_production|cka_preview)"/);
      if (m && !target.has(m[1]!)) target.set(m[1]!, emptyFakePgSchema());
      return { rows: [], rowCount: 0 };
    }
    const match = sql.match(/"(cka_production|cka_preview)"\."([a-z_]+)"/);
    if (!match) throw new Error(`Unsupported SQL: ${sql}`);
    const schemaName = match[1]!;
    const tableName = match[2]! as keyof FakePgSchema;
    let state = target.get(schemaName);
    if (!state) {
      state = emptyFakePgSchema();
      target.set(schemaName, state);
    }

    if (sql.startsWith('SELECT * FROM')) {
      return {
        rows: Array.from(state[tableName].values()).map((r) => ({ ...r })),
        rowCount: state[tableName].size,
      };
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
      if (sql.startsWith('DELETE FROM')) {
        const deletingIds = new Set<string>();
        if (sql.includes('WHERE account_id = $1')) {
          const [accountId] = params;
          for (const [k, row] of state.sessions.entries()) {
            if (row.account_id === accountId) deletingIds.add(k);
          }
        } else {
          for (const k of state.sessions.keys()) deletingIds.add(k);
        }
        // Enforce Postgres FK `attempts.session_id REFERENCES sessions(id)` (SQLSTATE 23503)!
        for (const att of state.attempts.values()) {
          if (att.session_id !== null && deletingIds.has(String(att.session_id))) {
            const fkErr = Object.assign(
              new Error(
                `update or delete on table "sessions" violates foreign key constraint "attempts_session_id_fkey" on table "attempts"`,
              ),
              { code: '23503' },
            );
            throw fkErr;
          }
        }
        for (const k of deletingIds) state.sessions.delete(k);
        return { rows: [], rowCount: deletingIds.size };
      }
    }

    if (tableName === 'attempts') {
      if (sql.startsWith('INSERT INTO')) {
        const [id, sessionId, kind, examId, exerciseNumber, title, domain, score, passed, durationMs, startedAt, submittedAt, detail] = params;
        if (sessionId !== null && !state.sessions.has(String(sessionId))) {
          throw Object.assign(new Error('insert violates foreign key constraint "attempts_session_id_fkey"'), {
            code: '23503',
          });
        }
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
      if (sql.startsWith('UPDATE') && sql.includes('SET session_id = NULL')) {
        const [accountId] = params;
        const ownedSessionIds = new Set<string>();
        for (const [k, row] of state.sessions.entries()) {
          if (row.account_id === accountId) ownedSessionIds.add(k);
        }
        let updated = 0;
        for (const att of state.attempts.values()) {
          if (att.session_id !== null && ownedSessionIds.has(String(att.session_id))) {
            att.session_id = null;
            updated += 1;
          }
        }
        return { rows: [], rowCount: updated };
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
          const matching = new Set<string>();
          for (const row of state.attempts.values()) {
            const parsed = JSON.parse(String(row.detail)) as { accountId?: unknown };
            if (parsed.accountId === accountId) matching.add(String(row.id));
          }
          let removed = 0;
          for (const [k, row] of state.question_results.entries()) {
            if (matching.has(String(row.attempt_id))) {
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
    let inTx = false;
    let txSnapshot: Map<string, FakePgSchema> | null = null;
    return {
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<PgQueryResult<R>> => {
        await Promise.resolve();
        const trimmed = sql.trim().toUpperCase();
        if (trimmed === 'BEGIN') {
          inTx = true;
          txSnapshot = cloneFakePgSchemas(this.schemas);
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'COMMIT') {
          if (inTx && txSnapshot) this.schemas = txSnapshot;
          inTx = false;
          txSnapshot = null;
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'ROLLBACK') {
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

  async end(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Scenario 1.1: OAuth callback adoption, stale error clearing & SEC-27-01 guards
// ---------------------------------------------------------------------------

test('1.1: OAuth callback adopts pre-login local SQLite data immediately and clears stale disabled-Drive error', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud);
  try {
    // Seed pre-login ownerless sessions, attempts, question_results, and learner_state
    srv.store.createSession({
      id: 'cb-pre-sess-1',
      kind: 'exercise',
      exerciseNumber: 2,
      status: 'completed',
      clusterName: 'cka-pre-local',
      createdAt: '2026-06-01T08:00:00.000Z',
      updatedAt: '2026-06-01T09:00:00.000Z',
    });
    srv.store.insertAttempt({
      id: 'cb-pre-att-1',
      sessionId: 'cb-pre-sess-1',
      kind: 'exercise',
      exerciseNumber: 2,
      title: 'Pre-login Lab 2',
      score: 100,
      passed: 1,
      submittedAt: '2026-06-01T09:00:00.000Z',
      detail: { total: 1, passedChecks: 1 },
    });
    srv.store.insertQuestionResults('cb-pre-att-1', [
      {
        attemptId: 'cb-pre-att-1',
        questionNumber: 1,
        awarded: 10,
        points: 10,
        score: 100,
        passed: 1,
        report: sampleReport,
        suggestion: null,
      },
    ]);
    srv.store.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2] }, '2026-06-01T09:00:00.000Z');
    srv.store.setLearnerState('study:knowledge_read', ['pods-basics'], '2026-06-01T09:00:00.000Z');
    srv.store.setLearnerState('lab:cb-pre-sess-1:2', { note: 'pre-login note', elapsedMs: 15000 }, '2026-06-01T09:00:00.000Z');
    srv.store.setLearnerState('session:title:cb-pre-sess-1', 'My Pre-Login Lab', '2026-06-01T09:00:00.000Z');
    srv.store.setLearnerState('internal:keep_unowned', { ok: true }, '2026-06-01T09:00:00.000Z');

    // First sign-in (profile scope only — Drive sync is NEVER initialized!)
    const auth1 = await srv.loginAs('sub-cb-owner', 'cb-owner@example.com', 'profile');

    // All pre-login rows are immediately adopted at OAuth callback!
    assert.equal(srv.store.getSession('cb-pre-sess-1')?.accountId, auth1.accountId);
    assert.equal((srv.store.getAttempt('cb-pre-att-1')?.detail as { accountId?: string }).accountId, auth1.accountId);
    assert.deepEqual(srv.store.getLearnerState(`account:${auth1.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2],
    });
    assert.deepEqual(srv.store.getLearnerState(`account:${auth1.accountId}:study:knowledge_read`), ['pods-basics']);
    assert.deepEqual(srv.store.getLearnerState(`account:${auth1.accountId}:lab:cb-pre-sess-1:2`), {
      note: 'pre-login note',
      elapsedMs: 15000,
    });
    assert.equal(srv.store.getLearnerState(`account:${auth1.accountId}:session:title:cb-pre-sess-1`), 'My Pre-Login Lab');
    // Unprefixed allowlisted keys migrated & deleted; internal key untouched
    assert.equal(srv.store.getLearnerState('study:progress'), null);
    assert.equal(srv.store.getLearnerState('study:knowledge_read'), null);
    assert.deepEqual(srv.store.getLearnerState('internal:keep_unowned'), { ok: true });

    // Authenticated endpoints immediately see the adopted data without calling /api/sync/drive/init!
    const histRes = await srv.app.inject({ method: 'GET', url: '/api/history', headers: { cookie: auth1.cookie } });
    assert.equal(histRes.statusCode, 200);
    assert.equal(histRes.json().length, 1);
    assert.equal(histRes.json()[0].id, 'cb-pre-att-1');

    // Seed a stale error on disabled Drive sync_state (driveEnabled = 0, driveFileId preserved)
    srv.store.upsertSyncState(auth1.accountId, {
      driveEnabled: 0,
      driveFileId: 'drive-file-keep-me',
      lastSyncedAt: '2026-06-10T00:00:00.000Z',
      lastStatus: 'error',
      lastError: 'Stale error from earlier failed init',
    });

    // Re-authenticating via OAuth callback clears stale disabled-Drive error cleanly
    const auth2 = await srv.loginAs('sub-cb-owner', 'cb-owner@example.com', 'drive');
    const syncStateAfter = srv.store.getSyncState(auth2.accountId)!;
    assert.equal(syncStateAfter.driveEnabled, 0);
    assert.equal(syncStateAfter.lastStatus, 'idle');
    assert.equal(syncStateAfter.lastError, null);
    assert.equal(syncStateAfter.driveFileId, 'drive-file-keep-me');
    assert.equal(syncStateAfter.lastSyncedAt, '2026-06-10T00:00:00.000Z');
    assert.ok(srv.store.getAuthAccount(auth2.accountId)?.accessTokenEnc);
    assert.deepEqual(srv.store.getLearnerState(`account:${auth2.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2],
    });

    // When driveEnabled === 1, callback does NOT silently clear an active Drive sync error
    srv.store.upsertSyncState(auth2.accountId, {
      driveEnabled: 1,
      lastStatus: 'error',
      lastError: 'Active sync conflict',
    });
    await srv.loginAs('sub-cb-owner', 'cb-owner@example.com', 'drive');
    const syncStateActive = srv.store.getSyncState(auth2.accountId)!;
    assert.equal(syncStateActive.driveEnabled, 1);
    assert.equal(syncStateActive.lastStatus, 'error');
    assert.equal(syncStateActive.lastError, 'Active sync conflict');
  } finally {
    await srv.close();
  }
});

test('1.1 (Neon): OAuth callback clears stale disabled-Drive error and flushes to Neon without adopting unowned rows', async () => {
  const cloud = createMockGoogleCloud();
  const pool = new FkEnforcingFakeNeonPgPool();
  const neon = createNeonBackedStore(pool, 'cka_production');
  const encKey = randomBytes(32).toString('hex');
  const nowMs = Date.parse('2026-06-15T10:00:00.000Z');
  const neonAuthEnv: AuthEnvInput & Record<string, string | undefined> = {
    GOOGLE_CLIENT_ID: cloud.clientId,
    GOOGLE_CLIENT_SECRET: 'hardening-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: encKey,
    CKA_PUBLIC_MODE: 'true',
    CKA_STORAGE_ADAPTER: 'neon',
    CKA_ENVIRONMENT: 'production',
    CKA_AUTH_ALLOWED_EMAILS: 'neon-user@example.com',
  };
  const app = buildServer({
    content: CONTENT,
    sessions: { list: () => [], get: () => null, now: () => new Date(nowMs) } as unknown as Parameters<typeof buildServer>[0]['sessions'],
    store: neon.store,
    neonStoreSync: neon.sync,
    authEnv: neonAuthEnv,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    fetchFn: cloud.makeFetch(() => nowMs),
    authNow: () => new Date(nowMs),
    webDistDir: null,
  });

  async function loginNeon() {
    const startRes = await app.inject({ method: 'GET', url: '/api/auth/google/start?scope=drive&returnTo=/settings' });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(String(startRes.headers.location));
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, {
      nonce: loc.searchParams.get('nonce')!,
      codeChallenge: loc.searchParams.get('code_challenge')!,
      scope: loc.searchParams.get('scope')!,
      sub: 'sub-neon-stale',
      email: 'neon-user@example.com',
    });
    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(loc.searchParams.get('state')!)}`,
    });
    assert.equal(cbRes.statusCode, 302);
    const cookie = String(cbRes.headers['set-cookie'] ?? '').split(';')[0]!;
    await neon.sync.ensureHydrated();
    const sess = neon.store.getAuthSession(sha256Hex(cookie.replace('cka_session=', '')))!;
    return { cookie, accountId: sess.accountId };
  }

  try {
    const first = await loginNeon();
    // Seed an unowned session + stale error on disabled Drive sync_state in Neon
    await neon.sync.runWithRequest(async () => {
      await neon.sync.ensureHydrated();
      neon.store.createSession({
        id: 'neon-ownerless',
        accountId: null,
        kind: 'exercise',
        exerciseNumber: 1,
        status: 'completed',
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      });
      neon.store.upsertSyncState(first.accountId, {
        driveEnabled: 0,
        driveFileId: 'neon-file-1',
        lastStatus: 'error',
        lastError: 'Stale Neon disabled-drive error',
      });
      await neon.sync.flush();
    });

    // Second OAuth callback clears stale error AND flushes to Postgres, while keeping ownerless row unowned
    const second = await loginNeon();
    const sessRes = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: second.cookie } });
    assert.equal(sessRes.statusCode, 200);
    assert.equal(sessRes.json().drive.enabled, false);
    assert.equal(sessRes.json().drive.lastStatus, 'idle');
    assert.equal(sessRes.json().drive.lastError, null);

    // Hydrate a fresh Neon store from the same pool to confirm flush persisted to Postgres
    const verify = createNeonBackedStore(pool, 'cka_production');
    await verify.sync.ensureHydrated();
    const persistedState = verify.store.getSyncState(second.accountId)!;
    assert.equal(persistedState.lastStatus, 'idle');
    assert.equal(persistedState.lastError, null);
    assert.equal(persistedState.driveFileId, 'neon-file-1');
    assert.equal(verify.store.getSession('neon-ownerless')?.accountId, null);
    verify.store.close();
  } finally {
    await app.close();
    neon.store.close();
  }
});

test('1.1 SEC-27-01 negative guards: OAuth callback NEVER adopts account_id IS NULL rows in public/neon/preview/production/boundary/multi-account modes', async () => {
  const cases: Array<{
    name: string;
    authEnvOverrides?: Record<string, string | undefined>;
    preRegisterSecondAccount?: boolean;
  }> = [
    {
      name: 'CKA_PUBLIC_MODE=true',
      authEnvOverrides: { CKA_PUBLIC_MODE: 'true', CKA_AUTH_ALLOWED_EMAILS: 'u1@example.com' },
    },
    {
      name: 'CKA_STORAGE_ADAPTER=neon',
      authEnvOverrides: { CKA_STORAGE_ADAPTER: 'neon' },
    },
    {
      name: 'CKA_ENVIRONMENT=preview',
      authEnvOverrides: { CKA_ENVIRONMENT: 'preview' },
    },
    {
      name: 'CKA_ENVIRONMENT=production',
      authEnvOverrides: { CKA_ENVIRONMENT: 'production' },
    },
    {
      name: 'CKA_PRODUCTION_BOUNDARY=true',
      authEnvOverrides: { CKA_PRODUCTION_BOUNDARY: 'true' },
    },
    {
      name: '> 1 auth_accounts in SQLite',
      preRegisterSecondAccount: true,
    },
  ];

  for (const tc of cases) {
    const cloud = createMockGoogleCloud();
    const srv = createLocalServer(cloud, { authEnvOverrides: tc.authEnvOverrides });
    try {
      if (tc.preRegisterSecondAccount) {
        await srv.loginAs('sub-existing-other', 'other@example.com', 'profile');
      }

      srv.store.createSession({
        id: 'sec27-unowned-sess',
        kind: 'exercise',
        exerciseNumber: 1,
        status: 'completed',
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      });
      srv.store.insertAttempt({
        id: 'sec27-unowned-att',
        sessionId: 'sec27-unowned-sess',
        kind: 'exercise',
        exerciseNumber: 1,
        title: 'Unowned Attempt',
        score: 80,
        passed: 1,
        submittedAt: '2026-06-01T00:00:00.000Z',
        detail: {},
      });
      srv.store.setLearnerState('study:progress', { pathId: 'foundations', done: [1] });

      const auth = await srv.loginAs('sub-sec27-u1', 'u1@example.com', 'drive');
      assert.equal(srv.store.getSession('sec27-unowned-sess')?.accountId, null, `${tc.name}: session must stay unowned`);
      assert.equal(
        (srv.store.getAttempt('sec27-unowned-att')?.detail as { accountId?: unknown }).accountId,
        undefined,
        `${tc.name}: attempt must stay unowned`,
      );
      assert.deepEqual(
        srv.store.getLearnerState('study:progress'),
        { pathId: 'foundations', done: [1] },
        `${tc.name}: learner_state must stay unprefixed`,
      );
      assert.equal(
        srv.store.getLearnerState(`account:${auth.accountId}:study:progress`),
        null,
        `${tc.name}: account namespace must not receive unowned learner_state`,
      );
    } finally {
      await srv.close();
    }
  }
});

// ---------------------------------------------------------------------------
// Scenario 1.2: Scoped paused-session resume, consistent detail.accountId & FK detachment
// ---------------------------------------------------------------------------

test('1.2: POST /api/sessions scopes paused-session resume to authenticated owner and stamps attempt.detail.accountId consistently', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud, {
    realSessions: true,
    authEnvOverrides: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'alice@example.com,bob@example.com',
    },
  });
  try {
    const alice = await srv.loginAs('sub-alice', 'alice@example.com', 'profile');
    const bob = await srv.loginAs('sub-bob', 'bob@example.com', 'profile');

    // Create an unowned (account_id IS NULL) paused session for exercise 1
    const unowned = await srv.sessions.create({ exerciseNumber: 1 });
    await srv.sessions.pause(unowned.id);
    assert.equal(srv.store.getSession(unowned.id)?.accountId, null);
    assert.equal(srv.store.getSession(unowned.id)?.status, 'paused');

    // Create Bob's owned paused session for exercise 1
    const bobSession = await srv.sessions.create({ exerciseNumber: 1, accountId: bob.accountId });
    await srv.sessions.pause(bobSession.id);
    assert.equal(srv.store.getSession(bobSession.id)?.accountId, bob.accountId);

    // Alice with resumeOnly=true must NOT match unowned or Bob's paused session -> 404
    const aliceResumeOnly = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { exerciseNumber: 1, resumeOnly: true },
    });
    assert.equal(aliceResumeOnly.statusCode, 404);

    // Alice calling POST /api/sessions { exerciseNumber: 1 } spawns her OWN new session (201), NOT unowned or Bob's!
    const aliceCreate = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(aliceCreate.statusCode, 201);
    const aliceSessId = (aliceCreate.json() as { id: string }).id;
    assert.notEqual(aliceSessId, unowned.id);
    assert.notEqual(aliceSessId, bobSession.id);
    assert.equal(srv.store.getSession(aliceSessId)?.accountId, alice.accountId);

    // Pause Alice's session, then POST /api/sessions { exerciseNumber: 1 } resumes Alice's OWN session (200)
    await srv.sessions.pause(aliceSessId);
    const aliceResume = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(aliceResume.statusCode, 200);
    assert.equal((aliceResume.json() as { id: string }).id, aliceSessId);

    // Grading Alice's exercise session stamps detail.accountId === alice.accountId
    const gradeRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${aliceSessId}/grade`,
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(gradeRes.statusCode, 200);
    const exAttempt = srv.store.getAttemptRows().find((a) => a.sessionId === aliceSessId);
    assert.ok(exAttempt);
    assert.equal((exAttempt.detail as { accountId?: string }).accountId, alice.accountId);

    // Submitting a timed exam session stamps detail.accountId consistently for Alice
    const firstMock = CONTENT.mockExams[0]!;
    const examStart = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { examId: firstMock.id, durationMinutes: 120 },
    });
    assert.equal(examStart.statusCode, 201);
    const examSessId = (examStart.json() as { id: string }).id;
    const submitRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${examSessId}/submit`,
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { reason: 'manual' },
    });
    assert.equal(submitRes.statusCode, 200);
    const examAttemptId = (submitRes.json() as { attemptId: string | null }).attemptId;
    assert.ok(examAttemptId);
    assert.equal(
      (srv.store.getAttempt(examAttemptId)?.detail as { accountId?: string }).accountId,
      alice.accountId,
    );
  } finally {
    await srv.close();
  }
});

test('1.2: applySyncedData with canAdoptUnowned=false detaches non-matching attempts.session_id before deleting sessions (SQLite & FK-enforcing Neon)', async () => {
  // 1. SQLite Store
  const dir = mkdtempSync(join(tmpdir(), 'cka-fk-detach-sqlite-'));
  const sqliteStore = openStore(join(dir, 'fk.db'));
  try {
    const acctA = sqliteStore.upsertAuthAccount({
      providerSub: 'fk-a',
      email: 'a@example.com',
      name: 'A',
      pictureUrl: null,
      scopes: PROFILE_SCOPES,
      accessTokenEnc: 'enc-a',
      refreshTokenEnc: null,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    const acctB = sqliteStore.upsertAuthAccount({
      providerSub: 'fk-b',
      email: 'b@example.com',
      name: 'B',
      pictureUrl: null,
      scopes: PROFILE_SCOPES,
      accessTokenEnc: 'enc-b',
      refreshTokenEnc: null,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });

    sqliteStore.createSession({
      id: 'S_A_OLD',
      accountId: acctA.id,
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
    // Cross-owner & unowned legacy attempts referencing S_A_OLD
    sqliteStore.insertAttempt({
      id: 'ATT_UNOWNED_REF',
      sessionId: 'S_A_OLD',
      kind: 'exercise',
      exerciseNumber: 1,
      title: 'Unowned attempt referencing S_A_OLD',
      score: 70,
      passed: 1,
      submittedAt: '2026-06-01T00:05:00.000Z',
      detail: {},
    });
    sqliteStore.insertAttempt({
      id: 'ATT_B_REF',
      sessionId: 'S_A_OLD',
      kind: 'exercise',
      exerciseNumber: 1,
      title: 'Foreign attempt referencing S_A_OLD',
      score: 85,
      passed: 1,
      submittedAt: '2026-06-01T00:06:00.000Z',
      detail: { accountId: acctB.id },
    });

    // applySyncedData for acctA with adoptUnownedLocal=false must NOT fail with SQLite FK constraint!
    sqliteStore.applySyncedData({
      mode: 'replace',
      accountId: acctA.id,
      adoptUnownedLocal: false,
      sessions: [
        {
          id: 'S_A_NEW',
          kind: 'exercise',
          examId: null,
          exerciseNumber: 2,
          status: 'completed',
          createdAt: '2026-06-02T00:00:00.000Z',
          startedAt: null,
          finishedAt: null,
          updatedAt: '2026-06-02T00:00:00.000Z',
        },
      ],
      attempts: [],
      questionResults: [],
      learnerState: [],
    });

    assert.equal(sqliteStore.getSession('S_A_OLD'), null);
    assert.equal(sqliteStore.getSession('S_A_NEW')?.accountId, acctA.id);
    // Non-matching attempts were detached to session_id = NULL without being deleted or adopted!
    assert.equal(sqliteStore.getAttempt('ATT_UNOWNED_REF')?.sessionId, null);
    assert.equal((sqliteStore.getAttempt('ATT_UNOWNED_REF')?.detail as { accountId?: unknown }).accountId, undefined);
    assert.equal(sqliteStore.getAttempt('ATT_B_REF')?.sessionId, null);
    assert.equal((sqliteStore.getAttempt('ATT_B_REF')?.detail as { accountId?: string }).accountId, acctB.id);
  } finally {
    sqliteStore.close();
  }

  // 2. NeonBackedStore with FK-enforcing Postgres mock (throws 23503 if DELETE FROM sessions runs before UPDATE attempts)
  const pgPool = new FkEnforcingFakeNeonPgPool();
  const neon = createNeonBackedStore(pgPool, 'cka_production');
  try {
    const acctA = neon.store.upsertAuthAccount({
      providerSub: 'pg-fk-a',
      email: 'pga@example.com',
      name: 'PGA',
      pictureUrl: null,
      scopes: PROFILE_SCOPES,
      accessTokenEnc: 'enc-a',
      refreshTokenEnc: null,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    const acctB = neon.store.upsertAuthAccount({
      providerSub: 'pg-fk-b',
      email: 'pgb@example.com',
      name: 'PGB',
      pictureUrl: null,
      scopes: PROFILE_SCOPES,
      accessTokenEnc: 'enc-b',
      refreshTokenEnc: null,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    neon.store.createSession({
      id: 'PG_S_A_OLD',
      accountId: acctA.id,
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
    neon.store.insertAttempt({
      id: 'PG_ATT_UNOWNED_REF',
      sessionId: 'PG_S_A_OLD',
      kind: 'exercise',
      exerciseNumber: 1,
      title: 'Neon unowned ref',
      score: 70,
      passed: 1,
      submittedAt: '2026-06-01T00:05:00.000Z',
      detail: {},
    });
    neon.store.insertAttempt({
      id: 'PG_ATT_B_REF',
      sessionId: 'PG_S_A_OLD',
      kind: 'exercise',
      exerciseNumber: 1,
      title: 'Neon foreign ref',
      score: 85,
      passed: 1,
      submittedAt: '2026-06-01T00:06:00.000Z',
      detail: { accountId: acctB.id },
    });
    await neon.sync.flush();

    neon.store.applySyncedData({
      mode: 'replace',
      accountId: acctA.id,
      sessions: [
        {
          id: 'PG_S_A_NEW',
          kind: 'exercise',
          examId: null,
          exerciseNumber: 2,
          status: 'completed',
          createdAt: '2026-06-02T00:00:00.000Z',
          startedAt: null,
          finishedAt: null,
          updatedAt: '2026-06-02T00:00:00.000Z',
        },
      ],
      attempts: [],
      questionResults: [],
      learnerState: [],
    });
    // Flush executes queued Postgres SQL; FkEnforcingFakeNeonPgPool throws 23503 if UPDATE wasn't queued before DELETE!
    await neon.sync.flush();

    const fresh = createNeonBackedStore(pgPool, 'cka_production');
    await fresh.sync.ensureHydrated();
    assert.equal(fresh.store.getSession('PG_S_A_OLD'), null);
    assert.equal(fresh.store.getSession('PG_S_A_NEW')?.accountId, acctA.id);
    assert.equal(fresh.store.getAttempt('PG_ATT_UNOWNED_REF')?.sessionId, null);
    assert.equal(fresh.store.getAttempt('PG_ATT_B_REF')?.sessionId, null);
    assert.equal((fresh.store.getAttempt('PG_ATT_B_REF')?.detail as { accountId?: string }).accountId, acctB.id);
    fresh.store.close();
  } finally {
    neon.store.close();
  }
});

// ---------------------------------------------------------------------------
// Scenario 1.3: PATCH /api/sync/drive/settings clearError & enabled: false + CSRF/Auth
// ---------------------------------------------------------------------------

test('1.3: PATCH /api/sync/drive/settings supports clearError & enabled: false, validates types, and enforces Auth + CSRF', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud);
  try {
    // Unauthenticated with valid Origin -> 401
    const unauth = await srv.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { origin: LOCAL_ORIGIN },
      payload: { clearError: true },
    });
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.json().error, 'UNAUTHORIZED');
    assert.equal(unauth.headers['cache-control'], 'no-store');

    const auth = await srv.loginAs('sub-settings', 'settings@example.com', 'drive');
    const tokensBefore = srv.store.getAuthAccount(auth.accountId)!.accessTokenEnc;
    srv.store.setLearnerState(`account:${auth.accountId}:study:progress`, { pathId: 'foundations', done: [1, 2] });
    srv.store.upsertSyncState(auth.accountId, {
      driveEnabled: 1,
      autoSync: 1,
      driveFileId: 'drive-file-settings-1',
      lastSyncedAt: '2026-06-14T12:00:00.000Z',
      lastStatus: 'error',
      lastError: 'Remote snapshot failed integrity constraints',
    });

    // Cross-origin CSRF -> 403
    const evilCsrf = await srv.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie: auth.cookie, origin: 'https://evil.example' },
      payload: { clearError: true },
    });
    assert.equal(evilCsrf.statusCode, 403);
    assert.equal(evilCsrf.json().error, 'CSRF_FORBIDDEN');

    // Empty body or invalid boolean types -> 400 INVALID_SETTINGS
    for (const badPayload of [{}, { clearError: 'yes' }, { enabled: 1 }, { autoSync: 'true' }]) {
      const bad = await srv.app.inject({
        method: 'PATCH',
        url: '/api/sync/drive/settings',
        headers: { cookie: auth.cookie, origin: LOCAL_ORIGIN },
        payload: badPayload,
      });
      assert.equal(bad.statusCode, 400, `expected 400 for ${JSON.stringify(badPayload)}`);
      assert.equal(bad.json().error, 'INVALID_SETTINGS');
    }

    // clearError: false leaves error state untouched
    const noClear = await srv.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie: auth.cookie, origin: LOCAL_ORIGIN },
      payload: { clearError: false },
    });
    assert.equal(noClear.statusCode, 200);
    assert.equal(noClear.json().drive.lastStatus, 'error');
    assert.equal(noClear.json().drive.lastError, 'Remote snapshot failed integrity constraints');

    // clearError: true resets lastStatus='idle' and lastError=null while keeping enabled=true, tokens, fileId, and progress intact
    const clearRes = await srv.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie: auth.cookie, origin: LOCAL_ORIGIN },
      payload: { clearError: true },
    });
    assert.equal(clearRes.statusCode, 200);
    assert.equal(clearRes.headers['cache-control'], 'no-store');
    assert.equal(clearRes.json().drive.enabled, true);
    assert.equal(clearRes.json().drive.autoSync, true);
    assert.equal(clearRes.json().drive.lastStatus, 'idle');
    assert.equal(clearRes.json().drive.lastError, null);
    assert.equal(srv.store.getSyncState(auth.accountId)?.driveFileId, 'drive-file-settings-1');
    assert.equal(srv.store.getSyncState(auth.accountId)?.lastSyncedAt, '2026-06-14T12:00:00.000Z');
    assert.equal(srv.store.getAuthAccount(auth.accountId)?.accessTokenEnc, tokensBefore);
    assert.deepEqual(srv.store.getLearnerState(`account:${auth.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2],
    });

    // Seed another error, then PATCH { enabled: false } clears lastError=null & lastStatus='idle' too
    srv.store.upsertSyncState(auth.accountId, {
      lastStatus: 'error',
      lastError: 'Another sync error',
    });
    const disableRes = await srv.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie: auth.cookie, origin: LOCAL_ORIGIN },
      payload: { enabled: false },
    });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(disableRes.json().drive.enabled, false);
    assert.equal(disableRes.json().drive.lastStatus, 'idle');
    assert.equal(disableRes.json().drive.lastError, null);
    assert.equal(srv.store.getSyncState(auth.accountId)?.driveFileId, 'drive-file-settings-1');
    assert.equal(srv.store.getAuthAccount(auth.accountId)?.accessTokenEnc, tokensBefore);
    assert.deepEqual(srv.store.getLearnerState(`account:${auth.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2],
    });
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenario 1.4: Structured 409 reason enum, audit logs & push/upload_local overwrite recovery
// ---------------------------------------------------------------------------

test('1.4: 409 SNAPSHOT_CORRUPT returns closed non-secret reason enum + audit log, and push / upload_local overwrite corrupt remote snapshots cleanly', async () => {
  const auditLogs: Array<Record<string, unknown>> = [];
  const cloud = createMockGoogleCloud();
  const dir = mkdtempSync(join(tmpdir(), 'cka-409-reasons-'));
  const store = openStore(join(dir, 'reasons.db'));
  const encKey = randomBytes(32).toString('hex');
  const nowMs = Date.parse('2026-06-15T10:00:00.000Z');
  const app = Fastify({ logger: false });
  registerAuthAndSyncRoutes(app, {
    store,
    authEnv: {
      GOOGLE_CLIENT_ID: cloud.clientId,
      GOOGLE_CLIENT_SECRET: 'hardening-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
      CKA_TOKEN_ENCRYPTION_KEY: encKey,
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'victim@example.com,owner@example.com',
    },
    fetchFn: cloud.makeFetch(() => nowMs),
    now: () => new Date(nowMs),
    observability: {
      emitAuditLog: (record) => auditLogs.push(record),
    },
  });

  async function loginAs(sub: string, email: string) {
    const startRes = await app.inject({ method: 'GET', url: '/api/auth/google/start?scope=drive&returnTo=/settings' });
    const loc = new URL(String(startRes.headers.location));
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, {
      nonce: loc.searchParams.get('nonce')!,
      codeChallenge: loc.searchParams.get('code_challenge')!,
      scope: loc.searchParams.get('scope')!,
      sub,
      email,
    });
    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(loc.searchParams.get('state')!)}`,
    });
    const cookie = String(cbRes.headers['set-cookie'] ?? '').split(';')[0]!;
    const accountId = store.getAuthSession(sha256Hex(cookie.replace('cka_session=', '')))!.accountId;
    return { cookie, accountId };
  }

  try {
    const owner = await loginAs('sub-owner-132', 'owner@example.com');
    const foreignSub = 'sub-secret-foreign-99999';
    const foreignEmail = 'victim@example.com';
    const foreign = await loginAs(foreignSub, foreignEmail);

    // Seed valid local progress for owner
    store.createSession({
      id: 'owner-local-sess-1',
      accountId: owner.accountId,
      kind: 'exercise',
      exerciseNumber: 3,
      status: 'completed',
      createdAt: '2026-06-10T00:00:00.000Z',
      updatedAt: '2026-06-10T01:00:00.000Z',
    });
    store.setLearnerState(`account:${owner.accountId}:study:progress`, { pathId: 'foundations', done: [1, 2, 3] });

    // Seed a session owned by foreign account (for local PK collision test)
    store.createSession({
      id: 'foreign-pk-sess',
      accountId: foreign.accountId,
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: '2026-06-10T00:00:00.000Z',
      updatedAt: '2026-06-10T01:00:00.000Z',
    });
    // Seed an ownerless session (for ownerless collision when allowUnownedLocal === false)
    store.createSession({
      id: 'ownerless-pk-sess',
      accountId: null,
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: '2026-06-10T00:00:00.000Z',
      updatedAt: '2026-06-10T01:00:00.000Z',
    });

    const setRemoteFile = (content: string) => {
      cloud.driveFiles.set('drive-corrupt-1', {
        id: 'drive-corrupt-1',
        name: DRIVE_SNAPSHOT_FILENAME,
        content,
        modifiedTime: '2026-06-15T09:00:00.000Z',
      });
    };

    const assertZeroSecrets = (bodyStr: string) => {
      assert.ok(!bodyStr.includes(foreign.accountId), 'must not leak foreign accountId UUID');
      assert.ok(!bodyStr.includes(foreignSub), 'must not leak foreign google sub');
      assert.ok(!bodyStr.includes(foreignEmail), 'must not leak foreign email');
      assert.ok(!/SELECT |DELETE |INSERT |UPDATE |SQLITE/i.test(bodyStr), 'must not leak SQL internals');
    };

    // (1) CHECKSUM_OR_SCHEMA_INVALID: corrupt JSON & checksum mismatch
    setRemoteFile('{not valid json');
    const badJsonRes = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: owner.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(badJsonRes.statusCode, 409);
    assert.equal(badJsonRes.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(badJsonRes.json().reason, 'CHECKSUM_OR_SCHEMA_INVALID');
    assertZeroSecrets(badJsonRes.body);
    assert.equal(auditLogs.at(-1)?.reason, 'CHECKSUM_OR_SCHEMA_INVALID');

    // (2) FOREIGN_ACCOUNT_CONFLICT: remote snapshot stamped with foreign account
    const foreignStampedSnap = buildSnapshot(
      {
        sessions: [
          {
            accountId: `google:${foreignSub}`,
            id: 'foreign-remote-sess',
            kind: 'exercise',
            examId: null,
            exerciseNumber: 5,
            status: 'completed',
            createdAt: '2026-06-01T00:00:00.000Z',
            startedAt: null,
            finishedAt: null,
            updatedAt: '2026-06-01T00:00:00.000Z',
          },
        ],
        attempts: [],
        questionResults: [],
        learnerState: [],
      },
      '2026-06-15T09:00:00.000Z',
    );
    setRemoteFile(JSON.stringify(foreignStampedSnap));
    const foreignRes = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: owner.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(foreignRes.statusCode, 409);
    assert.equal(foreignRes.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(foreignRes.json().reason, 'FOREIGN_ACCOUNT_CONFLICT');
    assertZeroSecrets(foreignRes.body);
    assert.equal(auditLogs.at(-1)?.reason, 'FOREIGN_ACCOUNT_CONFLICT');

    // (2b) FOREIGN_ACCOUNT_CONFLICT: local PK collision with foreign-owned row
    const pkForeignData: SyncSnapshotData = {
      sessions: [
        {
          id: 'foreign-pk-sess',
          kind: 'exercise',
          examId: null,
          exerciseNumber: 1,
          status: 'completed',
          createdAt: '2026-06-01T00:00:00.000Z',
          startedAt: null,
          finishedAt: null,
          updatedAt: '2026-06-01T00:00:00.000Z',
        },
      ],
      attempts: [],
      questionResults: [],
      learnerState: [],
    };
    setRemoteFile(
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: '2026-06-15T09:00:00.000Z',
        checksumSha256: computeSnapshotChecksum(pkForeignData),
        data: pkForeignData,
      }),
    );
    const pkForeignRes = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: owner.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'merge' },
    });
    assert.equal(pkForeignRes.statusCode, 409);
    assert.equal(pkForeignRes.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(pkForeignRes.json().reason, 'FOREIGN_ACCOUNT_CONFLICT');
    assertZeroSecrets(pkForeignRes.body);

    // (3a) SNAPSHOT_INTEGRITY_CONFLICT: dangling attempt.sessionId
    const danglingFkSnap = buildSnapshot(
      {
        sessions: [],
        attempts: [
          {
            id: 'att-dangling',
            sessionId: 'non-existent-session',
            kind: 'exercise',
            examId: null,
            exerciseNumber: 1,
            title: 'Broken FK',
            domain: null,
            score: 100,
            passed: 1,
            durationMs: 1000,
            startedAt: null,
            submittedAt: '2026-06-15T09:00:00.000Z',
            detail: {},
          },
        ],
        questionResults: [],
        learnerState: [],
      },
      '2026-06-15T09:00:00.000Z',
    );
    setRemoteFile(JSON.stringify(danglingFkSnap));
    const danglingRes = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: owner.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(danglingRes.statusCode, 409);
    assert.equal(danglingRes.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(danglingRes.json().reason, 'SNAPSHOT_INTEGRITY_CONFLICT');
    assertZeroSecrets(danglingRes.body);
    assert.equal(auditLogs.at(-1)?.reason, 'SNAPSHOT_INTEGRITY_CONFLICT');

    // (3b) SNAPSHOT_INTEGRITY_CONFLICT: ownerless local collision when allowUnownedLocal === false
    const ownerlessCollideData: SyncSnapshotData = {
      sessions: [
        {
          id: 'ownerless-pk-sess',
          kind: 'exercise',
          examId: null,
          exerciseNumber: 1,
          status: 'completed',
          createdAt: '2026-06-01T00:00:00.000Z',
          startedAt: null,
          finishedAt: null,
          updatedAt: '2026-06-01T00:00:00.000Z',
        },
      ],
      attempts: [],
      questionResults: [],
      learnerState: [],
    };
    setRemoteFile(
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: '2026-06-15T09:00:00.000Z',
        checksumSha256: computeSnapshotChecksum(ownerlessCollideData),
        data: ownerlessCollideData,
      }),
    );
    const ownerlessRes = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: owner.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(ownerlessRes.statusCode, 409);
    assert.equal(ownerlessRes.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(ownerlessRes.json().reason, 'SNAPSHOT_INTEGRITY_CONFLICT');
    assertZeroSecrets(ownerlessRes.body);

    // (4) Overwrite recovery via upload_local AND push against ALL 3 broken remote shapes:
    //     corrupt JSON, dangling-FK snapshot, and legacy pre-PR-#27 foreign-UUID snapshot!
    const legacyForeignUuidSnap = buildSnapshot(
      {
        sessions: [
          {
            accountId: '00000000-1111-2222-3333-444444444444',
            id: 'legacy-uuid-sess',
            kind: 'exercise',
            examId: null,
            exerciseNumber: 1,
            status: 'completed',
            createdAt: '2026-05-01T00:00:00.000Z',
            startedAt: null,
            finishedAt: null,
            updatedAt: '2026-05-01T00:00:00.000Z',
          },
        ],
        attempts: [],
        questionResults: [],
        learnerState: [],
      },
      '2026-05-01T00:00:00.000Z',
    );

    const brokenPayloads = [
      { label: 'corrupt JSON', raw: '{corrupt-json' },
      { label: 'dangling FK', raw: JSON.stringify(danglingFkSnap) },
      { label: 'legacy foreign-UUID', raw: JSON.stringify(legacyForeignUuidSnap) },
    ];

    for (const broken of brokenPayloads) {
      // Recovery via POST /api/sync/drive/init { strategy: 'upload_local' }
      setRemoteFile(broken.raw);
      cloud.resetMediaDownloadCount();
      const uploadRecovery = await app.inject({
        method: 'POST',
        url: '/api/sync/drive/init',
        headers: { cookie: owner.cookie, origin: LOCAL_ORIGIN },
        payload: { strategy: 'upload_local' },
      });
      assert.equal(uploadRecovery.statusCode, 200, `upload_local must recover from ${broken.label}`);
      assert.equal(cloud.getMediaDownloadCount(), 0, `upload_local must not download broken remote (${broken.label})`);
      const stateAfterInit = store.getSyncState(owner.accountId)!;
      assert.equal(stateAfterInit.lastStatus, 'synced');
      assert.equal(stateAfterInit.lastError, null);
      const overwritten1 = parseAndVerifySnapshot(cloud.driveFiles.get('drive-corrupt-1')!.content);
      assert.equal(overwritten1.data.sessions.length, 1);
      assert.equal(overwritten1.data.sessions[0]?.id, 'owner-local-sess-1');
      assert.equal(overwritten1.data.sessions[0]?.accountId, 'google:sub-owner-132');

      // Recovery via POST /api/sync/drive/sync { direction: 'push' }
      setRemoteFile(broken.raw);
      store.upsertSyncState(owner.accountId, { lastStatus: 'error', lastError: 'Prior 409 error' });
      cloud.resetMediaDownloadCount();
      const pushRecovery = await app.inject({
        method: 'POST',
        url: '/api/sync/drive/sync',
        headers: { cookie: owner.cookie, origin: LOCAL_ORIGIN },
        payload: { direction: 'push' },
      });
      assert.equal(pushRecovery.statusCode, 200, `push must recover from ${broken.label}`);
      assert.equal(cloud.getMediaDownloadCount(), 0, `push must not download broken remote (${broken.label})`);
      const stateAfterPush = store.getSyncState(owner.accountId)!;
      assert.equal(stateAfterPush.lastStatus, 'synced');
      assert.equal(stateAfterPush.lastError, null);
      const overwritten2 = parseAndVerifySnapshot(cloud.driveFiles.get('drive-corrupt-1')!.content);
      assert.equal(overwritten2.data.sessions.length, 1);
      assert.equal(overwritten2.data.sessions[0]?.id, 'owner-local-sess-1');
    }
  } finally {
    await app.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// SEC-43-01(a): Cross-tenant & post-logout POST /api/sessions planPath & exerciseNumber scoping
// ---------------------------------------------------------------------------

test('SEC-43-01(a): POST /api/sessions planPath and exerciseNumber reuse/resume enforce strict session ownership across accounts and post-logout', async () => {
  // Part 1: Multi-tenant public mode — cross-account planPath reuse is blocked; same-account reuse works
  const cloudPub = createMockGoogleCloud();
  const pubSrv = createLocalServer(cloudPub, {
    realSessions: true,
    authEnvOverrides: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'alice@example.com,bob@example.com',
    },
  });
  try {
    const alice = await pubSrv.loginAs('sub-sec43-a', 'alice@example.com', 'profile');
    const bob = await pubSrv.loginAs('sub-sec43-b', 'bob@example.com', 'profile');

    // Alice starts a guided Plan Path session
    const alicePlan1 = await pubSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { planPath: [1, 2] },
    });
    assert.equal(alicePlan1.statusCode, 201);
    const alicePlanId = (alicePlan1.json() as { id: string }).id;
    assert.equal(pubSrv.store.getSession(alicePlanId)?.accountId, alice.accountId);
    assert.equal(pubSrv.sessions.get(alicePlanId)?.accountId, alice.accountId);

    // Bob requests the same planPath -> MUST spawn a distinct session owned by Bob, NEVER Alice's!
    const bobPlan = await pubSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: bob.cookie, origin: LOCAL_ORIGIN },
      payload: { planPath: [1, 2] },
    });
    assert.equal(bobPlan.statusCode, 201);
    const bobPlanId = (bobPlan.json() as { id: string }).id;
    assert.notEqual(bobPlanId, alicePlanId);
    assert.equal(pubSrv.store.getSession(bobPlanId)?.accountId, bob.accountId);

    // Alice requesting planPath again reuses HER OWN running session (200)
    const alicePlanAgain = await pubSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { planPath: [1, 2] },
    });
    assert.equal(alicePlanAgain.statusCode, 200);
    assert.equal((alicePlanAgain.json() as { id: string }).id, alicePlanId);

    // Pause Alice's planPath session -> Alice resumes hers (200), Bob still reuses his own (200)
    await pubSrv.sessions.pause(alicePlanId);
    const alicePlanResume = await pubSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie, origin: LOCAL_ORIGIN },
      payload: { planPath: [1, 2] },
    });
    assert.equal(alicePlanResume.statusCode, 200);
    assert.equal((alicePlanResume.json() as { id: string }).id, alicePlanId);
  } finally {
    await pubSrv.close();
  }

  // Part 2: Local single-user mode — unauthenticated post-logout caller NEVER reuses/resumes an owned session
  const cloudLocal = createMockGoogleCloud();
  const localSrv = createLocalServer(cloudLocal, { realSessions: true });
  try {
    const owner = await localSrv.loginAs('sub-sec43-local', 'local@example.com', 'profile');

    // Owner creates both a guided planPath session and a paused exerciseNumber session
    const ownedPlan = await localSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie },
      payload: { planPath: [1, 2] },
    });
    assert.equal(ownedPlan.statusCode, 201);
    const ownedPlanId = (ownedPlan.json() as { id: string }).id;

    const ownedLab = await localSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie },
      payload: { exerciseNumber: 3 },
    });
    assert.equal(ownedLab.statusCode, 201);
    const ownedLabId = (ownedLab.json() as { id: string }).id;
    await localSrv.sessions.pause(ownedLabId);

    // Unauthenticated post-logout caller MUST NOT reuse owner's planPath session!
    const anonPlan = await localSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { planPath: [1, 2] },
    });
    assert.equal(anonPlan.statusCode, 201);
    const anonPlanId = (anonPlan.json() as { id: string }).id;
    assert.notEqual(anonPlanId, ownedPlanId);
    assert.equal(localSrv.store.getSession(anonPlanId)?.accountId, null);

    // Unauthenticated post-logout caller MUST NOT resume owner's paused exercise session!
    const anonResumeOnly = await localSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { exerciseNumber: 3, resumeOnly: true },
    });
    assert.equal(anonResumeOnly.statusCode, 404);

    const anonLab = await localSrv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { exerciseNumber: 3 },
    });
    assert.equal(anonLab.statusCode, 201);
    const anonLabId = (anonLab.json() as { id: string }).id;
    assert.notEqual(anonLabId, ownedLabId);
    assert.equal(localSrv.store.getSession(anonLabId)?.accountId, null);
  } finally {
    await localSrv.close();
  }
});

// ---------------------------------------------------------------------------
// SEC-43-01(b): Session-ownership guard across ALL /api/sessions/:id* & /api/session/:id* routes
// ---------------------------------------------------------------------------

test('SEC-43-01(b): cross-account and post-logout unauthenticated requests to /api/sessions/:id* and DELETE /api/session/:id return 404 while same-owner and ownerless local sessions succeed', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud, { realSessions: true });
  try {
    const alice = await srv.loginAs('sub-guard-a', 'alice@example.com', 'profile');
    const bob = await srv.loginAs('sub-guard-b', 'bob@example.com', 'profile');

    // Seed Alice's owned exercise session and Alice's owned exam session
    const aliceExRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(aliceExRes.statusCode, 201);
    const aliceExId = (aliceExRes.json() as { id: string }).id;

    const firstMock = CONTENT.mockExams[0]!;
    const aliceExamRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie },
      payload: { examId: firstMock.id, durationMinutes: 120 },
    });
    assert.equal(aliceExamRes.statusCode, 201);
    const aliceExamId = (aliceExamRes.json() as { id: string }).id;
    await srv.sessions.waitForPrep(aliceExamId);

    // Every single /api/sessions/:id* & /api/session/:id* route must reject BOTH Bob (cross-account)
    // AND unauthenticated (post-logout) callers with 404 { error: 'session not found' }!
    const probeRequests = [
      { method: 'GET' as const, url: `/api/sessions/${aliceExId}` },
      { method: 'PATCH' as const, url: `/api/sessions/${aliceExId}`, payload: { exerciseNumber: 2 } },
      { method: 'POST' as const, url: `/api/sessions/${aliceExId}/pause` },
      { method: 'POST' as const, url: `/api/session/${aliceExId}/pause` },
      { method: 'POST' as const, url: `/api/session/pause/${aliceExId}` },
      { method: 'POST' as const, url: `/api/sessions/${aliceExId}/resume` },
      { method: 'POST' as const, url: `/api/session/${aliceExId}/resume` },
      { method: 'POST' as const, url: `/api/session/resume/${aliceExId}` },
      { method: 'GET' as const, url: `/api/sessions/${aliceExamId}/prep` },
      { method: 'POST' as const, url: `/api/sessions/${aliceExamId}/reveal`, payload: { questionNumber: firstMock.questions[0]!.number } },
      { method: 'POST' as const, url: `/api/sessions/${aliceExamId}/submit`, payload: { reason: 'manual' } },
      { method: 'GET' as const, url: `/api/sessions/${aliceExamId}/submit` },
      { method: 'POST' as const, url: `/api/sessions/${aliceExId}/setup`, payload: { exerciseNumber: 1 } },
      { method: 'POST' as const, url: `/api/sessions/${aliceExId}/grade`, payload: { exerciseNumber: 1 } },
      { method: 'POST' as const, url: `/api/sessions/${aliceExId}/verify-task`, payload: { exerciseNumber: 1, index: 0 } },
      { method: 'GET' as const, url: `/api/sessions/${aliceExId}/labs/1/progress` },
      { method: 'PUT' as const, url: `/api/sessions/${aliceExId}/labs/1/progress`, payload: { note: 'hijack', elapsedMs: 999 } },
      { method: 'DELETE' as const, url: `/api/sessions/${aliceExId}` },
      { method: 'DELETE' as const, url: `/api/session/${aliceExId}` },
    ];

    for (const actor of [
      { label: 'cross-account Bob', headers: { cookie: bob.cookie } },
      { label: 'post-logout unauthenticated', headers: {} as Record<string, string> },
    ]) {
      for (const req of probeRequests) {
        const res = await srv.app.inject({
          method: req.method,
          url: req.url,
          headers: actor.headers,
          ...(req.payload !== undefined ? { payload: req.payload } : {}),
        });
        assert.equal(res.statusCode, 404, `${actor.label} ${req.method} ${req.url} must return 404`);
        assert.equal(res.json().error, 'session not found');
      }
    }

    // Alice's sessions are 100% untouched (still running, not deleted/paused/mutated)
    assert.equal(srv.sessions.get(aliceExId)?.status, 'running');
    assert.equal(srv.sessions.get(aliceExamId)?.status, 'running');

    // Same-owner Alice succeeds 200 across her own session routes
    const aliceGet = await srv.app.inject({ method: 'GET', url: `/api/sessions/${aliceExId}`, headers: { cookie: alice.cookie } });
    assert.equal(aliceGet.statusCode, 200);
    const alicePutProg = await srv.app.inject({
      method: 'PUT',
      url: `/api/sessions/${aliceExId}/labs/1/progress`,
      headers: { cookie: alice.cookie },
      payload: { note: 'alice note', elapsedMs: 1200 },
    });
    assert.equal(alicePutProg.statusCode, 200);
    const aliceGetProg = await srv.app.inject({
      method: 'GET',
      url: `/api/sessions/${aliceExId}/labs/1/progress`,
      headers: { cookie: alice.cookie },
    });
    assert.equal(aliceGetProg.statusCode, 200);
    assert.equal(aliceGetProg.json().note, 'alice note');
    assert.equal(aliceGetProg.json().elapsedMs, 1200);
    assert.equal(typeof aliceGetProg.json().noteUpdatedAt, 'string');
    const alicePatch = await srv.app.inject({
      method: 'PATCH',
      url: `/api/sessions/${aliceExId}`,
      headers: { cookie: alice.cookie },
      payload: { exerciseNumber: 2 },
    });
    assert.equal(alicePatch.statusCode, 200);
    const alicePause = await srv.app.inject({ method: 'POST', url: `/api/sessions/${aliceExId}/pause`, headers: { cookie: alice.cookie } });
    assert.equal(alicePause.statusCode, 200);
    const aliceResume = await srv.app.inject({ method: 'POST', url: `/api/sessions/${aliceExId}/resume`, headers: { cookie: alice.cookie } });
    assert.equal(aliceResume.statusCode, 200);
    const aliceDelete = await srv.app.inject({ method: 'DELETE', url: `/api/session/${aliceExId}`, headers: { cookie: alice.cookie } });
    assert.equal(aliceDelete.statusCode, 200);

    // Ownerless local session (account_id IS NULL in local mode) still works seamlessly without cookie
    const localSessRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { exerciseNumber: 1 },
    });
    assert.equal(localSessRes.statusCode, 201);
    const localSessId = (localSessRes.json() as { id: string }).id;
    assert.equal((await srv.app.inject({ method: 'GET', url: `/api/sessions/${localSessId}` })).statusCode, 200);
    assert.equal((await srv.app.inject({ method: 'POST', url: `/api/sessions/${localSessId}/pause` })).statusCode, 200);
    assert.equal((await srv.app.inject({ method: 'POST', url: `/api/sessions/${localSessId}/resume` })).statusCode, 200);
    assert.equal((await srv.app.inject({ method: 'DELETE', url: `/api/sessions/${localSessId}` })).statusCode, 200);
  } finally {
    await srv.close();
  }
});

test('Track B: public Neon role approval reaches session routes while pending and banned lab access is denied before lifecycle work', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud, {
    realSessions: true,
    authEnvOverrides: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'allowlisted@example.com',
    },
  });
  try {
    const actor = await srv.loginAs('sub-track-b-role', 'allowlisted@example.com', 'profile');
    const created = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: actor.cookie, origin: LOCAL_ORIGIN },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(created.statusCode, 201);
    const sessionId = (created.json() as { id: string }).id;

    // Make the persisted identity a verified Neon Auth account whose email is
    // not allowlisted; role approval must be sufficient in public mode.
    srv.store.db
      .prepare("UPDATE auth_accounts SET provider = 'neon_auth', email = 'role-only@example.com', role = 'admin', banned = 0 WHERE id = ?")
      .run(actor.accountId);
    const approvedRead = await srv.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers: { cookie: actor.cookie },
    });
    assert.equal(approvedRead.statusCode, 200);

    // A session cookie remains authenticated, but lab lifecycle routes must
    // preserve explicit pending/banned responses and avoid touching the lab.
    srv.store.db.prepare("UPDATE auth_accounts SET role = NULL, banned = 0 WHERE id = ?").run(actor.accountId);
    const pendingPause = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/pause`,
      headers: { cookie: actor.cookie, origin: LOCAL_ORIGIN },
    });
    assert.equal(pendingPause.statusCode, 403);
    assert.equal(pendingPause.json().error, 'LAB_ACCESS_PENDING_APPROVAL');
    assert.equal(srv.sessions.get(sessionId)?.status, 'running');

    const deniedLabRoutes = [
      { method: 'POST' as const, url: `/api/sessions/${sessionId}/submit`, payload: {} },
      { method: 'GET' as const, url: `/api/sessions/${sessionId}/submit` },
      { method: 'POST' as const, url: `/api/sessions/${sessionId}/reveal`, payload: { questionNumber: 1 } },
      { method: 'POST' as const, url: `/api/sessions/${sessionId}/setup`, payload: { exerciseNumber: 1 } },
      { method: 'POST' as const, url: `/api/sessions/${sessionId}/grade`, payload: { exerciseNumber: 1 } },
      { method: 'POST' as const, url: `/api/sessions/${sessionId}/verify-task`, payload: { exerciseNumber: 1, index: 0 } },
      { method: 'DELETE' as const, url: `/api/sessions/${sessionId}` },
      { method: 'DELETE' as const, url: `/api/session/${sessionId}` },
      { method: 'GET' as const, url: '/api/admin/clusters' },
      { method: 'POST' as const, url: '/api/admin/clusters/missing/attach' },
      { method: 'POST' as const, url: '/api/admin/clusters/missing/stop' },
      { method: 'POST' as const, url: '/api/admin/clusters/missing/start' },
      { method: 'POST' as const, url: '/api/admin/clusters/missing/delete' },
      { method: 'POST' as const, url: '/api/admin/cleanup-clusters', payload: { names: ['missing'] } },
      { method: 'POST' as const, url: '/api/admin/pause-all' },
      { method: 'POST' as const, url: '/api/admin/blank-cluster', payload: {} },
    ];
    for (const route of deniedLabRoutes) {
      const denied = await srv.app.inject({
        method: route.method,
        url: route.url,
        headers: { cookie: actor.cookie, origin: LOCAL_ORIGIN },
        ...(route.payload === undefined ? {} : { payload: route.payload }),
      });
      const adminRoute = route.url.startsWith('/api/admin/');
      // The fixture's role-only Neon identity is outside CKA_AUTH_ALLOWED_EMAILS;
      // the public boundary rejects it at the authentication gate with 401
      // before requireAdmin, while learner routes retain pending approval 403.
      assert.equal(denied.statusCode, adminRoute ? 401 : 403, `${route.method} ${route.url} must be denied while pending`);
      assert.equal(denied.json().error, adminRoute ? 'UNAUTHORIZED' : 'LAB_ACCESS_PENDING_APPROVAL');
      assert.equal(srv.sessions.get(sessionId)?.status, 'running', `${route.method} ${route.url} must not touch lifecycle`);
    }

    srv.store.db.prepare("UPDATE auth_accounts SET banned = 1 WHERE id = ?").run(actor.accountId);
    for (const route of deniedLabRoutes) {
      const denied = await srv.app.inject({
        method: route.method,
        url: route.url,
        headers: { cookie: actor.cookie, origin: LOCAL_ORIGIN },
        ...(route.payload === undefined ? {} : { payload: route.payload }),
      });
      const adminRoute = route.url.startsWith('/api/admin/');
      assert.equal(denied.statusCode, 403, `${route.method} ${route.url} must be denied while banned`);
      assert.equal(denied.json().error, adminRoute ? 'FORBIDDEN' : 'ACCOUNT_BANNED');
      assert.equal(srv.sessions.get(sessionId)?.status, 'running', `${route.method} ${route.url} must not touch lifecycle`);
    }
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// SEC-43-01(c): Attempt detail.accountId prioritizes durable session.accountId
// ---------------------------------------------------------------------------

test('SEC-43-01(c): gradeExamAttempt and persistExerciseAttempt prioritize durable session.accountId over fallback caller accountId', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud, { realSessions: true });
  try {
    // 1. Pre-login ownerless exercise & exam sessions created before login
    const exCreate = await srv.app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 1 } });
    assert.equal(exCreate.statusCode, 201);
    const exId = (exCreate.json() as { id: string }).id;

    const firstMock = CONTENT.mockExams[0]!;
    const examCreate = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { examId: firstMock.id, durationMinutes: 120 },
    });
    assert.equal(examCreate.statusCode, 201);
    const examId = (examCreate.json() as { id: string }).id;
    await srv.sessions.waitForPrep(examId);

    // In-memory sessions currently have accountId === null, while OAuth callback adopts their durable rows!
    assert.equal(srv.sessions.get(exId)?.accountId, null);
    assert.equal(srv.sessions.get(examId)?.accountId, null);
    const owner = await srv.loginAs('sub-priority-owner', 'priority@example.com', 'profile');
    assert.equal(srv.store.getSession(exId)?.accountId, owner.accountId);
    assert.equal(srv.store.getSession(examId)?.accountId, owner.accountId);

    // Grade exercise & submit exam as owner -> durable session.accountId is stamped consistently
    const gradeRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${exId}/grade`,
      headers: { cookie: owner.cookie },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(gradeRes.statusCode, 200);
    const exAttempt = srv.store.getAttemptRows().find((a) => a.sessionId === exId);
    assert.ok(exAttempt);
    assert.equal((exAttempt.detail as { accountId?: string }).accountId, owner.accountId);

    const submitRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${examId}/submit`,
      headers: { cookie: owner.cookie },
      payload: { reason: 'manual' },
    });
    assert.equal(submitRes.statusCode, 200);
    const examAttemptId = (submitRes.json() as { attemptId: string | null }).attemptId;
    assert.ok(examAttemptId);
    assert.equal(
      (srv.store.getAttempt(examAttemptId)?.detail as { accountId?: string }).accountId,
      owner.accountId,
    );
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// QA P1-1 & QA P2-1: GET /api/sync/drive/preview enforces integrity/ownership
//                    with 409 reason codes & NEVER mutates sync_state to error
// ---------------------------------------------------------------------------

test('QA P1-1 & P2-1: GET /api/sync/drive/preview enforces referential integrity & ownership (409 + reason + 0 remoteSummary) without mutating sync_state', async () => {
  const auditLogs: Array<Record<string, unknown>> = [];
  const cloud = createMockGoogleCloud();
  const dir = mkdtempSync(join(tmpdir(), 'cka-preview-p1-p2-'));
  const store = openStore(join(dir, 'preview.db'));
  const encKey = randomBytes(32).toString('hex');
  const nowMs = Date.parse('2026-06-15T10:00:00.000Z');
  const app = Fastify({ logger: false });
  registerAuthAndSyncRoutes(app, {
    store,
    authEnv: {
      GOOGLE_CLIENT_ID: cloud.clientId,
      GOOGLE_CLIENT_SECRET: 'hardening-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
      CKA_TOKEN_ENCRYPTION_KEY: encKey,
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'preview-owner@example.com',
    },
    fetchFn: cloud.makeFetch(() => nowMs),
    now: () => new Date(nowMs),
    observability: {
      emitAuditLog: (record) => auditLogs.push(record),
    },
  });

  try {
    const startRes = await app.inject({ method: 'GET', url: '/api/auth/google/start?scope=drive&returnTo=/settings' });
    const loc = new URL(String(startRes.headers.location));
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, {
      nonce: loc.searchParams.get('nonce')!,
      codeChallenge: loc.searchParams.get('code_challenge')!,
      scope: loc.searchParams.get('scope')!,
      sub: 'sub-preview-owner',
      email: 'preview-owner@example.com',
    });
    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(loc.searchParams.get('state')!)}`,
    });
    const cookie = String(cbRes.headers['set-cookie'] ?? '').split(';')[0]!;
    const accountId = store.getAuthSession(sha256Hex(cookie.replace('cka_session=', '')))!.accountId;

    // Confirm initial sync_state is disabled & idle with null error
    const initialSyncState = store.getSyncState(accountId)!;
    assert.equal(initialSyncState.driveEnabled, 0);
    assert.equal(initialSyncState.lastStatus, 'idle');
    assert.equal(initialSyncState.lastError, null);

    const setRemote = (content: string) => {
      cloud.driveFiles.set('drive-preview-file', {
        id: 'drive-preview-file',
        name: DRIVE_SNAPSHOT_FILENAME,
        content,
        modifiedTime: '2026-06-15T09:00:00.000Z',
      });
    };

    const foreignSub = 'sub-other-person-secret-777';
    const previewCases: Array<{ label: string; content: string; expectedReason: string }> = [
      {
        label: 'dangling attempt.sessionId',
        content: JSON.stringify(
          buildSnapshot(
            {
              sessions: [],
              attempts: [
                {
                  id: 'preview-dangling-att',
                  sessionId: 'missing-session-999',
                  kind: 'exercise',
                  examId: null,
                  exerciseNumber: 1,
                  title: 'Dangling',
                  domain: null,
                  score: 100,
                  passed: 1,
                  durationMs: 1000,
                  startedAt: null,
                  submittedAt: '2026-06-15T08:00:00.000Z',
                  detail: {},
                },
              ],
              questionResults: [],
              learnerState: [],
            },
            '2026-06-15T09:00:00.000Z',
          ),
        ),
        expectedReason: 'SNAPSHOT_INTEGRITY_CONFLICT',
      },
      {
        label: 'dangling questionResult.attemptId',
        content: JSON.stringify(
          buildSnapshot(
            {
              sessions: [],
              attempts: [],
              questionResults: [
                {
                  attemptId: 'missing-attempt-999',
                  questionNumber: 1,
                  awarded: 5,
                  points: 10,
                  score: 50,
                  passed: 0,
                  report: sampleReport,
                  suggestion: null,
                },
              ],
              learnerState: [],
            },
            '2026-06-15T09:00:00.000Z',
          ),
        ),
        expectedReason: 'SNAPSHOT_INTEGRITY_CONFLICT',
      },
      {
        label: 'foreign accountId',
        content: JSON.stringify(
          buildSnapshot(
            {
              sessions: [
                {
                  accountId: `google:${foreignSub}`,
                  id: 'foreign-sess-secret',
                  kind: 'exercise',
                  examId: null,
                  exerciseNumber: 4,
                  status: 'completed',
                  createdAt: '2026-06-01T00:00:00.000Z',
                  startedAt: null,
                  finishedAt: null,
                  updatedAt: '2026-06-01T00:00:00.000Z',
                },
              ],
              attempts: [],
              questionResults: [],
              learnerState: [],
            },
            '2026-06-15T09:00:00.000Z',
          ),
        ),
        expectedReason: 'FOREIGN_ACCOUNT_CONFLICT',
      },
      {
        label: 'corrupt checksum / malformed JSON',
        content: '{bad-json',
        expectedReason: 'CHECKSUM_OR_SCHEMA_INVALID',
      },
    ];

    for (const tc of previewCases) {
      setRemote(tc.content);
      const res = await app.inject({
        method: 'GET',
        url: '/api/sync/drive/preview',
        headers: { cookie },
      });
      assert.equal(res.statusCode, 409, `${tc.label}: preview must return 409`);
      const body = res.json();
      assert.equal(body.error, 'SNAPSHOT_CORRUPT', `${tc.label}: error code`);
      assert.equal(body.reason, tc.expectedReason, `${tc.label}: reason enum`);
      assert.equal(body.remoteSummary, undefined, `${tc.label}: must not disclose remoteSummary`);
      assert.ok(!res.body.includes(foreignSub), `${tc.label}: must not leak foreign account ID`);
      assert.equal(auditLogs.at(-1)?.reason, tc.expectedReason);

      // QA P2-1: read-only preview MUST NOT mutate sync_state to error!
      const stateAfter = store.getSyncState(accountId)!;
      assert.equal(stateAfter.driveEnabled, 0, `${tc.label}: driveEnabled untouched`);
      assert.equal(stateAfter.lastStatus, 'idle', `${tc.label}: preview must NOT set lastStatus=error`);
      assert.equal(stateAfter.lastError, null, `${tc.label}: preview must NOT persist lastError`);
    }

    // Mutating POST /api/sync/drive/init STILL persists lastStatus='error' on failure
    const initFail = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(initFail.statusCode, 409);
    const stateAfterInitFail = store.getSyncState(accountId)!;
    assert.equal(stateAfterInitFail.lastStatus, 'error');
    assert.ok(stateAfterInitFail.lastError);
  } finally {
    await app.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// Final QA Parity Polish: Local-mode /ws/terminal ownership (QA P1-1)
//                         and GET /api/sessions filtering (QA P2-1)
// ---------------------------------------------------------------------------

function makeFakePty(): PtyProcessLike {
  let onDataCb: ((data: string) => void) | null = null;
  let onExitCb: ((event: { exitCode: number }) => void) | null = null;
  return {
    write(data: string) {
      onDataCb?.(`echo:${data}`);
    },
    resize() {},
    kill() {
      onExitCb?.({ exitCode: 0 });
    },
    onData(cb: (data: string) => void) {
      onDataCb = cb;
    },
    onExit(cb: (event: { exitCode: number }) => void) {
      onExitCb = cb;
    },
  };
}

function connectWs(url: string, headers: Record<string, string> = {}): Promise<{ ok: boolean; ws?: WebSocket }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const finish = (res: { ok: boolean; ws?: WebSocket }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    ws.once('open', () => finish({ ok: true, ws }));
    ws.once('error', () => finish({ ok: false }));
    ws.once('unexpected-response', () => finish({ ok: false }));
    ws.once('close', () => finish({ ok: false }));
  });
}

test('QA P1-1 (local mode): /ws/terminal enforces session ownership for owned sessions while allowing unowned local sessions without cookie', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud, {
    realSessions: true,
    authEnvOverrides: { CKA_PUBLIC_MODE: 'false' },
    createPty: async () => makeFakePty(),
  });
  try {
    const address = await srv.app.listen({ host: '127.0.0.1', port: 0 });
    const wsBase = address.replace(/^http/, 'ws');

    const alice = await srv.loginAs('sub-ws-local-a', 'alice@example.com', 'profile');
    const bob = await srv.loginAs('sub-ws-local-b', 'bob@example.com', 'profile');

    // Owned session created by Account A
    const ownedRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(ownedRes.statusCode, 201);
    const ownedSessionId = (ownedRes.json() as { id: string }).id;
    assert.equal(srv.store.getSession(ownedSessionId)?.accountId, alice.accountId);

    // Unowned session created without cookie in local mode
    const unownedRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { exerciseNumber: 2 },
    });
    assert.equal(unownedRes.statusCode, 201);
    const unownedSessionId = (unownedRes.json() as { id: string }).id;
    assert.equal(srv.store.getSession(unownedSessionId)?.accountId, null);

    // 1. Authenticated Account A succeeds attaching to Account A's owned session
    const aliceConn = await connectWs(`${wsBase}/ws/terminal?session=${encodeURIComponent(ownedSessionId)}`, {
      cookie: alice.cookie,
    });
    assert.equal(aliceConn.ok, true, 'authenticated owner must be able to attach to owned session');
    aliceConn.ws?.close();

    // 2. Unauthenticated (post-logout) caller is DENIED on Account A's owned session
    const anonOwnedConn = await connectWs(`${wsBase}/ws/terminal?session=${encodeURIComponent(ownedSessionId)}`);
    assert.equal(anonOwnedConn.ok, false, 'unauthenticated caller must be denied on owned session');

    // 3. Authenticated Account B is DENIED on Account A's owned session
    const bobOwnedConn = await connectWs(`${wsBase}/ws/terminal?session=${encodeURIComponent(ownedSessionId)}`, {
      cookie: bob.cookie,
    });
    assert.equal(bobOwnedConn.ok, false, 'cross-account Account B must be denied on Account A owned session');

    // 4. Unauthenticated local caller STILL succeeds on unowned (owner === null) local session
    const anonUnownedConn = await connectWs(`${wsBase}/ws/terminal?session=${encodeURIComponent(unownedSessionId)}`);
    assert.equal(anonUnownedConn.ok, true, 'unauthenticated local caller must succeed on unowned local session');
    anonUnownedConn.ws?.close();
  } finally {
    await srv.close();
  }
});

test('QA P2-1 (local mode): GET /api/sessions hides account-owned sessions from unauthenticated post-logout callers and isolates accounts', async () => {
  const cloud = createMockGoogleCloud();
  const srv = createLocalServer(cloud, {
    realSessions: true,
    authEnvOverrides: { CKA_PUBLIC_MODE: 'false' },
  });
  try {
    const alice = await srv.loginAs('sub-list-local-a', 'alice@example.com', 'profile');
    const bob = await srv.loginAs('sub-list-local-b', 'bob@example.com', 'profile');

    // Create 1 session owned by Alice, 1 owned by Bob, and 1 unowned local session
    const aliceRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: alice.cookie },
      payload: { exerciseNumber: 1 },
    });
    const aliceId = (aliceRes.json() as { id: string }).id;

    const bobRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: bob.cookie },
      payload: { exerciseNumber: 2 },
    });
    const bobId = (bobRes.json() as { id: string }).id;

    const unownedRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { exerciseNumber: 3 },
    });
    const unownedId = (unownedRes.json() as { id: string }).id;

    // Authenticated Alice sees ONLY Alice's session
    const listAlice = await srv.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: alice.cookie },
    });
    assert.equal(listAlice.statusCode, 200);
    assert.deepEqual(
      (listAlice.json().sessions as Array<{ id: string }>).map((s) => s.id),
      [aliceId],
    );

    // Authenticated Bob sees ONLY Bob's session
    const listBob = await srv.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: bob.cookie },
    });
    assert.equal(listBob.statusCode, 200);
    assert.deepEqual(
      (listBob.json().sessions as Array<{ id: string }>).map((s) => s.id),
      [bobId],
    );

    // Unauthenticated post-logout caller sees ONLY unowned (owner === null) sessions — ZERO owned sessions!
    const listAnon = await srv.app.inject({
      method: 'GET',
      url: '/api/sessions',
    });
    assert.equal(listAnon.statusCode, 200);
    assert.deepEqual(
      (listAnon.json().sessions as Array<{ id: string }>).map((s) => s.id),
      [unownedId],
    );
  } finally {
    await srv.close();
  }
});
