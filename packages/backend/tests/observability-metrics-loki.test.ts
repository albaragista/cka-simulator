import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import { createCliServer } from '../src/cli.ts';
import { loadContent } from '../src/content.ts';
import {
  LOCKSCREEN_COOKIE_NAME,
  UpstashLockscreenStore,
  hashPassphrase,
  signUnlockToken,
  type LockscreenStore,
} from '../src/lockscreen.ts';
import { createMainServer } from '../src/main.ts';
import {
  LazyPgPool,
  createNeonEnvironmentAdapter,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/neonBoundary.ts';
import {
  LokiHttpBatchShipper,
  PROMETHEUS_CONTENT_TYPE,
  canonicalizeRequestPathname,
  classifyRouteGroup,
  parseGrafanaLokiUrl,
  parseLokiShipperEnabled,
  parseMetricsEnabled,
  redactForLoki,
  redactStringForLoki,
  resolveLokiShipperConfig,
  resolveMetricsConfig,
  verifyMetricsBearerAuth,
} from '../src/observability.ts';
import { assertDistinctSigningSecrets } from '../src/productionBoundary.ts';
import { buildServer } from '../src/server.ts';
import { getSharedTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';
import { SessionManager } from '../src/sessions.ts';
import { openStore } from '../src/store.ts';
import type { FetchLike } from '../src/auth/google.ts';
import type { ClusterHandle, ClusterManagerLike } from '../src/cluster/kind.ts';
import type { ClusterClient } from '../src/grader/types.ts';
import type { PtyProcessLike } from '../src/terminal.ts';

const CONTENT = loadContent();

const PROD_NEON_URL = 'postgres://ep-prod-obs.ap-southeast-1.aws.neon.tech/cka_prod?sslmode=verify-full';
const PREVIEW_NEON_URL = 'postgres://ep-preview-obs.ap-southeast-1.aws.neon.tech/cka_preview?sslmode=verify-full';

const PROD_RUNNER_SECRET = 'r'.repeat(36);
const PROD_CALLBACK_SECRET = 'c'.repeat(36);
const PREVIEW_RUNNER_SECRET = 'p'.repeat(36);
const PREVIEW_CALLBACK_SECRET = 'v'.repeat(36);
const LOCKSCREEN_SECRET = 'l'.repeat(36);
const METRICS_BEARER_TOKEN = 'm'.repeat(40);
const METRICS_BEARER_TOKEN_ALT = 'n'.repeat(40);
const AUTH_ENC_KEY = 'a'.repeat(64);
const GRAFANA_LOKI_URL = 'https://logs-prod-020.grafana.net';
const GRAFANA_LOKI_USER = '123456';
const GRAFANA_API_KEY = 'g'.repeat(36);

const VALID_PASSPHRASE = 'Correct-Horse-Battery-Staple-Obs-2026!';
const PRECOMPUTED_HASH = await hashPassphrase(VALID_PASSPHRASE);

function parsePromSample(text: string, linePrefix: string): number | null {
  for (const line of text.split('\n')) {
    if (line.startsWith(linePrefix)) {
      const rest = line.slice(linePrefix.length).trim();
      const val = Number(rest);
      return Number.isFinite(val) ? val : null;
    }
  }
  return null;
}

function makeStubPool(options?: { failOnQuery?: Error }): {
  pool: PgPoolLike;
  queries: Array<{ sql: string; params: readonly unknown[] }>;
  setFailNext: (err: Error | null) => void;
} {
  const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
  let failNext: Error | null = options?.failOnQuery ?? null;

  const exec = async (sql: string, params: readonly unknown[] = []): Promise<PgQueryResult> => {
    queries.push({ sql, params: [...params] });
    if (failNext) {
      const err = failNext;
      failNext = null;
      throw err;
    }
    return { rows: [], rowCount: 0 };
  };

  const client: PgClientLike = {
    query: exec as PgClientLike['query'],
    release: () => {},
  };

  const pool: PgPoolLike = {
    query: exec as PgPoolLike['query'],
    connect: async () => client,
    end: async () => {},
  };

  return {
    pool,
    queries,
    setFailNext: (err) => {
      failNext = err;
    },
  };
}

function makeFakeClusterDeps(options?: { failCreate?: boolean; gradePass?: boolean }) {
  const handles = new Map<string, ClusterHandle>();
  const clusters: ClusterManagerLike = {
    async create(name: string): Promise<ClusterHandle> {
      if (options?.failCreate) {
        throw new Error('simulated_cluster_create_failure');
      }
      const handle: ClusterHandle = {
        name,
        context: `kind-${name}`,
        kubeconfig: `/tmp/kubeconfig-${name}`,
      };
      handles.set(name, handle);
      return handle;
    },
    async delete(name: string): Promise<void> {
      handles.delete(name);
    },
    async list(): Promise<string[]> {
      return [...handles.keys()];
    },
    async exists(name: string): Promise<boolean> {
      return handles.has(name);
    },
    contextFor: (name: string) => `kind-${name}`,
    kubeconfigFor: (name: string) => `/tmp/kubeconfig-${name}`,
  };

  const makeClient = (_handle: ClusterHandle): ClusterClient => ({
    async kubectl(_args: string[]) {
      if (options?.gradePass) {
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'not found' };
    },
    async shell(_script: string) {
      if (options?.gradePass) {
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'failed' };
    },
  });

  return { clusters, makeClient };
}

function makeFakePty(): PtyProcessLike {
  const exitHandlers = new Set<(event: { exitCode: number }) => void>();
  return {
    onData: () => {},
    onExit: (cb: (event: { exitCode: number }) => void) => {
      exitHandlers.add(cb);
    },
    write: () => {},
    resize: () => {},
    kill: () => {
      for (const cb of exitHandlers) cb({ exitCode: 0 });
    },
  };
}

function makePreviewEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CKA_ENVIRONMENT: 'preview',
    CKA_PREVIEW_MOCK_RUNNER: 'true',
    CKA_STORAGE_ADAPTER: 'neon',
    NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
    CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
    CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
    CKA_PUBLIC_MODE: 'true',
    CKA_AUTH_ALLOWED_EMAILS: 'learner@example.com',
    CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
    ...extra,
  };
}

function makeLocalEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...extra,
  };
}

// ===========================================================================
// 1. Startup Validation Tests (`createMainServer` + `cli.ts serve`)
// ===========================================================================

test('startup validation rejects invalid CKA_METRICS_ENABLED and CKA_LOKI_HTTP_SHIPPER_ENABLED fail-closed', async () => {
  for (const bad of ['', '1', '0', 'yes', 'no', 'TRUE', 'true ', ' false']) {
    assert.throws(() => parseMetricsEnabled(bad), /CKA_METRICS_ENABLED/);
    assert.throws(() => parseLokiShipperEnabled(bad), /CKA_LOKI_HTTP_SHIPPER_ENABLED/);
  }
  assert.equal(parseMetricsEnabled(undefined), false);
  assert.equal(parseMetricsEnabled('false'), false);
  assert.equal(parseMetricsEnabled('true'), true);
  assert.equal(parseLokiShipperEnabled(undefined), undefined);
  assert.equal(parseLokiShipperEnabled('false'), false);
  assert.equal(parseLokiShipperEnabled('true'), true);

  const dir = mkdtempSync(join(tmpdir(), 'cka-obs-boot-'));
  try {
    assert.throws(
      () =>
        createMainServer({
          dbPath: join(dir, 'a.db'),
          webDistDir: null,
          logger: false,
          env: makeLocalEnv({ CKA_METRICS_ENABLED: '1' }),
        }),
      /CKA_METRICS_ENABLED/,
    );

    await assert.rejects(
      () =>
        createCliServer({
          dbPath: join(dir, 'b.db'),
          webDistDir: null,
          skipKubectlDetection: true,
          env: makeLocalEnv({ CKA_METRICS_ENABLED: 'yes' }),
        }),
      /CKA_METRICS_ENABLED/,
    );

    assert.throws(
      () =>
        createMainServer({
          dbPath: join(dir, 'c.db'),
          webDistDir: null,
          logger: false,
          env: makeLocalEnv({ CKA_LOKI_HTTP_SHIPPER_ENABLED: 'yes' }),
        }),
      /CKA_LOKI_HTTP_SHIPPER_ENABLED/,
    );

    await assert.rejects(
      () =>
        createCliServer({
          dbPath: join(dir, 'd.db'),
          webDistDir: null,
          skipKubectlDetection: true,
          env: makeLocalEnv({ CKA_LOKI_HTTP_SHIPPER_ENABLED: '' }),
        }),
      /CKA_LOKI_HTTP_SHIPPER_ENABLED/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startup validation rejects empty, weak, whitespace/control-char, and duplicate CKA_METRICS_BEARER_TOKEN', async () => {
  const badTokens = [
    '',
    'short-token',
    'x'.repeat(31),
    'secret-secret-secret-secret-secret',
    'changeme-changeme-changeme-changeme',
    ` ${METRICS_BEARER_TOKEN}`,
    `${METRICS_BEARER_TOKEN} `,
    `${METRICS_BEARER_TOKEN}\n`,
    `${'z'.repeat(16)} ${'z'.repeat(20)}`,
    `${'z'.repeat(16)}\t${'z'.repeat(20)}`,
    `${'z'.repeat(16)}\x00${'z'.repeat(20)}`,
  ];

  for (const bad of badTokens) {
    assert.throws(
      () => resolveMetricsConfig({ CKA_METRICS_BEARER_TOKEN: bad }),
      /CKA_METRICS_BEARER_TOKEN/,
      `expected token ${JSON.stringify(bad)} to be rejected`,
    );
  }

  // Distinctness against signing secrets & Grafana API key
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_METRICS_BEARER_TOKEN: LOCKSCREEN_SECRET,
        CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_METRICS_BEARER_TOKEN: PROD_RUNNER_SECRET,
        CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_METRICS_BEARER_TOKEN: PREVIEW_CALLBACK_SECRET,
        CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_METRICS_BEARER_TOKEN: AUTH_ENC_KEY,
        CKA_TOKEN_ENCRYPTION_KEY: AUTH_ENC_KEY,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
        CKA_AUTH_SIGNING_SECRET: METRICS_BEARER_TOKEN,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_METRICS_BEARER_TOKEN: GRAFANA_API_KEY,
        GRAFANA_API_KEY,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_PREVIEW_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
        CKA_PRODUCTION_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
      }),
    /must be distinct/,
  );

  // Verify createMainServer & cli.ts serve both fail closed on duplicate secret
  assert.throws(
    () =>
      createMainServer({
        webDistDir: null,
        logger: false,
        env: makePreviewEnv({
          CKA_METRICS_BEARER_TOKEN: PREVIEW_RUNNER_SECRET,
        }),
      }),
    /must be distinct/,
  );
  await assert.rejects(
    () =>
      createCliServer({
        webDistDir: null,
        skipKubectlDetection: true,
        env: makePreviewEnv({
          CKA_METRICS_BEARER_TOKEN: LOCKSCREEN_SECRET,
          CKA_LOCKSCREEN_ENABLED: 'true',
          CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
          CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
        }),
      }),
    /must be distinct/,
  );
});

