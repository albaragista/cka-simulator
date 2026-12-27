/**
 * Regression & security tests for local SQLite pre-login Google Drive sync,
 * primary-key collision reconciliation, cross-device restore (localhost -> Preview/Prod),
 * orphaned local attempt.sessionId handling, and multi-tenant/cloud isolation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify from 'fastify';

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
  extractLocalSnapshotData,
  parseAndVerifySnapshot,
  SnapshotCorruptError,
  type SyncSnapshotData,
} from '../src/sync/snapshot.ts';
import type { ClusterClient, GradeReport } from '../src/grader/types.ts';
import type { ClusterHandle, ClusterManagerLike } from '../src/cluster/kind.ts';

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

/**
 * Shared mock Google OAuth + JWKS + per-user Drive appDataFolder backend.
 * Each distinct Google `sub` can share or isolate Drive files cleanly.
 */
function createMockGoogleBackend(opts: { initialFiles?: Map<string, MockDriveFile> } = {}) {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'prelogin-kid-1', use: 'sig', alg: 'RS256' };
  const clientId = 'prelogin-test-client.apps.googleusercontent.com';
  const pendingCodes = new Map<string, { nonce: string; codeChallenge: string; scope: string; sub: string; email: string }>();
  const driveFiles = opts.initialFiles ?? new Map<string, MockDriveFile>();
  let fileSeq = 1;

  function signIdToken(params: { nonce: string; sub: string; email: string; nowMs: number }): string {
    const nowSec = Math.floor(params.nowMs / 1000);
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'prelogin-kid-1' })).toString('base64url');
    const p = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: clientId,
        sub: params.sub,
        email: params.email,
        email_verified: true,
        name: 'Local Owner',
        picture: 'https://lh3.googleusercontent.com/owner.png',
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
              access_token: `ya29.test-${randomBytes(6).toString('hex')}`,
              refresh_token: '1//refresh-test',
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

      if (url.hostname === 'www.googleapis.com' && (url.pathname.startsWith('/drive/v3/') || url.pathname.startsWith('/upload/drive/v3/'))) {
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

  return { clientId, pendingCodes, driveFiles, makeFetch };
}

