import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadContent } from '../src/content.ts';
import { hashPassphrase } from '../src/lockscreen.ts';
import type { NeonStoreSync } from '../src/neonBoundary.ts';
import { redactForLoki, resolveLokiShipperConfig } from '../src/observability.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

const VALID_TOKEN = randomBytes(24).toString('hex');
const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;
const VALID_COMMIT = 'b'.repeat(40);
const LOCKSCREEN_SECRET = randomBytes(24).toString('hex');

function makeMinimalSessions() {
  const content = loadContent();
  const sessions = new SessionManager({
    clusters: {
      create: async (name) => ({ name, context: `kind-${name}`, kubeconfig: '/tmp/unused' }),
      delete: async () => {},
      exists: async () => false,
      list: async () => [],
      contextFor: (name) => `kind-${name}`,
      kubeconfigFor: () => '/tmp/unused',
      stop: async () => {},
      start: async () => {},
    },
    content,
    makeClient: () => ({
      kubectl: async () => ({ code: 0, stdout: '', stderr: '' }),
      shell: async () => ({ code: 0, stdout: '', stderr: '' }),
    }),
  });
  return { content, sessions };
}

test('SSM-DEPLOY-05: GET /api/release-identity fails closed with 404 when CKA_RELEASE_IDENTITY_TOKEN is unset, empty, or contains whitespace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-relid-unset-'));
  const idFile = join(dir, '.release-identity.json');
  writeFileSync(idFile, JSON.stringify({ artifactDigest: VALID_DIGEST, commitSha: VALID_COMMIT }), 'utf8');

  try {
    for (const tokenEnv of [undefined, '', 'has space token 1234567890123456789012']) {
      const { content, sessions } = makeMinimalSessions();
      const env: NodeJS.ProcessEnv = {
        CKA_RELEASE_IDENTITY_FILE: idFile,
        ...(tokenEnv !== undefined ? { CKA_RELEASE_IDENTITY_TOKEN: tokenEnv } : {}),
      };
      const app = buildServer({ content, sessions, releaseIdentityEnv: env });
      try {
        const res = await app.inject({
          method: 'GET',
          url: '/api/release-identity',
          headers: { authorization: `Bearer ${VALID_TOKEN}` },
        });
        assert.equal(res.statusCode, 404);
        assert.equal(res.headers['cache-control'], 'no-store');
      } finally {
        await app.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSM-DEPLOY-05: GET /api/release-identity enforces constant-time Bearer auth (401) and returns exact 2-key JSON with Cache-Control: no-store (200)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-relid-auth-'));
  const releaseDir = join(dir, 'releases', 'a'.repeat(64));
  mkdirSync(releaseDir, { recursive: true });
  const realFile = join(releaseDir, '.release-identity.json');
  // Include an extra unexpected key to prove exact 2-key projection (no pass-through).
  writeFileSync(
    realFile,
    JSON.stringify({
      artifactDigest: VALID_DIGEST,
      commitSha: VALID_COMMIT,
      extraIgnoredField: 'must-not-leak',
    }),
    'utf8',
  );
  // Parent `current` symlink -> releaseDir mirrors EC2 atomic release symlink layout.
  const currentLink = join(dir, 'current');
  symlinkSync(releaseDir, currentLink);
  const viaCurrentFile = join(currentLink, '.release-identity.json');

  const { content, sessions } = makeMinimalSessions();
  const app = buildServer({
    content,
    sessions,
    releaseIdentityEnv: {
      CKA_RELEASE_IDENTITY_TOKEN: VALID_TOKEN,
      CKA_RELEASE_IDENTITY_FILE: viaCurrentFile,
    },
  });

  try {
    // Missing Authorization header -> 401
    const noAuth = await app.inject({ method: 'GET', url: '/api/release-identity' });
    assert.equal(noAuth.statusCode, 401);
    assert.equal(noAuth.headers['cache-control'], 'no-store');
    assert.equal(noAuth.headers['www-authenticate'], 'Bearer');

    // Wrong scheme / wrong token / prefix / extra trailing chars -> 401
    for (const badAuth of [
      `Basic ${VALID_TOKEN}`,
      `Bearer wrong-token-0123456789abcdefghijklmnopqrstuvwxyz`,
      `Bearer ${VALID_TOKEN.slice(0, -1)}`,
      `Bearer ${VALID_TOKEN}x`,
      `Bearer  ${VALID_TOKEN}`,
    ]) {
      const bad = await app.inject({
        method: 'GET',
        url: '/api/release-identity',
        headers: { authorization: badAuth },
      });
      assert.equal(bad.statusCode, 401, `Expected 401 for auth=${badAuth}`);
      assert.equal(bad.headers['cache-control'], 'no-store');
    }

    // Valid Bearer token -> 200 with exact 2-key JSON & Cache-Control: no-store
    const ok = await app.inject({
      method: 'GET',
      url: '/api/release-identity',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['cache-control'], 'no-store');
    const body = ok.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['artifactDigest', 'commitSha']);
    assert.deepEqual(body, {
      artifactDigest: VALID_DIGEST,
      commitSha: VALID_COMMIT,
    });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSM-DEPLOY-05: GET /api/release-identity rejects leaf symlinks, directories, oversized (>1024 B), missing, and malformed JSON with 503', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-relid-files-'));
  const targetFile = join(dir, 'target.json');
  writeFileSync(targetFile, JSON.stringify({ artifactDigest: VALID_DIGEST, commitSha: VALID_COMMIT }), 'utf8');

  const leafSymlink = join(dir, 'leaf-symlink.json');
  symlinkSync(targetFile, leafSymlink);

  const subDir = join(dir, 'a-directory');
  mkdirSync(subDir);

  const oversizedFile = join(dir, 'oversized.json');
  writeFileSync(
    oversizedFile,
    JSON.stringify({
      artifactDigest: VALID_DIGEST,
      commitSha: VALID_COMMIT,
      pad: 'x'.repeat(1100),
    }),
    'utf8',
  );

  const malformedJson = join(dir, 'malformed.json');
  writeFileSync(malformedJson, '{not-json', 'utf8');

  const badDigestFile = join(dir, 'bad-digest.json');
  writeFileSync(badDigestFile, JSON.stringify({ artifactDigest: 'md5:1234', commitSha: VALID_COMMIT }), 'utf8');

  const badShaFile = join(dir, 'bad-sha.json');
  writeFileSync(badShaFile, JSON.stringify({ artifactDigest: VALID_DIGEST, commitSha: 'not-a-40-hex-sha' }), 'utf8');

  const arrayJson = join(dir, 'array.json');
  writeFileSync(arrayJson, '[]', 'utf8');

  const missingFile = join(dir, 'does-not-exist.json');

  try {
    for (const [label, filePath] of [
      ['leaf symlink', leafSymlink],
      ['directory', subDir],
      ['oversized > 1024 B', oversizedFile],
      ['malformed JSON', malformedJson],
      ['invalid artifactDigest', badDigestFile],
      ['invalid commitSha', badShaFile],
      ['array JSON', arrayJson],
      ['missing file', missingFile],
    ] as const) {
      const { content, sessions } = makeMinimalSessions();
      const app = buildServer({
        content,
        sessions,
        releaseIdentityEnv: {
          CKA_RELEASE_IDENTITY_TOKEN: VALID_TOKEN,
          CKA_RELEASE_IDENTITY_FILE: filePath,
        },
      });
      try {
        const res = await app.inject({
          method: 'GET',
          url: '/api/release-identity',
          headers: { authorization: `Bearer ${VALID_TOKEN}` },
        });
        assert.equal(res.statusCode, 503, `Expected 503 for ${label}, got ${res.statusCode}`);
        assert.equal(res.headers['cache-control'], 'no-store');
      } finally {
        await app.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSM-DEPLOY-05: GET /api/release-identity executes 0 Neon DB queries and bypasses Lock Screen 423 ONLY on exact canonical GET /api/release-identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-relid-gate-'));
  const idFile = join(dir, '.release-identity.json');
  writeFileSync(idFile, JSON.stringify({ artifactDigest: VALID_DIGEST, commitSha: VALID_COMMIT }), 'utf8');

  let createContextCalls = 0;
  let ensureHydratedCalls = 0;
  let flushCalls = 0;
  const fakeNeonStoreSync = {
    createRequestContext: () => {
      createContextCalls += 1;
      return {} as ReturnType<NeonStoreSync['createRequestContext']>;
    },
    runWithContext: <T>(_ctx: unknown, fn: () => T): T => fn(),
    ensureHydrated: async () => {
      ensureHydratedCalls += 1;
    },
    isDirty: () => false,
    flush: async () => {
      flushCalls += 1;
    },
  } as unknown as NeonStoreSync;

  const passphraseHash = await hashPassphrase('correct-horse-battery-staple-99');
  const { content, sessions } = makeMinimalSessions();
  const app = buildServer({
    content,
    sessions,
    neonStoreSync: fakeNeonStoreSync,
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_ALLOWED_ORIGINS: 'https://cka-simulator.duckdns.org',
    },
    lockscreenEnv: {
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: passphraseHash,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
    },
    releaseIdentityEnv: {
      CKA_RELEASE_IDENTITY_TOKEN: VALID_TOKEN,
      CKA_RELEASE_IDENTITY_FILE: idFile,
    },
  });

  try {
    // 1. Exact canonical GET /api/release-identity bypasses Lock Screen 423 & public-mode cookie, with 0 Neon DB calls
    const ok = await app.inject({
      method: 'GET',
      url: '/api/release-identity',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { artifactDigest: VALID_DIGEST, commitSha: VALID_COMMIT });
    assert.equal(createContextCalls, 0, 'GET /api/release-identity must not allocate Neon request context');
    assert.equal(ensureHydratedCalls, 0, 'GET /api/release-identity must execute 0 DB hydration queries');
    assert.equal(flushCalls, 0, 'GET /api/release-identity must execute 0 DB flush queries');

    // 2. Unauthenticated GET /api/release-identity returns 401 (never 423) with 0 DB calls
    const unauth = await app.inject({ method: 'GET', url: '/api/release-identity' });
    assert.equal(unauth.statusCode, 401);
    assert.equal(ensureHydratedCalls, 0);

    // 3. Non-GET method on /api/release-identity does NOT bypass Lock Screen 423
    const postAttempt = await app.inject({
      method: 'POST',
      url: '/api/release-identity',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(postAttempt.statusCode, 423);

    // 4. Suffix / traversal variants do NOT bypass Lock Screen 423 (or are rejected with 400 canonicalization)
    const suffixAttempt = await app.inject({
      method: 'GET',
      url: '/api/release-identity/extra',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(suffixAttempt.statusCode, 423);

    const headAttempt = await app.inject({
      method: 'HEAD',
      url: '/api/release-identity',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(headAttempt.statusCode, 423);

    const normalizedTraversalAttempt = await app.inject({
      method: 'GET',
      url: '/api/release-identity/../sessions',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(normalizedTraversalAttempt.statusCode, 423);

    const encodedSlashAttempt = await app.inject({
      method: 'GET',
      url: '/api%2frelease-identity',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(encodedSlashAttempt.statusCode, 400);

    // 5. Normal API route remains locked with 423 LOCKSCREEN_REQUIRED
    const sessionsAttempt = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal(sessionsAttempt.statusCode, 423);
    assert.equal(ensureHydratedCalls, 0, 'Lock Screen 423 pre-check must also execute 0 DB queries');
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSM-DEPLOY-05: redactForLoki and Loki shipper config scrub CKA_RELEASE_IDENTITY_TOKEN keys and values', () => {
  const secretToken = randomBytes(24).toString('hex');
  const syntheticLokiApiKey = randomBytes(16).toString('hex');

  // 1. Key-based redaction + inline assignment string redaction + Authorization header redaction
  const redacted = redactForLoki({
    CKA_RELEASE_IDENTITY_TOKEN: secretToken,
    releaseIdentityToken: secretToken,
    authorization: `Bearer ${secretToken}`,
    line: `failed with CKA_RELEASE_IDENTITY_TOKEN=${secretToken} and Bearer ${secretToken}`,
  }) as Record<string, unknown>;

  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes(secretToken), false, `Secret token leaked in redacted output: ${serialized}`);
  assert.equal(redacted.CKA_RELEASE_IDENTITY_TOKEN, '[REDACTED]');
  assert.equal(redacted.releaseIdentityToken, '[REDACTED]');
  assert.equal(redacted.authorization, '[REDACTED]');

  // 2. resolveLokiShipperConfig includes CKA_RELEASE_IDENTITY_TOKEN in extraSecrets for raw substring scrubbing
  const cfg = resolveLokiShipperConfig(
    {
      CKA_ENVIRONMENT: 'preview',
      GRAFANA_LOKI_URL: 'https://logs-prod-032.grafana.net/loki/api/v1/push',
      GRAFANA_LOKI_USER: '123456',
      GRAFANA_API_KEY: syntheticLokiApiKey,
      CKA_RELEASE_IDENTITY_TOKEN: secretToken,
    },
    'preview',
  );
  assert.equal(cfg.enabled, true);
  assert.ok(cfg.extraSecrets.includes(secretToken), 'Loki shipper extraSecrets must include CKA_RELEASE_IDENTITY_TOKEN');

  const rawRedacted = redactForLoki({ msg: `leaked raw ${secretToken} inside text` }, cfg.extraSecrets);
  assert.equal(JSON.stringify(rawRedacted).includes(secretToken), false);
});