test('startup validation rejects partial or invalid Grafana Loki URLs/configs fail-closed', async () => {
  // URL normalization
  assert.equal(
    parseGrafanaLokiUrl('https://logs-prod-020.grafana.net'),
    'https://logs-prod-020.grafana.net/loki/api/v1/push',
  );
  assert.equal(
    parseGrafanaLokiUrl('https://logs-prod-020.grafana.net/'),
    'https://logs-prod-020.grafana.net/loki/api/v1/push',
  );
  assert.equal(
    parseGrafanaLokiUrl('https://logs-prod-020.grafana.net/loki/api/v1/push'),
    'https://logs-prod-020.grafana.net/loki/api/v1/push',
  );

  for (const badUrl of [
    '',
    'http://logs-prod-020.grafana.net/loki/api/v1/push',
    'https://user:pass@logs-prod-020.grafana.net/loki/api/v1/push',
    'https://logs-prod-020.grafana.net/loki/api/v1/push?secret=1',
    'https://logs-prod-020.grafana.net/loki/api/v1/push#frag',
    ' https://logs-prod-020.grafana.net',
    'not-a-url',
  ]) {
    assert.throws(() => parseGrafanaLokiUrl(badUrl), /GRAFANA_LOKI_URL/);
  }

  // Partial config on preview fails closed
  assert.throws(
    () =>
      createMainServer({
        webDistDir: null,
        logger: false,
        env: makePreviewEnv({
          GRAFANA_LOKI_URL,
          GRAFANA_LOKI_USER,
          // Missing GRAFANA_API_KEY
        }),
      }),
    /Partial Grafana Loki configuration/,
  );

  // Explicit enabled=true with missing credentials fails closed across createMainServer and cli.ts
  await assert.rejects(
    () =>
      createCliServer({
        webDistDir: null,
        skipKubectlDetection: true,
        env: makeLocalEnv({
          CKA_LOKI_HTTP_SHIPPER_ENABLED: 'true',
          GRAFANA_LOKI_URL,
        }),
      }),
    /CKA_LOKI_HTTP_SHIPPER_ENABLED=true requires/,
  );

  // Non-HTTPS URL when active fails closed
  assert.throws(
    () =>
      createMainServer({
        webDistDir: null,
        logger: false,
        env: makePreviewEnv({
          GRAFANA_LOKI_URL: 'http://logs-prod-020.grafana.net',
          GRAFANA_LOKI_USER,
          GRAFANA_API_KEY,
        }),
      }),
    /https:\/\//,
  );
});

// ===========================================================================
// 2. Lock Screen 423 Ordering + Constant-Time Auth + Zero-DB Neon Invariant
// ===========================================================================

test('GET /api/metrics bypasses Lock Screen 423 with Bearer auth, enforces fail-closed auth, and executes 0 SQL / 0 Upstash / 0 Neon pool init', async () => {
  let poolFactoryCalls = 0;
  const stub = makeStubPool();
  let upstashFetchCalls = 0;
  const upstashFetchSpy: FetchLike = async () => {
    upstashFetchCalls += 1;
    return new Response(JSON.stringify([{ result: null }, { result: null }, { result: null }]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const server = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      UPSTASH_REDIS_REST_URL_PREVIEW: 'https://preview-obs-kv.upstash.io',
      UPSTASH_REDIS_REST_TOKEN_PREVIEW: 'u'.repeat(28),
    }),
    neonPoolFactory: () => {
      poolFactoryCalls += 1;
      return stub.pool;
    },
    lockscreenFetchFn: upstashFetchSpy,
  });

  try {
    // 1. Protected routes remain locked (423 LOCKSCREEN_REQUIRED) with 0 DB & 0 Upstash calls
    const exRes = await server.app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(exRes.statusCode, 423);
    assert.deepEqual(exRes.json(), { error: 'LOCKSCREEN_REQUIRED' });

    const sessRes = await server.app.inject({ method: 'GET', url: '/api/sessions' });
    assert.equal(sessRes.statusCode, 423);
    assert.deepEqual(sessRes.json(), { error: 'LOCKSCREEN_REQUIRED' });

    // 2. Non-GET/HEAD method on /api/metrics evaluates access BEFORE 405:
    //    unauthenticated POST -> 401 (no endpoint-existence leak via 405),
    //    authorized POST -> 405 METHOD_NOT_ALLOWED with Allow: GET, HEAD.
    const unauthPostRes = await server.app.inject({ method: 'POST', url: '/api/metrics' });
    assert.equal(unauthPostRes.statusCode, 401);
    assert.equal(unauthPostRes.headers['cache-control'], 'no-store');
    assert.equal(unauthPostRes.headers['www-authenticate'], 'Bearer');
    assert.deepEqual(unauthPostRes.json(), { error: 'UNAUTHORIZED' });

    const authPostRes = await server.app.inject({
      method: 'POST',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
    });
    assert.equal(authPostRes.statusCode, 405);
    assert.equal(authPostRes.headers['cache-control'], 'no-store');
    assert.equal(authPostRes.headers.allow, 'GET, HEAD');

    // 3. Missing Authorization -> 401 + WWW-Authenticate: Bearer + Cache-Control: no-store
    const noAuth = await server.app.inject({ method: 'GET', url: '/api/metrics' });
    assert.equal(noAuth.statusCode, 401);
    assert.equal(noAuth.headers['www-authenticate'], 'Bearer');
    assert.equal(noAuth.headers['cache-control'], 'no-store');
    assert.deepEqual(noAuth.json(), { error: 'UNAUTHORIZED' });

    // 4. Wrong Bearer token & malformed headers -> 401
    for (const badAuth of [
      `Bearer ${METRICS_BEARER_TOKEN_ALT}`,
      `Bearer ${METRICS_BEARER_TOKEN.slice(0, -1)}`,
      `bearer ${METRICS_BEARER_TOKEN}`,
      `Basic ${Buffer.from(`u:${METRICS_BEARER_TOKEN}`).toString('base64')}`,
      `Bearer  ${METRICS_BEARER_TOKEN}`,
      `Bearer ${METRICS_BEARER_TOKEN} extra`,
    ]) {
      const badRes = await server.app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { authorization: badAuth },
      });
      assert.equal(badRes.statusCode, 401);
      assert.equal(badRes.headers['www-authenticate'], 'Bearer');
      assert.equal(badRes.headers['cache-control'], 'no-store');
    }

    assert.equal(stub.queries.length, 0, 'unauthenticated /api/metrics must execute 0 SQL queries');
    assert.equal(poolFactoryCalls, 0, 'unauthenticated /api/metrics must not initialize Neon pool');
    assert.equal(upstashFetchCalls, 0, 'unauthenticated /api/metrics must make 0 Upstash calls');

    // 5. Valid Authorization: Bearer <token> succeeds even while Lock Screen is locked (no cka_unlock cookie!)
    const okRes = await server.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.headers['content-type'], PROMETHEUS_CONTENT_TYPE);
    assert.equal(okRes.headers['cache-control'], 'no-store');
    assert.equal(stub.queries.length, 0, 'authenticated /api/metrics must execute 0 SQL queries');
    assert.equal(poolFactoryCalls, 0, 'authenticated /api/metrics must not initialize Neon pool');
    assert.equal(upstashFetchCalls, 0, 'authenticated /api/metrics must make 0 Upstash calls');

    const body = okRes.body;
    assert.match(body, /# HELP cka_build_info /);
    assert.match(body, /# TYPE cka_build_info gauge/);
    assert.match(body, /cka_build_info\{environment="preview"\} 1/);
    assert.match(body, /cka_neon_pool_initialized 0/);
    assert.match(body, /process_uptime_seconds /);
    assert.match(body, /process_resident_memory_bytes /);
    assert.match(body, /nodejs_heap_used_bytes /);
    assert.match(body, /nodejs_eventloop_lag_seconds /);
    assert.match(body, /cka_lockscreen_unlock_total\{result="success"\} 0/);
    assert.match(body, /cka_lockscreen_unlock_total\{result="invalid_401"\} 0/);
    assert.match(body, /cka_lockscreen_unlock_total\{result="rate_limited_429"\} 0/);
    assert.match(body, /cka_lockscreen_unlock_total\{result="error_503"\} 0/);

    // HEAD /api/metrics also succeeds with 0 DB queries
    const headRes = await server.app.inject({
      method: 'HEAD',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
    });
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.headers['cache-control'], 'no-store');
    assert.equal(stub.queries.length, 0);
    assert.equal(poolFactoryCalls, 0);

    // 6. Trigger a real DB-backed request (unlocked + session cookie hitting Neon hydration)
    assert.equal(server.lockscreenConfig.enabled && server.lockscreenConfig.configured, true);
    const { token: unlockToken } = signUnlockToken(
      server.lockscreenConfig as Extract<typeof server.lockscreenConfig, { configured: true }>,
      Date.now(),
    );
    const dbRes = await server.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: {
        cookie: `${LOCKSCREEN_COOKIE_NAME}=${unlockToken}; cka_session=some-session-token`,
      },
    });
    // Hydration runs, then session lookup fails -> 401
    assert.equal(dbRes.statusCode, 401);
    assert.equal(poolFactoryCalls, 1, 'real DB route initializes Neon pool once');
    const queriesBeforeSecondScrape = stub.queries.length;
    assert.ok(queriesBeforeSecondScrape > 0, 'real DB route ran SQL queries');

    // 7. Subsequent /api/metrics reports cka_neon_pool_initialized 1 with 0 additional SQL queries
    const okResAfterDb = await server.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
    });
    assert.equal(okResAfterDb.statusCode, 200);
    assert.match(okResAfterDb.body, /cka_neon_pool_initialized 1/);
    assert.equal(
      stub.queries.length,
      queriesBeforeSecondScrape,
      'subsequent /api/metrics must execute 0 additional SQL queries',
    );
  } finally {
    await server.app.close();
  }
});