function createSyncInstance(
  cloud: ReturnType<typeof createMockGoogleBackend>,
  opts: {
    authEnvOverrides?: Record<string, string | undefined>;
    initialNow?: string;
    useHydrationHook?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'cka-prelogin-sync-'));
  const store = openStore(join(dir, 'simulator.db'));
  const encKey = randomBytes(32).toString('hex');
  const authEnv: AuthEnvInput & Record<string, string | undefined> = {
    GOOGLE_CLIENT_ID: cloud.clientId,
    GOOGLE_CLIENT_SECRET: 'prelogin-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: encKey,
    ...opts.authEnvOverrides,
  };

  let nowMs = Date.parse(opts.initialNow ?? '2026-06-15T10:00:00.000Z');
  const fetchFn = cloud.makeFetch(() => nowMs);

  let app: ReturnType<typeof Fastify>;
  if (opts.useHydrationHook) {
    app = Fastify({ logger: false });
    registerAuthAndSyncRoutes(app, {
      store,
      authEnv,
      fetchFn,
      now: () => new Date(nowMs),
      ensureStoreHydrated: async () => {},
    });
  } else {
    const fakeSessions = {
      list: () => [],
      get: () => null,
      now: () => new Date(nowMs),
    } as unknown as Parameters<typeof buildServer>[0]['sessions'];
    app = buildServer({
      content: CONTENT,
      sessions: fakeSessions,
      store,
      authEnv,
      sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
      fetchFn,
      authNow: () => new Date(nowMs),
    });
  }

  async function loginAs(sub: string, email: string) {
    const startRes = await app.inject({
      method: 'GET',
      url: '/api/auth/google/start?scope=drive&returnTo=/settings',
    });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(String(startRes.headers.location));
    const state = loc.searchParams.get('state')!;
    const nonce = loc.searchParams.get('nonce')!;
    const codeChallenge = loc.searchParams.get('code_challenge')!;
    const scope = loc.searchParams.get('scope')!;
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, { nonce, codeChallenge, scope, sub, email });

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
    return { cookie, accountId: session.accountId };
  }

  return {
    app,
    store,
    loginAs,
    async close() {
      await app.close();
      store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// (a) Pre-login local SQLite -> Google Drive export & merge -> Preview/Prod restore
// ---------------------------------------------------------------------------

test('(a) pre-login local SQLite history is adopted, exported via upload_local, and survives restore_drive on a fresh Preview/Prod-style store', async () => {
  const cloud = createMockGoogleBackend();
  const local = createSyncInstance(cloud, { initialNow: '2026-06-15T10:00:00.000Z' });
  const preview = createSyncInstance(cloud, {
    initialNow: '2026-06-15T10:05:00.000Z',
    authEnvOverrides: {
      CKA_ENVIRONMENT: 'preview',
      CKA_PUBLIC_MODE: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
    },
  });

  try {
    // Seed pre-login ownerless local SQLite rows (account_id IS NULL, no detail.accountId, unprefixed learner_state)
    local.store.createSession({
      id: 'pre-sess-1',
      kind: 'exam',
      examId: 'cka-mock-1',
      status: 'completed',
      clusterName: 'cka-local-laptop-cluster',
      createdAt: '2026-06-01T08:00:00.000Z',
      startedAt: '2026-06-01T08:01:00.000Z',
      finishedAt: '2026-06-01T09:00:00.000Z',
      updatedAt: '2026-06-01T09:00:00.000Z',
    });
    local.store.insertAttempt({
      id: 'pre-att-1',
      sessionId: 'pre-sess-1',
      kind: 'exam',
      examId: 'cka-mock-1',
      title: 'Mock Exam 1',
      score: 88,
      passed: 1,
      durationMs: 3_000_000,
      startedAt: '2026-06-01T08:01:00.000Z',
      submittedAt: '2026-06-01T09:00:00.000Z',
      detail: { reason: 'manual' },
    });
    local.store.insertQuestionResults('pre-att-1', [
      {
        attemptId: 'pre-att-1',
        questionNumber: 1,
        awarded: 7,
        points: 7,
        score: 100,
        passed: 1,
        report: sampleReport,
        suggestion: 'Great work',
      },
    ]);
    local.store.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2, 3] }, '2026-06-01T09:00:00.000Z');
    local.store.setLearnerState('study:knowledge_read', ['pods-basics', 'rbac-guide'], '2026-06-01T09:00:00.000Z');
    local.store.setLearnerState('study:profile', { hoursRemaining: 25 }, '2026-06-01T09:00:00.000Z');
    local.store.setLearnerState('lab:pre-sess-1:1', { note: 'Check etcd cert paths', elapsedMs: 12000 }, '2026-06-01T09:00:00.000Z');
    // Non-allowlisted internal key must never be migrated, deleted, or exported.
    local.store.setLearnerState('production:internal_marker', { keep: true }, '2026-06-01T09:00:00.000Z');

    // Sign in 1 local Google user — single-user local SQLite pre-login rows are immediately adopted at OAuth callback
    const localAuth = await local.loginAs('google-sub-owner', 'owner@example.com');
    assert.equal(local.store.getSession('pre-sess-1')?.accountId, localAuth.accountId);
    assert.equal((local.store.getAttempt('pre-att-1')?.detail as { accountId?: string }).accountId, localAuth.accountId);
    assert.deepEqual(local.store.getLearnerState(`account:${localAuth.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2, 3],
    });
    assert.equal(local.store.getLearnerState('study:progress'), null);
    assert.equal(local.store.getLearnerState('study:knowledge_read'), null);

    // Simulate residual unowned keys alongside adopted account state before first sync
    local.store.setLearnerState('study:progress', { pathId: null, done: [4] }, '2026-06-15T09:55:00.000Z');
    local.store.setLearnerState('study:knowledge_read', ['network-policies'], '2026-06-15T09:55:00.000Z');

    // 1. GET /api/sync/drive/preview reports full merged pre-login + post-login summary WITHOUT mutating SQLite
    const previewRes = await local.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: localAuth.cookie },
    });
    assert.equal(previewRes.statusCode, 200);
    const previewBody = previewRes.json();
    assert.equal(previewBody.hasLocalData, true);
    assert.equal(previewBody.hasRemoteData, false);
    assert.equal(previewBody.recommendedStrategy, 'upload_local');
    assert.equal(previewBody.localSummary.sessions, 1);
    assert.equal(previewBody.localSummary.attempts, 1);
    assert.equal(previewBody.localSummary.questionResults, 1);
    assert.equal(previewBody.localSummary.completedExercises, 4); // [1, 2, 3, 4]
    assert.equal(previewBody.localSummary.knowledgeRead, 3); // ['network-policies', 'pods-basics', 'rbac-guide']
    assert.equal(previewBody.localSummary.hasProfile, true);
    // Preview is strictly read-only: residual unprefixed key was not mutated yet
    assert.deepEqual(local.store.getLearnerState('study:progress'), { pathId: null, done: [4] });

    // 2. POST /api/sync/drive/init (upload_local) exports full history & adopts SQLite rows
    const uploadRes = await local.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: localAuth.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local', clientLocalStorage: { theme: 'dark', updatedAt: '2026-06-15T10:00:00.000Z' } },
    });
    assert.equal(uploadRes.statusCode, 200);
    const uploadBody = uploadRes.json();
    assert.equal(uploadBody.summary.sessions, 1);
    assert.equal(uploadBody.summary.attempts, 1);
    assert.equal(uploadBody.summary.questionResults, 1);
    assert.equal(uploadBody.summary.completedExercises, 4);
    assert.equal(uploadBody.summary.knowledgeRead, 3);
    assert.equal(cloud.driveFiles.size, 1);

    // Local SQLite rows are now adopted under localAuth.accountId (and pre-login + post-login merged)
    assert.equal(local.store.getSession('pre-sess-1')?.accountId, localAuth.accountId);
    assert.equal((local.store.getAttempt('pre-att-1')?.detail as { accountId?: string }).accountId, localAuth.accountId);
    assert.deepEqual(local.store.getLearnerState(`account:${localAuth.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2, 3, 4],
    });
    assert.deepEqual(local.store.getLearnerState(`account:${localAuth.accountId}:study:knowledge_read`), [
      'network-policies',
      'pods-basics',
      'rbac-guide',
    ]);
    assert.equal(local.store.getLearnerState('study:progress'), null);
    assert.equal(local.store.getLearnerState('study:knowledge_read'), null);
    assert.deepEqual(local.store.getLearnerState('production:internal_marker'), { keep: true });

    // Drive JSON omits clusterName and internal marker, and stamps portable Google owner ID
    const uploadedRaw = [...cloud.driveFiles.values()][0]!.content;
    assert.ok(!uploadedRaw.includes('cka-local-laptop-cluster'));
    assert.ok(!uploadedRaw.includes('production:internal_marker'));
    const parsedSnap = parseAndVerifySnapshot(uploadedRaw);
    assert.equal(parsedSnap.data.sessions[0]?.accountId, 'google:google-sub-owner');

    // 3. Fresh Preview/Prod-style store (different DB-local account.id UUID, SAME Google sub) restores from Drive!
    const previewAuth = await preview.loginAs('google-sub-owner', 'owner@example.com');
    assert.notEqual(previewAuth.accountId, localAuth.accountId, 'Preview DB must have a distinct local account UUID');

    const previewCheck = await preview.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: previewAuth.cookie },
    });
    assert.equal(previewCheck.statusCode, 200);
    assert.equal(previewCheck.json().hasLocalData, false);
    assert.equal(previewCheck.json().hasRemoteData, true);
    assert.equal(previewCheck.json().remoteSummary.sessions, 1);
    assert.equal(previewCheck.json().remoteSummary.attempts, 1);
    assert.equal(previewCheck.json().remoteSummary.completedExercises, 4);

    const restoreRes = await preview.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: previewAuth.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(restoreRes.statusCode, 200);
    assert.equal(preview.store.getSession('pre-sess-1')?.accountId, previewAuth.accountId);
    assert.equal(preview.store.getSession('pre-sess-1')?.clusterName, null);
    assert.equal(preview.store.getAttempt('pre-att-1')?.score, 88);
    assert.equal((preview.store.getAttempt('pre-att-1')?.detail as { accountId?: string }).accountId, previewAuth.accountId);
    assert.equal(preview.store.getQuestionResults('pre-att-1').length, 1);
    assert.deepEqual(preview.store.getLearnerState(`account:${previewAuth.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 2, 3, 4],
    });
    assert.deepEqual(preview.store.getLearnerState(`account:${previewAuth.accountId}:study:knowledge_read`), [
      'network-policies',
      'pods-basics',
      'rbac-guide',
    ]);
  } finally {
    await local.close();
    await preview.close();
  }
});

test('(a2) pre-login local SQLite history merges cleanly with an existing remote Drive snapshot via init(merge)', async () => {
  const remoteData: SyncSnapshotData = {
    sessions: [
      {
        id: 'remote-sess-9',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 9,
        status: 'completed',
        createdAt: '2026-06-10T00:00:00.000Z',
        startedAt: '2026-06-10T00:01:00.000Z',
        finishedAt: '2026-06-10T00:20:00.000Z',
        updatedAt: '2026-06-10T00:20:00.000Z',
      },
    ],
    attempts: [],
    questionResults: [],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'intensive', done: [9, 10] }), updatedAt: '2026-06-10T00:20:00.000Z' },
      { key: 'study:knowledge_read', value: JSON.stringify(['dns-core']), updatedAt: '2026-06-10T00:20:00.000Z' },
    ],
  };
  const remoteSnap = buildSnapshot(remoteData, '2026-06-10T00:25:00.000Z');
  const initialFiles = new Map<string, MockDriveFile>([
    [
      'drive-file-existing',
      {
        id: 'drive-file-existing',
        name: DRIVE_SNAPSHOT_FILENAME,
        content: JSON.stringify(remoteSnap),
        modifiedTime: '2026-06-10T00:25:00.000Z',
      },
    ],
  ]);

  const cloud = createMockGoogleBackend({ initialFiles });
  const local = createSyncInstance(cloud);
  try {
    local.store.createSession({
      id: 'pre-local-sess',
      kind: 'exercise',
      exerciseNumber: 2,
      status: 'paused',
      clusterName: 'cka-preserve-me',
      createdAt: '2026-06-05T00:00:00.000Z',
      updatedAt: '2026-06-05T00:30:00.000Z',
    });
    local.store.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2] }, '2026-06-05T00:30:00.000Z');
    local.store.setLearnerState('study:knowledge_read', ['pods-basics'], '2026-06-05T00:30:00.000Z');

    const { cookie, accountId } = await local.loginAs('google-sub-merge', 'merge@example.com');
    const mergeRes = await local.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'merge' },
    });
    assert.equal(mergeRes.statusCode, 200);
    assert.equal(mergeRes.json().summary.sessions, 2);
    assert.equal(mergeRes.json().summary.completedExercises, 4); // [1, 2, 9, 10]
    assert.equal(mergeRes.json().summary.knowledgeRead, 2); // ['dns-core', 'pods-basics']

    assert.equal(local.store.getSession('pre-local-sess')?.accountId, accountId);
    assert.equal(local.store.getSession('pre-local-sess')?.clusterName, 'cka-preserve-me');
    assert.equal(local.store.getSession('remote-sess-9')?.accountId, accountId);
    assert.deepEqual(local.store.getLearnerState(`account:${accountId}:study:progress`), {
      pathId: 'intensive',
      done: [1, 2, 9, 10],
    });
    assert.equal(local.store.getLearnerState('study:progress'), null);
  } finally {
    await local.close();
  }
});

// ---------------------------------------------------------------------------
// (b) account_id IS NULL PK collision vs Cross-Account collision
// ---------------------------------------------------------------------------

test('(b1) local single-user SQLite reconciles colliding account_id IS NULL session & attempt UUIDs without UNIQUE constraint rollback and preserves cluster_name in merge mode', async () => {
  const sharedRemoteData: SyncSnapshotData = {
    sessions: [
      {
        id: 'S1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 3,
        status: 'completed',
        createdAt: '2026-06-01T00:00:00.000Z',
        startedAt: '2026-06-01T00:01:00.000Z',
        finishedAt: '2026-06-01T00:15:00.000Z',
        updatedAt: '2026-06-12T00:00:00.000Z', // strictly newer than local
      },
    ],
    attempts: [
      {
        id: 'A1',
        sessionId: 'S1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 3,
        title: 'Lab 3 (Drive v1)',
        domain: 'workloads',
        score: 100,
        passed: 1,
        durationMs: 60000,
        startedAt: '2026-06-01T00:01:00.000Z',
        submittedAt: '2026-06-12T00:00:00.000Z',
        detail: { source: 'remote-v1' },
      },
    ],
    questionResults: [
      {
        attemptId: 'A1',
        questionNumber: 1,
        awarded: 10,
        points: 10,
        score: 100,
        passed: 1,
        report: sampleReport,
        suggestion: 'Remote passed',
      },
    ],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'intensive', done: [3] }), updatedAt: '2026-06-12T00:00:00.000Z' },
    ],
  };
  // Legacy v1 ownerless Drive snapshot containing the exact same S1 & A1 UUIDs!
  const legacyV1Snap = JSON.stringify({
    schemaVersion: 1,
    exportedAt: '2026-06-12T00:05:00.000Z',
    checksumSha256: computeSnapshotChecksum(sharedRemoteData),
    data: sharedRemoteData,
  });

  // Case 1: merge via HTTP
  const cloudMerge = createMockGoogleBackend({
    initialFiles: new Map([
      ['drive-v1-file', { id: 'drive-v1-file', name: DRIVE_SNAPSHOT_FILENAME, content: legacyV1Snap, modifiedTime: '2026-06-12T00:05:00.000Z' }],
    ]),
  });
  const localMerge = createSyncInstance(cloudMerge);
  try {
    // Seed colliding account_id = NULL rows S1 & A1 in local SQLite
    localMerge.store.createSession({
      id: 'S1',
      kind: 'exercise',
      exerciseNumber: 3,
      status: 'paused',
      clusterName: 'cka-local-s1-cluster',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:10:00.000Z',
    });
    localMerge.store.insertAttempt({
      id: 'A1',
      sessionId: 'S1',
      kind: 'exercise',
      exerciseNumber: 3,
      title: 'Lab 3 (Local pre-login)',
      score: 50,
      passed: 0,
      submittedAt: '2026-06-01T00:10:00.000Z',
      detail: { source: 'local-prelogin' },
    });
    localMerge.store.insertQuestionResults('A1', [
      { attemptId: 'A1', questionNumber: 1, awarded: 5, points: 10, score: 50, passed: 0, report: sampleReport, suggestion: null },
    ]);

    const { cookie, accountId } = await localMerge.loginAs('google-sub-pk', 'pk@example.com');
    const mergeRes = await localMerge.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'merge' },
    });
    assert.equal(mergeRes.statusCode, 200, `expected 200, got ${mergeRes.statusCode}: ${mergeRes.body}`);
    assert.equal(localMerge.store.getSession('S1')?.accountId, accountId);
    assert.equal(localMerge.store.getSession('S1')?.status, 'completed');
    assert.equal(localMerge.store.getSession('S1')?.clusterName, 'cka-local-s1-cluster', 'merge must preserve local cluster_name');
    assert.equal(localMerge.store.getAttempt('A1')?.score, 100);
    assert.equal((localMerge.store.getAttempt('A1')?.detail as { accountId?: string }).accountId, accountId);
    assert.equal(localMerge.store.getQuestionResults('A1')[0]?.score, 100);
  } finally {
    await localMerge.close();
  }

  // Case 2: restore_drive via HTTP + direct applySyncedData(merge) detaching non-synced ownerless attempt referencing S1
  const cloudRestore = createMockGoogleBackend({
    initialFiles: new Map([
      ['drive-v1-file', { id: 'drive-v1-file', name: DRIVE_SNAPSHOT_FILENAME, content: legacyV1Snap, modifiedTime: '2026-06-12T00:05:00.000Z' }],
    ]),
  });
  const localRestore = createSyncInstance(cloudRestore);
  try {
    localRestore.store.createSession({
      id: 'S1',
      kind: 'exercise',
      exerciseNumber: 3,
      status: 'paused',
      clusterName: 'cka-local-replace-cluster',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:10:00.000Z',
    });
    localRestore.store.insertAttempt({
      id: 'A1',
      sessionId: 'S1',
      kind: 'exercise',
      exerciseNumber: 3,
      title: 'Lab 3 (Local pre-login)',
      score: 50,
      passed: 0,
      submittedAt: '2026-06-01T00:10:00.000Z',
      detail: { source: 'local-prelogin' },
    });

    const { cookie, accountId } = await localRestore.loginAs('google-sub-pk-restore', 'pk-restore@example.com');
    const restoreRes = await localRestore.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(restoreRes.statusCode, 200, `expected 200, got ${restoreRes.statusCode}: ${restoreRes.body}`);
    assert.equal(localRestore.store.getSession('S1')?.accountId, accountId);
    assert.equal(localRestore.store.getSession('S1')?.clusterName, null, 'replace mode must clear cluster_name');
    assert.equal(localRestore.store.getAttempt('A1')?.score, 100);
    assert.equal((localRestore.store.getAttempt('A1')?.detail as { accountId?: string }).accountId, accountId);
  } finally {
    await localRestore.close();
  }

  // Case 3: direct store.applySyncedData(merge, adoptUnownedLocal: true) detaches non-synced ownerless attempt pointing to S1
  const dir = mkdtempSync(join(tmpdir(), 'cka-direct-adopt-'));
  const store = openStore(join(dir, 'test.db'));
  try {
    const acct = store.upsertAuthAccount({
      providerSub: 'sole-sub',
      email: 'sole@example.com',
      name: 'Sole User',
      pictureUrl: null,
      scopes: PROFILE_SCOPES,
      accessTokenEnc: 'enc',
      refreshTokenEnc: null,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    store.createSession({
      id: 'S1',
      kind: 'exercise',
      exerciseNumber: 3,
      status: 'paused',
      clusterName: 'cka-keep-direct',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:10:00.000Z',
    });
    store.insertAttempt({
      id: 'A-nonsynced',
      sessionId: 'S1',
      kind: 'exercise',
      exerciseNumber: 3,
      title: 'Non-synced ownerless attempt referencing S1',
      score: 40,
      passed: 0,
      submittedAt: '2026-06-01T00:09:00.000Z',
      detail: {},
    });

    store.applySyncedData({
      mode: 'merge',
      accountId: acct.id,
      adoptUnownedLocal: true,
      sessions: sharedRemoteData.sessions,
      attempts: sharedRemoteData.attempts,
      questionResults: sharedRemoteData.questionResults,
      learnerState: sharedRemoteData.learnerState,
    });

    assert.equal(store.getSession('S1')?.accountId, acct.id);
    assert.equal(store.getSession('S1')?.clusterName, 'cka-keep-direct');
    assert.equal(store.getAttempt('A-nonsynced')?.sessionId, null, 'non-synced ownerless attempt must be detached cleanly');
  } finally {
    store.close();
  }
});

test('(b2) cross-account UUID collision fails closed with 409 SNAPSHOT_CORRUPT and leaves account-A data 100% intact', async () => {
  const collidingData: SyncSnapshotData = {
    sessions: [
      {
        id: 'S1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 3,
        status: 'completed',
        createdAt: '2026-06-01T00:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        updatedAt: '2026-06-15T00:00:00.000Z',
      },
    ],
    attempts: [
      {
        id: 'A1',
        sessionId: 'S1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 3,
        title: 'Forged by B',
        domain: 'workloads',
        score: 0,
        passed: 0,
        durationMs: 1000,
        startedAt: null,
        submittedAt: '2026-06-15T00:00:00.000Z',
        detail: { forged: true },
      },
    ],
    questionResults: [],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'evil', done: [99] }), updatedAt: '2026-06-15T00:00:00.000Z' },
    ],
  };
  // Even an ownerless v1 snapshot (passing accountId ownership check) must fail closed on DB foreign-account collision!
  const v1CollidingSnap = JSON.stringify({
    schemaVersion: 1,
    exportedAt: '2026-06-15T00:05:00.000Z',
    checksumSha256: computeSnapshotChecksum(collidingData),
    data: collidingData,
  });

  const cloud = createMockGoogleBackend({
    initialFiles: new Map([
      ['drive-collide', { id: 'drive-collide', name: DRIVE_SNAPSHOT_FILENAME, content: v1CollidingSnap, modifiedTime: '2026-06-15T00:05:00.000Z' }],
    ]),
  });
  const shared = createSyncInstance(cloud);
  try {
    const acctA = await shared.loginAs('sub-account-a', 'a@example.com');
    const acctB = await shared.loginAs('sub-account-b', 'b@example.com');

    // Account A owns S1, A1, question_results, and study:progress
    shared.store.createSession({
      id: 'S1',
      accountId: acctA.accountId,
      kind: 'exercise',
      exerciseNumber: 3,
      status: 'paused',
      clusterName: 'cka-account-a-secret',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T01:00:00.000Z',
    });
    shared.store.insertAttempt({
      id: 'A1',
      sessionId: 'S1',
      kind: 'exercise',
      exerciseNumber: 3,
      title: 'Account A Real Attempt',
      score: 95,
      passed: 1,
      submittedAt: '2026-06-01T01:00:00.000Z',
      detail: { accountId: acctA.accountId, verified: true },
    });
    shared.store.insertQuestionResults('A1', [
      { attemptId: 'A1', questionNumber: 1, awarded: 9.5, points: 10, score: 95, passed: 1, report: sampleReport, suggestion: null },
    ]);
    shared.store.setLearnerState(`account:${acctA.accountId}:study:progress`, { pathId: 'foundations', done: [1, 3] });

    // Account B tries restore_drive -> 409 SNAPSHOT_CORRUPT
    const restoreRes = await shared.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: acctB.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(restoreRes.statusCode, 409);
    assert.equal(restoreRes.json().error, 'SNAPSHOT_CORRUPT');

    // Account B tries merge -> 409 SNAPSHOT_CORRUPT
    const mergeRes = await shared.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: acctB.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'merge' },
    });
    assert.equal(mergeRes.statusCode, 409);
    assert.equal(mergeRes.json().error, 'SNAPSHOT_CORRUPT');

    // Account B also tries restoring a snapshot explicitly stamped with Account A's portable owner ID -> 409 SNAPSHOT_CORRUPT
    const foreignStampedData: SyncSnapshotData = {
      sessions: [{ ...collidingData.sessions[0]!, id: 'S-foreign-only', accountId: 'google:sub-account-a' }],
      attempts: [],
      questionResults: [],
      learnerState: [],
    };
    const foreignSnap = buildSnapshot(foreignStampedData, '2026-06-15T00:06:00.000Z');
    cloud.driveFiles.set('drive-collide', {
      id: 'drive-collide',
      name: DRIVE_SNAPSHOT_FILENAME,
      content: JSON.stringify(foreignSnap),
      modifiedTime: '2026-06-15T00:06:00.000Z',
    });
    const foreignRes = await shared.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: acctB.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(foreignRes.statusCode, 409);
    assert.equal(foreignRes.json().error, 'SNAPSHOT_CORRUPT');

    // Direct store.applySyncedData throws FOREIGN_ACCOUNT_CONFLICT even if adoptUnownedLocal: true is passed
    assert.throws(
      () =>
        shared.store.applySyncedData({
          mode: 'replace',
          accountId: acctB.accountId,
          adoptUnownedLocal: true,
          sessions: collidingData.sessions,
          attempts: collidingData.attempts,
          questionResults: [],
          learnerState: collidingData.learnerState,
        }),
      /FOREIGN_ACCOUNT_CONFLICT/,
    );

    // Account A's data is 100% intact!
    assert.equal(shared.store.getSession('S1')?.accountId, acctA.accountId);
    assert.equal(shared.store.getSession('S1')?.clusterName, 'cka-account-a-secret');
    assert.equal(shared.store.getAttempt('A1')?.title, 'Account A Real Attempt');
    assert.equal(shared.store.getAttempt('A1')?.score, 95);
    assert.equal(shared.store.getQuestionResults('A1').length, 1);
    assert.deepEqual(shared.store.getLearnerState(`account:${acctA.accountId}:study:progress`), {
      pathId: 'foundations',
      done: [1, 3],
    });
    // Account B received nothing
    assert.equal(shared.store.getLearnerState(`account:${acctB.accountId}:study:progress`), null);
  } finally {
    await shared.close();
  }
});

// ---------------------------------------------------------------------------
// (c) Multi-tenant / Cloud / Public / Multi-Account isolation
// ---------------------------------------------------------------------------

test('(c) multi-tenant, cloud, public, preview, Neon, and multi-account modes NEVER auto-adopt or export account_id IS NULL rows', async () => {
  const scenarios: Array<{
    name: string;
    authEnvOverrides?: Record<string, string | undefined>;
    useHydrationHook?: boolean;
    addSecondAccount?: boolean;
  }> = [
    {
      name: 'CKA_PUBLIC_MODE=true',
      authEnvOverrides: { CKA_PUBLIC_MODE: 'true', CKA_AUTH_ALLOWED_EMAILS: 'only@example.com' },
    },
    {
      name: 'CKA_STORAGE_ADAPTER=neon',
      authEnvOverrides: { CKA_STORAGE_ADAPTER: 'neon' },
    },
    {
      name: 'CKA_PRODUCTION_BOUNDARY=true',
      authEnvOverrides: { CKA_PRODUCTION_BOUNDARY: 'true' },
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
      name: 'ensureStoreHydrated hook (Neon mode)',
      useHydrationHook: true,
    },
    {
      name: '>= 2 accounts in auth_accounts on local SQLite',
      addSecondAccount: true,
    },
  ];

  for (const scenario of scenarios) {
    const cloud = createMockGoogleBackend();
    const inst = createSyncInstance(cloud, {
      authEnvOverrides: scenario.authEnvOverrides,
      useHydrationHook: scenario.useHydrationHook,
    });
    try {
      if (scenario.addSecondAccount) {
        // Register a second account before seeding ownerless rows so the DB is already multi-account
        // when user1 completes OAuth callback (proving callback never adopts when >= 2 accounts exist).
        await inst.loginAs('sub-second', 'second@example.com');
      }

      // Seed ownerless rows in SQLite
      inst.store.createSession({
        id: 'ownerless-sess',
        kind: 'exercise',
        exerciseNumber: 1,
        status: 'completed',
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T01:00:00.000Z',
      });
      inst.store.insertAttempt({
        id: 'ownerless-att',
        sessionId: 'ownerless-sess',
        kind: 'exercise',
        exerciseNumber: 1,
        title: 'Ownerless Attempt',
        score: 100,
        passed: 1,
        submittedAt: '2026-06-01T01:00:00.000Z',
        detail: {},
      });
      inst.store.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2] });

      const user1 = await inst.loginAs('sub-only', 'only@example.com');
      if (scenario.addSecondAccount) {
        // Direct store guard must also refuse to adopt when >= 2 accounts exist
        assert.equal(inst.store.adoptUnownedLocalData?.(user1.accountId), false, `${scenario.name}: direct adopt must return false`);
      }

      // 1. Preview reports 0 local rows
      const previewRes = await inst.app.inject({
        method: 'GET',
        url: '/api/sync/drive/preview',
        headers: { cookie: user1.cookie },
      });
      assert.equal(previewRes.statusCode, 200, `${scenario.name}: preview failed`);
      const preview = previewRes.json();
      assert.equal(preview.hasLocalData, false, `${scenario.name}: preview must not expose ownerless rows`);
      assert.equal(preview.localSummary.sessions, 0, `${scenario.name}: sessions must be 0`);
      assert.equal(preview.localSummary.attempts, 0, `${scenario.name}: attempts must be 0`);
      assert.equal(preview.localSummary.learnerStateKeys, 0, `${scenario.name}: learnerStateKeys must be 0`);

      // 2. upload_local exports 0 ownerless rows
      const uploadRes = await inst.app.inject({
        method: 'POST',
        url: '/api/sync/drive/init',
        headers: { cookie: user1.cookie, origin: LOCAL_ORIGIN },
        payload: { strategy: 'upload_local' },
      });
      assert.equal(uploadRes.statusCode, 200, `${scenario.name}: upload_local failed`);
      assert.equal(uploadRes.json().summary.sessions, 0, `${scenario.name}: uploaded sessions must be 0`);
      assert.equal(uploadRes.json().summary.attempts, 0, `${scenario.name}: uploaded attempts must be 0`);
      assert.equal(uploadRes.json().summary.learnerStateKeys, 0, `${scenario.name}: uploaded learnerState must be 0`);

      // 3. Ownerless rows in SQLite remain completely unowned and untouched!
      assert.equal(inst.store.getSession('ownerless-sess')?.accountId, null, `${scenario.name}: session must remain unowned`);
      assert.equal(
        (inst.store.getAttempt('ownerless-att')?.detail as { accountId?: unknown }).accountId,
        undefined,
        `${scenario.name}: attempt must remain unowned`,
      );
      assert.deepEqual(
        inst.store.getLearnerState('study:progress'),
        { pathId: 'foundations', done: [1, 2] },
        `${scenario.name}: unprefixed learner_state must remain untouched`,
      );
      assert.equal(
        inst.store.getLearnerState(`account:${user1.accountId}:study:progress`),
        null,
        `${scenario.name}: must not copy ownerless state into account namespace`,
      );
    } finally {
      await inst.close();
    }
  }
});

// ---------------------------------------------------------------------------
// (d) Orphaned local attempt.sessionId normalization vs untrusted remote FK check
// ---------------------------------------------------------------------------

test('(d) extractLocalSnapshotData detaches orphaned local attempt.sessionId while remote broken FK still returns 409 SNAPSHOT_CORRUPT', async () => {
  const cloud = createMockGoogleBackend();
  const local = createSyncInstance(cloud);
  try {
    const { cookie, accountId } = await local.loginAs('sub-orphan', 'orphan@example.com');

    // Simulate a pre-existing dangling session_id in SQLite (as could exist from historical DB edits)
    local.store.db.exec('PRAGMA foreign_keys = OFF');
    local.store.db
      .prepare(
        `INSERT INTO attempts (id, session_id, kind, exercise_number, title, score, passed, submitted_at, detail)
         VALUES ('att-orphan', 'ghost-session-id', 'exercise', 5, 'Orphaned Attempt', 100, 1, '2026-06-01T00:00:00.000Z', '{}')`,
      )
      .run();
    local.store.db.exec('PRAGMA foreign_keys = ON');

    // Local extraction normalizes the missing sessionId to null
    const extracted = extractLocalSnapshotData(local.store, undefined, accountId, { includeUnownedLocal: true });
    assert.equal(extracted.attempts.length, 1);
    assert.equal(extracted.attempts[0]!.id, 'att-orphan');
    assert.equal(extracted.attempts[0]!.sessionId, null);

    // HTTP init(merge) succeeds cleanly and detaches the dangling session_id in SQLite
    const mergeRes = await local.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'merge' },
    });
    assert.equal(mergeRes.statusCode, 200);
    assert.equal(local.store.getAttempt('att-orphan')?.sessionId, null);

    // Untrusted remote Drive snapshot with broken attempt.sessionId STILL fails closed with 409 SNAPSHOT_CORRUPT!
    const brokenRemoteData: SyncSnapshotData = {
      sessions: [],
      attempts: [
        {
          id: 'remote-broken-att',
          sessionId: 'missing-remote-session',
          kind: 'exercise',
          examId: null,
          exerciseNumber: 1,
          title: 'Broken Remote Attempt',
          domain: null,
          score: 100,
          passed: 1,
          durationMs: 1000,
          startedAt: null,
          submittedAt: '2026-06-15T00:00:00.000Z',
          detail: {},
        },
      ],
      questionResults: [],
      learnerState: [],
    };
    const brokenRemoteSnap = buildSnapshot(brokenRemoteData, '2026-06-15T00:00:00.000Z');
    const fileId = mergeRes.json().driveFileId as string;
    cloud.driveFiles.set(fileId, {
      id: fileId,
      name: DRIVE_SNAPSHOT_FILENAME,
      content: JSON.stringify(brokenRemoteSnap),
      modifiedTime: '2026-06-15T00:00:00.000Z',
    });

    const badMerge = await local.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(badMerge.statusCode, 409);
    assert.equal(badMerge.json().error, 'SNAPSHOT_CORRUPT');
  } finally {
    await local.close();
  }
});

// ---------------------------------------------------------------------------
// Minimal in-memory FakeNeonPgPool for multi-tenant Neon Drive sync tests
// ---------------------------------------------------------------------------

interface FakeNeonSchemaState {
  sessions: Map<string, Record<string, unknown>>;
  attempts: Map<string, Record<string, unknown>>;
  question_results: Map<string, Record<string, unknown>>;
  learner_state: Map<string, Record<string, unknown>>;
  oauth_states: Map<string, Record<string, unknown>>;
  auth_accounts: Map<string, Record<string, unknown>>;
  auth_sessions: Map<string, Record<string, unknown>>;
  sync_state: Map<string, Record<string, unknown>>;
  labs: Map<string, Record<string, unknown>>;
}

function createEmptyFakeNeonSchemaState(): FakeNeonSchemaState {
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
  };
}

function cloneFakeNeonSchemas(src: Map<string, FakeNeonSchemaState>): Map<string, FakeNeonSchemaState> {
  const out = new Map<string, FakeNeonSchemaState>();
  for (const [k, s] of src.entries()) {
    const copy = createEmptyFakeNeonSchemaState();
    for (const table of Object.keys(copy) as Array<keyof FakeNeonSchemaState>) {
      for (const [rk, rv] of s[table].entries()) {
        copy[table].set(rk, { ...rv });
      }
    }
    out.set(k, copy);
  }
  return out;
}

class FakeNeonPgPool implements PgPoolLike {
  readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  private schemas = new Map<string, FakeNeonSchemaState>();

  private execSql(
    target: Map<string, FakeNeonSchemaState>,
    rawSql: string,
    params: readonly unknown[] = [],
  ): PgQueryResult {
    this.queries.push({ sql: rawSql, params: [...params] });
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    if (/^CREATE (SCHEMA|TABLE|INDEX) IF NOT EXISTS /i.test(sql)) {
      const m = sql.match(/"(cka_production|cka_preview)"/);
      if (m && !target.has(m[1]!)) target.set(m[1]!, createEmptyFakeNeonSchemaState());
      return { rows: [], rowCount: 0 };
    }
    const match = sql.match(/"(cka_production|cka_preview)"\."([a-z_]+)"/);
    if (!match) {
      throw new Error(`Unsupported SQL in FakeNeonPgPool: ${sql}`);
    }
    const schemaName = match[1]!;
    const tableName = match[2]! as keyof FakeNeonSchemaState;
    let state = target.get(schemaName);
    if (!state) {
      state = createEmptyFakeNeonSchemaState();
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
    let txSnapshot: Map<string, FakeNeonSchemaState> | null = null;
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
          txSnapshot = cloneFakeNeonSchemas(this.schemas);
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'COMMIT') {
          this.queries.push({ sql, params: [] });
          if (inTx && txSnapshot) this.schemas = txSnapshot;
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

  async end(): Promise<void> {}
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

function createNeonSyncInstance(
  cloud: ReturnType<typeof createMockGoogleBackend>,
  opts: {
    authEnvOverrides?: Record<string, string | undefined>;
    initialNow?: string;
    pool?: FakeNeonPgPool;
  } = {},
) {
  const pool = opts.pool ?? new FakeNeonPgPool();
  const neon = createNeonBackedStore(pool, 'cka_production');
  const encKey = randomBytes(32).toString('hex');
  const authEnv: AuthEnvInput & Record<string, string | undefined> = {
    GOOGLE_CLIENT_ID: cloud.clientId,
    GOOGLE_CLIENT_SECRET: 'prelogin-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: encKey,
    CKA_PUBLIC_MODE: 'true',
    CKA_STORAGE_ADAPTER: 'neon',
    CKA_ENVIRONMENT: 'production',
    ...opts.authEnvOverrides,
  };
  let nowMs = Date.parse(opts.initialNow ?? '2026-06-15T10:00:00.000Z');
  const fetchFn = cloud.makeFetch(() => nowMs);
  const sessions = new SessionManager({
    clusters: createFakeClusterManager(),
    content: CONTENT,
    makeClient: () => createFakeClusterClient(),
    now: () => new Date(nowMs),
    store: neon.store,
  });
  const app = buildServer({
    content: CONTENT,
    sessions,
    store: neon.store,
    neonStoreSync: neon.sync,
    authEnv,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    fetchFn,
    authNow: () => new Date(nowMs),
    webDistDir: null,
  });

  async function loginAs(sub: string, email: string) {
    const startRes = await app.inject({
      method: 'GET',
      url: '/api/auth/google/start?scope=drive&returnTo=/settings',
    });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(String(startRes.headers.location));
    const state = loc.searchParams.get('state')!;
    const nonce = loc.searchParams.get('nonce')!;
    const codeChallenge = loc.searchParams.get('code_challenge')!;
    const scope = loc.searchParams.get('scope')!;
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, { nonce, codeChallenge, scope, sub, email });

    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    });
    assert.equal(cbRes.statusCode, 302);
    const setCookie = String(cbRes.headers['set-cookie'] ?? '');
    const cookie = setCookie.split(';')[0] ?? '';
    const rawToken = cookie.replace('cka_session=', '');
    await neon.sync.ensureHydrated();
    const session = neon.store.getAuthSession(sha256Hex(rawToken));
    assert.ok(session, `expected Neon auth session after login for ${email}`);
    return { cookie, accountId: session.accountId };
  }

  return {
    app,
    store: neon.store,
    sync: neon.sync,
    pool,
    loginAs,
    async close() {
      await app.close();
      neon.store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// (e) P1-1 / SEC-27-01: Multi-tenant referential integrity in restore_drive,
//     pull, merge, and direct SQLite / Neon applySyncedData
// ---------------------------------------------------------------------------

test('(e) P1-1 / SEC-27-01: multi-tenant referential integrity blocks cross-account questionResults & attempt.sessionId spoofing (SQLite & Neon)', async () => {
  const backends: Array<{ name: string; mode: 'sqlite' | 'neon' }> = [
    { name: 'SQLite CKA_PUBLIC_MODE=true', mode: 'sqlite' },
    { name: 'Neon FakeNeonPgPool', mode: 'neon' },
  ];

  for (const backend of backends) {
    const cloud = createMockGoogleBackend();
    const allowedEnv = {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'a@example.com,b@example.com',
    };
    const inst =
      backend.mode === 'neon'
        ? createNeonSyncInstance(cloud, { authEnvOverrides: allowedEnv })
        : createSyncInstance(cloud, { authEnvOverrides: allowedEnv });

    try {
      const acctA = await inst.loginAs('sub-sec27-a', 'a@example.com');
      const acctB = await inst.loginAs('sub-sec27-b', 'b@example.com');

      // Seed Account A with session S_A, graded exam attempt A_A, and 1 question_result
      const seedAccountA = () => {
        inst.store.createSession({
          id: 'S_A',
          accountId: acctA.accountId,
          kind: 'exam',
          examId: 'mock-1',
          exerciseNumber: null,
          status: 'completed',
          clusterName: null,
          createdAt: '2026-06-01T00:00:00.000Z',
          startedAt: '2026-06-01T00:00:00.000Z',
          finishedAt: '2026-06-01T01:00:00.000Z',
          updatedAt: '2026-06-01T01:00:00.000Z',
        });
        inst.store.insertAttempt({
          id: 'A_A',
          sessionId: 'S_A',
          kind: 'exam',
          examId: 'mock-1',
          exerciseNumber: null,
          title: 'Account A Exam',
          domain: null,
          score: 92,
          passed: 1,
          durationMs: 3600_000,
          startedAt: '2026-06-01T00:00:00.000Z',
          submittedAt: '2026-06-01T01:00:00.000Z',
          detail: { accountId: acctA.accountId, legitimate: true },
        });
        inst.store.insertQuestionResults('A_A', [
          {
            attemptId: 'A_A',
            questionNumber: 1,
            awarded: 10,
            points: 10,
            score: 100,
            passed: 1,
            report: sampleReport,
            suggestion: null,
          },
        ]);
      };
      const neonSync =
        backend.mode === 'neon' ? (inst as ReturnType<typeof createNeonSyncInstance>).sync : null;
      if (neonSync) {
        await neonSync.runWithRequest(async () => {
          await neonSync.ensureHydrated();
          seedAccountA();
          await neonSync.flush();
        });
      } else {
        seedAccountA();
      }

      // Account B enables Drive sync first so /api/sync/drive/sync (pull & merge) is enabled
      const initB = await inst.app.inject({
        method: 'POST',
        url: '/api/sync/drive/init',
        headers: { cookie: acctB.cookie, origin: LOCAL_ORIGIN },
        payload: { strategy: 'upload_local' },
      });
      assert.equal(initB.statusCode, 200, `${backend.name}: Account B init upload_local must succeed`);
      const fileIdB = initB.json().driveFileId as string;

      // Attack (i): Crafted valid-checksum snapshot for Account B with questionResults referencing Account A's attempt A_A
      const forgedQrData: SyncSnapshotData = {
        sessions: [],
        attempts: [],
        questionResults: [
          {
            attemptId: 'A_A',
            questionNumber: 2,
            awarded: 0,
            points: 10,
            score: 0,
            passed: 0,
            report: sampleReport,
            suggestion: 'forged by B',
          },
        ],
        learnerState: [],
      };
      const forgedQrSnap = buildSnapshot(forgedQrData, '2026-06-15T10:10:00.000Z');
      cloud.driveFiles.set(fileIdB, {
        id: fileIdB,
        name: DRIVE_SNAPSHOT_FILENAME,
        content: JSON.stringify(forgedQrSnap),
        modifiedTime: '2026-06-15T10:10:00.000Z',
      });

      for (const req of [
        { url: '/api/sync/drive/init', payload: { strategy: 'restore_drive' }, label: 'restore_drive' },
        { url: '/api/sync/drive/sync', payload: { direction: 'pull' }, label: 'pull' },
        { url: '/api/sync/drive/sync', payload: { direction: 'merge' }, label: 'merge' },
      ]) {
        const res = await inst.app.inject({
          method: 'POST',
          url: req.url,
          headers: { cookie: acctB.cookie, origin: LOCAL_ORIGIN },
          payload: req.payload,
        });
        assert.equal(res.statusCode, 409, `${backend.name} attack (i) ${req.label} must return 409`);
        assert.equal(res.json().error, 'SNAPSHOT_CORRUPT');
      }

      // Account A's GET /api/history/A_A is 100% untouched (no forged questionNumber: 2)
      const histA = await inst.app.inject({
        method: 'GET',
        url: '/api/history/A_A',
        headers: { cookie: acctA.cookie },
      });
      assert.equal(histA.statusCode, 200, `${backend.name}: Account A history must remain readable`);
      assert.equal(histA.json().questionResults.length, 1);
      assert.equal(histA.json().questionResults[0].questionNumber, 1);

      // Attack (ii): Crafted valid-checksum snapshot for Account B with attempt referencing Account A's session S_A
      const forgedSessRefData: SyncSnapshotData = {
        sessions: [],
        attempts: [
          {
            accountId: 'google:sub-sec27-b',
            id: 'A_B_evil',
            sessionId: 'S_A',
            kind: 'exam',
            examId: 'mock-1',
            exerciseNumber: null,
            title: 'Forged Cross-Tenant Session Ref',
            domain: null,
            score: 10,
            passed: 0,
            durationMs: 1000,
            startedAt: null,
            submittedAt: '2026-06-15T10:12:00.000Z',
            detail: {},
          },
        ],
        questionResults: [],
        learnerState: [],
      };
      const forgedSessRefSnap = buildSnapshot(forgedSessRefData, '2026-06-15T10:12:00.000Z');
      cloud.driveFiles.set(fileIdB, {
        id: fileIdB,
        name: DRIVE_SNAPSHOT_FILENAME,
        content: JSON.stringify(forgedSessRefSnap),
        modifiedTime: '2026-06-15T10:12:00.000Z',
      });

      for (const req of [
        { url: '/api/sync/drive/init', payload: { strategy: 'restore_drive' }, label: 'restore_drive' },
        { url: '/api/sync/drive/sync', payload: { direction: 'pull' }, label: 'pull' },
        { url: '/api/sync/drive/sync', payload: { direction: 'merge' }, label: 'merge' },
      ]) {
        const res = await inst.app.inject({
          method: 'POST',
          url: req.url,
          headers: { cookie: acctB.cookie, origin: LOCAL_ORIGIN },
          payload: req.payload,
        });
        assert.equal(res.statusCode, 409, `${backend.name} attack (ii) ${req.label} must return 409`);
        assert.equal(res.json().error, 'SNAPSHOT_CORRUPT');
      }

      // Account A uploads and then runs restore_drive -> 200 OK with zero FK DoS!
      cloud.driveFiles.clear();
      const uploadA = await inst.app.inject({
        method: 'POST',
        url: '/api/sync/drive/init',
        headers: { cookie: acctA.cookie, origin: LOCAL_ORIGIN },
        payload: { strategy: 'upload_local' },
      });
      assert.equal(uploadA.statusCode, 200, `${backend.name}: Account A upload_local must succeed`);
      const restoreA = await inst.app.inject({
        method: 'POST',
        url: '/api/sync/drive/init',
        headers: { cookie: acctA.cookie, origin: LOCAL_ORIGIN },
        payload: { strategy: 'restore_drive' },
      });
      assert.equal(restoreA.statusCode, 200, `${backend.name}: Account A restore_drive must succeed without FK DoS`);
    } finally {
      await inst.close();
    }
  }

  // Direct unit tests on store.applySyncedData & neonBackedStore.applySyncedData
  const dir = mkdtempSync(join(tmpdir(), 'cka-direct-integrity-'));
  const sqliteStore = openStore(join(dir, 'integrity.db'));
  const neonPool = new FakeNeonPgPool();
  const neon = createNeonBackedStore(neonPool, 'cka_production');
  try {
    for (const [label, targetStore] of [
      ['SQLite Store', sqliteStore],
      ['NeonBackedStore', neon.store],
    ] as const) {
      const acctA = targetStore.upsertAuthAccount({
        providerSub: `unit-a-${label}`,
        email: 'ua@example.com',
        name: 'UA',
        pictureUrl: null,
        scopes: PROFILE_SCOPES,
        accessTokenEnc: 'enc-a',
        refreshTokenEnc: null,
        tokenExpiresAt: '2030-01-01T00:00:00.000Z',
      });
      const acctB = targetStore.upsertAuthAccount({
        providerSub: `unit-b-${label}`,
        email: 'ub@example.com',
        name: 'UB',
        pictureUrl: null,
        scopes: PROFILE_SCOPES,
        accessTokenEnc: 'enc-b',
        refreshTokenEnc: null,
        tokenExpiresAt: '2030-01-01T00:00:00.000Z',
      });
      targetStore.createSession({
        id: 'S_UNIT_A',
        accountId: acctA.id,
        kind: 'exam',
        examId: 'mock-1',
        status: 'completed',
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      });
      targetStore.insertAttempt({
        id: 'A_UNIT_A',
        sessionId: 'S_UNIT_A',
        kind: 'exam',
        examId: 'mock-1',
        title: 'Unit A',
        score: 90,
        passed: 1,
        submittedAt: '2026-06-01T00:10:00.000Z',
        detail: { accountId: acctA.id },
      });
      targetStore.setLearnerState(`account:${acctB.id}:study:progress`, { pathId: 'keep-b', done: [1] });

      // Missing session in snapshot -> SNAPSHOT_INTEGRITY_CONFLICT + full rollback
      assert.throws(
        () =>
          targetStore.applySyncedData({
            mode: 'replace',
            accountId: acctB.id,
            sessions: [],
            attempts: [
              {
                id: 'A_UNIT_B_BAD',
                sessionId: 'S_UNIT_A',
                kind: 'exam',
                examId: 'mock-1',
                exerciseNumber: null,
                title: 'Bad Ref',
                domain: null,
                score: 0,
                passed: 0,
                durationMs: 100,
                startedAt: null,
                submittedAt: '2026-06-02T00:00:00.000Z',
                detail: {},
              },
            ],
            questionResults: [],
            learnerState: [
              { key: 'study:progress', value: JSON.stringify({ pathId: 'wiped', done: [] }), updatedAt: '2026-06-02T00:00:00.000Z' },
            ],
          }),
        /SNAPSHOT_INTEGRITY_CONFLICT/,
        `${label}: must reject attempt.sessionId absent from input.sessions`,
      );

      // Missing attempt in snapshot -> SNAPSHOT_INTEGRITY_CONFLICT + full rollback
      assert.throws(
        () =>
          targetStore.applySyncedData({
            mode: 'replace',
            accountId: acctB.id,
            sessions: [],
            attempts: [],
            questionResults: [
              {
                attemptId: 'A_UNIT_A',
                questionNumber: 9,
                awarded: 0,
                points: 10,
                score: 0,
                passed: 0,
                report: sampleReport,
                suggestion: null,
              },
            ],
            learnerState: [
              { key: 'study:progress', value: JSON.stringify({ pathId: 'wiped', done: [] }), updatedAt: '2026-06-02T00:00:00.000Z' },
            ],
          }),
        /SNAPSHOT_INTEGRITY_CONFLICT/,
        `${label}: must reject questionResult.attemptId absent from input.attempts`,
      );

      // Account B's existing state rolled back intact
      assert.deepEqual(targetStore.getLearnerState(`account:${acctB.id}:study:progress`), {
        pathId: 'keep-b',
        done: [1],
      });
    }
  } finally {
    sqliteStore.close();
    neon.store.close();
  }
});

// ---------------------------------------------------------------------------
// (f) P1-2: HTTP end-to-end preservation of Knowledge Wiki, Reading Time,
//     Usage, Insight, Lab Notes/Timers (+ grade detail), and Session Titles
// ---------------------------------------------------------------------------

test('(f) P1-2: all 6 UI endpoint groups stay intact after localhost upload_local and after Preview/Prod Neon restore_drive & pull', async () => {
  const cloud = createMockGoogleBackend();
  const localDir = mkdtempSync(join(tmpdir(), 'cka-p1-2-local-'));
  const localStore = openStore(join(localDir, 'simulator.db'));
  const encKey = randomBytes(32).toString('hex');
  const localNowMs = Date.parse('2026-06-15T10:00:00.000Z');
  const localAuthEnv: AuthEnvInput & Record<string, string | undefined> = {
    GOOGLE_CLIENT_ID: cloud.clientId,
    GOOGLE_CLIENT_SECRET: 'prelogin-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: encKey,
  };
  const localSessions = new SessionManager({
    clusters: createFakeClusterManager(),
    content: CONTENT,
    makeClient: () => createFakeClusterClient(),
    now: () => new Date(localNowMs),
    store: localStore,
  });
  const localApp = buildServer({
    content: CONTENT,
    sessions: localSessions,
    store: localStore,
    authEnv: localAuthEnv,
    fetchFn: cloud.makeFetch(() => localNowMs),
    authNow: () => new Date(localNowMs),
    webDistDir: null,
  });

  const neonInst = createNeonSyncInstance(cloud, {
    initialNow: '2026-06-15T10:15:00.000Z',
    authEnvOverrides: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'p12-owner@example.com',
    },
  });

  try {
    // 1. Pre-login unauthenticated localhost activity across all 6 UI state groups
    localStore.setLearnerState('study:profile', { domainScores: { workloads: 50, storage: 90 }, hoursRemaining: 18 }, '2026-06-15T09:00:00.000Z');
    localStore.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2] }, '2026-06-15T09:05:00.000Z');

    const putRead = await localApp.inject({
      method: 'PUT',
      url: '/api/study/knowledge-read',
      payload: { readIds: ['pods-basics'] },
    });
    assert.equal(putRead.statusCode, 200);
    assert.deepEqual(putRead.json().readIds, ['pods-basics']);

    const tickRes = await localApp.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 60_000, entryId: 'pods-basics', day: '2026-06-15' },
    });
    assert.equal(tickRes.statusCode, 200);

    const idleRes = await localApp.inject({
      method: 'PATCH',
      url: '/api/study/knowledge-time/settings',
      headers: { origin: LOCAL_ORIGIN },
      payload: { idleTimeoutMs: 600_000 },
    });
    assert.equal(idleRes.statusCode, 200);

    const labSessRes = await localApp.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { exerciseNumber: 1 },
    });
    assert.equal(labSessRes.statusCode, 201);
    const labSessionId = (labSessRes.json() as { id: string }).id;

    const putLabProg = await localApp.inject({
      method: 'PUT',
      url: `/api/sessions/${labSessionId}/labs/1/progress`,
      payload: { note: 'check etcd', elapsedMs: 45_000 },
    });
    assert.equal(putLabProg.statusCode, 200);

    const blankRes = await localApp.inject({
      method: 'POST',
      url: '/api/admin/blank-cluster',
      payload: { title: 'Custom Pre-Login Sandbox' },
    });
    assert.equal(blankRes.statusCode, 201);
    const blankSessionId = (blankRes.json() as { id: string }).id;

    // 2. Sign in with Google on localhost & upload_local
    const startRes = await localApp.inject({
      method: 'GET',
      url: '/api/auth/google/start?scope=drive&returnTo=/settings',
    });
    const loc = new URL(String(startRes.headers.location));
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, {
      nonce: loc.searchParams.get('nonce')!,
      codeChallenge: loc.searchParams.get('code_challenge')!,
      scope: loc.searchParams.get('scope')!,
      sub: 'sub-p12-owner',
      email: 'p12-owner@example.com',
    });
    const cbRes = await localApp.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(loc.searchParams.get('state')!)}`,
    });
    assert.equal(cbRes.statusCode, 302);
    const localCookie = String(cbRes.headers['set-cookie'] ?? '').split(';')[0]!;
    const localAccountId = localStore.getAuthSession(sha256Hex(localCookie.replace('cka_session=', '')))!.accountId;

    const uploadRes = await localApp.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: localCookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(uploadRes.statusCode, 200);

    // 3. Assert all 6 endpoint groups remain intact IMMEDIATELY on localhost after upload_local
    const localRead = await localApp.inject({ method: 'GET', url: '/api/study/knowledge-read', headers: { cookie: localCookie } });
    assert.equal(localRead.statusCode, 200);
    assert.deepEqual(localRead.json().readIds, ['pods-basics']);

    const localTime = await localApp.inject({ method: 'GET', url: '/api/study/knowledge-time', headers: { cookie: localCookie } });
    assert.equal(localTime.statusCode, 200);
    assert.equal(localTime.json().totalMs, 60_000);
    assert.equal(localTime.json().idleTimeoutMs, 600_000);

    const localUsage = await localApp.inject({ method: 'GET', url: '/api/usage', headers: { cookie: localCookie } });
    assert.equal(localUsage.statusCode, 200);
    assert.equal(localUsage.json().totals.knowledgeMinutes, 1);
    assert.ok(localUsage.json().totals.sessions >= 2, 'owned sessions must appear in GET /api/usage even before grading');

    const localInsight = await localApp.inject({ method: 'GET', url: '/api/insight', headers: { cookie: localCookie } });
    assert.equal(localInsight.statusCode, 200);
    assert.ok(localInsight.json().studyFocus.length > 0);
    const localProfile = await localApp.inject({ method: 'GET', url: '/api/study/profile', headers: { cookie: localCookie } });
    assert.equal(localProfile.json().profile.hoursRemaining, 18);

    const localLabProg = await localApp.inject({
      method: 'GET',
      url: `/api/sessions/${labSessionId}/labs/1/progress`,
      headers: { cookie: localCookie },
    });
    assert.equal(localLabProg.statusCode, 200);
    assert.deepEqual(localLabProg.json(), { note: 'check etcd', elapsedMs: 45_000 });

    // Grade lab while authenticated -> persisted attempt detail carries synced note, elapsedMs, and accountId
    const gradeRes = await localApp.inject({
      method: 'POST',
      url: `/api/sessions/${labSessionId}/grade`,
      headers: { cookie: localCookie },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(gradeRes.statusCode, 200);
    const histList = await localApp.inject({ method: 'GET', url: '/api/history', headers: { cookie: localCookie } });
    assert.equal(histList.statusCode, 200);
    assert.equal(histList.json().length, 1);
    const attemptId = histList.json()[0].id as string;
    const histDetail = await localApp.inject({
      method: 'GET',
      url: `/api/history/${attemptId}`,
      headers: { cookie: localCookie },
    });
    assert.equal(histDetail.statusCode, 200);
    assert.equal(histDetail.json().detail.note, 'check etcd');
    assert.equal(histDetail.json().detail.elapsedMs, 45_000);
    assert.equal(histDetail.json().detail.accountId, localAccountId);

    // Verify both HTTP response and adopted namespaced session:title key in SQLite
    assert.equal(
      localStore.getLearnerState(`account:${localAccountId}:session:title:${blankSessionId}`),
      'Custom Pre-Login Sandbox',
    );
    assert.equal(localStore.getLearnerState(`session:title:${blankSessionId}`), null);
    const localSessList = await localApp.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: localCookie } });
    assert.equal(localSessList.statusCode, 200);
    const listedBlank = (localSessList.json().sessions as Array<{ id: string; title: string | null }>).find(
      (s) => s.id === blankSessionId,
    );
    assert.equal(listedBlank?.title, 'Custom Pre-Login Sandbox');

    // Authenticated blank cluster creation writes namespaced session:title:<id>
    const authBlankRes = await localApp.inject({
      method: 'POST',
      url: '/api/admin/blank-cluster',
      headers: { cookie: localCookie },
      payload: { title: 'Post-Login Sandbox' },
    });
    assert.equal(authBlankRes.statusCode, 201);
    const authBlankId = (authBlankRes.json() as { id: string }).id;
    assert.equal(
      localStore.getLearnerState(`account:${localAccountId}:session:title:${authBlankId}`),
      'Post-Login Sandbox',
    );
    assert.equal(localStore.getLearnerState(`session:title:${authBlankId}`), null);

    // Push updated snapshot (now including the graded attempt and post-login blank cluster) to Drive
    const pushRes = await localApp.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: localCookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'push' },
    });
    assert.equal(pushRes.statusCode, 200);

    // 4. Restore the exact uploaded Drive snapshot onto separate Preview/Production Neon server (different account UUID!)
    const neonAuth = await neonInst.loginAs('sub-p12-owner', 'p12-owner@example.com');
    assert.notEqual(neonAuth.accountId, localAccountId, 'Preview/Prod Neon account UUID must differ from localhost');

    const restoreRes = await neonInst.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: neonAuth.cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(restoreRes.statusCode, 200, `Neon restore_drive failed: ${restoreRes.body}`);

    // Assert all 6 endpoint groups return the exact synced data on Preview/Production Neon!
    const neonRead = await neonInst.app.inject({ method: 'GET', url: '/api/study/knowledge-read', headers: { cookie: neonAuth.cookie } });
    assert.equal(neonRead.statusCode, 200);
    assert.deepEqual(neonRead.json().readIds, ['pods-basics']);

    const neonTime = await neonInst.app.inject({ method: 'GET', url: '/api/study/knowledge-time', headers: { cookie: neonAuth.cookie } });
    assert.equal(neonTime.statusCode, 200);
    assert.equal(neonTime.json().totalMs, 60_000);
    assert.equal(neonTime.json().idleTimeoutMs, 600_000);

    const neonUsage = await neonInst.app.inject({ method: 'GET', url: '/api/usage', headers: { cookie: neonAuth.cookie } });
    assert.equal(neonUsage.statusCode, 200);
    assert.equal(neonUsage.json().totals.knowledgeMinutes, 1);
    assert.equal(neonUsage.json().totals.attempts, 1);
    assert.ok(neonUsage.json().totals.sessions >= 3);

    const neonInsight = await neonInst.app.inject({ method: 'GET', url: '/api/insight', headers: { cookie: neonAuth.cookie } });
    assert.equal(neonInsight.statusCode, 200);
    assert.equal(neonInsight.json().trend.length, 1);

    const neonLabProg = await neonInst.app.inject({
      method: 'GET',
      url: `/api/sessions/${labSessionId}/labs/1/progress`,
      headers: { cookie: neonAuth.cookie },
    });
    assert.equal(neonLabProg.statusCode, 200);
    assert.deepEqual(neonLabProg.json(), { note: 'check etcd', elapsedMs: 45_000 });

    const neonSessions = await neonInst.app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: neonAuth.cookie } });
    assert.equal(neonSessions.statusCode, 200);
    const neonBlank1 = (neonSessions.json().sessions as Array<{ id: string; title: string | null }>).find(
      (s) => s.id === blankSessionId,
    );
    const neonBlank2 = (neonSessions.json().sessions as Array<{ id: string; title: string | null }>).find(
      (s) => s.id === authBlankId,
    );
    assert.equal(neonBlank1?.title, 'Custom Pre-Login Sandbox');
    assert.equal(neonBlank2?.title, 'Post-Login Sandbox');

    // 5. Verify `pull` updates all synced UI state cleanly on Neon too
    await localApp.inject({
      method: 'PUT',
      url: '/api/study/knowledge-read',
      headers: { cookie: localCookie },
      payload: { readIds: ['pods-basics', 'services-dns'] },
    });
    await localApp.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { cookie: localCookie, origin: LOCAL_ORIGIN },
      payload: { deltaMs: 60_000, entryId: 'services-dns', day: '2026-06-15' },
    });
    const push2 = await localApp.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: localCookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'push' },
    });
    assert.equal(push2.statusCode, 200);

    const pullRes = await neonInst.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: neonAuth.cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'pull' },
    });
    assert.equal(pullRes.statusCode, 200);

    const neonReadAfterPull = await neonInst.app.inject({
      method: 'GET',
      url: '/api/study/knowledge-read',
      headers: { cookie: neonAuth.cookie },
    });
    assert.deepEqual(neonReadAfterPull.json().readIds, ['pods-basics', 'services-dns']);
    const neonUsageAfterPull = await neonInst.app.inject({
      method: 'GET',
      url: '/api/usage',
      headers: { cookie: neonAuth.cookie },
    });
    assert.equal(neonUsageAfterPull.json().totals.knowledgeMinutes, 2);
  } finally {
    await localApp.close();
    localStore.close();
    await neonInst.close();
  }
});

