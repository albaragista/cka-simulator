import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import WebSocket from 'ws';

import { createCliServer, runHashPassphraseCommand } from '../src/cli.ts';
import { loadContent, REPO_ROOT } from '../src/content.ts';
import { sha256Hex } from '../src/crypto.ts';
import {
  LOCKSCREEN_COOKIE_NAME,
  NeonLockscreenStore,
  SqliteLockscreenStore,
  UpstashLockscreenStore,
  assertSeparateUpstashEnvironments,
  defaultScryptDerive,
  hashClientIp,
  hashPassphrase,
  isPrivateOrLoopbackIp,
  parseLockscreenEnabled,
  parseLockscreenTtlSeconds,
  parsePassphraseHash,
  parseUpstashUrl,
  resolveClientIp,
  resolveLockscreenConfig,
  resolveUpstashConfig,
  signUnlockToken,
  verifyUnlockToken,
  type LockscreenAuditEntry,
  type ScryptDeriveFn,
} from '../src/lockscreen.ts';
import { createMainServer } from '../src/main.ts';
import {
  buildNeonSchemaStatements,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/neonBoundary.ts';
import {
  assertDistinctSigningSecrets,
  environmentAudience,
  signEnvelope,
} from '../src/productionBoundary.ts';
import { buildServer } from '../src/server.ts';
import { getSharedTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';
import { openStore } from '../src/store.ts';
import type { FetchLike } from '../src/auth/google.ts';

const PROD_NEON_URL = 'postgres://ep-prod-lock.ap-southeast-1.aws.neon.tech/cka_prod?sslmode=verify-full';
const PREVIEW_NEON_URL = 'postgres://ep-preview-lock.ap-southeast-1.aws.neon.tech/cka_preview?sslmode=verify-full';

const PROD_RUNNER_SECRET = 'r'.repeat(32);
const PROD_CALLBACK_SECRET = 'c'.repeat(32);
const PREVIEW_RUNNER_SECRET = 'p'.repeat(32);
const PREVIEW_CALLBACK_SECRET = 'v'.repeat(32);
const LOCKSCREEN_SECRET = 'l'.repeat(32);
const LOCKSCREEN_SECRET_ALT = 'k'.repeat(32);

const UPSTASH_PREVIEW_URL = 'https://preview-lock-kv.upstash.io';
const UPSTASH_PREVIEW_TOKEN = 'u'.repeat(24);
const UPSTASH_PROD_URL = 'https://prod-lock-kv.upstash.io';
const UPSTASH_PROD_TOKEN = 't'.repeat(24);

const VALID_PASSPHRASE = 'Correct-Horse-Battery-Staple-2026!';
const ALT_PASSPHRASE = 'Another-Strong-Admin-Passphrase-99!';
const PRECOMPUTED_HASH = await hashPassphrase(VALID_PASSPHRASE);
const ALT_HASH = await hashPassphrase(ALT_PASSPHRASE);

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string | null {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === 'string'
      ? [setCookieHeader]
      : [];
  for (const header of list) {
    const first = header.split(';', 1)[0] ?? '';
    const idx = first.indexOf('=');
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return first.slice(idx + 1).trim();
    }
  }
  return null;
}

function firstSetCookieHeader(setCookieHeader: string | string[] | undefined, name: string): string | null {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === 'string'
      ? [setCookieHeader]
      : [];
  for (const header of list) {
    if (header.startsWith(`${name}=`)) return header;
  }
  return null;
}

/**
 * Lightweight fake PostgreSQL pool supporting `lockscreen_attempts` SQL and DDL
 * plus query counting so zero-DB guarantees and persistence are tested offline.
 */
class FakeLockscreenPgPool implements PgPoolLike {
  readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  private readonly tables = new Map<
    string,
    Map<string, { ip_hash: string; failed_count: number; first_failed_at: string; locked_until: string | null }>
  >();

  private table(schema: string) {
    let map = this.tables.get(schema);
    if (!map) {
      map = new Map();
      this.tables.set(schema, map);
    }
    return map;
  }

  private exec(rawSql: string, params: readonly unknown[] = []): PgQueryResult {
    this.queries.push({ sql: rawSql, params: [...params] });
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/^CREATE (SCHEMA|TABLE|INDEX) IF NOT EXISTS /i.test(sql)) return { rows: [], rowCount: 0 };

    const match = sql.match(/"(cka_production|cka_preview)"\."([a-z_]+)"/);
    if (!match) return { rows: [], rowCount: 0 };
    const [, schema, tableName] = match as unknown as [string, string, string];
    if (tableName === 'boundary_nonces' && sql.startsWith('INSERT INTO')) {
      return { rows: [{ nonce: String(params[1]) }], rowCount: 1 };
    }
    if (tableName !== 'lockscreen_attempts') {
      return { rows: [], rowCount: 0 };
    }
    const rows = this.table(schema);

    if (sql.startsWith('SELECT')) {
      const ipHash = String(params[0]);
      const found = rows.get(ipHash);
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.startsWith('DELETE FROM')) {
      if (params.length === 2) {
        const [nowIso, cutoffIso] = params as [string, string];
        let removed = 0;
        for (const [k, row] of rows.entries()) {
          const expired =
            (row.locked_until !== null && row.locked_until <= nowIso) ||
            (row.locked_until === null && row.first_failed_at <= cutoffIso);
          if (expired) {
            rows.delete(k);
            removed += 1;
          }
        }
        return { rows: [], rowCount: removed };
      }
      if (params.length === 3) {
        const [ipHash, nowIso, cutoffIso] = params as [string, string, string];
        let removed = 0;
        for (const [k, row] of rows.entries()) {
          const matchRow =
            k === ipHash ||
            (row.locked_until !== null && row.locked_until <= nowIso) ||
            (row.locked_until === null && row.first_failed_at <= cutoffIso);
          if (matchRow) {
            rows.delete(k);
            removed += 1;
          }
        }
        return { rows: [], rowCount: removed };
      }
    }
    if (sql.startsWith('INSERT INTO')) {
      const [ipHash, failedCount, firstFailedAt, lockedUntil] = params as [
        string,
        number,
        string,
        string | null,
      ];
      rows.set(ipHash, {
        ip_hash: ipHash,
        failed_count: failedCount,
        first_failed_at: firstFailedAt,
        locked_until: lockedUntil,
      });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  async query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<R>> {
    return this.exec(sql, params) as PgQueryResult<R>;
  }

  async connect(): Promise<PgClientLike> {
    return {
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => this.exec(sql, params) as PgQueryResult<R>,
      release: () => {},
    };
  }

  async end(): Promise<void> {}

  rowCount(schema: 'cka_production' | 'cka_preview'): number {
    return this.table(schema).size;
  }
}

/**
 * Deterministic in-memory Upstash Redis REST pipeline fake supporting GET, SET EX, DEL,
 * auth Bearer checks, call logs, and injectable failure modes (HTTP 500 / AbortError).
 */
class FakeUpstashServer {
  readonly kv = new Map<string, { value: string; exSeconds?: number }>();
  readonly calls: Array<{ url: string; auth: string | null; commands: string[][] }> = [];
  nextFailure: 'http500' | 'abort' | null = null;
  private readonly expectedToken: string;

  constructor(expectedToken: string) {
    this.expectedToken = expectedToken;
  }

  readonly fetchFn: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization');
    const commands = JSON.parse(String(init?.body ?? '[]')) as string[][];
    this.calls.push({ url, auth, commands });

    if (this.nextFailure === 'abort') {
      this.nextFailure = null;
      throw new DOMException('The operation was aborted due to timeout', 'AbortError');
    }
    if (this.nextFailure === 'http500') {
      this.nextFailure = null;
      return new Response(JSON.stringify({ error: 'internal error' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (auth !== `Bearer ${this.expectedToken}`) {
      return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }

    const results = commands.map((cmd) => {
      const op = cmd[0]?.toUpperCase();
      if (op === 'GET') {
        const entry = this.kv.get(cmd[1]!);
        return { result: entry ? entry.value : null };
      }
      if (op === 'SET') {
        const key = cmd[1]!;
        const value = cmd[2]!;
        const exSeconds = cmd[3]?.toUpperCase() === 'EX' ? Number(cmd[4]) : undefined;
        this.kv.set(key, { value, exSeconds });
        return { result: 'OK' };
      }
      if (op === 'DEL') {
        const existed = this.kv.delete(cmd[1]!);
        return { result: existed ? 1 : 0 };
      }
      return { error: `ERR unknown command ${op}` };
    });

    return new Response(JSON.stringify(results), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

// ---------------------------------------------------------------------------
// 1. Startup Fail-Closed Validation (createMainServer + cli.ts serve)
// ---------------------------------------------------------------------------

test('startup fails closed on invalid CKA_LOCKSCREEN_ENABLED, scrypt hash, signing secrets, TTL, and Upstash config', async () => {
  // CKA_LOCKSCREEN_ENABLED strict parsing
  assert.equal(parseLockscreenEnabled(undefined), false);
  assert.equal(parseLockscreenEnabled('false'), false);
  assert.equal(parseLockscreenEnabled('true'), true);
  for (const invalid of ['', '1', '0', 'yes', 'no', ' true ', 'TRUE', 'FALSE', 'on']) {
    assert.throws(() => parseLockscreenEnabled(invalid), /CKA_LOCKSCREEN_ENABLED/);
  }

  // CKA_LOCKSCREEN_TTL_SECONDS strict parsing
  assert.equal(parseLockscreenTtlSeconds(undefined), 28_800);
  assert.equal(parseLockscreenTtlSeconds('60'), 60);
  assert.equal(parseLockscreenTtlSeconds('28800'), 28_800);
  assert.equal(parseLockscreenTtlSeconds('86400'), 86_400);
  for (const invalid of ['', '59', '86401', '3600.5', ' 3600 ', '-60', '+60', 'abc', '0']) {
    assert.throws(() => parseLockscreenTtlSeconds(invalid), /CKA_LOCKSCREEN_TTL_SECONDS/);
  }

  // scrypt hash strict parsing
  const validSalt16 = Buffer.alloc(16, 0xab).toString('base64url');
  const validHash32 = Buffer.alloc(32, 0xcd).toString('base64url');
  assert.doesNotThrow(() =>
    parsePassphraseHash(`scrypt$N=16384,r=8,p=1$${validSalt16}$${validHash32}`),
  );
  assert.doesNotThrow(() =>
    parsePassphraseHash(`scrypt$N=65536,r=8,p=1$${validSalt16}$${validHash32}`),
  );

  const invalidHashes = [
    undefined,
    '',
    `bcrypt$N=16384,r=8,p=1$${validSalt16}$${validHash32}`,
    `scrypt$N=8192,r=8,p=1$${validSalt16}$${validHash32}`, // N < 16384
    `scrypt$N=24000,r=8,p=1$${validSalt16}$${validHash32}`, // N not power of two
    `scrypt$N=131072,r=8,p=1$${validSalt16}$${validHash32}`, // N > 65536
    `scrypt$N=16384,r=7,p=1$${validSalt16}$${validHash32}`, // r < 8
    `scrypt$N=16384,r=17,p=1$${validSalt16}$${validHash32}`, // r > 16
    `scrypt$N=16384,r=8,p=0$${validSalt16}$${validHash32}`, // p < 1
    `scrypt$N=16384,r=8,p=3$${validSalt16}$${validHash32}`, // p > 2
    `scrypt$N=65536,r=16,p=1$${validSalt16}$${validHash32}`, // > 64 MiB
    `scrypt$N=65536,r=8,p=2$${validSalt16}$${validHash32}`, // > 64 MiB
    `scrypt$N=16384,r=8,p=1$${Buffer.alloc(15, 1).toString('base64url')}$${validHash32}`, // salt < 16B
    `scrypt$N=16384,r=8,p=1$${Buffer.alloc(33, 1).toString('base64url')}$${validHash32}`, // salt > 32B
    `scrypt$N=16384,r=8,p=1$${validSalt16}$${Buffer.alloc(31, 2).toString('base64url')}`, // hash != 32B
    `scrypt$N=16384,r=8,p=1$${validSalt16}=$${validHash32}`, // padded base64
    `scrypt$N=16384,r=8,p=1$abc+def/12345678901234$${validHash32}`, // non-base64url
  ];
  for (const h of invalidHashes) {
    assert.throws(() => parsePassphraseHash(h), /CKA_LOCKSCREEN_PASSPHRASE_HASH/);
  }

  // Signing secret strength & distinctness
  assert.throws(
    () =>
      resolveLockscreenConfig({
        CKA_LOCKSCREEN_ENABLED: 'true',
        CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
        CKA_LOCKSCREEN_SIGNING_SECRET: 'too-short-secret',
      }),
    /CKA_LOCKSCREEN_SIGNING_SECRET/,
  );
  assert.throws(
    () =>
      resolveLockscreenConfig({
        CKA_LOCKSCREEN_ENABLED: 'true',
        CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
        CKA_LOCKSCREEN_SIGNING_SECRET: 'changeme-changeme-changeme-changeme',
      }),
    /CKA_LOCKSCREEN_SIGNING_SECRET/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
        CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
        CKA_LOCKSCREEN_SIGNING_SECRET: PROD_RUNNER_SECRET,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
        CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
        CKA_LOCKSCREEN_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_PRODUCTION_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
        CKA_PREVIEW_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      }),
    /must be distinct/,
  );

  // Upstash URL, twin, and 2-env isolation validation
  for (const badUrl of [
    'http://preview-kv.upstash.io',
    'https://user:pass@preview-kv.upstash.io',
    'https://preview-kv.upstash.io?foo=bar',
    'https://preview-kv.upstash.io#frag',
    'https://localhost',
    'https://127.0.0.1',
    ' https://preview-kv.upstash.io ',
  ]) {
    assert.throws(() => parseUpstashUrl('UPSTASH_REDIS_REST_URL_PREVIEW', badUrl));
  }
  assert.throws(
    () =>
      resolveUpstashConfig(
        { UPSTASH_REDIS_REST_URL_PREVIEW: UPSTASH_PREVIEW_URL },
        'preview',
      ),
    /must both be set together/,
  );
  assert.throws(
    () =>
      resolveUpstashConfig(
        { UPSTASH_REDIS_REST_TOKEN_PRODUCTION: UPSTASH_PROD_TOKEN },
        'production',
      ),
    /must both be set together/,
  );
  assert.throws(
    () =>
      assertSeparateUpstashEnvironments({
        UPSTASH_REDIS_REST_URL_PREVIEW: UPSTASH_PREVIEW_URL,
        UPSTASH_REDIS_REST_URL_PRODUCTION: UPSTASH_PREVIEW_URL,
      }),
    /two separate Upstash databases/,
  );
  assert.throws(
    () =>
      assertSeparateUpstashEnvironments({
        UPSTASH_REDIS_REST_URL_PREVIEW: UPSTASH_PREVIEW_URL,
        UPSTASH_REDIS_REST_URL_PRODUCTION: UPSTASH_PROD_URL,
        UPSTASH_REDIS_REST_TOKEN_PREVIEW: UPSTASH_PREVIEW_TOKEN,
        UPSTASH_REDIS_REST_TOKEN_PRODUCTION: UPSTASH_PREVIEW_TOKEN,
      }),
    /must be distinct/,
  );

  // Both createMainServer() and cli.ts serve (createCliServer) fail closed on invalid lockscreen config
  const badEnv: NodeJS.ProcessEnv = {
    CKA_LOCKSCREEN_ENABLED: 'yes',
  };
  assert.throws(() => createMainServer({ env: badEnv, logger: false }), /CKA_LOCKSCREEN_ENABLED/);
  await assert.rejects(
    () => createCliServer({ env: badEnv, skipKubectlDetection: true, logger: false }),
    /CKA_LOCKSCREEN_ENABLED/,
  );

  const duplicateSecretEnv: NodeJS.ProcessEnv = {
    CKA_ENVIRONMENT: 'preview',
    CKA_PREVIEW_MOCK_RUNNER: 'true',
    CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
    CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
    CKA_LOCKSCREEN_ENABLED: 'true',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
    CKA_LOCKSCREEN_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
  };
  assert.throws(() => createMainServer({ env: duplicateSecretEnv, logger: false }), /must be distinct/);
  await assert.rejects(
    () => createCliServer({ env: duplicateSecretEnv, skipKubectlDetection: true, logger: false }),
    /must be distinct/,
  );
});

// ---------------------------------------------------------------------------
// 2. cli.ts hash-passphrase Secret-Safe Helper & Subprocess
// ---------------------------------------------------------------------------

test('cli.ts hash-passphrase reads piped stdin, rejects argv secrets and weak/short passphrases, and verifies via unlock', async () => {
  // 1) Refuses CLI argv secrets
  let argvErr = '';
  let argvOut = '';
  const argvExit = await runHashPassphraseCommand([VALID_PASSPHRASE], {
    stdin: Readable.from([]),
    stdout: new PassThrough().on('data', (d) => { argvOut += d.toString(); }),
    stderr: new PassThrough().on('data', (d) => { argvErr += d.toString(); }),
  });
  assert.equal(argvExit, 1);
  assert.equal(argvOut, '');
  assert.match(argvErr, /refusing to accept passphrase via CLI arguments/i);
  assert.equal(argvErr.includes(VALID_PASSPHRASE), false);

  // 2) Rejects < 16 chars, > 256 UTF-8 bytes, repeated char, and weak/placeholder passphrases
  for (const weak of [
    'short-pass-1234',
    'a'.repeat(20),
    'password12345678',
    'changeme-changeme',
    'cka-simulator-default',
    'x'.repeat(257),
    '🔑'.repeat(65),
  ]) {
    let out = '';
    let err = '';
    const code = await runHashPassphraseCommand([], {
      stdin: Readable.from([`${weak}\n`]),
      stdout: new PassThrough().on('data', (d) => { out += d.toString(); }),
      stderr: new PassThrough().on('data', (d) => { err += d.toString(); }),
    });
    assert.equal(code, 1, `expected rejection for weak/invalid passphrase (${weak.slice(0, 12)})`);
    assert.equal(out, '');
    assert.ok(err.length > 0);
  }

  // 3) Subprocess `cli.ts hash-passphrase` via piped stdin produces valid scrypt$N=16384,r=8,p=1$...
  const cliPath = resolve(REPO_ROOT, 'packages/backend/src/cli.ts');
  const stdout = execFileSync(
    process.execPath,
    ['--experimental-strip-types', cliPath, 'hash-passphrase'],
    {
      input: `${VALID_PASSPHRASE}\n`,
      encoding: 'utf8',
    },
  );
  const generatedHash = stdout.trim();
  assert.match(generatedHash, /^scrypt\$N=16384,r=8,p=1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  parsePassphraseHash(generatedHash);

  // Subprocess rejects extra argv with exit code 1
  assert.throws(() => {
    execFileSync(
      process.execPath,
      ['--experimental-strip-types', cliPath, 'hash-passphrase', 'leak-in-argv-12345678'],
      { encoding: 'utf8', stdio: 'pipe' },
    );
  });

  // 4) Generated hash verifies end-to-end against POST /api/lockscreen/unlock
  const dir = mkdtempSync(join(tmpdir(), 'cka-lock-cli-'));
  const { app } = createMainServer({
    dbPath: join(dir, 'test.db'),
    logger: false,
    webDistDir: null,
    env: {
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: generatedHash,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
    },
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'http://localhost:5173' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().unlocked, true);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Zero-DB / Zero-KV Guarantees, Route Order, SPA & /api/runner/* & /ws/terminal
// ---------------------------------------------------------------------------

test('zero-DB and zero-KV guarantees on health, status, lock, locked 423 routes, locked WS 1008, SPA, and runner HMAC routes', async () => {
  const pool = new FakeLockscreenPgPool();
  const upstash = new FakeUpstashServer(UPSTASH_PREVIEW_TOKEN);
  const distDir = mkdtempSync(join(tmpdir(), 'cka-lock-spa-'));
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><head></head><body>SPA</body></html>');

  let ptySpawnCount = 0;
  const { app, sessions } = createMainServer({
    logger: false,
    webDistDir: distDir,
    neonPoolFactory: () => pool,
    lockscreenFetchFn: upstash.fetchFn,
    createPty: async () => {
      ptySpawnCount += 1;
      return {
        write: () => {},
        resize: () => {},
        kill: () => {},
        onData: () => {},
        onExit: () => {},
      };
    },
    env: {
      NODE_ENV: 'production',
      CKA_PUBLIC_MODE: 'true',
      CKA_ENVIRONMENT: 'preview',
      CKA_PREVIEW_MOCK_RUNNER: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
      CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
      CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
      CKA_AUTH_ALLOWED_EMAILS: 'admin@example.com',
      CKA_ALLOWED_ORIGINS: 'https://preview.cka.example',
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      UPSTASH_REDIS_REST_URL_PREVIEW: UPSTASH_PREVIEW_URL,
      UPSTASH_REDIS_REST_TOKEN_PREVIEW: UPSTASH_PREVIEW_TOKEN,
    },
  });

  try {
    // Health probes -> 200, 0 DB/KV
    for (const path of ['/health', '/ready', '/api/health', '/api/ready']) {
      const res = await app.inject({ method: 'GET', url: path });
      assert.equal(res.statusCode, 200, `expected 200 on ${path}`);
    }

    // Static SPA route -> 200 while locked, 0 DB/KV
    const spaRes = await app.inject({ method: 'GET', url: '/' });
    assert.equal(spaRes.statusCode, 200);
    assert.match(spaRes.body, /SPA/);

    // Lockscreen status -> 200 unlocked:false, Cache-Control: no-store, 0 DB/KV
    const statusRes = await app.inject({ method: 'GET', url: '/api/lockscreen/status' });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.headers['cache-control'], 'no-store');
    assert.deepEqual(statusRes.json(), { enabled: true, unlocked: false });

    // Lock endpoint -> 200 unlocked:false, Cache-Control: no-store, clear cookie with Secure, 0 DB/KV
    const lockRes = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/lock',
      headers: { origin: 'https://preview.cka.example' },
    });
    assert.equal(lockRes.statusCode, 200);
    assert.equal(lockRes.headers['cache-control'], 'no-store');
    assert.deepEqual(lockRes.json(), { unlocked: false });
    const clearedHeader = firstSetCookieHeader(lockRes.headers['set-cookie'], LOCKSCREEN_COOKIE_NAME);
    assert.ok(clearedHeader?.includes('Max-Age=0'));
    assert.ok(clearedHeader?.includes('HttpOnly'));
    assert.ok(clearedHeader?.includes('SameSite=Lax'));
    assert.ok(clearedHeader?.includes('Secure'));

    // Every application/auth/prerequisites/sync API returns 423 LOCKSCREEN_REQUIRED + Cache-Control: no-store with 0 DB/KV
    const lockedRoutes: Array<{ method: 'GET' | 'POST'; url: string }> = [
      { method: 'GET', url: '/api/prerequisites' },
      { method: 'GET', url: '/api/auth/session' },
      { method: 'GET', url: '/api/auth/google/start' },
      { method: 'GET', url: '/api/auth/google/callback?code=abc&state=xyz' },
      { method: 'POST', url: '/api/auth/logout' },
      { method: 'GET', url: '/api/exercises' },
      { method: 'GET', url: '/api/sessions' },
      { method: 'GET', url: '/api/sync/drive/preview' },
    ];
    for (const route of lockedRoutes) {
      const res = await app.inject({ method: route.method, url: route.url });
      assert.equal(res.statusCode, 423, `expected 423 on ${route.method} ${route.url}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.deepEqual(res.json(), { error: 'LOCKSCREEN_REQUIRED' });
    }

    assert.equal(pool.queries.length, 0, '0 Neon SQL queries before WS/runner checks');
    assert.equal(upstash.calls.length, 0, '0 Upstash fetch calls before WS/runner checks');

    // /ws/terminal locked gate: disallowed Origin destroys socket before upgrade;
    // allowed Origin without cka_unlock closes with 1008 LOCKSCREEN_REQUIRED (0 DB, 0 KV, 0 PTY)
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === 'object');
    const port = addr.port;

    // Disallowed origin -> socket destroyed (error event, no 1008 close)
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?session=any-session`, {
        headers: { origin: 'https://evil.example' },
      });
      ws.once('error', () => resolvePromise());
      ws.once('open', () => rejectPromise(new Error('expected disallowed origin to fail before upgrade')));
    });

    // Allowed origin, missing cka_unlock -> 1008 LOCKSCREEN_REQUIRED
    const wsClose = await new Promise<{ code: number; reason: string }>((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?session=any-session`, {
        headers: { origin: 'https://preview.cka.example' },
      });
      ws.once('close', (code, reasonBuf) => {
        resolvePromise({ code, reason: reasonBuf.toString('utf8') });
      });
      ws.once('error', rejectPromise);
    });
    assert.equal(wsClose.code, 1008);
    assert.equal(wsClose.reason, 'LOCKSCREEN_REQUIRED');
    assert.equal(ptySpawnCount, 0);
    assert.equal(pool.queries.length, 0, 'locked WS upgrade must execute 0 SQL queries');
    assert.equal(upstash.calls.length, 0, 'locked WS upgrade must execute 0 Upstash calls');

    // HMAC-verified /api/runner/* route bypasses lockscreen 423 (reaches runner handler -> 404 job_not_found, not 423!)
    const signed = signEnvelope(
      { jobId: 'job-missing', accountId: 'acct-1', sessionId: 'sess-1', environment: 'preview' as const },
      PREVIEW_RUNNER_SECRET,
      Date.now(),
      'nonce-runner-bypass',
      environmentAudience('cka-runner', 'preview'),
    );
    const runnerRes = await app.inject({
      method: 'POST',
      url: '/api/runner/jobs/job-missing',
      payload: signed,
    });
    assert.equal(runnerRes.statusCode, 404);
    assert.deepEqual(runnerRes.json(), { error: 'job_not_found' });
    assert.equal(upstash.calls.length, 0);
    assert.ok(sessions);
  } finally {
    await app.close();
    rmSync(distDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Cookie Flags, Epoch Rotation, Cross-Env Replay & Expiry (0 DB/KV)
// ---------------------------------------------------------------------------

test('cka_unlock cookie enforces flags, immediate epoch rotation invalidation, cross-env isolation, and expiry with 0 DB/KV', async () => {
  let nowMs = Date.parse('2026-06-01T10:00:00.000Z');
  const pool = new FakeLockscreenPgPool();

  // Instance A: preview with PRECOMPUTED_HASH
  const previewEnv: NodeJS.ProcessEnv = {
    CKA_ENVIRONMENT: 'preview',
    CKA_PREVIEW_MOCK_RUNNER: 'true',
    CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
    CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
    CKA_ALLOWED_ORIGINS: 'https://preview.cka.example',
    CKA_LOCKSCREEN_ENABLED: 'true',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
    CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
    CKA_LOCKSCREEN_TTL_SECONDS: '3600',
  };
  const dir1 = mkdtempSync(join(tmpdir(), 'cka-lock-cookie-1-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'cka-lock-cookie-2-'));
  const server1 = createMainServer({
    dbPath: join(dir1, 'test.db'),
    env: previewEnv,
    logger: false,
    webDistDir: null,
    lockscreenNow: () => new Date(nowMs),
  });

  // Instance B: preview with ROTATED passphrase hash (ALT_HASH) and same signing secret
  const serverRotated = createMainServer({
    dbPath: join(dir2, 'test.db'),
    env: {
      ...previewEnv,
      CKA_LOCKSCREEN_PASSPHRASE_HASH: ALT_HASH,
    },
    logger: false,
    webDistDir: null,
    lockscreenNow: () => new Date(nowMs),
  });

  // Instance C: production with same signing secret and hash (testing aud cross-env replay rejection)
  const serverProd = createMainServer({
    env: {
      CKA_PRODUCTION_BOUNDARY: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
      CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
    },
    neonPoolFactory: () => pool,
    logger: false,
    webDistDir: null,
    lockscreenNow: () => new Date(nowMs),
  });

  try {
    const unlockRes = await server1.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(unlockRes.statusCode, 200);
    assert.equal(unlockRes.headers['cache-control'], 'no-store');
    assert.equal(unlockRes.json().unlocked, true);
    assert.equal(unlockRes.json().expiresAt, '2026-06-01T11:00:00.000Z');

    const setCookie = firstSetCookieHeader(unlockRes.headers['set-cookie'], LOCKSCREEN_COOKIE_NAME);
    assert.ok(setCookie);
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    assert.equal(setCookie.includes('SameSite=None'), false);
    assert.ok(setCookie.includes('Path=/'));
    assert.ok(setCookie.includes('Max-Age=3600'));
    assert.ok(setCookie.includes('Secure'));

    const token = extractCookieValue(unlockRes.headers['set-cookie'], LOCKSCREEN_COOKIE_NAME)!;
    assert.ok(token);

    // Valid cookie unlocks /api/lockscreen/status and /api/exercises
    const statusOk = await server1.app.inject({
      method: 'GET',
      url: '/api/lockscreen/status',
      headers: { cookie: `${LOCKSCREEN_COOKIE_NAME}=${token}` },
    });
    assert.deepEqual(statusOk.json(), {
      enabled: true,
      unlocked: true,
      expiresAt: '2026-06-01T11:00:00.000Z',
    });

    const exOk = await server1.app.inject({
      method: 'GET',
      url: '/api/exercises',
      headers: { cookie: `${LOCKSCREEN_COOKIE_NAME}=${token}` },
    });
    assert.equal(exOk.statusCode, 200);

    // Epoch rotation immediately invalidates old cookie with 0 DB/KV queries
    const rotatedRes = await serverRotated.app.inject({
      method: 'GET',
      url: '/api/exercises',
      headers: { cookie: `${LOCKSCREEN_COOKIE_NAME}=${token}` },
    });
    assert.equal(rotatedRes.statusCode, 423);
    assert.deepEqual(rotatedRes.json(), { error: 'LOCKSCREEN_REQUIRED' });

    // Cross-env replay: preview cookie rejected by production (aud mismatch) with 0 Neon queries
    const replayRes = await serverProd.app.inject({
      method: 'GET',
      url: '/api/exercises',
      headers: { cookie: `${LOCKSCREEN_COOKIE_NAME}=${token}` },
    });
    assert.equal(replayRes.statusCode, 423);
    assert.equal(pool.queries.length, 0);

    // Tampered token rejected
    const tampered = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
    const tamperedRes = await server1.app.inject({
      method: 'GET',
      url: '/api/exercises',
      headers: { cookie: `${LOCKSCREEN_COOKIE_NAME}=${tampered}` },
    });
    assert.equal(tamperedRes.statusCode, 423);

    // Expired cookie rejected (advance clock past 3600s)
    nowMs += 3601 * 1000;
    const expiredRes = await server1.app.inject({
      method: 'GET',
      url: '/api/exercises',
      headers: { cookie: `${LOCKSCREEN_COOKIE_NAME}=${token}` },
    });
    assert.equal(expiredRes.statusCode, 423);

    // Direct unit check on signUnlockToken / verifyUnlockToken
    const cfg = resolveLockscreenConfig({
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET_ALT,
    });
    assert.equal(cfg.configured, true);
    if (cfg.configured) {
      const minted = signUnlockToken(cfg, 1_700_000_000_000, 120);
      assert.ok(verifyUnlockToken(minted.token, cfg, 1_700_000_050_000));
      assert.equal(verifyUnlockToken(minted.token, cfg, 1_700_000_120_000), null);
    }
  } finally {
    await server1.app.close();
    await serverRotated.app.close();
    await serverProd.app.close();
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Anti-Spoofing Client IP Resolution & Hashing
// ---------------------------------------------------------------------------

test('resolveClientIp enforces anti-spoofing rules across Vercel, trusted proxies, and untrusted sockets', () => {
  // Private/loopback IP helper checks
  for (const priv of [
    '127.0.0.1',
    '127.255.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.42',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:10.1.2.3',
    '::ffff:192.168.0.1',
  ]) {
    assert.equal(isPrivateOrLoopbackIp(priv), true, `expected ${priv} to be private/loopback`);
  }
  for (const pub of ['203.0.113.5', '172.15.0.1', '172.32.0.1', '8.8.8.8', '2001:db8::1', 'fc::1']) {
    assert.equal(isPrivateOrLoopbackIp(pub), false, `expected ${pub} to be public`);
  }

  // VERCEL=1 uses first IP in x-vercel-forwarded-for
  assert.equal(
    resolveClientIp(
      {
        headers: {
          'x-vercel-forwarded-for': ' 198.51.100.10, 10.0.0.1 ',
          'x-real-ip': '203.0.113.99',
          'x-forwarded-for': '192.0.2.1',
        },
        socket: { remoteAddress: '127.0.0.1' },
      },
      { VERCEL: '1' },
    ),
    '198.51.100.10',
  );

  // CKA_TRUST_PROXY=true on loopback/private socket uses x-real-ip and ignores x-forwarded-for
  assert.equal(
    resolveClientIp(
      {
        headers: {
          'x-real-ip': '198.51.100.22',
          'x-forwarded-for': '203.0.113.77',
          'x-vercel-forwarded-for': '203.0.113.88',
        },
        socket: { remoteAddress: '::ffff:127.0.0.1' },
      },
      { CKA_TRUST_PROXY: 'true' },
    ),
    '198.51.100.22',
  );

  // Untrusted public socket ignores spoofed headers even if CKA_TRUST_PROXY=true
  assert.equal(
    resolveClientIp(
      {
        headers: {
          'x-real-ip': '198.51.100.22',
          'x-forwarded-for': '203.0.113.77',
          'x-vercel-forwarded-for': '203.0.113.88',
        },
        socket: { remoteAddress: '203.0.113.50' },
      },
      { CKA_TRUST_PROXY: 'true' },
    ),
    '203.0.113.50',
  );

  // Direct loopback without VERCEL=1 or CKA_TRUST_PROXY=true ignores spoofed proxy headers
  assert.equal(
    resolveClientIp(
      {
        headers: {
          'x-real-ip': '198.51.100.22',
          'x-forwarded-for': '203.0.113.77',
          'x-vercel-forwarded-for': '203.0.113.88',
        },
        socket: { remoteAddress: '127.0.0.1' },
      },
      {},
    ),
    '127.0.0.1',
  );

  assert.equal(hashClientIp('198.51.100.10'), sha256Hex('lockscreen-ip:198.51.100.10'));
});

// ---------------------------------------------------------------------------
// 6. Unlock Pipeline Order, Burst Limit, Persistent Lockout Pre-KDF, Semaphore & Redaction
// ---------------------------------------------------------------------------

test('POST /api/lockscreen/unlock enforces CSRF, input bounds, burst limit, pre-KDF lockout, KDF semaphore, counter reset, and log redaction', async () => {
  let nowMs = Date.parse('2026-06-02T12:00:00.000Z');
  let kdfCalls = 0;
  let storeCheckCalls = 0;
  const auditLogs: LockscreenAuditEntry[] = [];
  const upstash = new FakeUpstashServer(UPSTASH_PREVIEW_TOKEN);

  const spyUpstash = new UpstashLockscreenStore({
    url: UPSTASH_PREVIEW_URL,
    token: UPSTASH_PREVIEW_TOKEN,
    environment: 'preview',
    fetchFn: upstash.fetchFn,
  });
  const wrappedStore = {
    async checkBeforeUnlock(ipHash: string, ts: number) {
      storeCheckCalls += 1;
      return spyUpstash.checkBeforeUnlock(ipHash, ts);
    },
    recordFailure: (ipHash: string, ts: number) => spyUpstash.recordFailure(ipHash, ts),
    clearFailures: (ipHash: string, ts: number) => spyUpstash.clearFailures(ipHash, ts),
  };

  let holdKdf = false;
  const kdfResolvers: Array<() => void> = [];
  const kdfStartedResolvers: Array<() => void> = [];
  const spyScrypt: ScryptDeriveFn = async (passphrase, salt, keylen, options) => {
    kdfCalls += 1;
    if (holdKdf) {
      const notify = kdfStartedResolvers.shift();
      notify?.();
      await new Promise<void>((r) => {
        kdfResolvers.push(r);
      });
    }
    return defaultScryptDerive(passphrase, salt, keylen, options);
  };

  const dir = mkdtempSync(join(tmpdir(), 'cka-lock-pipeline-'));
  const { app } = createMainServer({
    dbPath: join(dir, 'test.db'),
    logger: false,
    webDistDir: null,
    lockscreenStore: wrappedStore,
    lockscreenNow: () => new Date(nowMs),
    lockscreenScrypt: spyScrypt,
    lockscreenAuditLog: (entry) => auditLogs.push(entry),
    env: {
      CKA_ENVIRONMENT: 'preview',
      CKA_PREVIEW_MOCK_RUNNER: 'true',
      CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
      CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
      CKA_ALLOWED_ORIGINS: 'https://preview.cka.example',
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      CKA_TRUST_PROXY: 'true',
    },
  });

  try {
    // 1) CSRF missing/disallowed -> 403 (0 KDF, 0 DB/KV)
    const csrfMissing = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(csrfMissing.statusCode, 403);
    assert.equal(csrfMissing.headers['cache-control'], 'no-store');
    assert.equal(csrfMissing.json().error, 'CSRF_FORBIDDEN');
    assert.equal(kdfCalls, 0);
    assert.equal(storeCheckCalls, 0);

    // 2) Empty, missing, non-string, and >256-byte passphrases -> uniform 401 + clear cookie (0 KDF, 0 DB/KV)
    for (const badPayload of [
      {},
      { passphrase: '' },
      { passphrase: 12345 },
      { passphrase: 'a'.repeat(257) },
      { passphrase: '🔑'.repeat(65) },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/lockscreen/unlock',
        headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.1' },
        payload: badPayload,
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.deepEqual(res.json(), { error: 'INVALID_PASSPHRASE' });
      const clearCookie = firstSetCookieHeader(res.headers['set-cookie'], LOCKSCREEN_COOKIE_NAME);
      assert.ok(clearCookie?.includes('Max-Age=0'));
    }
    assert.equal(kdfCalls, 0);
    assert.equal(storeCheckCalls, 0);

    // 3) In-memory burst limit (5 req / 10s per IP) -> 6th returns 429 + Retry-After with 0 KDF, 0 DB/KV
    const burstIp = '198.51.100.2';
    for (let i = 0; i < 5; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/lockscreen/unlock',
        headers: { origin: 'https://preview.cka.example', 'x-real-ip': burstIp },
        payload: { passphrase: 'wrong-passphrase-attempt-1' },
      });
      assert.equal(r.statusCode, 401);
    }
    const kdfBeforeBurst6 = kdfCalls;
    const storeBeforeBurst6 = storeCheckCalls;
    const burst6 = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': burstIp },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(burst6.statusCode, 429);
    assert.equal(burst6.json().error, 'LOCKSCREEN_RATE_LIMITED');
    assert.ok(Number(burst6.headers['retry-after']) >= 1);
    assert.equal(kdfCalls, kdfBeforeBurst6, 'burst 429 must execute 0 KDF');
    assert.equal(storeCheckCalls, storeBeforeBurst6, 'burst 429 must execute 0 DB/KV');

    // 4) Persistent lockout (5 failures -> 6th blocked BEFORE scrypt even after burst window resets!)
    const lockoutIp = '198.51.100.3';
    const kdfStartLockout = kdfCalls;
    for (let i = 0; i < 5; i += 1) {
      nowMs += 15_000; // > 10s burst window, well inside 15m persistent window
      const r = await app.inject({
        method: 'POST',
        url: '/api/lockscreen/unlock',
        headers: { origin: 'https://preview.cka.example', 'x-real-ip': lockoutIp },
        payload: { passphrase: `wrong-attempt-${i}-abcdefgh` },
      });
      assert.equal(r.statusCode, 401);
    }
    assert.equal(kdfCalls, kdfStartLockout + 5);

    // Advance past burst window (20s) so 6th attempt hits persistent LockscreenStore checkBeforeUnlock
    nowMs += 20_000;
    const locked6 = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': lockoutIp },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(locked6.statusCode, 429);
    assert.equal(locked6.json().error, 'LOCKSCREEN_RATE_LIMITED');
    assert.ok(Number(locked6.headers['retry-after']) > 800);
    assert.equal(kdfCalls, kdfStartLockout + 5, '6th attempt during lockout MUST NOT invoke scrypt');

    // Confirm raw IP never hit Upstash keys (only hashed IP)
    const upstashKeys = [...upstash.kv.keys()];
    assert.ok(upstashKeys.includes(`cka:preview:lockscreen:attempts:${hashClientIp(lockoutIp)}`));
    assert.equal(JSON.stringify(upstash.calls).includes(lockoutIp), false);

    // 5) Valid unlock resets failure counter (4 failures -> valid unlock -> 1 more failure stays 401, not locked out)
    const resetIp = '198.51.100.4';
    for (let i = 0; i < 4; i += 1) {
      nowMs += 15_000;
      const r = await app.inject({
        method: 'POST',
        url: '/api/lockscreen/unlock',
        headers: { origin: 'https://preview.cka.example', 'x-real-ip': resetIp },
        payload: { passphrase: 'wrong-passphrase-before-reset' },
      });
      assert.equal(r.statusCode, 401);
    }
    nowMs += 15_000;
    const okUnlock = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': resetIp },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(okUnlock.statusCode, 200);
    assert.equal(upstash.kv.has(`cka:preview:lockscreen:attempts:${hashClientIp(resetIp)}`), false);

    nowMs += 15_000;
    const postResetFail = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': resetIp },
      payload: { passphrase: 'wrong-passphrase-after-reset' },
    });
    assert.equal(postResetFail.statusCode, 401);

    // 6) Process-wide KDF concurrency semaphore (max = 2 in-flight -> 3rd fails fast with 429 Retry-After: 1)
    holdKdf = true;
    const started1 = new Promise<void>((r) => kdfStartedResolvers.push(r));
    const started2 = new Promise<void>((r) => kdfStartedResolvers.push(r));
    const req1 = app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.10' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    const req2 = app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.11' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    await Promise.all([started1, started2]);

    const kdfBeforeThird = kdfCalls;
    const req3 = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.12' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(req3.statusCode, 429);
    assert.equal(req3.headers['retry-after'], '1');
    assert.deepEqual(req3.json(), { error: 'LOCKSCREEN_RATE_LIMITED', retryAfterSeconds: 1 });
    assert.equal(kdfCalls, kdfBeforeThird);

    holdKdf = false;
    while (kdfResolvers.length > 0) {
      kdfResolvers.shift()!();
    }
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.statusCode, 200);
    assert.equal(res2.statusCode, 200);

    // 7) Audit log redaction check: zero leaks of passphrases, cookies, hashes, raw IPs, tokens
    assert.ok(auditLogs.length >= 10);
    const serializedLogs = JSON.stringify(auditLogs);
    assert.equal(serializedLogs.includes(VALID_PASSPHRASE), false);
    assert.equal(serializedLogs.includes(PRECOMPUTED_HASH), false);
    assert.equal(serializedLogs.includes(LOCKSCREEN_SECRET), false);
    assert.equal(serializedLogs.includes(UPSTASH_PREVIEW_TOKEN), false);
    assert.equal(serializedLogs.includes(lockoutIp), false);
    assert.equal(serializedLogs.includes(burstIp), false);
    const unlockToken = extractCookieValue(okUnlock.headers['set-cookie'], LOCKSCREEN_COOKIE_NAME)!;
    assert.equal(serializedLogs.includes(unlockToken), false);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Upstash KV Adapter: Cross-Instance Lockout, Emergency Freeze, TTL Clamp, Fail-Closed 503
// ---------------------------------------------------------------------------

test('UpstashLockscreenStore persists lockout across 2 instances, honors emergency_freeze & ttl_seconds clamp, keeps Neon at 0 queries, and fails closed on 500/AbortError', async () => {
  let nowMs = Date.parse('2026-06-03T08:00:00.000Z');
  const pool = new FakeLockscreenPgPool();
  const upstash = new FakeUpstashServer(UPSTASH_PREVIEW_TOKEN);
  const auditLogs: LockscreenAuditEntry[] = [];

  const env: NodeJS.ProcessEnv = {
    CKA_ENVIRONMENT: 'preview',
    CKA_PREVIEW_MOCK_RUNNER: 'true',
    CKA_STORAGE_ADAPTER: 'neon',
    NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
    CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
    CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
    CKA_ALLOWED_ORIGINS: 'https://preview.cka.example',
    CKA_TRUST_PROXY: 'true',
    CKA_LOCKSCREEN_ENABLED: 'true',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
    CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
    CKA_LOCKSCREEN_TTL_SECONDS: '7200',
    UPSTASH_REDIS_REST_URL_PREVIEW: UPSTASH_PREVIEW_URL,
    UPSTASH_REDIS_REST_TOKEN_PREVIEW: UPSTASH_PREVIEW_TOKEN,
  };

  const serverA = createMainServer({
    env,
    logger: false,
    webDistDir: null,
    neonPoolFactory: () => pool,
    lockscreenFetchFn: upstash.fetchFn,
    lockscreenNow: () => new Date(nowMs),
    lockscreenAuditLog: (e) => auditLogs.push(e),
  });
  const serverB = createMainServer({
    env,
    logger: false,
    webDistDir: null,
    neonPoolFactory: () => pool,
    lockscreenFetchFn: upstash.fetchFn,
    lockscreenNow: () => new Date(nowMs),
    lockscreenAuditLog: (e) => auditLogs.push(e),
  });

  try {
    // 5 failures on instance A -> instance B (fresh in-memory burst map) immediately blocks with 429
    const clientIp = '198.51.100.40';
    for (let i = 0; i < 5; i += 1) {
      nowMs += 15_000;
      const r = await serverA.app.inject({
        method: 'POST',
        url: '/api/lockscreen/unlock',
        headers: { origin: 'https://preview.cka.example', 'x-real-ip': clientIp },
        payload: { passphrase: 'wrong-passphrase-upstash' },
      });
      assert.equal(r.statusCode, 401);
    }

    // Verify Redis EX 900 was set on attempt key
    const attemptEntry = upstash.kv.get(`cka:preview:lockscreen:attempts:${hashClientIp(clientIp)}`);
    assert.ok(attemptEntry);
    assert.equal(attemptEntry.exSeconds, 900);

    const blockedOnB = await serverB.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': clientIp },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(blockedOnB.statusCode, 429);
    assert.equal(blockedOnB.json().error, 'LOCKSCREEN_RATE_LIMITED');

    // emergency_freeze blocks new unlocks with 503 LOCKSCREEN_UNAVAILABLE
    upstash.kv.set('cka:preview:lockscreen:emergency_freeze', { value: 'true' });
    const frozenRes = await serverB.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.41' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(frozenRes.statusCode, 503);
    assert.deepEqual(frozenRes.json(), { error: 'LOCKSCREEN_UNAVAILABLE' });
    upstash.kv.delete('cka:preview:lockscreen:emergency_freeze');

    // ttl_seconds tightening: KV 1200 < env 7200 -> clamped to 1200
    upstash.kv.set('cka:preview:lockscreen:ttl_seconds', { value: '1200' });
    const tightenedRes = await serverB.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.42' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(tightenedRes.statusCode, 200);
    assert.ok(
      firstSetCookieHeader(tightenedRes.headers['set-cookie'], LOCKSCREEN_COOKIE_NAME)?.includes(
        'Max-Age=1200',
      ),
    );

    // ttl_seconds cannot extend above env TTL: KV 86400 > env 7200 -> clamped to 7200
    upstash.kv.set('cka:preview:lockscreen:ttl_seconds', { value: '86400' });
    const clampedRes = await serverB.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.43' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(clampedRes.statusCode, 200);
    assert.ok(
      firstSetCookieHeader(clampedRes.headers['set-cookie'], LOCKSCREEN_COOKIE_NAME)?.includes(
        'Max-Age=7200',
      ),
    );

    // Invalid/corrupt KV ttl_seconds fails closed with 503
    upstash.kv.set('cka:preview:lockscreen:ttl_seconds', { value: '120' }); // below 300 min
    const corruptTtlRes = await serverB.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.44' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(corruptTtlRes.statusCode, 503);
    assert.deepEqual(corruptTtlRes.json(), { error: 'LOCKSCREEN_UNAVAILABLE' });
    upstash.kv.delete('cka:preview:lockscreen:ttl_seconds');

    // HTTP 500 fails closed with 503 LOCKSCREEN_UNAVAILABLE
    upstash.nextFailure = 'http500';
    const http500Res = await serverB.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.45' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(http500Res.statusCode, 503);
    assert.deepEqual(http500Res.json(), { error: 'LOCKSCREEN_UNAVAILABLE' });

    // AbortError timeout fails closed with 503 LOCKSCREEN_UNAVAILABLE
    upstash.nextFailure = 'abort';
    const abortRes = await serverB.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.cka.example', 'x-real-ip': '198.51.100.46' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(abortRes.statusCode, 503);
    assert.deepEqual(abortRes.json(), { error: 'LOCKSCREEN_UNAVAILABLE' });

    // Confirm Neon pool was NEVER touched during any Upstash unlock flow!
    assert.equal(pool.queries.length, 0, 'Upstash KV mode must keep unlock completely off Neon');
    assert.ok(auditLogs.some((e) => e.event === 'lockscreen_store_error'));
  } finally {
    await serverA.app.close();
    await serverB.app.close();
  }
});

// ---------------------------------------------------------------------------
// 8. NeonLockscreenStore, SqliteLockscreenStore & SQL Migrations
// ---------------------------------------------------------------------------

test('NeonLockscreenStore, SqliteLockscreenStore, and SQL migration files persist lockouts and prune expired rows inline', async () => {
  // Verify migration SQL files and buildNeonSchemaStatements include lockscreen_attempts
  const previewSql = readFileSync(
    resolve(REPO_ROOT, 'packages/backend/migrations/001_neon_preview.sql'),
    'utf8',
  );
  const productionSql = readFileSync(
    resolve(REPO_ROOT, 'packages/backend/migrations/001_neon_production.sql'),
    'utf8',
  );
  assert.match(previewSql, /CREATE TABLE IF NOT EXISTS "cka_preview"\."lockscreen_attempts"/);
  assert.match(productionSql, /CREATE TABLE IF NOT EXISTS "cka_production"\."lockscreen_attempts"/);
  assert.equal(previewSql.includes('cka_production'), false);
  assert.equal(productionSql.includes('cka_preview'), false);

  const prodStatements = buildNeonSchemaStatements('cka_production').join('\n');
  assert.match(prodStatements, /"cka_production"\."lockscreen_attempts"/);

  // NeonLockscreenStore persistence, lockout, and inline pruning
  const pool = new FakeLockscreenPgPool();
  const neonStore1 = new NeonLockscreenStore(pool, 'cka_production');
  const neonStore2 = new NeonLockscreenStore(pool, 'cka_production');
  const baseMs = Date.parse('2026-06-04T00:00:00.000Z');
  const ipHashA = hashClientIp('198.51.100.80');
  const ipHashB = hashClientIp('198.51.100.81');

  for (let i = 0; i < 5; i += 1) {
    await neonStore1.recordFailure(ipHashA, baseMs + i * 1000);
  }
  const locked = await neonStore2.checkBeforeUnlock(ipHashA, baseMs + 10_000);
  assert.ok(locked.lockedUntilMs && locked.lockedUntilMs > baseMs + 10_000);
  assert.equal(pool.rowCount('cka_production'), 1);

  // After lockout expires (> 15m), writing another IP's failure prunes expired ipHashA inline
  await neonStore2.recordFailure(ipHashB, baseMs + 20 * 60 * 1000);
  assert.equal(pool.rowCount('cka_production'), 1);
  const pruned = await neonStore2.checkBeforeUnlock(ipHashA, baseMs + 20 * 60 * 1000);
  assert.equal(pruned.lockedUntilMs, null);

  // SqliteLockscreenStore self-contained persistence across store re-open (zero store.ts edits)
  const dir = mkdtempSync(join(tmpdir(), 'cka-lock-sqlite-'));
  const dbPath = join(dir, 'lock.db');
  try {
    const store1 = openStore(dbPath);
    const sqliteLock1 = new SqliteLockscreenStore(store1.db);
    for (let i = 0; i < 5; i += 1) {
      await sqliteLock1.recordFailure(ipHashA, baseMs + i * 1000);
    }
    store1.close();

    const store2 = openStore(dbPath);
    const sqliteLock2 = new SqliteLockscreenStore(store2.db);
    const persisted = await sqliteLock2.checkBeforeUnlock(ipHashA, baseMs + 10_000);
    assert.ok(persisted.lockedUntilMs && persisted.lockedUntilMs > baseMs + 10_000);
    await sqliteLock2.clearFailures(ipHashA, baseMs + 20_000);
    const cleared = await sqliteLock2.checkBeforeUnlock(ipHashA, baseMs + 25_000);
    assert.equal(cleared.lockedUntilMs, null);
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Disabled & Misconfigured Fallback Semantics in buildServer
// ---------------------------------------------------------------------------

test('lockscreen disabled mode allows normal traffic and misconfigured direct buildServer fails closed with 503', async () => {
  const content = loadContent();
  const fakeSessions = {
    get: () => null,
    list: () => [],
    now: () => new Date('2026-06-05T00:00:00.000Z'),
  } as never;

  const disabledApp = buildServer({
    content,
    sessions: fakeSessions,
    webDistDir: null,
    lockscreenEnv: { CKA_LOCKSCREEN_ENABLED: 'false' },
  });
  const misconfiguredApp = buildServer({
    content,
    sessions: fakeSessions,
    webDistDir: null,
    lockscreenEnv: {
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: 'corrupt-hash',
    },
  });

  try {
    const disabledStatus = await disabledApp.inject({ method: 'GET', url: '/api/lockscreen/status' });
    assert.equal(disabledStatus.statusCode, 200);
    assert.deepEqual(disabledStatus.json(), { enabled: false, unlocked: true });

    const disabledUnlock = await disabledApp.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'http://localhost:5173' },
      payload: {},
    });
    assert.equal(disabledUnlock.statusCode, 200);
    assert.equal(disabledUnlock.json().unlocked, true);
    assert.ok(typeof disabledUnlock.json().expiresAt === 'string');

    const disabledExercises = await disabledApp.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(disabledExercises.statusCode, 200);

    // Misconfigured buildServer fails closed with 503 LOCKSCREEN_MISCONFIGURED
    const misStatus = await misconfiguredApp.inject({ method: 'GET', url: '/api/lockscreen/status' });
    assert.equal(misStatus.statusCode, 503);
    assert.deepEqual(misStatus.json(), { error: 'LOCKSCREEN_MISCONFIGURED' });

    const misApi = await misconfiguredApp.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(misApi.statusCode, 503);
    assert.deepEqual(misApi.json(), { error: 'LOCKSCREEN_MISCONFIGURED' });

    const misUnlock = await misconfiguredApp.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'http://localhost:5173' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(misUnlock.statusCode, 503);
    assert.deepEqual(misUnlock.json(), { error: 'LOCKSCREEN_MISCONFIGURED' });
  } finally {
    await disabledApp.close();
    await misconfiguredApp.close();
  }
});