test('GET /api/metrics mode matrix: cloud without token returns 404; local defaults to 404, allows loopback when CKA_METRICS_ENABLED=true, and blocks X-Forwarded-For spoofing', async () => {
  // Cloud/public mode without CKA_METRICS_BEARER_TOKEN -> 404 (0 SQL queries)
  let cloudPoolCalls = 0;
  const cloudServer = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      CKA_METRICS_BEARER_TOKEN: undefined,
      CKA_METRICS_ENABLED: 'true',
    }),
    neonPoolFactory: () => {
      cloudPoolCalls += 1;
      return makeStubPool().pool;
    },
  });
  try {
    const res = await cloudServer.app.inject({ method: 'GET', url: '/api/metrics' });
    assert.equal(res.statusCode, 404);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(cloudPoolCalls, 0);
  } finally {
    await cloudServer.app.close();
  }

  const dir = mkdtempSync(join(tmpdir(), 'cka-obs-local-'));
  try {
    // Local mode default (neither enabled nor bearer token) -> 404
    const localDefault = createMainServer({
      dbPath: join(dir, 'default.db'),
      webDistDir: null,
      logger: false,
      env: makeLocalEnv(),
    });
    try {
      const res = await localDefault.app.inject({ method: 'GET', url: '/api/metrics' });
      assert.equal(res.statusCode, 404);
      assert.equal(res.headers['cache-control'], 'no-store');
    } finally {
      await localDefault.app.close();
    }

    // Local mode with CKA_METRICS_ENABLED=true (no bearer token): loopback OK, non-loopback rejected even with X-Forwarded-For spoof
    const localEnabled = createMainServer({
      dbPath: join(dir, 'enabled.db'),
      webDistDir: null,
      logger: false,
      env: makeLocalEnv({ CKA_METRICS_ENABLED: 'true' }),
    });
    try {
      for (const loopback of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
        const res = await localEnabled.app.inject({
          method: 'GET',
          url: '/api/metrics',
          remoteAddress: loopback,
        });
        assert.equal(res.statusCode, 200, `expected loopback ${loopback} to succeed`);
        assert.match(res.body, /cka_build_info\{environment="local"\} 1/);
      }

      const spoofed = await localEnabled.app.inject({
        method: 'GET',
        url: '/api/metrics',
        remoteAddress: '203.0.113.42',
        headers: {
          'x-forwarded-for': '127.0.0.1',
          'x-real-ip': '127.0.0.1',
        },
      });
      assert.equal(spoofed.statusCode, 401);
      assert.equal(spoofed.headers['www-authenticate'], 'Bearer');
      assert.equal(spoofed.headers['cache-control'], 'no-store');
    } finally {
      await localEnabled.app.close();
    }

    // Local mode with CKA_METRICS_BEARER_TOKEN configured: requires Bearer token even on loopback
    const localBearer = createMainServer({
      dbPath: join(dir, 'bearer.db'),
      webDistDir: null,
      logger: false,
      env: makeLocalEnv({
        CKA_METRICS_ENABLED: 'true',
        CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
      }),
    });
    try {
      const noToken = await localBearer.app.inject({
        method: 'GET',
        url: '/api/metrics',
        remoteAddress: '127.0.0.1',
      });
      assert.equal(noToken.statusCode, 401);
      assert.equal(noToken.headers['www-authenticate'], 'Bearer');

      const withToken = await localBearer.app.inject({
        method: 'GET',
        url: '/api/metrics',
        remoteAddress: '127.0.0.1',
        headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
      });
      assert.equal(withToken.statusCode, 200);
    } finally {
      await localBearer.app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LazyPgPool.isPoolInitialized and NeonEnvironmentAdapter.isPoolInitialized are passive and side-effect free', async () => {
  let created = 0;
  const stub = makeStubPool();
  const lazy = new LazyPgPool(() => {
    created += 1;
    return stub.pool;
  });
  assert.equal(lazy.isPoolInitialized(), false);
  assert.equal(created, 0);

  const adapter = createNeonEnvironmentAdapter({
    environment: 'preview',
    connectionString: PREVIEW_NEON_URL,
    poolFactory: () => {
      created += 1;
      return stub.pool;
    },
  });
  assert.equal(adapter.isPoolInitialized(), false);
  assert.equal(created, 0);

  await adapter.pool.query('SELECT 1');
  assert.equal(adapter.isPoolInitialized(), true);
  assert.equal(created, 1);
  await adapter.pool.end();
  assert.equal(adapter.isPoolInitialized(), false);
});

// ===========================================================================
// 3. Bounded Label Cardinality & Domain / Security Metrics
// ===========================================================================

