/**
 * Unit tests for Google Login & Drive Progress Sync primitives:
 * - SQLite schema migration (user_version 1 -> 2) and resetState isolation
 * - Transactional applySyncedData rollback on failure
 * - AES-256-GCM token encryption & key parsing
 * - OAuth returnTo validation, CSRF allowlist, and OIDC JWKS verification
 * - Untrusted snapshot validation (10 MB cap, checksum, dangerous keys, allowlist)
 * - Deterministic smart merge rules
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMainServer } from '../src/main.ts';

import { openStore, type AttemptRow, type QuestionResultRow } from '../src/store.ts';
import {
  decryptToken,
  encryptToken,
  parseEncryptionKey,
  randomToken,
  sha256Base64Url,
  sha256Hex,
} from '../src/crypto.ts';
import {
  buildReturnToRedirectUrl,
  GoogleJwksCache,
  isAllowedCsrfOrigin,
  isValidReturnTo,
  resolveAuthConfig,
  sanitizeReturnTo,
  verifyGoogleIdToken,
  type FetchLike,
} from '../src/auth/google.ts';
import {
  deleteDriveFile,
  downloadDriveSnapshot,
  DRIVE_FETCH_TIMEOUT_MS,
  findDriveSnapshotFile,
  uploadDriveSnapshot,
} from '../src/sync/drive.ts';
import {
  buildSnapshot,
  canonicalJson,
  computeSnapshotChecksum,
  isAllowedLearnerStateKey,
  MAX_SNAPSHOT_BYTES,
  mergeSnapshotData,
  parseAndVerifySnapshot,
  SnapshotCorruptError,
  SnapshotTooLargeError,
  type SyncSnapshotData,
} from '../src/sync/snapshot.ts';
import type { GradeReport } from '../src/grader/types.ts';

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cka-auth-sync-unit-'));
  return join(dir, 'test.db');
}

const sampleReport: GradeReport = {
  exerciseNumber: 1,
  source: 'authored',
  score: 100,
  passed: 1,
  total: 1,
  results: [
    {
      id: 'c1',
      title: 'pod running',
      passed: true,
      weight: 1,
      command: 'kubectl get pod nginx',
      observed: 'Running',
      expected: 'Running',
    },
  ],
};

function makeSignedJwt(params: {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
}): string {
  const headerB64 = Buffer.from(JSON.stringify(params.header), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(params.payload), 'utf8').toString('base64url');
  const input = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const sig = cryptoSign('RSA-SHA256', input, params.privateKey).toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

// ---------------------------------------------------------------------------
// 1. SQLite migration (user_version 1 -> 2) & resetState isolation
// ---------------------------------------------------------------------------

test('openStore migrates an existing user_version=1 database to user_version=2 non-destructively', () => {
  const dbPath = tempDbPath();

  // Seed a legacy V1 database manually.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      exam_id TEXT,
      exercise_number INTEGER,
      status TEXT NOT NULL,
      cluster_name TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE attempts (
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
    CREATE TABLE question_results (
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
    CREATE TABLE learner_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO sessions (id, kind, status, created_at, updated_at)
      VALUES ('legacy-s1', 'exercise', 'completed', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z');
    INSERT INTO learner_state (key, value, updated_at)
      VALUES ('study:progress', '{"pathId":"p1","done":[1,2]}', '2026-01-01T01:00:00Z');
    PRAGMA user_version = 1;
  `);
  legacy.close();

  const store = openStore(dbPath);
  try {
    const version = (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  assert.equal(version, 4);

    const tables = (
      store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name);
    for (const t of ['auth_accounts', 'auth_sessions', 'oauth_states', 'sync_state']) {
      assert.ok(tables.includes(t), `table ${t} must exist after migration`);
    }

    // Legacy data survived intact.
    assert.equal(store.getSession('legacy-s1')?.status, 'completed');
    assert.deepEqual(store.getLearnerState('study:progress'), { pathId: 'p1', done: [1, 2] });
  } finally {
    store.close();
  }
});

test('Neon Auth moderation fields persist role and banned state without changing account ownership', () => {
  const store = openStore(':memory:');
  try {
    const account = store.upsertAuthAccount({
      provider: 'neon_auth',
      providerSub: 'neon-sub-role-test',
      email: 'learner@example.test',
      name: null,
      pictureUrl: null,
      scopes: 'profile',
      accessTokenEnc: 'encrypted-token',
      refreshTokenEnc: null,
      tokenExpiresAt: '2099-01-01T00:00:00.000Z',
      role: 'lab_approved',
      banned: false,
    });
    assert.equal(account.role, 'lab_approved');
    assert.equal(account.banned, false);
    assert.equal(store.getAuthAccount(account.id)?.id, account.id);
    const banned = store.upsertAuthAccount({
      provider: 'neon_auth',
      providerSub: 'neon-sub-banned-test',
      email: 'banned@example.test',
      name: null,
      pictureUrl: null,
      scopes: 'profile',
      accessTokenEnc: 'encrypted-token',
      refreshTokenEnc: null,
      tokenExpiresAt: '2099-01-01T00:00:00.000Z',
      role: 'admin',
      banned: true,
    });
    assert.equal(banned.role, 'admin');
    assert.equal(banned.banned, true, 'banned must take precedence over an admin role');
  } finally {
    store.close();
  }
});

test('Google re-login preserves stored moderation fields until explicit revocation', () => {
  const store = openStore(':memory:');
  try {
    const first = store.upsertAuthAccount({
      provider: 'google',
      providerSub: 'google-moderation-preserve',
      email: 'learner@example.test',
      name: 'Learner',
      pictureUrl: null,
      scopes: 'openid profile',
      accessTokenEnc: 'token-1',
      refreshTokenEnc: null,
      tokenExpiresAt: '2099-01-01T00:00:00.000Z',
      role: 'admin',
      banned: true,
    });

    const relogin = store.upsertAuthAccount({
      provider: 'google',
      providerSub: 'google-moderation-preserve',
      email: 'learner@example.test',
      name: 'Learner Updated',
      pictureUrl: null,
      scopes: 'openid profile',
      accessTokenEnc: 'token-2',
      refreshTokenEnc: null,
      tokenExpiresAt: '2099-01-02T00:00:00.000Z',
    });
    assert.equal(relogin.id, first.id);
    assert.equal(relogin.role, 'admin');
    assert.equal(relogin.banned, true);

    store.updateAuthAccountModeration(first.id, null, false, '2099-01-03T00:00:00.000Z');
    const revoked = store.upsertAuthAccount({
      provider: 'google',
      providerSub: 'google-moderation-preserve',
      email: 'learner@example.test',
      name: 'Learner Updated',
      pictureUrl: null,
      scopes: 'openid profile',
      accessTokenEnc: 'token-3',
      refreshTokenEnc: null,
      tokenExpiresAt: '2099-01-03T00:00:00.000Z',
    });
    assert.equal(revoked.role, null);
    assert.equal(revoked.banned, false);
  } finally {
    store.close();
  }
});

test('Store.resetState never deletes auth_accounts, auth_sessions, oauth_states, or sync_state', () => {
  const store = openStore(tempDbPath());
  try {
    // Seed app state
    store.createSession({ id: 's1', kind: 'exercise', status: 'completed', createdAt: '2026-01-01T00:00:00Z' });
    const attemptId = store.insertAttempt({
      sessionId: 's1',
      kind: 'exam',
      title: 'Mock 1',
      score: 80,
      passed: 1,
      submittedAt: '2026-01-01T02:00:00Z',
      detail: {},
    });
    store.insertQuestionResults(attemptId, [
      { attemptId, questionNumber: 1, awarded: 7, points: 7, score: 100, passed: 1, report: sampleReport, suggestion: null },
    ]);
    store.setLearnerState('study:progress', { pathId: 'p1', done: [1] });
    store.setLearnerState('lab:s1:1', { note: 'hi', elapsedMs: 1000 });

    // Seed all 4 auth/sync tables
    const account = store.upsertAuthAccount({
      providerSub: 'sub-123',
      email: 'alice@example.com',
      name: 'Alice',
      pictureUrl: null,
      scopes: 'openid email profile https://www.googleapis.com/auth/drive.appdata',
      accessTokenEnc: 'iv:tag:ct',
      refreshTokenEnc: 'iv:tag:rt',
      tokenExpiresAt: '2026-12-31T00:00:00Z',
    });
    store.createAuthSession({
      id: sha256Hex('raw-session-token'),
      accountId: account.id,
      expiresAt: '2026-12-31T00:00:00Z',
      createdAt: '2026-01-01T00:00:00Z',
      lastSeenAt: '2026-01-01T00:00:00Z',
    });
    store.createOAuthState({
      state: 'state-1',
      codeVerifier: 'verifier-1',
      nonce: 'nonce-1',
      requestedScope: 'profile',
      returnTo: '/',
      expiresAt: '2026-12-31T00:00:00Z',
    });
    store.upsertSyncState(account.id, { driveEnabled: 1, driveFileId: 'drive-file-1', lastStatus: 'synced' });

    // Run every reset scope including `all`
    for (const scope of ['plan', 'history', 'sessions', 'all'] as const) {
      store.resetState(scope);
    }

    // App tables are empty
    assert.equal(store.getUsageRows().length, 0);
    assert.equal(store.getAttemptRows().length, 0);
    assert.equal(store.labKeyRows().length, 0);

    // Auth & sync tables are completely untouched
    assert.equal(store.getAuthAccount(account.id)?.email, 'alice@example.com');
    assert.equal(store.getAuthSession(sha256Hex('raw-session-token'))?.accountId, account.id);
    assert.equal(
      (store.db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get() as { n: number }).n,
      1,
    );
    assert.equal(store.getSyncState(account.id)?.driveFileId, 'drive-file-1');
  } finally {
    store.close();
  }
});

test('applySyncedData executes in BEGIN IMMEDIATE transaction and rolls back completely on failure', () => {
  const store = openStore(tempDbPath());
  try {
    store.createSession({
      id: 'local-s1',
      kind: 'exercise',
      status: 'completed',
      clusterName: 'cka-local',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T01:00:00Z',
    });
    store.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2] });

    // Attempt to apply data with a broken FK (questionResult references nonexistent attemptId).
    assert.throws(() => {
      store.applySyncedData({
        mode: 'replace',
        sessions: [
          {
            id: 'remote-s1',
            kind: 'exercise',
            examId: null,
            exerciseNumber: 5,
            status: 'completed',
            createdAt: '2026-02-01T00:00:00Z',
            startedAt: null,
            finishedAt: null,
            updatedAt: '2026-02-01T01:00:00Z',
          },
        ],
        attempts: [],
        questionResults: [
          {
            attemptId: 'nonexistent-attempt',
            questionNumber: 1,
            awarded: 5,
            points: 5,
            score: 100,
            passed: 1,
            report: sampleReport,
            suggestion: null,
          },
        ],
        learnerState: [
          { key: 'study:progress', value: JSON.stringify({ pathId: 'other', done: [99] }), updatedAt: '2026-02-01T01:00:00Z' },
        ],
      });
    });

    // Full rollback: original local data must be completely intact!
    assert.equal(store.getSession('local-s1')?.clusterName, 'cka-local');
    assert.equal(store.getSession('remote-s1'), null);
    assert.deepEqual(store.getLearnerState('study:progress'), { pathId: 'foundations', done: [1, 2] });
  } finally {
    store.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Crypto & Config Validation
// ---------------------------------------------------------------------------

test('parseEncryptionKey supports 64-char hex and 32-byte base64 and fails closed on invalid input', () => {
  const raw = randomBytes(32);
  const hexKey = raw.toString('hex');
  const b64Key = raw.toString('base64');
  const b64Unpadded = b64Key.replace(/=+$/, '');

  assert.deepEqual(parseEncryptionKey(hexKey), raw);
  assert.deepEqual(parseEncryptionKey(b64Key), raw);
  assert.deepEqual(parseEncryptionKey(b64Unpadded), raw);

  // Invalid inputs fail closed
  for (const bad of [
    undefined,
    '',
    'short',
    'z'.repeat(64),
    raw.subarray(0, 16).toString('hex'),
    raw.subarray(0, 16).toString('base64'),
    `${'A'.repeat(42)}!!`,
    'not-a-valid-key-at-all-123456789012345678901234',
  ]) {
    assert.equal(parseEncryptionKey(bad), null, `expected null for ${String(bad)}`);
  }
});

test('AES-256-GCM encryptToken uses fresh 12-byte IV per call and fails closed on tamper/wrong key', () => {
  const key = randomBytes(32);
  const otherKey = randomBytes(32);
  const secret = 'ya29.super-secret-oauth-token';

  const enc1 = encryptToken(secret, key);
  const enc2 = encryptToken(secret, key);

  assert.notEqual(enc1, enc2, 'fresh random IV must produce distinct ciphertexts');
  assert.equal(enc1.split(':').length, 3);
  assert.equal(Buffer.from(enc1.split(':')[0]!, 'base64').length, 12);
  assert.equal(Buffer.from(enc1.split(':')[1]!, 'base64').length, 16);

  assert.equal(decryptToken(enc1, key), secret);
  assert.equal(decryptToken(enc2, key), secret);

  // Wrong key fails closed
  assert.throws(() => decryptToken(enc1, otherKey));

  // Tampered ciphertext fails closed
  const parts = enc1.split(':');
  const ctBuf = Buffer.from(parts[2]!, 'base64');
  ctBuf[0] = (ctBuf[0]! ^ 0xff) & 0xff;
  const tampered = `${parts[0]}:${parts[1]}:${ctBuf.toString('base64')}`;
  assert.throws(() => decryptToken(tampered, key));

  // Malformed string fails closed
  assert.throws(() => decryptToken('not-valid', key));
});

test('randomToken enforces >= 32 bytes entropy and PKCE S256 matches RFC 7636', () => {
  assert.throws(() => randomToken(16));
  const tok = randomToken(32);
  assert.ok(Buffer.from(tok, 'base64url').length >= 32);
  // RFC 7636 Appendix B test vector
  const challenge = sha256Base64Url('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
  assert.equal(challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('resolveAuthConfig fails closed if any required variable is missing or malformed', () => {
  const validKey = randomBytes(32).toString('hex');
  const full = {
    GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'secret-xyz',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: validKey,
    CKA_SYNC_DEBOUNCE_MS: '2500',
  };

  const ok = resolveAuthConfig(full);
  assert.equal(ok.configured, true);
  assert.equal(ok.syncDebounceMs, 2500);

  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI', 'CKA_TOKEN_ENCRYPTION_KEY'] as const) {
    const partial = { ...full, [key]: '' };
    assert.equal(resolveAuthConfig(partial).configured, false, `missing ${key} must fail closed`);
  }

  assert.equal(resolveAuthConfig({ ...full, CKA_TOKEN_ENCRYPTION_KEY: 'bad-key' }).configured, false);
  assert.equal(resolveAuthConfig({ ...full, GOOGLE_REDIRECT_URI: 'ftp://bad' }).configured, false);
});

test('public mode rejects an empty allowlist even on loopback before creating auth state', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'cka-public-auth-')), 'state.db');
  const previousHost = process.env.HOST;
  process.env.HOST = '127.0.0.1';
  try {
    assert.throws(
      () => createMainServer({
        dbPath,
        logger: false,
        authEnv: {
          CKA_PUBLIC_MODE: 'true',
          CKA_AUTH_ALLOWED_EMAILS: ' ,  ',
        },
      }),
      /CKA_AUTH_ALLOWED_EMAILS is required when CKA_PUBLIC_MODE=true/,
    );
  } finally {
    if (previousHost === undefined) delete process.env.HOST;
    else process.env.HOST = previousHost;
  }
});

// ---------------------------------------------------------------------------
// 3. returnTo, CSRF allowlist & OIDC JWKS verification
// ---------------------------------------------------------------------------

test('returnTo validation preserves safe fragments, rejects open redirects, and defaults safely to /', () => {
  assert.equal(isValidReturnTo('/'), true);
  assert.equal(isValidReturnTo('/settings'), true);
  assert.equal(isValidReturnTo('/study/path_1-a'), true);
  assert.equal(isValidReturnTo('/#settings'), true);
  assert.equal(isValidReturnTo('/settings#hash'), true);
  assert.equal(isValidReturnTo('/study/path_1-a#section_2'), true);

  for (const bad of [
    '',
    '//evil.com',
    '//evil',
    '//evil.com#settings',
    '/\\evil.com',
    '\\evil.com',
    'https://evil.com',
    'https://evil.com/#settings',
    'http://localhost:5173/',
    'javascript:alert(1)',
    '/settings?foo=bar',
    '/settings?foo=bar#settings',
    '/#',
    '/#a#b',
    '/#foo/bar',
    '/#//evil.com',
    '/#settings?foo=bar',
    '/../etc/passwd',
  ]) {
    assert.equal(isValidReturnTo(bad), false, `must reject ${bad}`);
    assert.equal(sanitizeReturnTo(bad), '/');
  }
  assert.equal(sanitizeReturnTo(undefined), '/');
  assert.equal(sanitizeReturnTo('/settings'), '/settings');
  assert.equal(sanitizeReturnTo('/#settings'), '/#settings');

  // Callback redirect builder keeps `#fragment` after `?query` per RFC 3986
  assert.equal(buildReturnToRedirectUrl('/#settings', 'auth=ok'), '/?auth=ok#settings');
  assert.equal(buildReturnToRedirectUrl('/#settings', 'auth=drive_connected'), '/?auth=drive_connected#settings');
  assert.equal(
    buildReturnToRedirectUrl('/#settings', 'auth=error&reason=access_denied'),
    '/?auth=error&reason=access_denied#settings',
  );
  assert.equal(buildReturnToRedirectUrl('/settings#drive', 'auth=ok'), '/settings?auth=ok#drive');
  assert.equal(buildReturnToRedirectUrl('/settings', 'auth=ok'), '/settings?auth=ok');
  assert.equal(buildReturnToRedirectUrl('/', 'auth=ok'), '/?auth=ok');
  assert.equal(buildReturnToRedirectUrl('//evil.com#settings', 'auth=ok'), '/?auth=ok');
});

test('isAllowedCsrfOrigin enforces strict localhost + configured origin allowlist', () => {
  const configured = new Set(['https://cka.internal.example']);

  assert.equal(isAllowedCsrfOrigin({ origin: 'http://localhost:5173' }, configured), true);
  assert.equal(isAllowedCsrfOrigin({ origin: 'http://127.0.0.1:5174' }, configured), true);
  assert.equal(isAllowedCsrfOrigin({ origin: 'http://[::1]:5173' }, configured), true);
  assert.equal(isAllowedCsrfOrigin({ origin: 'https://cka.internal.example' }, configured), true);
  // Referer fallback when Origin is absent
  assert.equal(isAllowedCsrfOrigin({ referer: 'http://localhost:5173/settings' }, configured), true);

  // Rejections
  assert.equal(isAllowedCsrfOrigin({}, configured), false);
  assert.equal(isAllowedCsrfOrigin({ origin: 'null' }, configured), false);
  assert.equal(isAllowedCsrfOrigin({ origin: 'https://evil.com' }, configured), false);
  assert.equal(isAllowedCsrfOrigin({ origin: 'http://localhost.evil.com' }, configured), false);
  assert.equal(isAllowedCsrfOrigin({ origin: 'http://127.0.0.1.evil.com:5173' }, configured), false);
  assert.equal(isAllowedCsrfOrigin({ origin: 'http://localhost:5173/path' }, configured), false);
  // Disallowed Origin must NOT fall back to Referer
  assert.equal(
    isAllowedCsrfOrigin({ origin: 'https://evil.com', referer: 'http://localhost:5173/' }, configured),
    false,
  );
  assert.equal(isAllowedCsrfOrigin({ referer: 'https://evil.com/page' }, configured), false);
});

test('verifyGoogleIdToken verifies RSA JWKS signature and strictly validates iss, aud, exp, nonce', async () => {
  const keypair1 = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keypair2 = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk1 = { ...keypair1.publicKey.export({ format: 'jwk' }), kid: 'kid-1', use: 'sig', alg: 'RS256' };
  const jwk2 = { ...keypair2.publicKey.export({ format: 'jwk' }), kid: 'kid-2', use: 'sig', alg: 'RS256' };

  let jwksCalls = 0;
  let activeJwks = [jwk1];
  const mockFetch: FetchLike = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(url, 'https://www.googleapis.com/oauth2/v3/certs');
    jwksCalls++;
    return new Response(JSON.stringify({ keys: activeJwks }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' },
    });
  };

  const nowMs = Date.parse('2026-06-01T12:00:00Z');
  const nowSec = Math.floor(nowMs / 1000);
  const clientId = 'my-client-id.apps.googleusercontent.com';
  const expectedNonce = 'nonce-abc-123';
  const cache = new GoogleJwksCache();

  const basePayload = {
    iss: 'https://accounts.google.com',
    aud: clientId,
    sub: 'google-sub-42',
    email: 'learner@example.com',
    email_verified: true,
    name: 'CKA Learner',
    picture: 'https://lh3.googleusercontent.com/pic.png',
    nonce: expectedNonce,
    iat: nowSec - 10,
    exp: nowSec + 3600,
  };

  const validToken = makeSignedJwt({
    header: { alg: 'RS256', typ: 'JWT', kid: 'kid-1' },
    payload: basePayload,
    privateKey: keypair1.privateKey,
  });

  const claims = await verifyGoogleIdToken({
    idToken: validToken,
    clientId,
    expectedNonce,
    nowMs,
    fetchFn: mockFetch,
    jwksCache: cache,
  });
  assert.deepEqual(claims, {
    sub: 'google-sub-42',
    email: 'learner@example.com',
    emailVerified: true,
    name: 'CKA Learner',
    picture: 'https://lh3.googleusercontent.com/pic.png',
  });
  assert.equal(jwksCalls, 1);

  // Alternate valid issuer (`accounts.google.com`) reuses cached JWKS.
  const altIssToken = makeSignedJwt({
    header: { alg: 'RS256', typ: 'JWT', kid: 'kid-1' },
    payload: { ...basePayload, iss: 'accounts.google.com' },
    privateKey: keypair1.privateKey,
  });
  await verifyGoogleIdToken({ idToken: altIssToken, clientId, expectedNonce, nowMs, fetchFn: mockFetch, jwksCache: cache });
  assert.equal(jwksCalls, 1, 'should use cached JWKS for known kid');

  // Key rotation: unknown kid triggers JWKS refresh and succeeds with new key.
  activeJwks = [jwk1, jwk2];
  const rotatedToken = makeSignedJwt({
    header: { alg: 'RS256', typ: 'JWT', kid: 'kid-2' },
    payload: basePayload,
    privateKey: keypair2.privateKey,
  });
  await verifyGoogleIdToken({ idToken: rotatedToken, clientId, expectedNonce, nowMs, fetchFn: mockFetch, jwksCache: cache });
  assert.equal(jwksCalls, 2);

  // Rejections:
  // 1. Wrong issuer
  await assert.rejects(
    verifyGoogleIdToken({
      idToken: makeSignedJwt({ header: { alg: 'RS256', kid: 'kid-1' }, payload: { ...basePayload, iss: 'https://evil.example' }, privateKey: keypair1.privateKey }),
      clientId,
      expectedNonce,
      nowMs,
      fetchFn: mockFetch,
      jwksCache: cache,
    }),
    /issuer/i,
  );

  // 2. Wrong audience
  await assert.rejects(
    verifyGoogleIdToken({
      idToken: makeSignedJwt({ header: { alg: 'RS256', kid: 'kid-1' }, payload: { ...basePayload, aud: 'other-client' }, privateKey: keypair1.privateKey }),
      clientId,
      expectedNonce,
      nowMs,
      fetchFn: mockFetch,
      jwksCache: cache,
    }),
    /audience/i,
  );

  // 3. Expired token
  await assert.rejects(
    verifyGoogleIdToken({
      idToken: makeSignedJwt({ header: { alg: 'RS256', kid: 'kid-1' }, payload: { ...basePayload, exp: nowSec - 1 }, privateKey: keypair1.privateKey }),
      clientId,
      expectedNonce,
      nowMs,
      fetchFn: mockFetch,
      jwksCache: cache,
    }),
    /expired/i,
  );

  // 4. Wrong nonce
  await assert.rejects(
    verifyGoogleIdToken({
      idToken: makeSignedJwt({ header: { alg: 'RS256', kid: 'kid-1' }, payload: { ...basePayload, nonce: 'wrong-nonce' }, privateKey: keypair1.privateKey }),
      clientId,
      expectedNonce,
      nowMs,
      fetchFn: mockFetch,
      jwksCache: cache,
    }),
    /nonce/i,
  );

  // 5. Wrong signature (signed by keypair2 claiming kid-1)
  await assert.rejects(
    verifyGoogleIdToken({
      idToken: makeSignedJwt({ header: { alg: 'RS256', kid: 'kid-1' }, payload: basePayload, privateKey: keypair2.privateKey }),
      clientId,
      expectedNonce,
      nowMs,
      fetchFn: mockFetch,
      jwksCache: cache,
    }),
    /signature/i,
  );

  // 6. alg: none rejected
  const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'kid-1' })).toString('base64url')}.${Buffer.from(JSON.stringify(basePayload)).toString('base64url')}.sig`;
  await assert.rejects(
    verifyGoogleIdToken({ idToken: unsigned, clientId, expectedNonce, nowMs, fetchFn: mockFetch, jwksCache: cache }),
    /algorithm/i,
  );
});

// ---------------------------------------------------------------------------
// 4. Untrusted Snapshot Validation
// ---------------------------------------------------------------------------

test('parseAndVerifySnapshot enforces 10 MB limit, schemaVersion, checksum, dangerous keys, and key allowlist', () => {
  const baseData: SyncSnapshotData = {
    sessions: [
      {
        id: 's1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 3,
        status: 'running',
        createdAt: '2026-01-01T00:00:00Z',
        startedAt: '2026-01-01T00:01:00Z',
        finishedAt: null,
        updatedAt: '2026-01-01T00:05:00Z',
      },
    ],
    attempts: [],
    questionResults: [],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'p1', done: [1, 3] }), updatedAt: '2026-01-01T00:05:00Z' },
      { key: 'lab:s1:3', value: JSON.stringify({ note: 'good', elapsedMs: 5000 }), updatedAt: '2026-01-01T00:05:00Z' },
      { key: 'session:title:s1', value: JSON.stringify('My Lab'), updatedAt: '2026-01-01T00:05:00Z' },
    ],
    clientPreferences: { theme: { value: 'dark', updatedAt: '2026-01-01T00:05:00Z' } },
  };

  const snap = buildSnapshot(baseData, '2026-01-01T00:10:00Z');
  // buildSnapshot normalizes running -> interrupted
  assert.equal(snap.data.sessions[0]!.status, 'interrupted');

  const verified = parseAndVerifySnapshot(JSON.stringify(snap));
  assert.equal(verified.schemaVersion, 2);
  assert.equal(verified.checksumSha256, snap.checksumSha256);

  // 10 MB limit enforced before parsing
  const oversized = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 0x20);
  assert.throws(() => parseAndVerifySnapshot(oversized), SnapshotTooLargeError);

  // Bad schemaVersion
  assert.throws(
    () => parseAndVerifySnapshot(JSON.stringify({ ...snap, schemaVersion: 3 })),
    SnapshotCorruptError,
  );

  // Tampered checksum
  assert.throws(
    () => parseAndVerifySnapshot(JSON.stringify({ ...snap, checksumSha256: '0'.repeat(64) })),
    SnapshotCorruptError,
  );

  // Dangerous keys (`__proto__`, `constructor`, `prototype`) rejected
  for (const dangerousKey of ['__proto__', 'constructor', 'prototype']) {
    const evilRaw = `{"schemaVersion":1,"exportedAt":"2026-01-01T00:00:00Z","checksumSha256":"${'a'.repeat(64)}","data":{"${dangerousKey}":{"polluted":true},"sessions":[],"attempts":[],"questionResults":[],"learnerState":[]}}`;
    assert.throws(() => parseAndVerifySnapshot(evilRaw), SnapshotCorruptError, `must reject ${dangerousKey}`);
  }

  // Dangerous key inside nested learnerState[].value JSON string rejected
  const nestedEvilData: SyncSnapshotData = {
    sessions: [],
    attempts: [],
    questionResults: [],
    learnerState: [
      { key: 'lab:s1:1', value: '{"__proto__":{"admin":true}}', updatedAt: '2026-01-01T00:00:00Z' },
    ],
  };
  const nestedEvilSnap = {
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00Z',
    checksumSha256: computeSnapshotChecksum(nestedEvilData),
    data: nestedEvilData,
  };
  assert.throws(() => parseAndVerifySnapshot(JSON.stringify(nestedEvilSnap)), SnapshotCorruptError);

  // Disallowed learnerState key rejected even with valid checksum
  assert.equal(isAllowedLearnerStateKey('study:progress'), true);
  assert.equal(isAllowedLearnerStateKey('lab:s1:1'), true);
  assert.equal(isAllowedLearnerStateKey('session:title:s1'), true);
  assert.equal(isAllowedLearnerStateKey('study:'), false);
  assert.equal(isAllowedLearnerStateKey('auth:token'), false);
  assert.equal(isAllowedLearnerStateKey('evil'), false);

  const badKeyData: SyncSnapshotData = {
    sessions: [],
    attempts: [],
    questionResults: [],
    learnerState: [{ key: 'auth:injected', value: '"x"', updatedAt: '2026-01-01T00:00:00Z' }],
  };
  const badKeySnap = {
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00Z',
    checksumSha256: computeSnapshotChecksum(badKeyData),
    data: badKeyData,
  };
  assert.throws(() => parseAndVerifySnapshot(JSON.stringify(badKeySnap)), SnapshotCorruptError);
});

// ---------------------------------------------------------------------------
// 5. Deterministic Smart Merge
// ---------------------------------------------------------------------------

test('mergeSnapshotData applies all deterministic conflict-resolution rules accurately', () => {
  const makeAttempt = (overrides: Partial<AttemptRow>): AttemptRow => ({
    id: 'a-default',
    sessionId: null,
    kind: 'exam',
    examId: 'cka-mock-1',
    exerciseNumber: null,
    title: 'Mock 1',
    domain: null,
    score: 50,
    passed: 0,
    durationMs: 60000,
    startedAt: '2026-01-01T00:00:00Z',
    submittedAt: '2026-01-01T01:00:00Z',
    detail: {},
    ...overrides,
  });

  const makeQr = (attemptId: string, q: number, score: number): QuestionResultRow => ({
    attemptId,
    questionNumber: q,
    awarded: score / 10,
    points: 10,
    score,
    passed: score >= 100 ? 1 : 0,
    report: sampleReport,
    suggestion: `score-${score}`,
  });

  const local: SyncSnapshotData = {
    sessions: [
      // Tie updatedAt -> local wins; running -> interrupted
      { id: 's-tie', kind: 'exercise', examId: null, exerciseNumber: 1, status: 'running', createdAt: '2026-01-01T00:00:00Z', startedAt: null, finishedAt: null, updatedAt: '2026-01-02T10:00:00Z' },
      // Remote newer -> remote wins
      { id: 's-remote-newer', kind: 'exercise', examId: null, exerciseNumber: 2, status: 'preparing', createdAt: '2026-01-01T00:00:00Z', startedAt: null, finishedAt: null, updatedAt: '2026-01-02T10:00:00Z' },
      // Local only
      { id: 's-local-only', kind: 'exam', examId: 'cka-mock-1', exerciseNumber: null, status: 'completed', createdAt: '2026-01-01T00:00:00Z', startedAt: null, finishedAt: '2026-01-01T02:00:00Z', updatedAt: '2026-01-01T02:00:00Z' },
    ],
    attempts: [
      makeAttempt({ id: 'a-tie', title: 'Local Tie', score: 88, submittedAt: '2026-01-05T10:00:00Z' }),
      makeAttempt({ id: 'a-remote-newer', title: 'Local Old', score: 40, submittedAt: '2026-01-05T09:00:00Z' }),
      makeAttempt({ id: 'a-local-only', title: 'Local Only', score: 95, submittedAt: '2026-01-03T10:00:00Z' }),
    ],
    questionResults: [
      makeQr('a-tie', 1, 88),
      makeQr('a-remote-newer', 1, 40),
      makeQr('a-local-only', 1, 95),
    ],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: null, done: [1, 3, 5] }), updatedAt: '2026-01-06T12:00:00Z' },
      { key: 'study:knowledge_read', value: JSON.stringify(['topic-b', 'topic-a']), updatedAt: '2026-01-05T10:00:00Z' },
      { key: 'study:profile', value: JSON.stringify({ hoursRemaining: 30 }), updatedAt: '2026-01-05T10:00:00Z' },
      { key: 'lab:s-tie:1', value: JSON.stringify({ note: 'local-tie' }), updatedAt: '2026-01-05T10:00:00Z' },
      { key: 'session:title:s-remote-newer', value: JSON.stringify('Local Title'), updatedAt: '2026-01-04T10:00:00Z' },
    ],
    // Legacy local theme with NO timestamp -> remote must win!
    clientPreferences: { theme: { value: 'light' } },
  };

  const remote: SyncSnapshotData = {
    sessions: [
      { id: 's-tie', kind: 'exercise', examId: null, exerciseNumber: 99, status: 'paused', createdAt: '2026-01-01T00:00:00Z', startedAt: null, finishedAt: null, updatedAt: '2026-01-02T10:00:00Z' },
      { id: 's-remote-newer', kind: 'exercise', examId: null, exerciseNumber: 2, status: 'preparing', createdAt: '2026-01-01T00:00:00Z', startedAt: null, finishedAt: null, updatedAt: '2026-01-02T12:00:00Z' },
      { id: 's-remote-only', kind: 'exercise', examId: null, exerciseNumber: 7, status: 'paused', createdAt: '2026-01-03T00:00:00Z', startedAt: null, finishedAt: null, updatedAt: '2026-01-03T01:00:00Z' },
    ],
    attempts: [
      makeAttempt({ id: 'a-tie', title: 'Remote Tie', score: 11, submittedAt: '2026-01-05T10:00:00Z' }),
      makeAttempt({ id: 'a-remote-newer', title: 'Remote Newer', score: 92, submittedAt: '2026-01-05T11:00:00Z' }),
      makeAttempt({ id: 'a-remote-only', title: 'Remote Only', score: 77, submittedAt: '2026-01-04T10:00:00Z' }),
    ],
    questionResults: [
      makeQr('a-tie', 1, 11),
      makeQr('a-remote-newer', 1, 92),
      makeQr('a-remote-only', 2, 77),
    ],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'fast-track', done: [2, 3, 4] }), updatedAt: '2026-01-05T12:00:00Z' },
      { key: 'study:knowledge_read', value: JSON.stringify(['topic-c', 'topic-a']), updatedAt: '2026-01-06T10:00:00Z' },
      { key: 'study:profile', value: JSON.stringify({ hoursRemaining: 15 }), updatedAt: '2026-01-06T10:00:00Z' },
      { key: 'lab:s-tie:1', value: JSON.stringify({ note: 'remote-tie' }), updatedAt: '2026-01-05T10:00:00Z' },
      { key: 'session:title:s-remote-newer', value: JSON.stringify('Remote Newer Title'), updatedAt: '2026-01-06T10:00:00Z' },
    ],
    clientPreferences: { theme: { value: 'dark', updatedAt: '2026-01-05T00:00:00Z' } },
  };

  const merged = mergeSnapshotData(local, remote);
  const mergedAgain = mergeSnapshotData(local, remote);
  assert.equal(canonicalJson(merged), canonicalJson(mergedAgain), 'merge must be strictly deterministic');

  // Sessions
  const sessionById = new Map(merged.sessions.map((s) => [s.id, s]));
  assert.equal(merged.sessions.length, 4);
  assert.equal(sessionById.get('s-tie')?.exerciseNumber, 1, 'tie -> local wins');
  assert.equal(sessionById.get('s-tie')?.status, 'interrupted', 'running normalized to interrupted');
  assert.equal(sessionById.get('s-remote-newer')?.updatedAt, '2026-01-02T12:00:00Z', 'newer remote wins');
  assert.equal(sessionById.get('s-remote-newer')?.status, 'interrupted', 'preparing normalized to interrupted');
  assert.equal('clusterName' in (sessionById.get('s-tie') as unknown as Record<string, unknown>), false);

  // Attempts
  const attemptById = new Map(merged.attempts.map((a) => [a.id, a]));
  assert.equal(merged.attempts.length, 4);
  assert.equal(attemptById.get('a-tie')?.title, 'Local Tie', 'tie -> local wins');
  assert.equal(attemptById.get('a-remote-newer')?.title, 'Remote Newer', 'newer submittedAt wins');
  assert.ok(attemptById.has('a-local-only') && attemptById.has('a-remote-only'));

  // Question results
  const qrByKey = new Map(merged.questionResults.map((q) => [`${q.attemptId}:${q.questionNumber}`, q]));
  assert.equal(merged.questionResults.length, 4);
  assert.equal(qrByKey.get('a-tie:1')?.score, 88, 'tie -> local wins');
  assert.equal(qrByKey.get('a-remote-newer:1')?.score, 92, 'newer parent attempt submittedAt wins');
  assert.equal(qrByKey.get('a-local-only:1')?.score, 95);
  assert.equal(qrByKey.get('a-remote-only:2')?.score, 77);

  // Learner state
  const lsByKey = new Map(merged.learnerState.map((r) => [r.key, r]));
  // study:progress: done deduplicated union; local is newer (Jan 6) with pathId=null -> fallback non-null 'fast-track'!
  assert.deepEqual(JSON.parse(lsByKey.get('study:progress')!.value), {
    pathId: 'fast-track',
    done: [1, 2, 3, 4, 5],
  });
  // study:knowledge_read: deduplicated sorted union
  assert.deepEqual(JSON.parse(lsByKey.get('study:knowledge_read')!.value), ['topic-a', 'topic-b', 'topic-c']);
  // study:profile: remote newer (Jan 6 > Jan 5)
  assert.deepEqual(JSON.parse(lsByKey.get('study:profile')!.value), { hoursRemaining: 15 });
  // lab:*: tie -> local wins
  assert.deepEqual(JSON.parse(lsByKey.get('lab:s-tie:1')!.value), { note: 'local-tie' });
  // session:title:*: remote newer wins
  assert.equal(JSON.parse(lsByKey.get('session:title:s-remote-newer')!.value), 'Remote Newer Title');

  // Theme: legacy local has no timestamp -> remote wins
  assert.deepEqual(merged.clientPreferences?.theme, { value: 'dark', updatedAt: '2026-01-05T00:00:00Z' });

  // Theme: when both have timestamps, newer wins (and tie -> local wins)
  const localNewerTheme = mergeSnapshotData(
    { ...local, clientPreferences: { theme: { value: 'light', updatedAt: '2026-02-01T00:00:00Z' } } },
    remote,
  );
  assert.deepEqual(localNewerTheme.clientPreferences?.theme, { value: 'light', updatedAt: '2026-02-01T00:00:00Z' });

  const tieTheme = mergeSnapshotData(
    { ...local, clientPreferences: { theme: { value: 'light', updatedAt: '2026-01-05T00:00:00Z' } } },
    remote,
  );
  assert.deepEqual(tieTheme.clientPreferences?.theme, { value: 'light', updatedAt: '2026-01-05T00:00:00Z' });
});

// ---------------------------------------------------------------------------
// 6. Google Drive Client Upstream Fetch Timeout (Offline Resilience NFR)
// ---------------------------------------------------------------------------

test('Google Drive client passes AbortSignal.timeout (default 10s) to every fetch call and aborts stalled calls with TimeoutError', async () => {
  assert.equal(DRIVE_FETCH_TIMEOUT_MS, 10_000);

  const sampleSnap = buildSnapshot(
    { sessions: [], attempts: [], questionResults: [], learnerState: [] },
    '2026-06-15T10:00:00.000Z',
  );

  // Helper: fetch mock that never resolves until init.signal fires abort (simulating a hung TCP socket)
  const makeStalledFetch = (onCall?: (url: string, method: string, signal: AbortSignal) => void): FetchLike => {
    return (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      assert.ok(init?.signal instanceof AbortSignal, `Drive fetch ${method} ${url} must pass an AbortSignal`);
      const signal = init.signal;
      onCall?.(url, method, signal);
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        // Keep the event loop ref'd like an open TCP socket until AbortSignal fires
        // (AbortSignal.timeout uses an unref'd timer on Node 22.x).
        const keepAlive = setTimeout(() => {}, 60_000);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(keepAlive);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    };
  };

  const shortTimeoutMs = 30;
  const seenCalls: string[] = [];

  // 1. Metadata lookup (preferredFileId)
  await assert.rejects(
    findDriveSnapshotFile({
      accessToken: 'tok',
      preferredFileId: 'file-123',
      timeoutMs: shortTimeoutMs,
      fetchFn: makeStalledFetch((url, method) => seenCalls.push(`${method} ${new URL(url).pathname}`)),
    }),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );

  // 2. Files list (no preferredFileId)
  await assert.rejects(
    findDriveSnapshotFile({
      accessToken: 'tok',
      timeoutMs: shortTimeoutMs,
      fetchFn: makeStalledFetch((url, method) => seenCalls.push(`${method} ${new URL(url).pathname}`)),
    }),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );

  // 3. Download snapshot
  await assert.rejects(
    downloadDriveSnapshot({
      accessToken: 'tok',
      fileId: 'file-123',
      timeoutMs: shortTimeoutMs,
      fetchFn: makeStalledFetch((url, method) => seenCalls.push(`${method} ${new URL(url).pathname}`)),
    }),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );

  // 4. Upload PATCH update (existing fileId)
  await assert.rejects(
    uploadDriveSnapshot({
      accessToken: 'tok',
      fileId: 'file-123',
      snapshot: sampleSnap,
      timeoutMs: shortTimeoutMs,
      fetchFn: makeStalledFetch((url, method) => seenCalls.push(`${method} ${new URL(url).pathname}`)),
    }),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );

  // 5. Upload POST multipart create (no fileId)
  await assert.rejects(
    uploadDriveSnapshot({
      accessToken: 'tok',
      snapshot: sampleSnap,
      timeoutMs: shortTimeoutMs,
      fetchFn: makeStalledFetch((url, method) => seenCalls.push(`${method} ${new URL(url).pathname}`)),
    }),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );

  // 6. Delete file
  await assert.rejects(
    deleteDriveFile({
      accessToken: 'tok',
      fileId: 'file-123',
      timeoutMs: shortTimeoutMs,
      fetchFn: makeStalledFetch((url, method) => seenCalls.push(`${method} ${new URL(url).pathname}`)),
    }),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );

  assert.deepEqual(seenCalls, [
    'GET /drive/v3/files/file-123',
    'GET /drive/v3/files',
    'GET /drive/v3/files/file-123',
    'PATCH /upload/drive/v3/files/file-123',
    'POST /upload/drive/v3/files',
    'DELETE /drive/v3/files/file-123',
  ]);

  // 7. Combining an external AbortSignal cancels immediately with AbortError
  const controller = new AbortController();
  const pending = findDriveSnapshotFile({
    accessToken: 'tok',
    timeoutMs: 10_000,
    signal: controller.signal,
    fetchFn: makeStalledFetch(),
  });
  controller.abort();
  await assert.rejects(
    pending,
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
});
