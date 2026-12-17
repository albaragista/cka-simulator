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
import { openStore } from '../src/store.ts';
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
  type SyncSnapshotData,
} from '../src/sync/snapshot.ts';
import type { GradeReport } from '../src/grader/types.ts';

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

    // Sign in 1 local Google user
    const localAuth = await local.loginAs('google-sub-owner', 'owner@example.com');

    // Simulate user clicking around AFTER login (before first sync) creating post-login scoped state too
    local.store.setLearnerState(
      `account:${localAuth.accountId}:study:progress`,
      { pathId: null, done: [4] },
      '2026-06-15T09:55:00.000Z',
    );
    local.store.setLearnerState(
      `account:${localAuth.accountId}:study:knowledge_read`,
      ['network-policies'],
      '2026-06-15T09:55:00.000Z',
    );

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
    // Preview is strictly read-only: unprefixed key was not mutated yet
    assert.deepEqual(local.store.getLearnerState('study:progress'), { pathId: 'foundations', done: [1, 2, 3] });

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
        await inst.loginAs('sub-second', 'second@example.com');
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