test('bounded cardinality: 50 random scanner 404 URLs collapse into route_group="not_found" with zero UUIDs leaked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-obs-card-'));
  const server = createMainServer({
    dbPath: join(dir, 'card.db'),
    webDistDir: null,
    logger: false,
    env: makeLocalEnv({ CKA_METRICS_ENABLED: 'true' }),
  });

  try {
    const uuids: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const idA = randomUUID();
      const idB = randomUUID();
      uuids.push(idA, idB);
      const r1 = await server.app.inject({ method: 'GET', url: `/scanner-${idA}` });
      assert.equal(r1.statusCode, 404);
      const r2 = await server.app.inject({ method: 'GET', url: `/api/unknown-${idB}?token=leak-me` });
      assert.equal(r2.statusCode, 404);
    }

    const res = await server.app.inject({ method: 'GET', url: '/api/metrics' });
    assert.equal(res.statusCode, 200);

    for (const id of uuids) {
      assert.equal(res.body.includes(id), false, `UUID ${id} must never appear in metrics output`);
    }
    assert.equal(res.body.includes('leak-me'), false);
    assert.equal(
      parsePromSample(res.body, 'cka_http_requests_total{method="GET",route_group="not_found",status_class="4xx"}'),
      50,
    );
    assert.equal(
      parsePromSample(res.body, 'cka_http_request_duration_seconds_count{route_group="not_found"}'),
      50,
    );

    // Route classification unit checks
    assert.equal(classifyRouteGroup('/foo/bar/1234', 404, undefined), 'not_found');
    assert.equal(classifyRouteGroup('/api/unknown-abc', 404, '/*'), 'not_found');
    assert.equal(classifyRouteGroup('/api/sessions/nonexistent', 404, '/api/sessions/:id'), 'sessions');
    assert.equal(classifyRouteGroup('/api/metrics', 404, undefined), 'metrics');
  } finally {
    await server.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('domain metrics increment accurately: lockscreen, lab provision, grading, WS terminal, auth login, drive sync, and storage errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-obs-domain-'));
  const store = openStore(join(dir, 'domain.db'));
  let failClusterCreate = false;
  let gradePass = true;
  const fakeClusters = makeFakeClusterDeps({ gradePass: true });
  const clusters: ClusterManagerLike = {
    ...fakeClusters.clusters,
    async create(name: string) {
      if (failClusterCreate) throw new Error('kind_failed');
      return fakeClusters.clusters.create(name);
    },
  };
  const sessions = new SessionManager({
    clusters,
    content: CONTENT,
    makeClient: (handle) => ({
      async kubectl() {
        return gradePass
          ? { code: 0, stdout: 'ok', stderr: '' }
          : { code: 1, stdout: '', stderr: 'nope' };
      },
      async shell() {
        return gradePass
          ? { code: 0, stdout: 'ok', stderr: '' }
          : { code: 1, stdout: '', stderr: 'nope' };
      },
    }),
    store,
    virtualWorkspace: true,
  });

  // Controllable lockscreen store to test success, invalid_401, rate_limited_429, error_503 + storage error
  let failLockscreenStore = false;
  let lockedUntilMs: number | null = null;
  const customLockscreenStore: LockscreenStore = {
    async checkBeforeUnlock() {
      if (failLockscreenStore) throw new Error('kv_down');
      return { lockedUntilMs, emergencyFreeze: false, ttlSecondsOverride: null };
    },
    async recordFailure() {
      return { failedCount: 1, lockedUntilMs: null };
    },
    async clearFailures() {},
  };

  // Fake Google OAuth + Drive fetch double
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = publicKey.export({ format: 'jwk' });
  const signIdToken = (claims: Record<string, unknown>) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
    return `${header}.${payload}.${sig}`;
  };

  let nextOAuthNonce = '';
  let nextOAuthEmail = 'learner@example.com';
  let driveMode: 'ok' | 'auth_401' | 'upstream_502' = 'ok';

  const mockFetch: FetchLike = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'mock-access-token',
          refresh_token: 'mock-refresh-token',
          expires_in: 3600,
          scope: 'openid email profile https://www.googleapis.com/auth/drive.appdata',
          id_token: signIdToken({
            iss: 'https://accounts.google.com',
            aud: 'test-client-id',
            sub: 'sub-123',
            email: nextOAuthEmail,
            email_verified: true,
            nonce: nextOAuthNonce,
            iat: Math.floor(Date.now() / 1000) - 5,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('googleapis.com/oauth2/v3/certs')) {
      return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid: 'k1', use: 'sig', alg: 'RS256' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('googleapis.com/drive/v3/files') || url.includes('googleapis.com/upload/drive/v3/files')) {
      if (driveMode === 'auth_401') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      if (driveMode === 'upstream_502') {
        return new Response('bad gateway', { status: 502 });
      }
      if (url.includes('/upload/')) {
        return new Response(JSON.stringify({ id: 'drive-file-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ files: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const authEnv: NodeJS.ProcessEnv = {
    GOOGLE_CLIENT_ID: 'test-client-id',
    GOOGLE_CLIENT_SECRET: 'test-client-secret',
    GOOGLE_REDIRECT_URI: 'http://127.0.0.1:5174/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: AUTH_ENC_KEY,
    CKA_ALLOWED_ORIGINS: 'http://127.0.0.1:5174',
    CKA_AUTH_ALLOWED_EMAILS: 'learner@example.com',
  };

  const lockscreenEnv: NodeJS.ProcessEnv = {
    CKA_LOCKSCREEN_ENABLED: 'true',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
    CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
    CKA_METRICS_ENABLED: 'true',
  };

  const app = buildServer({
    content: CONTENT,
    sessions,
    store,
    authEnv,
    fetchFn: mockFetch,
    lockscreenEnv,
    lockscreenStore: customLockscreenStore,
    metricsEnv: lockscreenEnv,
    createPty: async () => makeFakePty(),
    webDistDir: null,
  });

  try {
    // --- A. Lockscreen metrics: invalid_401, error_503 (+ storage error), rate_limited_429, success ---
    const badPass = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'http://127.0.0.1:5174', 'content-type': 'application/json' },
      payload: { passphrase: 'wrong-passphrase-value' },
    });
    assert.equal(badPass.statusCode, 401);

    failLockscreenStore = true;
    const storeErr = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'http://127.0.0.1:5174', 'content-type': 'application/json' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(storeErr.statusCode, 503);
    failLockscreenStore = false;

    lockedUntilMs = Date.now() + 60_000;
    const rateLimited = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'http://127.0.0.1:5174', 'content-type': 'application/json' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(rateLimited.statusCode, 429);
    lockedUntilMs = null;

    const unlocked = await app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'http://127.0.0.1:5174', 'content-type': 'application/json' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(unlocked.statusCode, 200);
    const setCookieHeader = unlocked.headers['set-cookie'];
    const rawCookie = Array.isArray(setCookieHeader) ? setCookieHeader[0]! : String(setCookieHeader);
    const unlockCookiePair = rawCookie.split(';', 1)[0]!;

    // --- B. Auth login metrics: invalid_state + success ---
    const badState = await app.inject({
      method: 'GET',
      url: '/api/auth/google/callback?state=does-not-exist&code=abc',
      headers: { cookie: unlockCookiePair },
    });
    assert.equal(badState.statusCode, 302);

    const startRes = await app.inject({
      method: 'GET',
      url: '/api/auth/google/start?scope=drive',
      headers: { cookie: unlockCookiePair },
    });
    assert.equal(startRes.statusCode, 302);
    const redirectUrl = new URL(String(startRes.headers.location));
    const state = redirectUrl.searchParams.get('state')!;
    nextOAuthNonce = redirectUrl.searchParams.get('nonce')!;

    const cbOk = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?state=${encodeURIComponent(state)}&code=valid-code`,
      headers: { cookie: unlockCookiePair },
    });
    assert.equal(cbOk.statusCode, 302);
    const sessSetCookie = cbOk.headers['set-cookie'];
    const sessionCookiePair = (Array.isArray(sessSetCookie) ? sessSetCookie[0]! : String(sessSetCookie)).split(';', 1)[0]!;
    const fullCookies = `${unlockCookiePair}; ${sessionCookiePair}`;

    // --- C. Drive sync metrics: upload_local success + upstream_error ---
    const syncOk = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: {
        origin: 'http://127.0.0.1:5174',
        cookie: fullCookies,
        'content-type': 'application/json',
      },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(syncOk.statusCode, 200);

    driveMode = 'upstream_502';
    const syncErr = await app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: {
        origin: 'http://127.0.0.1:5174',
        cookie: fullCookies,
        'content-type': 'application/json',
      },
      payload: { direction: 'push' },
    });
    assert.equal(syncErr.statusCode, 502);
    driveMode = 'ok';

    // --- D. Lab provision (success + error) & Exam/Exercise grading ---
    const firstEx = CONTENT.exercises[0]!;
    const createdSess = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: fullCookies, 'content-type': 'application/json' },
      payload: { exerciseNumber: firstEx.number },
    });
    assert.equal(createdSess.statusCode, 201);
    const sessionId = (createdSess.json() as { id: string }).id;

    failClusterCreate = true;
    const failedSess = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: fullCookies, 'content-type': 'application/json' },
      payload: { exerciseNumber: firstEx.number },
    });
    assert.equal(failedSess.statusCode, 500);
    failClusterCreate = false;

    // Grade exercise (failed)
    gradePass = false;
    const gradeFail = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/grade`,
      headers: { cookie: fullCookies, 'content-type': 'application/json' },
      payload: { exerciseNumber: firstEx.number },
    });
    assert.equal(gradeFail.statusCode, 200);

    // Start exam session & submit (failed)
    const firstMock = CONTENT.mockExams[0]!;
    const examSessRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: fullCookies, 'content-type': 'application/json' },
      payload: { examId: firstMock.id },
    });
    assert.equal(examSessRes.statusCode, 201);
    const examSessionId = (examSessRes.json() as { id: string }).id;
    await sessions.waitForPrep(examSessionId);

    const examSubmit = await app.inject({
      method: 'POST',
      url: `/api/sessions/${examSessionId}/submit`,
      headers: { cookie: fullCookies, 'content-type': 'application/json' },
      payload: { reason: 'manual' },
    });
    assert.equal(examSubmit.statusCode, 200);

    // --- E. WebSocket terminal active connections & rejections ---
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsBase = address.replace(/^http:/, 'ws:');

    // Rejected by lockscreen (no cka_unlock cookie)
    await new Promise<void>((resolvePromise) => {
      const ws = new WebSocket(`${wsBase}/ws/terminal?session=${sessionId}`);
      ws.on('close', (code) => {
        assert.equal(code, 1008);
        resolvePromise();
      });
    });

    // Rejected by invalid session
    await new Promise<void>((resolvePromise) => {
      const ws = new WebSocket(`${wsBase}/ws/terminal?session=nonexistent`, {
        headers: { cookie: fullCookies },
      });
      ws.on('error', () => resolvePromise());
      ws.on('close', () => resolvePromise());
    });

    // Valid WS connection: verify gauge === 1 while open, then 0 after close
    const activeGaugeWhileOpen = await new Promise<number | null>((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(`${wsBase}/ws/terminal?session=${sessionId}`, {
        headers: { cookie: fullCookies },
      });
      ws.on('open', async () => {
        try {
          const snap = await app.inject({ method: 'GET', url: '/api/metrics' });
          const val = parsePromSample(snap.body, 'cka_ws_terminal_connections_active');
          ws.close();
          resolvePromise(val);
        } catch (err) {
          ws.close();
          rejectPromise(err);
        }
      });
      ws.on('error', rejectPromise);
    });
    assert.equal(activeGaugeWhileOpen, 1);

    // Wait briefly for close handler to release slot
    await new Promise((r) => setTimeout(r, 40));

    // --- F. Scrape /api/metrics and assert every domain & security metric ---
    const metricsRes = await app.inject({ method: 'GET', url: '/api/metrics' });
    assert.equal(metricsRes.statusCode, 200);
    const text = metricsRes.body;

    assert.equal(parsePromSample(text, 'cka_lockscreen_unlock_total{result="invalid_401"}'), 1);
    assert.equal(parsePromSample(text, 'cka_lockscreen_unlock_total{result="rate_limited_429"}'), 1);
    assert.equal(parsePromSample(text, 'cka_lockscreen_unlock_total{result="error_503"}'), 1);
    assert.equal(parsePromSample(text, 'cka_lockscreen_unlock_total{result="success"}'), 1);

    assert.equal(parsePromSample(text, 'cka_auth_login_total{result="invalid_state"}'), 1);
    assert.equal(parsePromSample(text, 'cka_auth_login_total{result="success"}'), 1);

    assert.equal(parsePromSample(text, 'cka_drive_sync_total{strategy="upload_local",result="success"}'), 1);
    assert.equal(parsePromSample(text, 'cka_drive_sync_total{strategy="push",result="upstream_error"}'), 1);

    assert.equal(parsePromSample(text, 'cka_lab_provision_total{result="success"}'), 2);
    assert.equal(parsePromSample(text, 'cka_lab_provision_total{result="error"}'), 1);
    assert.equal(parsePromSample(text, 'cka_lab_provision_duration_seconds_count'), 3);
    assert.match(text, /cka_lab_provision_duration_seconds_bucket\{le="\+Inf"\} 3/);
    assert.equal(parsePromSample(text, 'cka_lab_sessions_active'), 1); // exercise session running; exam completed

    assert.equal(parsePromSample(text, 'cka_exam_grades_total{mode="exercise",result="failed"}'), 1);
    assert.equal(parsePromSample(text, 'cka_exam_grades_total{mode="exam",result="failed"}'), 1);

    assert.equal(parsePromSample(text, 'cka_ws_terminal_connections_active'), 0);
    assert.equal(parsePromSample(text, 'cka_ws_terminal_rejections_total{reason="lockscreen_locked"}'), 1);
    assert.equal(parsePromSample(text, 'cka_ws_terminal_rejections_total{reason="invalid_session"}'), 1);

    assert.equal(parsePromSample(text, 'cka_storage_errors_total{adapter="sqlite",operation="lockscreen"}'), 1);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage errors track upstash lockscreen adapter and neon hydrate adapter accurately', async () => {
  const stub = makeStubPool({ failOnQuery: new Error('neon_unreachable') });
  const failingUpstashFetch: FetchLike = async () => {
    throw new Error('upstash_timeout');
  };
  const upstashStore = new UpstashLockscreenStore({
    url: 'https://preview-fail-kv.upstash.io',
    token: 'u'.repeat(28),
    environment: 'preview',
    fetchFn: failingUpstashFetch,
  });

  const server = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      CKA_ALLOWED_ORIGINS: 'https://preview.example.com',
    }),
    neonPoolFactory: () => stub.pool,
    lockscreenStore: upstashStore,
  });

  try {
    // 1. Trigger Upstash lockscreen error
    const unlockRes = await server.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { origin: 'https://preview.example.com', 'content-type': 'application/json' },
      payload: { passphrase: VALID_PASSPHRASE },
    });
    assert.equal(unlockRes.statusCode, 503);

    // 2. Unlock with valid signed token and hit DB route while Neon fails on hydrate
    const { token: unlockToken } = signUnlockToken(
      server.lockscreenConfig as Extract<typeof server.lockscreenConfig, { configured: true }>,
      Date.now(),
    );
    const hydrateFail = await server.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: {
        cookie: `${LOCKSCREEN_COOKIE_NAME}=${unlockToken}; cka_session=some-token`,
      },
    });
    assert.equal(hydrateFail.statusCode, 500);

    const metricsRes = await server.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
    });
    assert.equal(metricsRes.statusCode, 200);
    assert.equal(
      parsePromSample(metricsRes.body, 'cka_storage_errors_total{adapter="upstash",operation="lockscreen"}'),
      1,
    );
    assert.equal(
      parsePromSample(metricsRes.body, 'cka_storage_errors_total{adapter="neon",operation="hydrate"}'),
      1,
    );
  } finally {
    await server.app.close();
  }
});

// ===========================================================================
// 4. Opt-In Non-Blocking Redacted Loki HTTP Batch Shipper (`US-2`)
// ===========================================================================

