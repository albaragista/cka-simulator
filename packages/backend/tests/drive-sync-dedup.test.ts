import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Fastify from 'fastify';

import {
  buildGoogleAuthorizationUrl,
  DRIVE_APPDATA_SCOPE,
  DRIVE_SCOPES,
  PROFILE_SCOPES,
  type FetchLike,
} from '../src/auth/google.ts';
import { registerAuthAndSyncRoutes } from '../src/auth/routes.ts';
import { sha256Base64Url, sha256Hex } from '../src/crypto.ts';
import { openStore } from '../src/store.ts';
import { DriveApiError, listDriveSnapshotFiles } from '../src/sync/drive.ts';
import {
  buildSnapshot,
  DRIVE_SNAPSHOT_FILENAME,
  LEGACY_DRIVE_SNAPSHOT_FILENAME,
  parseAndVerifySnapshot,
  type SyncSnapshotData,
} from '../src/sync/snapshot.ts';

const LOCAL_ORIGIN = 'http://localhost:5173';

interface MockDriveFile {
  id: string;
  name: string;
  content: string;
  modifiedTime: string;
  trashed?: boolean;
}

function makeDriveHarness(opts: {
  initialFiles?: MockDriveFile[];
  failDeleteIds?: Set<string>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cka-drive-dedup-'));
  const store = openStore(join(dir, 'test.db'));
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'dedup-kid-1', use: 'sig', alg: 'RS256' };
  const clientId = 'dedup-test-client.apps.googleusercontent.com';
  const clientSecret = randomBytes(16).toString('hex');
  const encKey = randomBytes(32).toString('base64');

  const pendingCodes = new Map<string, { nonce: string; codeChallenge: string; scope: string }>();
  const driveFiles = new Map<string, MockDriveFile>();
  for (const f of opts.initialFiles ?? []) {
    driveFiles.set(f.id, { ...f });
  }
  const failDeleteIds = opts.failDeleteIds ?? new Set<string>();
  const driveOps: Array<{ method: string; path: string; id?: string }> = [];
  const auditLogs: Array<Record<string, unknown>> = [];
  let fileSeq = 1;
  let nowMs = Date.parse('2026-12-22T12:00:00.000Z');

  const signIdToken = (nonce: string): string => {
    const nowSec = Math.floor(nowMs / 1000);
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'dedup-kid-1' })).toString('base64url');
    const p = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: clientId,
        sub: 'google-sub-dedup-user',
        email: 'dedup-learner@example.com',
        email_verified: true,
        name: 'Dedup Learner',
        picture: 'https://lh3.googleusercontent.com/dedup.png',
        nonce,
        iat: nowSec - 5,
        exp: nowSec + 3600,
      }),
    ).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), rsa.privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };

  const fetchFn: FetchLike = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (urlStr === 'https://www.googleapis.com/oauth2/v3/certs') {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (urlStr === 'https://oauth2.googleapis.com/token' && method === 'POST') {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const code = form.get('code') ?? '';
      const verifier = form.get('code_verifier') ?? '';
      const pending = pendingCodes.get(code);
      assert.ok(pending);
      assert.equal(sha256Base64Url(verifier), pending.codeChallenge);
      return new Response(
        JSON.stringify({
          access_token: `access-${randomBytes(8).toString('hex')}`,
          refresh_token: `refresh-${randomBytes(8).toString('hex')}`,
          expires_in: 3600,
          scope: `${PROFILE_SCOPES} ${DRIVE_APPDATA_SCOPE}`,
          token_type: 'Bearer',
          id_token: signIdToken(pending.nonce),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.hostname === 'www.googleapis.com') {
      if (url.pathname === '/drive/v3/files' && method === 'GET') {
        driveOps.push({ method, path: url.pathname });
        const files = [...driveFiles.values()]
          .filter((f) => !f.trashed && (f.name === DRIVE_SNAPSHOT_FILENAME || f.name === LEGACY_DRIVE_SNAPSHOT_FILENAME))
          .sort((a, b) => (a.modifiedTime < b.modifiedTime ? 1 : a.modifiedTime > b.modifiedTime ? -1 : 0))
          .map((f) => ({
            id: f.id,
            name: f.name,
            modifiedTime: f.modifiedTime,
            size: String(Buffer.byteLength(f.content, 'utf8')),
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
        const id = `new-drive-file-${fileSeq++}`;
        const modifiedTime = new Date(nowMs).toISOString();
        driveFiles.set(id, { id, name: metaJson.name, content: mediaJson, modifiedTime });
        driveOps.push({ method, path: url.pathname, id });
        return new Response(JSON.stringify({ id, name: metaJson.name, modifiedTime }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const patchMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (patchMatch && method === 'PATCH') {
        const id = decodeURIComponent(patchMatch[1]!);
        driveOps.push({ method, path: url.pathname, id });
        const existing = driveFiles.get(id);
        if (!existing || existing.trashed) return new Response('not found', { status: 404 });
        existing.content = String(init?.body ?? '');
        existing.modifiedTime = new Date(nowMs).toISOString();
        return new Response(JSON.stringify({ id, name: existing.name, modifiedTime: existing.modifiedTime }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (fileMatch) {
        const id = decodeURIComponent(fileMatch[1]!);
        driveOps.push({ method, path: url.pathname, id });
        const existing = driveFiles.get(id);
        if (method === 'DELETE') {
          if (failDeleteIds.has(id)) {
            return new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 });
          }
          if (!existing) return new Response('not found', { status: 404 });
          driveFiles.delete(id);
          return new Response(null, { status: 204 });
        }
        if (method === 'GET') {
          if (!existing) return new Response('not found', { status: 404 });
          if (url.searchParams.get('alt') === 'media') {
            if (existing.trashed) return new Response('not found', { status: 404 });
            return new Response(existing.content, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              id: existing.id,
              name: existing.name,
              modifiedTime: existing.modifiedTime,
              size: String(Buffer.byteLength(existing.content, 'utf8')),
              trashed: Boolean(existing.trashed),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
    }

    throw new Error(`Unhandled mock fetch: ${method} ${urlStr}`);
  };

  const app = Fastify({ logger: false });
  registerAuthAndSyncRoutes(app, {
    store,
    authEnv: {
      GOOGLE_CLIENT_ID: clientId,
      GOOGLE_CLIENT_SECRET: clientSecret,
      GOOGLE_REDIRECT_URI: 'http://localhost:5174/api/auth/google/callback',
      CKA_TOKEN_ENCRYPTION_KEY: encKey,
      CKA_ALLOWED_ORIGINS: LOCAL_ORIGIN,
    },
    fetchFn,
    now: () => new Date(nowMs),
    observability: { emitAuditLog: (record) => auditLogs.push(record) },
  });

  const signInWithDrive = async (): Promise<{ cookie: string; accountId: string }> => {
    const startRes = await app.inject({
      method: 'GET',
      url: '/api/auth/google/start?scope=drive&returnTo=/settings',
    });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(startRes.headers.location!);
    const state = loc.searchParams.get('state')!;
    const nonce = loc.searchParams.get('nonce')!;
    const codeChallenge = loc.searchParams.get('code_challenge')!;
    const scope = loc.searchParams.get('scope')!;
    const code = `code-${randomBytes(8).toString('hex')}`;
    pendingCodes.set(code, { nonce, codeChallenge, scope });

    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    });
    assert.equal(cbRes.statusCode, 302);
    const setCookie = String(cbRes.headers['set-cookie']);
    const cookie = setCookie.split(';', 1)[0]!;
    const rawToken = cookie.replace(/^cka_session=/, '');
    const authSession = store.getAuthSession(sha256Hex(rawToken));
    assert.ok(authSession);
    return { cookie, accountId: authSession.accountId };
  };

  return {
    app,
    store,
    driveFiles,
    driveOps,
    auditLogs,
    failDeleteIds,
    signInWithDrive,
    ownerKey: 'google:google-sub-dedup-user',
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    close: async () => {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeRichSnapshotJson(ownerKey: string, exportedAt: string): string {
  const data: SyncSnapshotData = {
    sessions: [
      {
        accountId: ownerKey,
        id: 'sess-rich-1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 8,
        status: 'completed',
        createdAt: '2026-12-20T10:00:00.000Z',
        startedAt: '2026-12-20T10:01:00.000Z',
        finishedAt: '2026-12-20T10:20:00.000Z',
        updatedAt: '2026-12-20T10:20:00.000Z',
      },
    ],
    attempts: [
      {
        id: 'att-rich-1',
        sessionId: 'sess-rich-1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 8,
        title: 'Node Drain and Cordon',
        domain: 'Cluster Architecture',
        score: 100,
        passed: 1,
        durationMs: 120000,
        startedAt: '2026-12-20T10:01:00.000Z',
        submittedAt: '2026-12-20T10:20:00.000Z',
        detail: { accountId: ownerKey },
      },
    ],
    questionResults: [
      {
        attemptId: 'att-rich-1',
        questionNumber: 1,
        awarded: 100,
        points: 100,
        score: 100,
        passed: 1,
        report: {
          exerciseNumber: 8,
          source: 'authored',
          score: 100,
          passed: 1,
          total: 1,
          results: [],
        },
        suggestion: null,
      },
    ],
    learnerState: [
      {
        key: 'study:progress',
        value: JSON.stringify({ pathId: 'beginner', done: [1, 2, 8] }),
        updatedAt: '2026-12-20T10:20:00.000Z',
      },
    ],
  };
  return JSON.stringify(buildSnapshot(data, exportedAt));
}

function makeEmptySnapshotJson(ownerKey: string, exportedAt: string): string {
  const data: SyncSnapshotData = {
    sessions: [
      {
        accountId: ownerKey,
        id: 'sess-empty-1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 1,
        status: 'interrupted',
        createdAt: '2026-12-22T09:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        updatedAt: '2026-12-22T09:00:00.000Z',
      },
    ],
    attempts: [],
    questionResults: [],
    learnerState: [],
  };
  return JSON.stringify(buildSnapshot(data, exportedAt));
}

test('buildGoogleAuthorizationUrl sets include_granted_scopes=true for both profile and drive scopes while preserving prompt semantics', () => {
  const profileUrl = new URL(
    buildGoogleAuthorizationUrl({
      clientId: 'client-123.apps.googleusercontent.com',
      redirectUri: 'http://localhost:5174/api/auth/google/callback',
      requestedScope: 'profile',
      state: 'state-1',
      nonce: 'nonce-1',
      codeVerifier: 'verifier-1',
    }),
  );
  assert.equal(profileUrl.searchParams.get('scope'), PROFILE_SCOPES);
  assert.equal(profileUrl.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(profileUrl.searchParams.get('prompt'), 'select_account');

  const driveUrl = new URL(
    buildGoogleAuthorizationUrl({
      clientId: 'client-123.apps.googleusercontent.com',
      redirectUri: 'http://localhost:5174/api/auth/google/callback',
      requestedScope: 'drive',
      state: 'state-2',
      nonce: 'nonce-2',
      codeVerifier: 'verifier-2',
    }),
  );
  assert.equal(driveUrl.searchParams.get('scope'), DRIVE_SCOPES);
  assert.equal(driveUrl.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(driveUrl.searchParams.get('prompt'), 'consent');
});

test('listDriveSnapshotFiles lists all appDataFolder duplicates, deduplicates, checks preferredFileId cleanly, and propagates 401/500 errors', async () => {
  const seenUrls: string[] = [];
  const fetchFn: FetchLike = async (input) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(urlStr);
    const url = new URL(urlStr);
    if (url.pathname === '/drive/v3/files') {
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
      assert.equal(url.searchParams.get('pageSize'), '20');
      assert.equal(url.searchParams.get('orderBy'), 'modifiedTime desc');
      return new Response(
        JSON.stringify({
          files: [
            { id: 'file-b', name: DRIVE_SNAPSHOT_FILENAME, modifiedTime: '2026-12-22T10:00:00Z', size: '120' },
            { id: 'file-a', name: DRIVE_SNAPSHOT_FILENAME, modifiedTime: '2026-12-21T10:00:00Z', size: '240' },
            { id: 'file-b', name: DRIVE_SNAPSHOT_FILENAME, modifiedTime: '2026-12-22T10:00:00Z', size: '120' },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.pathname === '/drive/v3/files/file-preferred-extra') {
      return new Response(
        JSON.stringify({
          id: 'file-preferred-extra',
          name: DRIVE_SNAPSHOT_FILENAME,
          modifiedTime: '2026-12-22T11:00:00Z',
          size: '80',
          trashed: false,
        }),
        { status: 200 },
      );
    }
    if (url.pathname === '/drive/v3/files/file-trashed') {
      return new Response(
        JSON.stringify({ id: 'file-trashed', name: DRIVE_SNAPSHOT_FILENAME, trashed: true }),
        { status: 200 },
      );
    }
    if (url.pathname === '/drive/v3/files/file-missing') {
      return new Response('not found', { status: 404 });
    }
    if (url.pathname === '/drive/v3/files/file-unauth') {
      return new Response('unauthorized', { status: 401 });
    }
    if (url.pathname === '/drive/v3/files/file-err') {
      return new Response('internal error', { status: 500 });
    }
    throw new Error(`unexpected ${urlStr}`);
  };

  // Includes preferredFileId when not returned in files.list and deduplicates files.list
  const withExtra = await listDriveSnapshotFiles({
    accessToken: 'tok',
    preferredFileId: 'file-preferred-extra',
    fetchFn,
  });
  assert.deepEqual(
    withExtra.map((f) => f.id),
    ['file-b', 'file-a', 'file-preferred-extra'],
  );

  // Skips extra GET when preferredFileId is already in files.list
  const beforeCount = seenUrls.length;
  const alreadyListed = await listDriveSnapshotFiles({
    accessToken: 'tok',
    preferredFileId: 'file-a',
    fetchFn,
  });
  assert.equal(seenUrls.length - beforeCount, 1);
  assert.deepEqual(
    alreadyListed.map((f) => f.id),
    ['file-b', 'file-a'],
  );

  // Ignores 404 and trashed preferredFileId cleanly
  const missingPref = await listDriveSnapshotFiles({ accessToken: 'tok', preferredFileId: 'file-missing', fetchFn });
  assert.deepEqual(missingPref.map((f) => f.id), ['file-b', 'file-a']);
  const trashedPref = await listDriveSnapshotFiles({ accessToken: 'tok', preferredFileId: 'file-trashed', fetchFn });
  assert.deepEqual(trashedPref.map((f) => f.id), ['file-b', 'file-a']);

  // Rethrows 401 and non-404 errors on preferredFileId lookup
  await assert.rejects(
    () => listDriveSnapshotFiles({ accessToken: 'tok', preferredFileId: 'file-unauth', fetchFn }),
    (err: unknown) => err instanceof DriveApiError && err.status === 401,
  );
  await assert.rejects(
    () => listDriveSnapshotFiles({ accessToken: 'tok', preferredFileId: 'file-err', fetchFn }),
    (err: unknown) => err instanceof DriveApiError && err.status === 500,
  );
});

test('Split-brain duplicates: preview merges all files, sync(merge) coalesces to smallest id & deletes duplicate strictly after upload, and transient delete errors never fail sync', async () => {
  const ownerKey = 'google:google-sub-dedup-user';
  const richId = '1sYeACV1Rx4znDlQ-rich';
  const emptyId = '1tUNwJK-hOXmYBvd-empty';
  const h = makeDriveHarness({
    initialFiles: [
      {
        id: richId,
        name: DRIVE_SNAPSHOT_FILENAME,
        content: makeRichSnapshotJson(ownerKey, '2026-12-20T10:20:00.000Z'),
        modifiedTime: '2026-12-20T10:20:00.000Z',
      },
      {
        id: emptyId,
        name: DRIVE_SNAPSHOT_FILENAME,
        content: makeEmptySnapshotJson(ownerKey, '2026-12-22T09:00:00.000Z'),
        modifiedTime: '2026-12-22T09:00:00.000Z',
      },
    ],
  });

  try {
    const { cookie, accountId } = await h.signInWithDrive();
    // Simulate Production pinned to the newer-but-empty duplicate `emptyId`.
    h.store.upsertSyncState(accountId, {
      driveEnabled: 1,
      driveFileId: emptyId,
      updatedAt: '2026-12-22T09:00:00.000Z',
    });

    // 1. GET /api/sync/drive/preview must report merged counts across BOTH files and canonical smallest id
    const previewRes = await h.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie },
    });
    assert.equal(previewRes.statusCode, 200);
    const preview = previewRes.json();
    assert.equal(preview.hasRemoteData, true);
    assert.equal(preview.remoteSummary.driveFileId, richId);
    assert.equal(preview.remoteSummary.sessions, 2);
    assert.equal(preview.remoteSummary.attempts, 1);
    assert.equal(preview.remoteSummary.questionResults, 1);
    assert.equal(preview.remoteSummary.learnerStateKeys, 1);

    // 2. POST /api/sync/drive/sync (merge) coalesces into canonical smallest id, uploads FIRST, then deletes duplicate
    h.driveOps.length = 0;
    const syncRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(syncRes.statusCode, 200);
    const syncBody = syncRes.json();
    assert.equal(syncBody.summary.sessions, 2);
    assert.equal(syncBody.summary.attempts, 1);
    assert.equal(syncBody.summary.questionResults, 1);

    const patchIdx = h.driveOps.findIndex((op) => op.method === 'PATCH' && op.id === richId);
    const deleteIdx = h.driveOps.findIndex((op) => op.method === 'DELETE' && op.id === emptyId);
    assert.ok(patchIdx >= 0, 'Expected PATCH upload to canonical smallest id');
    assert.ok(deleteIdx > patchIdx, 'Duplicate DELETE must occur strictly AFTER canonical PATCH upload succeeds');

    assert.deepEqual([...h.driveFiles.keys()], [richId], 'Only canonical smallest id must remain in Drive');
    assert.equal(h.store.getSyncState(accountId)?.driveFileId, richId);
    const mergedRemote = parseAndVerifySnapshot(h.driveFiles.get(richId)!.content);
    assert.equal(mergedRemote.data.sessions.length, 2);
    assert.equal(mergedRemote.data.attempts.length, 1);
    assert.deepEqual(
      h.store.getLearnerState(`account:${accountId}:study:progress`),
      { pathId: 'beginner', done: [1, 2, 8] },
    );

    // 3. Re-introduce a duplicate whose DELETE fails with 500 -> sync(merge) must STILL succeed 200 OK
    const stubbornDupId = '1zStubbornDup';
    h.driveFiles.set(stubbornDupId, {
      id: stubbornDupId,
      name: DRIVE_SNAPSHOT_FILENAME,
      content: makeEmptySnapshotJson(ownerKey, '2026-12-22T11:00:00.000Z'),
      modifiedTime: '2026-12-22T11:00:00.000Z',
    });
    h.failDeleteIds.add(stubbornDupId);

    const tolerantRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(tolerantRes.statusCode, 200);
    assert.equal(h.store.getSyncState(accountId)?.driveFileId, richId);
  } finally {
    await h.close();
  }
});

test('Split-brain duplicates: sync(pull) restores merged data & consolidates duplicates, and DELETE /api/sync/drive/remote deletes all duplicates', async () => {
  const ownerKey = 'google:google-sub-dedup-user';
  const richId = '1a-canonical-rich';
  const emptyId = '1z-pinned-empty';
  const h = makeDriveHarness({
    initialFiles: [
      {
        id: richId,
        name: DRIVE_SNAPSHOT_FILENAME,
        content: makeRichSnapshotJson(ownerKey, '2026-12-20T10:20:00.000Z'),
        modifiedTime: '2026-12-20T10:20:00.000Z',
      },
      {
        id: emptyId,
        name: DRIVE_SNAPSHOT_FILENAME,
        content: makeEmptySnapshotJson(ownerKey, '2026-12-22T09:00:00.000Z'),
        modifiedTime: '2026-12-22T09:00:00.000Z',
      },
    ],
  });

  try {
    const { cookie, accountId } = await h.signInWithDrive();
    h.store.upsertSyncState(accountId, {
      driveEnabled: 1,
      driveFileId: emptyId,
      updatedAt: '2026-12-22T09:00:00.000Z',
    });

    // 1. sync(pull) restores merged data across BOTH duplicates, writes canonical file first, then deletes duplicate
    h.driveOps.length = 0;
    const pullRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'pull' },
    });
    assert.equal(pullRes.statusCode, 200);
    assert.equal(pullRes.json().summary.attempts, 1);
    assert.equal(pullRes.json().summary.sessions, 2);

    const patchIdx = h.driveOps.findIndex((op) => op.method === 'PATCH' && op.id === richId);
    const deleteIdx = h.driveOps.findIndex((op) => op.method === 'DELETE' && op.id === emptyId);
    assert.ok(patchIdx >= 0, 'pull with duplicates must upload consolidated snapshot to canonical file');
    assert.ok(deleteIdx > patchIdx, 'pull must delete duplicate strictly after consolidated upload succeeds');
    assert.deepEqual([...h.driveFiles.keys()], [richId]);
    assert.equal(h.store.getSyncState(accountId)?.driveFileId, richId);
    assert.equal(h.store.listAttempts().length, 1);
    assert.deepEqual(
      h.store.getLearnerState(`account:${accountId}:study:progress`),
      { pathId: 'beginner', done: [1, 2, 8] },
    );

    // 2. Add a second duplicate back, then DELETE /api/sync/drive/remote must delete ALL duplicates
    h.driveFiles.set('1z-second-dup', {
      id: '1z-second-dup',
      name: DRIVE_SNAPSHOT_FILENAME,
      content: makeEmptySnapshotJson(ownerKey, '2026-12-22T11:30:00.000Z'),
      modifiedTime: '2026-12-22T11:30:00.000Z',
    });
    const delRes = await h.app.inject({
      method: 'DELETE',
      url: '/api/sync/drive/remote',
      headers: { cookie, origin: LOCAL_ORIGIN },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().deleted, true);
    assert.equal(h.driveFiles.size, 0, 'DELETE /api/sync/drive/remote must remove ALL duplicate files');
    assert.equal(h.store.getSyncState(accountId)?.driveFileId, null);
  } finally {
    await h.close();
  }
});

test('Legacy-only v1 sync(merge) uploads canonical v2 before deleting the v1 file', async () => {
  const ownerKey = 'google:google-sub-dedup-user';
  const legacyId = '1legacy-v1-only';
  const h = makeDriveHarness({
    initialFiles: [
      {
        id: legacyId,
        name: LEGACY_DRIVE_SNAPSHOT_FILENAME,
        content: makeRichSnapshotJson(ownerKey, '2026-12-22T09:00:00.000Z'),
        modifiedTime: '2026-12-22T09:00:00.000Z',
      },
    ],
  });

  try {
    const { cookie, accountId } = await h.signInWithDrive();
    h.store.upsertSyncState(accountId, {
      driveEnabled: 1,
      driveFileId: legacyId,
      updatedAt: '2026-12-22T09:00:00.000Z',
    });
    h.driveOps.length = 0;

    const result = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(result.statusCode, 200, result.body);

    const uploadIdx = h.driveOps.findIndex((op) => op.method === 'POST');
    const deleteIdx = h.driveOps.findIndex((op) => op.method === 'DELETE' && op.id === legacyId);
    assert.ok(uploadIdx >= 0, 'legacy-only merge must create canonical v2');
    assert.ok(deleteIdx > uploadIdx, 'v1 deletion must follow successful v2 upload');
    assert.equal(h.driveFiles.size, 1);
    const [canonical] = [...h.driveFiles.values()];
    assert.equal(canonical?.name, DRIVE_SNAPSHOT_FILENAME);
    assert.equal(parseAndVerifySnapshot(canonical!.content).schemaVersion, 2);
    assert.equal(h.store.getSyncState(accountId)?.driveFileId, canonical?.id);
  } finally {
    await h.close();
  }
});

test('Legacy v1 delete failure is observable while uploaded canonical v2 remains valid', async () => {
  const ownerKey = 'google:google-sub-dedup-user';
  const legacyId = '1legacy-delete-fails';
  const h = makeDriveHarness({
    initialFiles: [{
      id: legacyId,
      name: LEGACY_DRIVE_SNAPSHOT_FILENAME,
      content: makeRichSnapshotJson(ownerKey, '2026-12-22T09:00:00.000Z'),
      modifiedTime: '2026-12-22T09:00:00.000Z',
    }],
    failDeleteIds: new Set([legacyId]),
  });

  try {
    const { cookie, accountId } = await h.signInWithDrive();
    h.store.upsertSyncState(accountId, { driveEnabled: 1, driveFileId: legacyId, updatedAt: '2026-12-22T09:00:00.000Z' });
    const result = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(result.statusCode, 200, result.body);
    const canonical = [...h.driveFiles.values()].find((file) => file.name === DRIVE_SNAPSHOT_FILENAME);
    assert.ok(canonical, 'canonical v2 must remain after cleanup failure');
    assert.equal(parseAndVerifySnapshot(canonical.content).schemaVersion, 2);
    assert.ok(h.driveFiles.has(legacyId), 'failed legacy deletion must not be reported as successful');
    const failure = h.auditLogs.find((record) => record.event === 'drive_snapshot_cleanup_failed');
    assert.deepEqual(failure, { event: 'drive_snapshot_cleanup_failed', level: 'warn', fileKind: 'legacy' });
    assert.ok(!JSON.stringify(failure).includes(legacyId), 'cleanup telemetry must not include file IDs');
  } finally {
    await h.close();
  }
});

test('Split-brain duplicates still fail closed on 409 SNAPSHOT_CORRUPT and FOREIGN_ACCOUNT_CONFLICT while push overwrite recovery still succeeds', async () => {
  const ownerKey = 'google:google-sub-dedup-user';

  // Case A: sibling duplicate has corrupt JSON -> preview, sync(merge), sync(pull) MUST fail closed 409
  const hCorrupt = makeDriveHarness({
    initialFiles: [
      {
        id: '1a-valid',
        name: DRIVE_SNAPSHOT_FILENAME,
        content: makeEmptySnapshotJson(ownerKey, '2026-12-22T09:00:00.000Z'),
        modifiedTime: '2026-12-22T09:00:00.000Z',
      },
      {
        id: '1b-corrupt',
        name: DRIVE_SNAPSHOT_FILENAME,
        content: '{"schemaVersion":2,"checksumSha256":"bad","data":{}}',
        modifiedTime: '2026-12-22T09:05:00.000Z',
      },
    ],
  });
  try {
    const { cookie, accountId } = await hCorrupt.signInWithDrive();
    hCorrupt.store.upsertSyncState(accountId, {
      driveEnabled: 1,
      driveFileId: '1a-valid',
      updatedAt: '2026-12-22T09:00:00.000Z',
    });

    const previewCorrupt = await hCorrupt.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie },
    });
    assert.equal(previewCorrupt.statusCode, 409);
    assert.equal(previewCorrupt.json().error, 'SNAPSHOT_CORRUPT');

    const mergeCorrupt = await hCorrupt.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(mergeCorrupt.statusCode, 409);
    assert.equal(mergeCorrupt.json().error, 'SNAPSHOT_CORRUPT');

    // Explicit push overwrite recovery overwrites canonical smallest id and removes corrupt duplicate
    const pushRecover = await hCorrupt.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'push' },
    });
    assert.equal(pushRecover.statusCode, 200);
    assert.deepEqual([...hCorrupt.driveFiles.keys()], ['1a-valid']);
    assert.equal(hCorrupt.store.getSyncState(accountId)?.driveFileId, '1a-valid');
  } finally {
    await hCorrupt.close();
  }

  // Case B: sibling duplicate belongs to a foreign account -> MUST fail closed 409 FOREIGN_ACCOUNT_CONFLICT
  const hForeign = makeDriveHarness({
    initialFiles: [
      {
        id: '1a-owned',
        name: DRIVE_SNAPSHOT_FILENAME,
        content: makeEmptySnapshotJson(ownerKey, '2026-12-22T09:00:00.000Z'),
        modifiedTime: '2026-12-22T09:00:00.000Z',
      },
      {
        id: '1b-foreign',
        name: LEGACY_DRIVE_SNAPSHOT_FILENAME,
        content: makeRichSnapshotJson('google:someone-else-999', '2026-12-22T09:05:00.000Z'),
        modifiedTime: '2026-12-22T09:05:00.000Z',
      },
    ],
  });
  try {
    const { cookie, accountId } = await hForeign.signInWithDrive();
    hForeign.store.upsertSyncState(accountId, {
      driveEnabled: 1,
      driveFileId: '1a-owned',
      updatedAt: '2026-12-22T09:00:00.000Z',
    });

    const previewForeign = await hForeign.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie },
    });
    assert.equal(previewForeign.statusCode, 409);
    assert.equal(previewForeign.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(previewForeign.json().reason, 'FOREIGN_ACCOUNT_CONFLICT');

    const pullForeign = await hForeign.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'pull' },
    });
    assert.equal(pullForeign.statusCode, 409);
    assert.equal(pullForeign.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(pullForeign.json().reason, 'FOREIGN_ACCOUNT_CONFLICT');
    // Neither duplicate was deleted when validation failed closed
    assert.equal(hForeign.driveFiles.size, 2);
  } finally {
    await hForeign.close();
  }
});