// ---------------------------------------------------------------------------
// (g) P2-1, P2-2, P2-3: Defense-in-depth hardening
// ---------------------------------------------------------------------------

test('(g) P2-1, P2-2, P2-3: NeonBackedStore forces adoptUnownedLocal=false, buildServer disables local adoption for previewMockRunner/productionBoundary, and snapshot rejects invalid accountId', async () => {
  // P2-1: createNeonBackedStore().applySyncedData({ ..., adoptUnownedLocal: true }) forces adoptUnownedLocal: false
  const pool = new FakeNeonPgPool();
  const neon = createNeonBackedStore(pool, 'cka_production');
  try {
    const soleAcct = neon.store.upsertAuthAccount({
      providerSub: 'p21-sole',
      email: 'p21@example.com',
      name: 'P21',
      pictureUrl: null,
      scopes: PROFILE_SCOPES,
      accessTokenEnc: 'enc',
      refreshTokenEnc: null,
      tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    });
    neon.store.createSession({
      id: 'S_OWNERLESS_NEON',
      accountId: null,
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    });

    assert.throws(
      () =>
        neon.store.applySyncedData({
          mode: 'replace',
          accountId: soleAcct.id,
          adoptUnownedLocal: true,
          sessions: [
            {
              id: 'S_OWNERLESS_NEON',
              kind: 'exercise',
              examId: null,
              exerciseNumber: 1,
              status: 'completed',
              createdAt: '2026-06-01T00:00:00.000Z',
              startedAt: null,
              finishedAt: null,
              updatedAt: '2026-06-02T00:00:00.000Z',
            },
          ],
          attempts: [],
          questionResults: [],
          learnerState: [],
        }),
      /FOREIGN_ACCOUNT_CONFLICT/,
      'NeonBackedStore must force adoptUnownedLocal=false and reject colliding ownerless session',
    );
    assert.equal(neon.store.getSession('S_OWNERLESS_NEON')?.accountId, null);
  } finally {
    neon.store.close();
  }

  // P2-2: buildServer with previewMockRunner=true OR productionBoundary disables local adoption even with NO env flags set
  for (const mode of ['previewMockRunner', 'productionBoundary'] as const) {
    const cloud = createMockGoogleBackend();
    const dir = mkdtempSync(join(tmpdir(), `cka-p22-${mode}-`));
    const p22Store = openStore(join(dir, 'p22.db'));
    const encKey = randomBytes(32).toString('hex');
    const nowMs = Date.parse('2026-06-15T10:00:00.000Z');
    const p22App = buildServer({
      content: CONTENT,
      sessions: {
        list: () => [],
        get: () => null,
        now: () => new Date(nowMs),
      } as unknown as Parameters<typeof buildServer>[0]['sessions'],
      store: p22Store,
      ...(mode === 'previewMockRunner'
        ? { previewMockRunner: true }
        : {
            productionBoundary: {
              jobs: {} as never,
              runnerVerifier: {} as never,
              callbackVerifier: {} as never,
              tickets: {} as never,
            },
          }),
      authEnv: {
        GOOGLE_CLIENT_ID: cloud.clientId,
        GOOGLE_CLIENT_SECRET: 'prelogin-secret',
        GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
        CKA_TOKEN_ENCRYPTION_KEY: encKey,
        // Intentionally omit CKA_ENVIRONMENT, CKA_PUBLIC_MODE, CKA_STORAGE_ADAPTER, CKA_PRODUCTION_BOUNDARY!
      },
      sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
      fetchFn: cloud.makeFetch(() => nowMs),
      authNow: () => new Date(nowMs),
      webDistDir: null,
    });
    try {
      p22Store.createSession({
        id: 'p22-ownerless',
        kind: 'exercise',
        exerciseNumber: 1,
        status: 'completed',
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T01:00:00.000Z',
      });
      p22Store.setLearnerState('study:progress', { pathId: 'foundations', done: [1] });

      const startRes = await p22App.inject({
        method: 'GET',
        url: '/api/auth/google/start?scope=drive&returnTo=/settings',
      });
      const loc = new URL(String(startRes.headers.location));
      const code = `code-${randomBytes(8).toString('hex')}`;
      cloud.pendingCodes.set(code, {
        nonce: loc.searchParams.get('nonce')!,
        codeChallenge: loc.searchParams.get('code_challenge')!,
        scope: loc.searchParams.get('scope')!,
        sub: `sub-p22-${mode}`,
        email: `p22-${mode}@example.com`,
      });
      const cbRes = await p22App.inject({
        method: 'GET',
        url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(loc.searchParams.get('state')!)}`,
      });
      const cookie = String(cbRes.headers['set-cookie'] ?? '').split(';')[0]!;

      const previewRes = await p22App.inject({
        method: 'GET',
        url: '/api/sync/drive/preview',
        headers: { cookie },
      });
      assert.equal(previewRes.statusCode, 200, `${mode}: preview must return 200`);
      assert.equal(previewRes.json().hasLocalData, false, `${mode}: must not expose ownerless local data`);
      assert.equal(previewRes.json().localSummary.sessions, 0);
      assert.equal(p22Store.getSession('p22-ownerless')?.accountId, null);
    } finally {
      await p22App.close();
      p22Store.close();
    }
  }

  // P2-3: parseAndVerifySnapshot rejects non-string / null / empty / whitespace accountId on schemaVersion 2 (and 1)
  const invalidAccountIds: unknown[] = [123, null, {}, [], true, '', '   ', ' google:123 '];
  for (const schemaVersion of [2, 1] as const) {
    for (const badAccountId of invalidAccountIds) {
      const payloads: Array<{ field: string; data: unknown }> = [
        {
          field: 'sessions[].accountId',
          data: {
            sessions: [
              {
                accountId: badAccountId,
                id: 's1',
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
          },
        },
        {
          field: 'attempts[].accountId',
          data: {
            sessions: [],
            attempts: [
              {
                accountId: badAccountId,
                id: 'a1',
                sessionId: null,
                kind: 'exercise',
                examId: null,
                exerciseNumber: 1,
                title: 'Lab 1',
                domain: null,
                score: 100,
                passed: 1,
                durationMs: 1000,
                startedAt: null,
                submittedAt: '2026-06-01T00:00:00.000Z',
                detail: {},
              },
            ],
            questionResults: [],
            learnerState: [],
          },
        },
        {
          field: 'learnerState[].accountId',
          data: {
            sessions: [],
            attempts: [],
            questionResults: [],
            learnerState: [
              {
                accountId: badAccountId,
                key: 'study:progress',
                value: JSON.stringify({ pathId: 'foundations', done: [1] }),
                updatedAt: '2026-06-01T00:00:00.000Z',
              },
            ],
          },
        },
      ];
      for (const p of payloads) {
        const snap = {
          schemaVersion,
          exportedAt: '2026-06-15T00:00:00.000Z',
          checksumSha256: computeSnapshotChecksum(p.data as SyncSnapshotData),
          data: p.data,
        };
        assert.throws(
          () => parseAndVerifySnapshot(JSON.stringify(snap)),
          SnapshotCorruptError,
          `schemaVersion=${schemaVersion} ${p.field}=${JSON.stringify(badAccountId)} must throw SnapshotCorruptError`,
        );
      }
    }
  }
});