test('Loki shipper activation defaults: auto-enabled on preview, disabled by default on local & production, respects explicit override', async () => {
  const fullLoki = {
    GRAFANA_LOKI_URL,
    GRAFANA_LOKI_USER,
    GRAFANA_API_KEY,
  };

  // Preview auto-enables when all 3 vars are set
  const previewCfg = resolveLokiShipperConfig({ CKA_ENVIRONMENT: 'preview', ...fullLoki }, 'preview');
  assert.equal(previewCfg.enabled, true);
  if (previewCfg.enabled) {
    assert.equal(previewCfg.pushUrl, 'https://logs-prod-020.grafana.net/loki/api/v1/push');
  }

  // Preview disabled cleanly when none are set
  const previewNone = resolveLokiShipperConfig({ CKA_ENVIRONMENT: 'preview' }, 'preview');
  assert.equal(previewNone.enabled, false);

  // Preview disabled when explicitly overridden to false
  const previewOff = resolveLokiShipperConfig(
    { CKA_ENVIRONMENT: 'preview', CKA_LOKI_HTTP_SHIPPER_ENABLED: 'false', ...fullLoki },
    'preview',
  );
  assert.equal(previewOff.enabled, false);

  // Local and production default to disabled even when GRAFANA_LOKI_* exist in .env
  const localDefault = resolveLokiShipperConfig(fullLoki, 'local');
  assert.equal(localDefault.enabled, false);

  const prodDefault = resolveLokiShipperConfig(
    { CKA_ENVIRONMENT: 'production', CKA_PRODUCTION_BOUNDARY: 'true', ...fullLoki },
    'production',
  );
  assert.equal(prodDefault.enabled, false);

  // Explicit CKA_LOKI_HTTP_SHIPPER_ENABLED=true enables on local/production too
  const localOptIn = resolveLokiShipperConfig(
    { CKA_LOKI_HTTP_SHIPPER_ENABLED: 'true', ...fullLoki },
    'local',
  );
  assert.equal(localOptIn.enabled, true);

  // Verify createMainServer wires lokiShipper=null on production with GRAFANA_LOKI_* set
  const prodServer = createMainServer({
    webDistDir: null,
    logger: false,
    env: {
      CKA_ENVIRONMENT: 'production',
      CKA_PRODUCTION_BOUNDARY: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
      CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'learner@example.com',
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
      ...fullLoki,
    },
    neonPoolFactory: () => makeStubPool().pool,
  });
  try {
    assert.equal(prodServer.lokiShipper, null);
  } finally {
    await prodServer.app.close();
  }
});

test('Loki shipper skips health/readiness/metrics probes, attaches preview stream labels & Basic Auth, and deeply redacts all secrets', async () => {
  const pushedRequests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const lokiFetch: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    pushedRequests.push({ url, headers, body });
    return new Response(null, { status: 204 });
  };

  // Unit verification of redactForLoki on every sensitive pattern
  const secretSample = {
    authorization: `Bearer ${METRICS_BEARER_TOKEN}`,
    Cookie: 'cka_session=sess_secret_123; cka_unlock=unlock_secret_456',
    'Set-Cookie': 'cka_unlock=unlock_secret_789; HttpOnly',
    passphrase: 'my-super-secret-passphrase',
    database_url: 'postgresql://testuser:testpass@ep-demo.aws.neon.tech/cka_preview?sslmode=require',
    message: [
      `Authorization: Bearer ${METRICS_BEARER_TOKEN}`,
      'Basic dXNlcjpwYXNz',
      'Cookie: cka_session=abc_sess_1; cka_unlock=xyz_unlock_2',
      'dsn=postgresql://user:pass@ep.neon.tech/db',
      'callback?code=oauth_code_secret&access_token=acctok_val_1&refresh_token=reftok_val_1&passphrase=p_secret',
      '{"passphrase":"json_pass","access_token":"json_acc","refresh_token":"json_ref"}',
      `apiKeyLeak=${GRAFANA_API_KEY}`,
    ].join(' | '),
  };
  const redactedJson = JSON.stringify(redactForLoki(secretSample, [GRAFANA_API_KEY, METRICS_BEARER_TOKEN]));
  for (const forbidden of [
    METRICS_BEARER_TOKEN,
    GRAFANA_API_KEY,
    'sess_secret_123',
    'unlock_secret_456',
    'unlock_secret_789',
    'my-super-secret-passphrase',
    'testuser',
    'testpass',
    'dXNlcjpwYXNz',
    'abc_sess_1',
    'xyz_unlock_2',
    'user:pass@ep.neon.tech',
    'oauth_code_secret',
    'acctok_val_1',
    'reftok_val_1',
    'p_secret',
    'json_pass',
    'json_acc',
    'json_ref',
  ]) {
    assert.equal(redactedJson.includes(forbidden), false, `secret "${forbidden}" leaked into Loki log`);
  }

  // Integration test with Preview server
  const server = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      GRAFANA_LOKI_URL,
      GRAFANA_LOKI_USER,
      GRAFANA_API_KEY,
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      CKA_ALLOWED_ORIGINS: 'https://preview.example.com',
    }),
    neonPoolFactory: () => makeStubPool().pool,
    lokiFetchFn: lokiFetch,
  });

  try {
    assert.ok(server.lokiShipper, 'preview server must auto-enable Loki shipper');

    // Health, readiness, and metrics endpoints must NOT enqueue or ship any Loki logs
    for (const skipPath of ['/health', '/ready', '/api/health', '/api/ready']) {
      const r = await server.app.inject({ method: 'GET', url: skipPath });
      assert.equal(r.statusCode, 200);
    }
    const m = await server.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
    });
    assert.equal(m.statusCode, 200);

    await server.lokiShipper.flush();
    assert.equal(pushedRequests.length, 0, 'health/ready/metrics probes must not ship to Loki');

    // Now hit a non-skipped route carrying sensitive headers, query secrets, and passphrase body
    const unlockFail = await server.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock?code=oauth-query-leak&access_token=tok-query-leak',
      headers: {
        origin: 'https://preview.example.com',
        authorization: `Bearer ${METRICS_BEARER_TOKEN}`,
        cookie: 'cka_session=cookie_sess_leak; cka_unlock=cookie_unlock_leak',
        'content-type': 'application/json',
      },
      payload: { passphrase: 'super-secret-wrong-passphrase-12345' },
    });
    assert.equal(unlockFail.statusCode, 401);

    await server.lokiShipper.flush();
    assert.ok(pushedRequests.length >= 1, 'expected Loki batch push after non-skipped request');

    const expectedAuth = `Basic ${Buffer.from(`${GRAFANA_LOKI_USER}:${GRAFANA_API_KEY}`).toString('base64')}`;
    const allLines: string[] = [];
    const allTimestamps: bigint[] = [];
    for (const req of pushedRequests) {
      assert.equal(req.url, 'https://logs-prod-020.grafana.net/loki/api/v1/push');
      assert.equal(req.headers.authorization, expectedAuth);
      const parsed = req.body as {
        streams: Array<{ stream: Record<string, string>; values: Array<[string, string]> }>;
      };
      assert.equal(parsed.streams.length, 1);
      assert.deepEqual(parsed.streams[0]!.stream, {
        service_name: 'cka-backend',
        environment: 'preview',
      });
      assert.equal('env' in parsed.streams[0]!.stream, false);
      for (const [ts, line] of parsed.streams[0]!.values) {
        allTimestamps.push(BigInt(ts));
        allLines.push(line);
      }
    }

    // Monotonic nanosecond timestamps
    assert.ok(allLines.length >= 2, 'expected lockscreen audit + http_request lines');
    for (let i = 1; i < allTimestamps.length; i += 1) {
      assert.ok(allTimestamps[i]! > allTimestamps[i - 1]!, 'Loki timestamps must be strictly increasing');
    }

    const joined = allLines.join('\n');
    for (const secret of [
      METRICS_BEARER_TOKEN,
      GRAFANA_API_KEY,
      'oauth-query-leak',
      'tok-query-leak',
      'cookie_sess_leak',
      'cookie_unlock_leak',
      'super-secret-wrong-passphrase-12345',
    ]) {
      assert.equal(joined.includes(secret), false, `Loki payload leaked secret: ${secret}`);
    }
  } finally {
    await server.app.close();
  }
});

test('Loki shipper bounded drop-oldest ring buffer never grows unbounded and swallows 500/network/timeout errors without blocking API responses', async () => {
  // 1. Bounded drop-oldest ring buffer test
  const delivered: string[] = [];
  const shipper = new LokiHttpBatchShipper({
    pushUrl: 'https://logs-prod-020.grafana.net/loki/api/v1/push',
    user: GRAFANA_LOKI_USER,
    apiKey: GRAFANA_API_KEY,
    environment: 'preview',
    maxBufferSize: 8,
    maxBatchSize: 100, // don't auto-flush on batch size so we test ring cap directly
    flushIntervalMs: 60_000,
    timeoutMs: 500,
    fetchFn: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as {
        streams: Array<{ values: Array<[string, string]> }>;
      };
      for (const [, line] of parsed.streams[0]!.values) {
        delivered.push(line);
      }
      return new Response(null, { status: 204 });
    },
  });

  for (let i = 0; i < 20; i += 1) {
    shipper.enqueue({ seq: i });
  }
  assert.equal(shipper.bufferedCount, 8);
  assert.equal(shipper.droppedCount, 12);
  await shipper.close();
  assert.equal(delivered.length, 8);
  assert.deepEqual(
    delivered.map((l) => (JSON.parse(l) as { seq: number }).seq),
    [12, 13, 14, 15, 16, 17, 18, 19],
  );

  // 2. Simulated Loki 500, network throw, and hung fetch aborted by AbortSignal.timeout
  let mode: '500' | 'throw' | 'hang' = '500';
  let abortedCount = 0;
  const flakyFetch: FetchLike = async (_url, init) => {
    if (mode === '500') {
      return new Response('internal error', { status: 500 });
    }
    if (mode === 'throw') {
      throw new TypeError('fetch failed: ECONNREFUSED');
    }
    // Hang until AbortSignal fires (hold a ref'd timer like a real HTTP socket so
    // Node's event loop stays alive until unref'd AbortSignal.timeout fires).
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        abortedCount += 1;
        reject(signal.reason ?? new Error('aborted'));
        return;
      }
      const socketHold = setTimeout(() => {
        reject(new Error('unexpected_test_hang'));
      }, 2_000);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(socketHold);
          abortedCount += 1;
          reject(signal.reason ?? new Error('aborted'));
        },
        { once: true },
      );
    });
  };

  const server = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      GRAFANA_LOKI_URL,
      GRAFANA_LOKI_USER,
      GRAFANA_API_KEY,
    }),
    neonPoolFactory: () => makeStubPool().pool,
    lokiFetchFn: flakyFetch,
    lokiTimeoutMs: 60,
  });

  try {
    // 500 from Loki never affects API response
    mode = '500';
    const r1 = await server.app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(r1.statusCode, 200); // public curriculum read is allowed when lockscreen is disabled
    await server.lokiShipper!.flush();
    assert.ok(server.lokiShipper!.failedBatchCount >= 1);

    // Network throw from Loki never affects API response
    mode = 'throw';
    const r2 = await server.app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(r2.statusCode, 200);
    await server.lokiShipper!.flush();
    assert.ok(server.lokiShipper!.failedBatchCount >= 2);

    // Hung Loki fetch never blocks API response and is cleanly aborted by timeout
    mode = 'hang';
    const startMs = Date.now();
    const r3 = await server.app.inject({ method: 'GET', url: '/api/exercises' });
    const apiElapsedMs = Date.now() - startMs;
    assert.equal(r3.statusCode, 200);
    assert.ok(apiElapsedMs < 500, `API response must not block on slow Loki (took ${apiElapsedMs}ms)`);

    await server.lokiShipper!.flush();
    assert.ok(abortedCount >= 1, 'hung Loki request must be aborted via AbortSignal.timeout');
  } finally {
    await server.app.close();
  }
});

test('verifyMetricsBearerAuth performs constant-time validation and rejects non-matching lengths/formats', () => {
  assert.equal(verifyMetricsBearerAuth(`Bearer ${METRICS_BEARER_TOKEN}`, METRICS_BEARER_TOKEN), true);
  assert.equal(verifyMetricsBearerAuth(`Bearer ${METRICS_BEARER_TOKEN_ALT}`, METRICS_BEARER_TOKEN), false);
  assert.equal(verifyMetricsBearerAuth('Bearer short', METRICS_BEARER_TOKEN), false);
  assert.equal(verifyMetricsBearerAuth(undefined, METRICS_BEARER_TOKEN), false);
  assert.equal(verifyMetricsBearerAuth([`Bearer ${METRICS_BEARER_TOKEN}`], METRICS_BEARER_TOKEN), false);
  assert.equal(verifyMetricsBearerAuth(`Bearer ${METRICS_BEARER_TOKEN}\r\n`, METRICS_BEARER_TOKEN), false);
});

// ===========================================================================
// 5. Security & QA Remediation Regression Tests (SEC-31-01..04, P1-1..3, P2-1)
// ===========================================================================

function rawHttpRequest(
  baseUrl: string,
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const parsed = new URL(baseUrl);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        method,
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

test('SEC-31-01: canonicalizeRequestPathname normalizes percent-encoded segments and rejects malformed/traversal paths', () => {
  assert.equal(canonicalizeRequestPathname('/api/metrics'), '/api/metrics');
  assert.equal(canonicalizeRequestPathname('/%61pi/metrics'), '/api/metrics');
  assert.equal(canonicalizeRequestPathname('/api/%6detrics'), '/api/metrics');
  assert.equal(canonicalizeRequestPathname('/%61%70%69/%6d%65%74%72%69%63%73'), '/api/metrics');
  assert.equal(canonicalizeRequestPathname('/%61pi/sessions?limit=10'), '/api/sessions');
  assert.equal(canonicalizeRequestPathname('/%61pi/prerequisites'), '/api/prerequisites');
  assert.equal(canonicalizeRequestPathname('/'), '/');

  for (const bad of [
    'api/metrics',
    '/api/metrics%ZZ',
    '/api/%2e%2e/api/metrics',
    '/api/%2e/metrics',
    '/api/./metrics',
    '/api/../metrics',
    '/api%2fmetrics',
    '/api%2Fmetrics',
    '/api/%252e%252e/metrics',
    '/api/%252fmetrics',
    '/api/metrics%00',
    '/api/metrics\x00',
    '/api/metrics%5cfoo',
    '/api/metrics\\foo',
    '/api/metrics%0a',
    '/api/metrics%0d',
  ]) {
    assert.equal(canonicalizeRequestPathname(bad), null, `expected ${JSON.stringify(bad)} to canonicalize to null`);
  }
});

test('SEC-31-01: percent-encoded and malformed URLs cannot bypass /api/metrics auth, Lock Screen 423, CSRF, or zero-DB/zero-Loki invariants', async () => {
  // Part A: CKA_METRICS_BEARER_TOKEN unset (cloud preview mode)
  let unsetPoolCalls = 0;
  const unsetStub = makeStubPool();
  const unsetLokiCalls: unknown[] = [];
  const unsetServer = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      CKA_METRICS_BEARER_TOKEN: undefined,
      CKA_METRICS_ENABLED: 'true',
      GRAFANA_LOKI_URL,
      GRAFANA_LOKI_USER,
      GRAFANA_API_KEY,
    }),
    neonPoolFactory: () => {
      unsetPoolCalls += 1;
      return unsetStub.pool;
    },
    lokiFetchFn: async (_u, init) => {
      unsetLokiCalls.push(init);
      return new Response(null, { status: 204 });
    },
  });

  try {
    const unsetBase = await unsetServer.app.listen({ port: 0, host: '127.0.0.1' });

    for (const encodedMetricsPath of [
      '/%61pi/metrics',
      '/api/%6detrics',
      '/%61%70%69/%6d%65%74%72%69%63%73',
    ]) {
      const injectRes = await unsetServer.app.inject({ method: 'GET', url: encodedMetricsPath });
      assert.equal(injectRes.statusCode, 404, `unset token inject ${encodedMetricsPath} must return 404`);
      assert.equal(injectRes.headers['cache-control'], 'no-store');

      const rawRes = await rawHttpRequest(unsetBase, 'GET', encodedMetricsPath);
      assert.equal(rawRes.statusCode, 404, `unset token raw HTTP ${encodedMetricsPath} must return 404`);
    }

    for (const malformedPath of ['/api/metrics%ZZ', '/api/%2e%2e/api/metrics', '/api%2fmetrics']) {
      const rawRes = await rawHttpRequest(unsetBase, 'GET', malformedPath);
      assert.equal(rawRes.statusCode, 400, `unset token raw HTTP ${malformedPath} must return 400`);
    }

    await unsetServer.lokiShipper!.flush();
    assert.equal(unsetStub.queries.length, 0);
    assert.equal(unsetPoolCalls, 0);
    assert.equal(unsetLokiCalls.length, 0, 'disabled metrics & malformed probes must execute 0 Loki pushes');
  } finally {
    await unsetServer.app.close();
  }

  // Part B: CKA_METRICS_BEARER_TOKEN set + Lock Screen enabled + Public Mode + Neon + Upstash + Loki spies
  let poolCalls = 0;
  const stub = makeStubPool();
  let upstashCalls = 0;
  const lokiCalls: unknown[] = [];
  const server = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      CKA_LOCKSCREEN_ENABLED: 'true',
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      CKA_ALLOWED_ORIGINS: 'https://preview.example.com',
      UPSTASH_REDIS_REST_URL_PREVIEW: 'https://preview-sec31-kv.upstash.io',
      UPSTASH_REDIS_REST_TOKEN_PREVIEW: 'u'.repeat(28),
      GRAFANA_LOKI_URL,
      GRAFANA_LOKI_USER,
      GRAFANA_API_KEY,
    }),
    neonPoolFactory: () => {
      poolCalls += 1;
      return stub.pool;
    },
    lockscreenFetchFn: async () => {
      upstashCalls += 1;
      return new Response(JSON.stringify([{ result: null }, { result: null }, { result: null }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    lokiFetchFn: async (_u, init) => {
      lokiCalls.push(init);
      return new Response(null, { status: 204 });
    },
  });

  try {
    const baseUrl = await server.app.listen({ port: 0, host: '127.0.0.1' });

    // 1. Encoded /api/metrics without token & with wrong token -> 401; with valid token -> 200
    for (const encodedMetricsPath of [
      '/%61pi/metrics',
      '/api/%6detrics',
      '/%61%70%69/%6d%65%74%72%69%63%73',
    ]) {
      const noAuth = await rawHttpRequest(baseUrl, 'GET', encodedMetricsPath);
      assert.equal(noAuth.statusCode, 401, `no-auth ${encodedMetricsPath} must return 401`);
      assert.equal(noAuth.headers['www-authenticate'], 'Bearer');
      assert.equal(noAuth.headers['cache-control'], 'no-store');

      const wrongAuth = await rawHttpRequest(baseUrl, 'GET', encodedMetricsPath, {
        authorization: `Bearer ${METRICS_BEARER_TOKEN_ALT}`,
      });
      assert.equal(wrongAuth.statusCode, 401, `wrong-auth ${encodedMetricsPath} must return 401`);

      const okAuth = await rawHttpRequest(baseUrl, 'GET', encodedMetricsPath, {
        authorization: `Bearer ${METRICS_BEARER_TOKEN}`,
      });
      assert.equal(okAuth.statusCode, 200, `valid-auth ${encodedMetricsPath} must return 200`);
      assert.match(okAuth.body, /cka_build_info\{environment="preview"\} 1/);
    }

    // 2. Malformed/traversal metrics paths -> 400 bad_request even with valid Bearer token
    for (const malformedPath of ['/api/metrics%ZZ', '/api/%2e%2e/api/metrics', '/api%2fmetrics']) {
      const res = await rawHttpRequest(baseUrl, 'GET', malformedPath, {
        authorization: `Bearer ${METRICS_BEARER_TOKEN}`,
      });
      assert.equal(res.statusCode, 400, `malformed ${malformedPath} must return 400`);
      if (malformedPath !== '/api/metrics%ZZ') {
        assert.deepEqual(JSON.parse(res.body), { error: 'bad_request' });
      }
    }

    // 3. Percent-encoded /api/* while locked -> 423 LOCKSCREEN_REQUIRED (0 SQL, 0 Upstash, 0 Loki)
    for (const reqSpec of [
      { method: 'GET', path: '/%61pi/sessions' },
      { method: 'GET', path: '/%61pi/prerequisites' },
      { method: 'POST', path: '/%61pi/sessions' },
    ]) {
      const res = await rawHttpRequest(baseUrl, reqSpec.method, reqSpec.path);
      assert.equal(res.statusCode, 423, `locked ${reqSpec.method} ${reqSpec.path} must return 423`);
      assert.deepEqual(JSON.parse(res.body), { error: 'LOCKSCREEN_REQUIRED' });
      assert.equal(res.headers['cache-control'], 'no-store');
    }

    await server.lokiShipper!.flush();
    assert.equal(stub.queries.length, 0, 'locked/malformed/metrics probes must execute 0 SQL queries');
    assert.equal(poolCalls, 0, 'locked/malformed/metrics probes must not initialize Neon pool');
    assert.equal(upstashCalls, 0, 'locked/malformed/metrics probes must make 0 Upstash calls');
    assert.equal(lokiCalls.length, 0, 'locked/malformed/metrics probes must execute 0 Loki pushes');

    // 4. Unlocked POST /%61pi/sessions without Origin -> 403 CSRF_FORBIDDEN with 0 SQL & 0 pool init
    assert.equal(server.lockscreenConfig.enabled && server.lockscreenConfig.configured, true);
    const { token: unlockToken } = signUnlockToken(
      server.lockscreenConfig as Extract<typeof server.lockscreenConfig, { configured: true }>,
      Date.now(),
    );
    const csrfBlocked = await rawHttpRequest(baseUrl, 'POST', '/%61pi/sessions', {
      cookie: `${LOCKSCREEN_COOKIE_NAME}=${unlockToken}`,
      'content-type': 'application/json',
    });
    assert.equal(csrfBlocked.statusCode, 403);
    assert.equal((JSON.parse(csrfBlocked.body) as { error: string }).error, 'CSRF_FORBIDDEN');
    assert.equal(stub.queries.length, 0, 'CSRF-blocked POST /%61pi/sessions must execute 0 SQL queries');
    assert.equal(poolCalls, 0, 'CSRF-blocked POST /%61pi/sessions must not initialize Neon pool');
  } finally {
    await server.app.close();
  }
});

test('P2-1: CKA_METRICS_ENABLED=false is a hard kill-switch and POST/PUT/DELETE /api/metrics checks auth before 405', async () => {
  // 1. CKA_METRICS_ENABLED=false overrides CKA_METRICS_BEARER_TOKEN in preview/cloud mode -> 404
  const killSwitchPreview = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      CKA_METRICS_ENABLED: 'false',
      CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
    }),
    neonPoolFactory: () => makeStubPool().pool,
  });
  try {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'] as const) {
      const res = await killSwitchPreview.app.inject({
        method,
        url: '/api/metrics',
        headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
      });
      assert.equal(res.statusCode, 404, `kill-switch preview ${method} /api/metrics must return 404`);
      assert.equal(res.headers['cache-control'], 'no-store');
    }
  } finally {
    await killSwitchPreview.app.close();
  }

  // 2. CKA_METRICS_ENABLED=false overrides CKA_METRICS_BEARER_TOKEN in local mode -> 404
  const dir = mkdtempSync(join(tmpdir(), 'cka-obs-p21-'));
  try {
    const killSwitchLocal = createMainServer({
      dbPath: join(dir, 'kill.db'),
      webDistDir: null,
      logger: false,
      env: makeLocalEnv({
        CKA_METRICS_ENABLED: 'false',
        CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
      }),
    });
    try {
      const getRes = await killSwitchLocal.app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
      });
      assert.equal(getRes.statusCode, 404);

      const postRes = await killSwitchLocal.app.inject({
        method: 'POST',
        url: '/api/metrics',
        headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
      });
      assert.equal(postRes.statusCode, 404);
    } finally {
      await killSwitchLocal.app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. Enabled cloud mode: disabled -> 404, unauthorized POST/PUT/DELETE -> 401, authorized -> 405
  const disabledCloud = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({ CKA_METRICS_BEARER_TOKEN: undefined }),
    neonPoolFactory: () => makeStubPool().pool,
  });
  try {
    const postDisabled = await disabledCloud.app.inject({ method: 'POST', url: '/api/metrics' });
    assert.equal(postDisabled.statusCode, 404);
  } finally {
    await disabledCloud.app.close();
  }

  const enabledCloud = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({ CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN }),
    neonPoolFactory: () => makeStubPool().pool,
  });
  try {
    for (const method of ['POST', 'PUT', 'DELETE'] as const) {
      const unauth = await enabledCloud.app.inject({ method, url: '/api/metrics' });
      assert.equal(unauth.statusCode, 401, `unauthorized ${method} /api/metrics must return 401`);
      assert.equal(unauth.headers['www-authenticate'], 'Bearer');

      const auth = await enabledCloud.app.inject({
        method,
        url: '/api/metrics',
        headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
      });
      assert.equal(auth.statusCode, 405, `authorized ${method} /api/metrics must return 405`);
      assert.equal(auth.headers.allow, 'GET, HEAD');
      assert.equal(auth.headers['cache-control'], 'no-store');
    }
  } finally {
    await enabledCloud.app.close();
  }
});

test('SEC-31-02: environment-scoped metrics bearer tokens authenticate per environment and are scrubbed via Loki extraSecrets', async () => {
  const previewMetricsToken = 'q'.repeat(40);
  const prodMetricsToken = 'w'.repeat(40);
  const upstashPreviewToken = 'u'.repeat(32);
  const googleClientSecret = 'gclient-secret-value-12345';

  // Preview resolves CKA_PREVIEW_METRICS_BEARER_TOKEN over CKA_METRICS_BEARER_TOKEN
  const previewServer = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
      CKA_PREVIEW_METRICS_BEARER_TOKEN: previewMetricsToken,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_TOKEN_ENCRYPTION_KEY: AUTH_ENC_KEY,
      GOOGLE_CLIENT_SECRET: googleClientSecret,
      UPSTASH_REDIS_REST_URL_PREVIEW: 'https://preview-sec3102.upstash.io',
      UPSTASH_REDIS_REST_TOKEN_PREVIEW: upstashPreviewToken,
      GRAFANA_LOKI_URL,
      GRAFANA_LOKI_USER,
      GRAFANA_API_KEY,
    }),
    neonPoolFactory: () => makeStubPool().pool,
  });
  try {
    const withShared = await previewServer.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${METRICS_BEARER_TOKEN}` },
    });
    assert.equal(withShared.statusCode, 401, 'preview-scoped token must take precedence over shared token');

    const withPreview = await previewServer.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${previewMetricsToken}` },
    });
    assert.equal(withPreview.statusCode, 200);
    assert.match(withPreview.body, /cka_build_info\{environment="preview"\} 1/);
  } finally {
    await previewServer.app.close();
  }

  // Production resolves CKA_PRODUCTION_METRICS_BEARER_TOKEN
  const prodServer = createMainServer({
    webDistDir: null,
    logger: false,
    env: {
      CKA_ENVIRONMENT: 'production',
      CKA_PRODUCTION_BOUNDARY: 'true',
      CKA_STORAGE_ADAPTER: 'neon',
      NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
      CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
      CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'learner@example.com',
      CKA_PRODUCTION_METRICS_BEARER_TOKEN: prodMetricsToken,
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
    },
    neonPoolFactory: () => makeStubPool().pool,
  });
  try {
    const withProd = await prodServer.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${prodMetricsToken}` },
    });
    assert.equal(withProd.statusCode, 200);
    assert.match(withProd.body, /cka_build_info\{environment="production"\} 1/);

    const withoutToken = await prodServer.app.inject({ method: 'GET', url: '/api/metrics' });
    assert.equal(withoutToken.statusCode, 401);
  } finally {
    await prodServer.app.close();
  }

  // resolveLokiShipperConfig populates extraSecrets with all configured secret env vars and scrubs them
  const lokiCfg = resolveLokiShipperConfig(
    {
      CKA_ENVIRONMENT: 'preview',
      GRAFANA_LOKI_URL,
      GRAFANA_LOKI_USER,
      GRAFANA_API_KEY,
      CKA_METRICS_BEARER_TOKEN: METRICS_BEARER_TOKEN,
      CKA_PREVIEW_METRICS_BEARER_TOKEN: previewMetricsToken,
      CKA_PRODUCTION_METRICS_BEARER_TOKEN: prodMetricsToken,
      CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
      CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
      CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
      CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
      CKA_LOCKSCREEN_SIGNING_SECRET: LOCKSCREEN_SECRET,
      CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
      CKA_TOKEN_ENCRYPTION_KEY: AUTH_ENC_KEY,
      GOOGLE_CLIENT_SECRET: googleClientSecret,
      UPSTASH_REDIS_REST_TOKEN_PREVIEW: upstashPreviewToken,
    },
    'preview',
  );
  assert.equal(lokiCfg.enabled, true);
  if (lokiCfg.enabled) {
    const allSecrets = [
      GRAFANA_API_KEY,
      METRICS_BEARER_TOKEN,
      previewMetricsToken,
      prodMetricsToken,
      PROD_RUNNER_SECRET,
      PROD_CALLBACK_SECRET,
      PREVIEW_RUNNER_SECRET,
      PREVIEW_CALLBACK_SECRET,
      LOCKSCREEN_SECRET,
      PRECOMPUTED_HASH,
      AUTH_ENC_KEY,
      googleClientSecret,
      upstashPreviewToken,
    ];
    for (const secret of allSecrets) {
      assert.equal(
        lokiCfg.extraSecrets.includes(secret),
        true,
        `expected Loki extraSecrets to contain secret (${secret.slice(0, 6)}...)`,
      );
    }

    const pushedLines: string[] = [];
    const shipper = new LokiHttpBatchShipper({
      pushUrl: lokiCfg.pushUrl,
      user: lokiCfg.user,
      apiKey: lokiCfg.apiKey,
      environment: lokiCfg.environment,
      extraSecrets: lokiCfg.extraSecrets,
      fetchFn: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as {
          streams: Array<{ values: Array<[string, string]> }>;
        };
        for (const [, line] of parsed.streams[0]!.values) pushedLines.push(line);
        return new Response(null, { status: 204 });
      },
    });
    shipper.enqueue({ event: 'leak_probe', detail: allSecrets.join(' | ') });
    await shipper.close();
    assert.equal(pushedLines.length, 1);
    for (const secret of allSecrets) {
      assert.equal(
        pushedLines[0]!.includes(secret),
        false,
        `Loki payload must scrub extraSecret (${secret.slice(0, 6)}...)`,
      );
    }
  }
});

test('SEC-31-03 & P1-2: parseGrafanaLokiUrl enforces public DNS + strict Loki path and shipper sets redirect: error', async () => {
  // Valid external HTTPS Grafana hosts and allowed Loki push paths
  assert.equal(
    parseGrafanaLokiUrl('https://logs-prod-032.grafana.net'),
    'https://logs-prod-032.grafana.net/loki/api/v1/push',
  );
  assert.equal(
    parseGrafanaLokiUrl('https://logs-prod-032.grafana.net/'),
    'https://logs-prod-032.grafana.net/loki/api/v1/push',
  );
  assert.equal(
    parseGrafanaLokiUrl('https://logs-prod-032.grafana.net/loki/api/v1/push'),
    'https://logs-prod-032.grafana.net/loki/api/v1/push',
  );
  assert.equal(
    parseGrafanaLokiUrl('https://logs-prod-032.grafana.net/loki/api/v1/push/'),
    'https://logs-prod-032.grafana.net/loki/api/v1/push',
  );

  // Disallowed local/internal/IP literals and non-Loki paths
  for (const badUrl of [
    'https://localhost',
    'https://sub.localhost',
    'https://grafana.local',
    'https://metadata.google.internal',
    'https://127.0.0.1',
    'https://169.254.169.254',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1',
    'https://172.16.0.1',
    'https://192.168.1.1',
    'https://100.64.0.1',
    'https://0.0.0.0',
    'https://[::1]',
    'https://[::]',
    'https://[fe80::1]',
    'https://[fd00::1]',
    'https://[::ffff:169.254.169.254]',
    'https://logs-prod-032.grafana.net/latest/meta-data',
    'https://logs-prod-032.grafana.net/other',
    'https://logs-prod-032.grafana.net/loki/api/v1/query',
  ]) {
    assert.throws(
      () => parseGrafanaLokiUrl(badUrl),
      /GRAFANA_LOKI_URL/,
      `expected parseGrafanaLokiUrl to reject ${badUrl}`,
    );
  }

  // LokiHttpBatchShipper passes redirect: 'error' and emits stream.environment (not stream.env)
  const capturedInits: Array<RequestInit | undefined> = [];
  const capturedBodies: Array<{ streams: Array<{ stream: Record<string, string> }> }> = [];
  const shipper = new LokiHttpBatchShipper({
    pushUrl: 'https://logs-prod-032.grafana.net/loki/api/v1/push',
    user: GRAFANA_LOKI_USER,
    apiKey: GRAFANA_API_KEY,
    environment: 'preview',
    fetchFn: async (_url, init) => {
      capturedInits.push(init);
      capturedBodies.push(
        JSON.parse(String(init?.body)) as {
          streams: Array<{ stream: Record<string, string> }>;
        },
      );
      return new Response(null, { status: 204 });
    },
  });
  shipper.enqueue({ event: 'redirect_check' });
  await shipper.close();
  assert.equal(capturedInits.length, 1);
  assert.equal(capturedInits[0]?.redirect, 'error');
  assert.equal(capturedBodies.length, 1);
  assert.deepEqual(capturedBodies[0]!.streams[0]!.stream, {
    service_name: 'cka-backend',
    environment: 'preview',
  });
  assert.equal('env' in capturedBodies[0]!.streams[0]!.stream, false);
});

test('SEC-31-04 & P1-3: compound sensitive keys, scrypt$ hashes, camelCase JSON fields, DSNs with comma/semicolon, and >256-char path cap', async () => {
  // 1. Compound sensitive keys redacted while harmless telemetry keys remain untouched
  const compoundRecord = {
    sessionToken: 'val_session_tok_1',
    bearerToken: 'val_bearer_tok_2',
    unlockToken: 'val_unlock_tok_3',
    idToken: 'val_id_tok_4',
    accessToken: 'val_access_tok_5',
    refreshToken: 'val_refresh_tok_6',
    csrfToken: 'val_csrf_tok_7',
    upstashToken: 'val_upstash_tok_8',
    terminalTicket: 'val_term_ticket_9',
    signingSecret: 'val_signing_sec_10',
    clientSecret: 'val_client_sec_11',
    encryptionKey: 'val_enc_key_12',
    apiKey: 'val_api_key_13',
    passphraseHash: PRECOMPUTED_HASH,
    passwordHash: 'val_pw_hash_14',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: PRECOMPUTED_HASH,
    databaseUrl: 'postgresql://u:p@db.example.com/app',
    neonDatabaseUrl: 'postgresql://u:p@ep-1.neon.tech/app',
    neonDatabaseUrlPreview: 'postgresql://u:p@ep-prev.neon.tech/app',
    neonDatabaseUrlProduction: 'postgresql://u:p@ep-prod.neon.tech/app',
    connectionString: 'postgresql://u:p@conn.example.com/app',
    authorizationHeader: 'Bearer hidden_auth_15',
    cookieHeader: 'cka_session=hidden_cookie_16',
    setCookie: 'cka_unlock=hidden_set_cookie_17',
    // Harmless telemetry keys must NOT be redacted
    status: 200,
    method: 'GET',
    path: '/api/sessions',
    route_group: 'sessions',
    duration_ms: 12.34,
    level: 'info',
    event: 'http_request',
    env: 'preview',
    outcome: 'locked',
    ipHashPrefix: '0123456789ab',
    retryAfterSeconds: 30,
  };

  const redacted = redactForLoki(compoundRecord) as Record<string, unknown>;
  for (const sensitiveKey of [
    'sessionToken',
    'bearerToken',
    'unlockToken',
    'idToken',
    'accessToken',
    'refreshToken',
    'csrfToken',
    'upstashToken',
    'terminalTicket',
    'signingSecret',
    'clientSecret',
    'encryptionKey',
    'apiKey',
    'passphraseHash',
    'passwordHash',
    'CKA_LOCKSCREEN_PASSPHRASE_HASH',
    'databaseUrl',
    'neonDatabaseUrl',
    'neonDatabaseUrlPreview',
    'neonDatabaseUrlProduction',
    'connectionString',
    'authorizationHeader',
    'cookieHeader',
    'setCookie',
  ]) {
    assert.equal(redacted[sensitiveKey], '[REDACTED]', `expected key "${sensitiveKey}" to be redacted`);
  }
  assert.equal(redacted.status, 200);
  assert.equal(redacted.method, 'GET');
  assert.equal(redacted.path, '/api/sessions');
  assert.equal(redacted.route_group, 'sessions');
  assert.equal(redacted.duration_ms, 12.34);
  assert.equal(redacted.level, 'info');
  assert.equal(redacted.event, 'http_request');
  assert.equal(redacted.env, 'preview');
  assert.equal(redacted.outcome, 'locked');
  assert.equal(redacted.ipHashPrefix, '0123456789ab');
  assert.equal(redacted.retryAfterSeconds, 30);

  // 2. P1-3(a): scrypt$ hashes in free text and Error.message
  const scryptErr = redactForLoki(new Error(`invalid hash ${PRECOMPUTED_HASH} in config`)) as {
    name: string;
    message: string;
  };
  assert.equal(scryptErr.message.includes('scrypt$'), false);
  assert.equal(scryptErr.message.includes(PRECOMPUTED_HASH), false);
  assert.match(scryptErr.message, /\[REDACTED\]/);

  // 3. P1-3(b): camelCase embedded JSON string fields
  const embeddedCamelJson = JSON.stringify({
    accessToken: 'camel_acc_1',
    refreshToken: 'camel_ref_2',
    idToken: 'camel_id_3',
    clientSecret: 'camel_csec_4',
    apiKey: 'camel_akey_5',
    passphraseHash: 'camel_phash_6',
    bearerToken: 'camel_btok_7',
    sessionToken: 'camel_stok_8',
    unlockToken: 'camel_utok_9',
    terminalTicket: 'camel_ttick_10',
    signingSecret: 'camel_ssec_11',
    encryptionKey: 'camel_ekey_12',
    neonDatabaseUrl: 'camel_ndb_13',
    neonDatabaseUrlPreview: 'camel_ndbp_14',
    neonDatabaseUrlProduction: 'camel_ndbprod_15',
    event: 'keep_me_event',
  });
  const redactedCamel = redactStringForLoki(embeddedCamelJson);
  for (const leaked of [
    'camel_acc_1',
    'camel_ref_2',
    'camel_id_3',
    'camel_csec_4',
    'camel_akey_5',
    'camel_phash_6',
    'camel_btok_7',
    'camel_stok_8',
    'camel_utok_9',
    'camel_ttick_10',
    'camel_ssec_11',
    'camel_ekey_12',
    'camel_ndb_13',
    'camel_ndbp_14',
    'camel_ndbprod_15',
  ]) {
    assert.equal(redactedCamel.includes(leaked), false, `camelCase JSON field value "${leaked}" leaked`);
  }
  assert.equal(redactedCamel.includes('"event":"keep_me_event"'), true);

  // 4. P1-3(c): Postgres DSN with comma and semicolon inside password
  const trickyDsn = 'connect failed for postgresql://user:pa,ss;word@ep.neon.tech:5432/neondb?sslmode=require, retrying';
  const redactedDsn = redactStringForLoki(trickyDsn);
  assert.equal(redactedDsn.includes('pa,ss;word'), false);
  assert.equal(redactedDsn.includes('ss;word'), false);
  assert.equal(redactedDsn.includes('ep.neon.tech'), false);
  assert.equal(redactedDsn.includes('neondb'), false);
  assert.equal(redactedDsn.includes('postgresql://[REDACTED]'), true);
  assert.equal(redactedDsn.includes('retrying'), true);

  // 5. SEC-31-04: http_request path logged to Loki is capped strictly at <= 256 chars
  const loggedHttpRecords: Array<Record<string, unknown>> = [];
  const server = createMainServer({
    webDistDir: null,
    logger: false,
    env: makePreviewEnv({
      GRAFANA_LOKI_URL,
      GRAFANA_LOKI_USER,
      GRAFANA_API_KEY,
    }),
    neonPoolFactory: () => makeStubPool().pool,
    lokiFetchFn: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as {
        streams: Array<{ values: Array<[string, string]> }>;
      };
      for (const [, line] of parsed.streams[0]!.values) {
        loggedHttpRecords.push(JSON.parse(line) as Record<string, unknown>);
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    const longPath = `/api/unknown/${'x'.repeat(400)}`;
    const res = await server.app.inject({ method: 'GET', url: longPath });
    assert.equal(res.statusCode, 401);
    await server.lokiShipper!.flush();
    const httpLog = loggedHttpRecords.find((r) => r.event === 'http_request');
    assert.ok(httpLog, 'expected http_request Loki log');
    assert.equal(typeof httpLog.path, 'string');
    assert.equal((httpLog.path as string).length, 256);
    assert.equal(httpLog.path, longPath.slice(0, 256));
  } finally {
    await server.app.close();
  }
});
