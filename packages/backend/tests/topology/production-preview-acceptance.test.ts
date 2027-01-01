import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import { createCliServer } from '../../src/cli.ts';
import { loadContent } from '../../src/content.ts';
import { sha256Hex } from '../../src/crypto.ts';
import { createMainServer } from '../../src/main.ts';
import { getSharedTestSandboxRuntimeDir } from '../helpers/sandboxRuntimeDir.ts';
import { createNeonEnvironmentAdapter } from '../../src/neonBoundary.ts';
import {
  EnvelopeVerifier,
  MAX_TERMINAL_TICKET_TTL_MS,
  assertDistinctSigningSecrets,
  assertSeparateNeonProjects,
  environmentAudience,
  isOwnedSession,
  parseNeonDatabaseUrl,
  signEnvelope,
} from '../../src/productionBoundary.ts';
import { MetricsRegistry } from '../../src/observability.ts';
import {
  TERMINAL_MAX_CONNECTIONS_PER_SESSION,
  TERMINAL_WS_MESSAGE_BURST,
  buildServer,
} from '../../src/server.ts';
import {
  PREVIEW_CALLBACK_SECRET,
  PREVIEW_NEON_URL,
  PREVIEW_ORIGIN,
  PREVIEW_RUNNER_SECRET,
  PROD_CALLBACK_SECRET,
  PROD_NEON_URL,
  PROD_ORIGIN,
  PROD_RUNNER_SECRET,
  TopologyFakeNeonPgPool,
  buildBoundaryEnv,
  expectWsCloseCode,
  expectWsUpgradeRejected,
  makeFakePty,
  seedAccountSession,
} from './acceptance-fixtures.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('fail-closed topology config enforces separate Neon projects, strict TLS, distinct secrets, and allowlist', async () => {
  // Reject SQLite, non-postgres schemes, missing DB name, and TLS downgrades.
  for (const badUrl of [
    '',
    ':memory:',
    'file:/tmp/local.db',
    '/tmp/simulator.db',
    'http://ep-prod.ap-southeast-1.aws.neon.tech/db',
    'postgres://ep-prod.ap-southeast-1.aws.neon.tech/',
    'postgres://ep-prod.ap-southeast-1.aws.neon.tech/db?sslmode=no-verify',
    'postgres://ep-prod.ap-southeast-1.aws.neon.tech/db?sslmode=disable',
    'postgres://ep-prod.ap-southeast-1.aws.neon.tech/db?ssl=false',
    'postgres://ep-prod.ap-southeast-1.aws.neon.tech/db?sslmode=require&uselibpqcompat=true',
    'postgres://db.internal.example/cka_prod',
  ]) {
    assert.throws(() => parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', badUrl));
  }

  // Reject shared Neon project/compute host across Production and Preview (including -pooler alias).
  assert.throws(
    () =>
      assertSeparateNeonProjects({
        NEON_DATABASE_URL_PRODUCTION: 'postgres://ep-shared-123-pooler.ap-southeast-1.aws.neon.tech/cka_prod?sslmode=verify-full',
        NEON_DATABASE_URL_PREVIEW: 'postgres://ep-shared-123.ap-southeast-1.aws.neon.tech/cka_preview?sslmode=verify-full',
      }),
    /two separate Neon projects/,
  );

  // Reject identical runner/callback or shared Production/Preview signing secrets.
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
        CKA_CALLBACK_SIGNING_SECRET: PROD_RUNNER_SECRET,
      }),
    /must be distinct/,
  );
  assert.throws(
    () =>
      assertDistinctSigningSecrets({
        CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
        CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
        CKA_PREVIEW_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
        CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
      }),
    /Production and Preview signing secrets must be distinct/,
  );

  // createMainServer fails closed for every invalid Production/Preview/public configuration.
  assert.throws(
    () =>
      createMainServer({
        env: { ...buildBoundaryEnv('production'), CKA_AUTH_ALLOWED_EMAILS: '' },
        logger: false,
      }),
    /CKA_AUTH_ALLOWED_EMAILS/,
  );
  assert.throws(
    () =>
      createMainServer({
        env: { ...buildBoundaryEnv('production'), CKA_PRODUCTION_BOUNDARY: 'false' },
        logger: false,
      }),
    /CKA_PRODUCTION_BOUNDARY=true/,
  );
  assert.throws(
    () =>
      createMainServer({
        env: { ...buildBoundaryEnv('production'), CKA_STORAGE_ADAPTER: 'sqlite' },
        logger: false,
      }),
    /CKA_STORAGE_ADAPTER=neon/,
  );
  assert.throws(
    () =>
      createMainServer({
        env: { ...buildBoundaryEnv('preview'), CKA_PREVIEW_MOCK_RUNNER: 'false' },
        logger: false,
      }),
    /CKA_PREVIEW_MOCK_RUNNER=true/,
  );
  assert.throws(
    () =>
      createMainServer({
        env: { ...buildBoundaryEnv('preview'), CKA_PREVIEW_RUNNER_SIGNING_SECRET: 'too-short' },
        logger: false,
      }),
    /strong secret/,
  );
  assert.throws(
    () =>
      createMainServer({
        env: { CKA_STORAGE_ADAPTER: 'neon', NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL },
        logger: false,
      }),
    /CKA_STORAGE_ADAPTER=neon requires/,
  );

  // Explicit 5-case matrix for publicMode + NODE_ENV=production fail-closed Preview/Production gating:
  // (1) Negative: preview omits neon (unset or sqlite) -> fails closed
  for (const adapter of [undefined, 'sqlite', 'memory']) {
    const env = { ...buildBoundaryEnv('preview') };
    if (adapter === undefined) delete env.CKA_STORAGE_ADAPTER;
    else env.CKA_STORAGE_ADAPTER = adapter;
    assert.throws(
      () => createMainServer({ env, logger: false }),
      /Preview public mode requires CKA_STORAGE_ADAPTER=neon/,
    );
  }

  // (2) Negative: preview mock runner is off/unset -> fails closed
  for (const mockFlag of [undefined, 'false']) {
    const env = { ...buildBoundaryEnv('preview') };
    if (mockFlag === undefined) delete env.CKA_PREVIEW_MOCK_RUNNER;
    else env.CKA_PREVIEW_MOCK_RUNNER = mockFlag;
    assert.throws(
      () => createMainServer({ env, logger: false }),
      /Preview requires CKA_PREVIEW_MOCK_RUNNER=true/,
    );
  }

  // (3) Negative: neither production nor preview is enabled -> fails closed
  assert.throws(
    () =>
      createMainServer({
        env: {
          NODE_ENV: 'production',
          CKA_PUBLIC_MODE: 'true',
          CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
        },
        logger: false,
      }),
    /Production public mode requires CKA_PRODUCTION_BOUNDARY=true and CKA_STORAGE_ADAPTER=neon/,
  );

  // (4) Negative: both production and preview are enabled together -> fails closed
  assert.throws(
    () =>
      createMainServer({
        env: {
          ...buildBoundaryEnv('preview'),
          CKA_PRODUCTION_BOUNDARY: 'true',
          NEON_DATABASE_URL_PRODUCTION: PROD_NEON_URL,
          CKA_RUNNER_SIGNING_SECRET: PROD_RUNNER_SECRET,
          CKA_CALLBACK_SIGNING_SECRET: PROD_CALLBACK_SECRET,
        },
        logger: false,
      }),
    /CKA_PRODUCTION_BOUNDARY=true cannot be combined with CKA_ENVIRONMENT=preview/,
  );
  assert.throws(
    () =>
      createMainServer({
        productionBoundary: true,
        env: {
          CKA_ENVIRONMENT: 'preview',
          CKA_PREVIEW_MOCK_RUNNER: 'true',
          CKA_STORAGE_ADAPTER: 'neon',
          NEON_DATABASE_URL_PREVIEW: PREVIEW_NEON_URL,
          CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
          CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
        },
        logger: false,
      }),
    /CKA_PRODUCTION_BOUNDARY=true cannot be combined with CKA_ENVIRONMENT=preview/,
  );

  // (5) Positive: publicMode + NODE_ENV=production + preview + mock runner + neon boots cleanly using ONLY cka_preview
  const previewOnlyPool = new TopologyFakeNeonPgPool('cka_preview');
  const publicPreview = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      // Even if NEON_DATABASE_URL_PRODUCTION is absent, preview must bind strictly to NEON_DATABASE_URL_PREVIEW / cka_preview.
      NEON_DATABASE_URL_PRODUCTION: undefined,
    },
    neonPoolFactory: () => previewOnlyPool,
    logger: false,
  });
  try {
    assert.equal(publicPreview.productionBoundary?.environment, 'preview');
    assert.equal(publicPreview.neonPool?.initialized, false);
    assert.equal(previewOnlyPool.queries.length, 0);
    // Trigger an actual Neon write and confirm every query targets ONLY "cka_preview" (TopologyFakeNeonPgPool throws on any cka_production SQL).
    publicPreview.store.setLearnerState('topology:preview-public-boot', { ok: true });
    await publicPreview.neonStoreSync!.flush();
    assert.ok(previewOnlyPool.queries.length > 0);
    assert.equal(
      previewOnlyPool.queries.every((q) => !q.sql.includes('cka_production')),
      true,
    );
    assert.equal(previewOnlyPool.tableRowCount('cka_preview', 'learner_state'), 1);
  } finally {
    await publicPreview.app.close();
  }
});

test('Production and Preview Neon boundaries are strictly isolated, zero-DB on health probes, and survive restart without local .db files', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-topo-neon-iso-'));
  const prodPool = new TopologyFakeNeonPgPool('cka_production');
  const previewPool = new TopologyFakeNeonPgPool('cka_preview');

  const prod = createMainServer({
    env: buildBoundaryEnv('production'),
    workDir: join(workDir, 'prod-sessions'),
    neonPoolFactory: () => prodPool,
    logger: false,
  });
  const preview = createMainServer({
    env: buildBoundaryEnv('preview'),
    workDir: join(workDir, 'preview-sessions'),
    neonPoolFactory: () => previewPool,
    logger: false,
  });

  try {
    // Startup + health probes must execute 0 SQL queries and never instantiate Neon pools.
    for (const srv of [prod, preview]) {
      for (const path of ['/health', '/ready', '/api/health']) {
        const res = await srv.app.inject({ method: 'GET', url: path });
        assert.equal(res.statusCode, 200);
      }
      assert.equal(srv.neonPool?.initialized, false);
    }
    assert.equal(prodPool.queries.length, 0);
    assert.equal(previewPool.queries.length, 0);

    // Seed allowlisted owner + running session in Production only.
    const owner = seedAccountSession(prod.store, {
      providerSub: 'sub-prod-owner',
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: 'prod-owner-token',
    });
    prod.store.createSession({
      id: 'sess-prod-1',
      accountId: owner.accountId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 1,
      status: 'running',
      clusterName: 'cka-prod-1',
      createdAt: '2026-06-01T00:00:00.000Z',
    });
    await prod.neonStoreSync!.flush();

    // Production creates a job; cross-environment submission ('preview' on prod) is rejected with 409.
    const crossProdRes = await prod.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
      payload: { sessionId: 'sess-prod-1', idempotencyKey: 'cross-1', environment: 'preview' },
    });
    assert.equal(crossProdRes.statusCode, 409);
    assert.equal(crossProdRes.json().error, 'environment_mismatch');

    const prodJobRes = await prod.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
      payload: { sessionId: 'sess-prod-1', idempotencyKey: 'prod-k1', environment: 'production' },
    });
    assert.equal(prodJobRes.statusCode, 202);
    const prodJobId = prodJobRes.json().job.id as string;

    // Preview pool still has zero rows and cannot see Production's auth cookie, session, or job.
    assert.equal(previewPool.tableRowCount('cka_preview', 'sessions'), 0);
    assert.equal(previewPool.tableRowCount('cka_preview', 'boundary_jobs'), 0);
    const leakedAuthRes = await preview.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { sessionId: 'sess-prod-1', idempotencyKey: 'leak-1', environment: 'preview' },
    });
    assert.equal(leakedAuthRes.statusCode, 401);

    // Seed Preview separately and confirm Preview rejects 'production' jobs while accepting its own 'preview' jobs.
    const previewOwner = seedAccountSession(preview.store, {
      providerSub: 'sub-preview-owner',
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: 'preview-owner-token',
    });
    preview.store.createSession({
      id: 'sess-preview-1',
      accountId: previewOwner.accountId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 1,
      status: 'running',
      clusterName: 'cka-preview-1',
      createdAt: '2026-06-01T00:00:00.000Z',
    });
    await preview.neonStoreSync!.flush();

    const crossPreviewRes = await preview.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: previewOwner.cookie, origin: PREVIEW_ORIGIN },
      payload: { sessionId: 'sess-preview-1', idempotencyKey: 'cross-2', environment: 'production' },
    });
    assert.equal(crossPreviewRes.statusCode, 409);
    assert.equal(crossPreviewRes.json().error, 'environment_mismatch');

    const previewJobRes = await preview.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: previewOwner.cookie, origin: PREVIEW_ORIGIN },
      payload: { sessionId: 'sess-preview-1', idempotencyKey: 'prev-k1', environment: 'preview' },
    });
    assert.equal(previewJobRes.statusCode, 202);
    assert.equal(previewJobRes.json().job.environment, 'preview');

    // Simulated restart: a fresh Production server sharing prodPool sees the persisted job and rejects idempotency conflicts.
    const restartedProd = createMainServer({
      env: buildBoundaryEnv('production'),
      workDir: join(workDir, 'prod-sessions-restarted'),
      neonPoolFactory: () => prodPool,
      logger: false,
    });
    try {
      const replayAfterRestart = await restartedProd.app.inject({
        method: 'POST',
        url: '/api/production/jobs',
        headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
        payload: { sessionId: 'sess-prod-1', idempotencyKey: 'prod-k1', environment: 'production' },
      });
      assert.equal(replayAfterRestart.statusCode, 200);
      assert.equal(replayAfterRestart.json().created, false);
      assert.equal(replayAfterRestart.json().job.id, prodJobId);
    } finally {
      await restartedProd.app.close();
    }

    // Zero disk .db files were created under workDir in Neon mode.
    const createdEntries = existsSync(workDir) ? readdirSync(workDir, { recursive: true }) : [];
    assert.equal(
      createdEntries.some((entry) => String(entry).endsWith('.db')),
      false,
      'Neon mode must never create local SQLite .db files on disk',
    );
  } finally {
    await prod.app.close();
    await preview.app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('allowlist, CSRF origin, account/session ownership, and zero-DB pre-checks are strictly enforced', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_production');
  const neon = createNeonEnvironmentAdapter({
    environment: 'production',
    connectionString: PROD_NEON_URL,
    schema: 'cka_production',
    poolFactory: () => pool,
  });

  const owner = seedAccountSession(neon.store, {
    providerSub: 'sub-owner',
    email: 'owner@example.com',
    name: 'Owner',
    rawToken: 'tok-owner',
  });
  const peer = seedAccountSession(neon.store, {
    providerSub: 'sub-peer',
    email: 'peer@example.com',
    name: 'Peer',
    rawToken: 'tok-peer',
  });
  const intruder = seedAccountSession(neon.store, {
    providerSub: 'sub-intruder',
    email: 'intruder@example.com',
    name: 'Intruder',
    rawToken: 'tok-intruder',
  });

  neon.store.createSession({
    id: 'sess-owned-running',
    accountId: owner.accountId,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'cka-run',
    createdAt: '2026-06-01T00:00:00.000Z',
  });
  neon.store.createSession({
    id: 'sess-owned-paused',
    accountId: owner.accountId,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 2,
    status: 'paused',
    clusterName: 'cka-pause',
    createdAt: '2026-06-01T00:00:00.000Z',
  });
  neon.store.createSession({
    id: 'sess-legacy-unowned',
    accountId: null,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 3,
    status: 'running',
    clusterName: 'cka-legacy',
    createdAt: '2026-06-01T00:00:00.000Z',
  });
  await neon.storeSync.flush();

  assert.equal(isOwnedSession({ accountId: null }, owner.accountId), false);
  assert.equal(isOwnedSession({ accountId: peer.accountId }, owner.accountId), false);
  assert.equal(isOwnedSession({ accountId: owner.accountId }, owner.accountId), true);

  const liveSessions = new Map([
    ['sess-owned-running', { id: 'sess-owned-running', status: 'running' as const, cluster: { name: 'cka-run', context: 'kind-cka-run', kubeconfig: '/tmp/k1' }, createdAt: '2026-06-01T00:00:00.000Z' }],
    ['sess-owned-paused', { id: 'sess-owned-paused', status: 'paused' as const, cluster: { name: 'cka-pause', context: 'kind-cka-pause', kubeconfig: '/tmp/k2' }, createdAt: '2026-06-01T00:00:00.000Z' }],
    ['sess-legacy-unowned', { id: 'sess-legacy-unowned', status: 'running' as const, cluster: { name: 'cka-legacy', context: 'kind-cka-legacy', kubeconfig: '/tmp/k3' }, createdAt: '2026-06-01T00:00:00.000Z' }],
  ]);

  let ptyCount = 0;
  const app = buildServer({
    content: loadContent(),
    store: neon.store,
    neonStoreSync: neon.storeSync,
    sessions: {
      get: (id: string) => liveSessions.get(id) ?? null,
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => {
      ptyCount += 1;
      return makeFakePty({ initialPrompt: 'root@controlplane:~# ' }).pty;
    },
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com,peer@example.com',
      CKA_ALLOWED_ORIGINS: PROD_ORIGIN,
    },
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    authNow: () => new Date('2026-06-01T00:00:00.000Z'),
    productionBoundary: {
      jobs: neon.jobs,
      runnerVerifier: new EnvelopeVerifier(PROD_RUNNER_SECRET, 60_000, neon.nonces, 'production:runner-nonces', 'cka-runner', 'current', {}, true, 'production'),
      callbackVerifier: new EnvelopeVerifier(PROD_CALLBACK_SECRET, 60_000, neon.nonces, 'production:callback-nonces', 'cka-callback', 'current', {}, true, 'production'),
      tickets: neon.tickets,
      environment: 'production',
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const wsBase = `ws://127.0.0.1:${addr.port}/ws/terminal`;

  try {
    // 1. Zero-DB pre-checks: missing/evil Origin and unauthenticated HTTP/WS requests execute 0 SQL queries.
    const queriesBefore = pool.queries.length;
    for (const req of [
      { method: 'POST' as const, url: '/api/production/jobs', headers: { cookie: owner.cookie }, payload: { sessionId: 'sess-owned-running', idempotencyKey: 'k0' } },
      { method: 'POST' as const, url: '/api/production/jobs', headers: { cookie: owner.cookie, origin: 'https://evil.example' }, payload: { sessionId: 'sess-owned-running', idempotencyKey: 'k0' } },
      { method: 'POST' as const, url: '/api/production/sessions/sess-owned-running/terminal-ticket', headers: { cookie: owner.cookie, origin: 'https://evil.example' } },
      { method: 'POST' as const, url: '/api/sessions/sess-owned-running/terminal-ticket', headers: { cookie: owner.cookie } },
      { method: 'POST' as const, url: '/api/production/terminal-ticket/redeem', headers: { cookie: owner.cookie, origin: 'https://evil.example' }, payload: { sessionId: 'sess-owned-running', ticket: 'x' } },
    ]) {
      const res = await app.inject(req);
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error, 'CSRF_FORBIDDEN');
    }

    for (const req of [
      { method: 'GET' as const, url: '/api/history' },
      { method: 'GET' as const, url: '/api/study/plan' },
      { method: 'POST' as const, url: '/api/production/jobs', headers: { origin: PROD_ORIGIN }, payload: { sessionId: 'sess-owned-running', idempotencyKey: 'k0' } },
      { method: 'POST' as const, url: '/api/production/sessions/sess-owned-running/terminal-ticket', headers: { origin: PROD_ORIGIN } },
    ]) {
      const res = await app.inject(req);
      assert.equal(res.statusCode, 401);
    }

    await expectWsUpgradeRejected(`${wsBase}?session=sess-owned-running`, { origin: 'https://evil.example', cookie: owner.cookie });
    await expectWsUpgradeRejected(`${wsBase}?session=sess-owned-running`, { origin: PROD_ORIGIN });
    await expectWsUpgradeRejected(`${wsBase}?session=sess-owned-paused`, { origin: PROD_ORIGIN, cookie: owner.cookie });
    assert.equal(pool.queries.length, queriesBefore, 'Zero-DB pre-checks must execute 0 SQL queries');

    // 2. Non-allowlisted authenticated user is denied on every protected route and WS upgrade.
    const intruderJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: intruder.cookie, origin: PROD_ORIGIN },
      payload: { sessionId: 'sess-owned-running', idempotencyKey: 'intruder-1' },
    });
    assert.equal(intruderJob.statusCode, 401);

    const intruderTicket = await app.inject({
      method: 'POST',
      url: '/api/production/sessions/sess-owned-running/terminal-ticket',
      headers: { cookie: intruder.cookie, origin: PROD_ORIGIN },
    });
    assert.equal(intruderTicket.statusCode, 401);
    await expectWsUpgradeRejected(`${wsBase}?session=sess-owned-running`, { origin: PROD_ORIGIN, cookie: intruder.cookie });

    // 3. Peer allowlisted account cannot touch Owner's session; unowned/legacy & paused sessions are rejected.
    const foreignJob = await app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: peer.cookie, origin: PROD_ORIGIN },
      payload: { sessionId: 'sess-owned-running', idempotencyKey: 'peer-steal' },
    });
    assert.equal(foreignJob.statusCode, 404);
    assert.equal(foreignJob.json().error, 'session_not_found');

    const foreignTicket = await app.inject({
      method: 'POST',
      url: '/api/production/sessions/sess-owned-running/terminal-ticket',
      headers: { cookie: peer.cookie, origin: PROD_ORIGIN },
    });
    assert.equal(foreignTicket.statusCode, 404);

    const legacyTicket = await app.inject({
      method: 'POST',
      url: '/api/production/sessions/sess-legacy-unowned/terminal-ticket',
      headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
    });
    assert.equal(legacyTicket.statusCode, 404);

    const pausedTicket = await app.inject({
      method: 'POST',
      url: '/api/production/sessions/sess-owned-paused/terminal-ticket',
      headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
    });
    assert.equal(pausedTicket.statusCode, 404);

    await expectWsUpgradeRejected(`${wsBase}?session=sess-owned-running`, { origin: PROD_ORIGIN, cookie: peer.cookie });
    await expectWsUpgradeRejected(`${wsBase}?session=sess-legacy-unowned`, { origin: PROD_ORIGIN, cookie: owner.cookie });
    assert.equal(ptyCount, 0);
  } finally {
    await app.close();
    await neon.pool.end();
  }
});

test('signed runner/callback envelopes enforce environment audience, integrity, binding, state transitions, and durable replay rejection', async () => {
  const prodPool = new TopologyFakeNeonPgPool('cka_production');
  const previewPool = new TopologyFakeNeonPgPool('cka_preview');
  const prod = createMainServer({
    env: buildBoundaryEnv('production'),
    neonPoolFactory: () => prodPool,
    logger: false,
  });
  const preview = createMainServer({
    env: buildBoundaryEnv('preview'),
    neonPoolFactory: () => previewPool,
    logger: false,
  });

  try {
    const owner = seedAccountSession(prod.store, {
      providerSub: 'sub-env-owner',
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: 'tok-env-owner',
    });
    prod.store.createSession({
      id: 'sess-job-1',
      accountId: owner.accountId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 1,
      status: 'running',
      clusterName: 'cka-job-1',
      createdAt: '2026-06-01T00:00:00.000Z',
    });
    prod.store.createSession({
      id: 'sess-job-2',
      accountId: owner.accountId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 2,
      status: 'running',
      clusterName: 'cka-job-2',
      createdAt: '2026-06-01T00:00:00.000Z',
    });
    await prod.neonStoreSync!.flush();

    // Idempotent job submission + conflicting fingerprint rejection.
    const first = await prod.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
      payload: { sessionId: 'sess-job-1', idempotencyKey: 'idem-1' },
    });
    assert.equal(first.statusCode, 202);
    const jobId = first.json().job.id as string;

    const retry = await prod.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
      payload: { sessionId: 'sess-job-1', idempotencyKey: 'idem-1' },
    });
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().job.id, jobId);

    const conflict = await prod.app.inject({
      method: 'POST',
      url: '/api/production/jobs',
      headers: { cookie: owner.cookie, origin: PROD_ORIGIN },
      payload: { sessionId: 'sess-job-2', idempotencyKey: 'idem-1' },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error, 'idempotency_conflict');

    const now = Date.now();
    const basePayload = {
      jobId,
      accountId: owner.accountId,
      sessionId: 'sess-job-1',
      environment: 'production' as const,
    };

    // Valid runner read succeeds without browser cookies; immediate replay fails with 401.
    const validRunner = signEnvelope(basePayload, PROD_RUNNER_SECRET, now, 'nonce-runner-ok', environmentAudience('cka-runner', 'production'));
    const okRead = await prod.app.inject({ method: 'POST', url: `/api/runner/jobs/${jobId}`, payload: validRunner });
    assert.equal(okRead.statusCode, 200);
    assert.equal(okRead.json().job.state, 'queued');

    const replayRead = await prod.app.inject({ method: 'POST', url: `/api/runner/jobs/${jobId}`, payload: validRunner });
    assert.equal(replayRead.statusCode, 401);
    assert.equal(replayRead.json().error, 'replayed_or_expired');

    // Negative runner envelope matrix: bad sig, tampered payload, stale timestamp, wrong/preview audience, bad keyId, binding mismatch, jobId mismatch.
    const tampered = {
      ...signEnvelope(basePayload, PROD_RUNNER_SECRET, now, 'nonce-tamper', environmentAudience('cka-runner', 'production')),
      payload: { ...basePayload, sessionId: 'sess-job-2' },
    };
    const negativeRunnerCases = [
      {
        name: 'invalid signature',
        payload: { ...signEnvelope(basePayload, PROD_RUNNER_SECRET, now, 'nonce-badsig', environmentAudience('cka-runner', 'production')), signature: '0'.repeat(64) },
        status: 401,
        error: 'invalid_signature',
      },
      {
        name: 'tampered payload',
        payload: tampered,
        status: 401,
        error: 'invalid_signature',
      },
      {
        name: 'stale timestamp',
        payload: signEnvelope(basePayload, PROD_RUNNER_SECRET, now - 120_000, 'nonce-stale', environmentAudience('cka-runner', 'production')),
        status: 401,
        error: 'replayed_or_expired',
      },
      {
        name: 'cross-environment preview audience',
        payload: signEnvelope(basePayload, PROD_RUNNER_SECRET, now, 'nonce-cross-aud', environmentAudience('cka-runner', 'preview')),
        status: 401,
        error: 'invalid_audience',
      },
      {
        name: 'preview secret rejected by production',
        payload: signEnvelope(basePayload, PREVIEW_RUNNER_SECRET, now, 'nonce-prev-sec', environmentAudience('cka-runner', 'production')),
        status: 401,
        error: 'invalid_signature',
      },
      {
        name: 'unknown keyId',
        payload: signEnvelope(basePayload, PROD_RUNNER_SECRET, now, 'nonce-bad-kid', environmentAudience('cka-runner', 'production'), 'retired-key'),
        status: 401,
        error: 'invalid_key_id',
      },
      {
        name: 'session binding mismatch',
        payload: signEnvelope({ ...basePayload, sessionId: 'sess-job-2' }, PROD_RUNNER_SECRET, now, 'nonce-bind', environmentAudience('cka-runner', 'production')),
        status: 404,
        error: 'ownership_mismatch',
      },
      {
        name: 'account binding mismatch',
        payload: signEnvelope({ ...basePayload, accountId: 'acct-other' }, PROD_RUNNER_SECRET, now, 'nonce-acct', environmentAudience('cka-runner', 'production')),
        status: 404,
        error: 'job_not_found',
      },
      {
        name: 'path jobId mismatch',
        payload: signEnvelope({ ...basePayload, jobId: 'other-job-id' }, PROD_RUNNER_SECRET, now, 'nonce-path', environmentAudience('cka-runner', 'production')),
        status: 400,
        error: 'job_id_mismatch',
      },
    ];

    for (const c of negativeRunnerCases) {
      const res = await prod.app.inject({ method: 'POST', url: `/api/runner/jobs/${jobId}`, payload: c.payload });
      assert.equal(res.statusCode, c.status, `${c.name}: expected HTTP ${c.status}`);
      assert.equal(res.json().error, c.error, `${c.name}: expected error ${c.error}`);
    }

    // Valid callback transitions: queued -> running -> succeeded; invalid regression succeeded -> running fails 409.
    const toRunning = await prod.app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: signEnvelope({ ...basePayload, state: 'running' as const }, PROD_CALLBACK_SECRET, now, 'cb-1', environmentAudience('cka-callback', 'production')),
    });
    assert.equal(toRunning.statusCode, 200);
    assert.equal(toRunning.json().job.state, 'running');

    const toSucceeded = await prod.app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: signEnvelope({ ...basePayload, state: 'succeeded' as const }, PROD_CALLBACK_SECRET, now, 'cb-2', environmentAudience('cka-callback', 'production')),
    });
    assert.equal(toSucceeded.statusCode, 200);
    assert.equal(toSucceeded.json().job.state, 'succeeded');

    const invalidRegression = await prod.app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: signEnvelope({ ...basePayload, state: 'running' as const }, PROD_CALLBACK_SECRET, now, 'cb-3', environmentAudience('cka-callback', 'production')),
    });
    assert.equal(invalidRegression.statusCode, 409);
    assert.equal(invalidRegression.json().error, 'invalid_state');

    // Cross-environment isolation on Preview server: Production-signed envelope is rejected by Preview.
    const crossToPreview = await preview.app.inject({
      method: 'POST',
      url: '/api/runner/callback',
      payload: signEnvelope({ ...basePayload, state: 'running' as const }, PROD_CALLBACK_SECRET, now, 'cb-cross', environmentAudience('cka-callback', 'production')),
    });
    assert.equal(crossToPreview.statusCode, 401);
    assert.equal(crossToPreview.json().error, 'invalid_audience');

    // Simulated restart still rejects replayed nonce persisted in Neon boundary_nonces.
    const restartedProd = createMainServer({
      env: buildBoundaryEnv('production'),
      neonPoolFactory: () => prodPool,
      logger: false,
    });
    try {
      const replayAfterRestart = await restartedProd.app.inject({
        method: 'POST',
        url: `/api/runner/jobs/${jobId}`,
        payload: validRunner,
      });
      assert.equal(replayAfterRestart.statusCode, 401);
      assert.equal(replayAfterRestart.json().error, 'replayed_or_expired');
    } finally {
      await restartedProd.app.close();
    }
  } finally {
    await prod.app.close();
    await preview.app.close();
  }
});

test('terminal tickets store only SHA-256 hash, enforce atomic single-use concurrency, reject pre-attach failures, and cap WS connections/messages', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_production');
  const neon = createNeonEnvironmentAdapter({
    environment: 'production',
    connectionString: PROD_NEON_URL,
    schema: 'cka_production',
    poolFactory: () => pool,
  });

  const owner = seedAccountSession(neon.store, {
    providerSub: 'sub-term-owner',
    email: 'owner@example.com',
    name: 'Owner',
    rawToken: 'tok-term-owner',
  });
  const sessionId = 'sess-term-live';
  neon.store.createSession({
    id: sessionId,
    accountId: owner.accountId,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'cka-term-live',
    createdAt: '2026-06-01T00:00:00.000Z',
  });
  await neon.storeSync.flush();

  // Direct TTL cap & atomic concurrent redeem verification on NeonTerminalTicketStore.
  await assert.rejects(
    () => neon.tickets.issue(owner.accountId, sessionId, MAX_TERMINAL_TICKET_TTL_MS + 1, 1000),
    /invalid_terminal_ticket_ttl/,
  );
  const expiredTicket = await neon.tickets.issue(owner.accountId, sessionId, 10, 1000);
  await assert.rejects(
    () => neon.tickets.redeem(expiredTicket, owner.accountId, sessionId, 1011),
    /invalid_terminal_ticket/,
  );
  const directTicket = await neon.tickets.issue(owner.accountId, sessionId, 30_000, 2000);
  const storedTicketRows = pool.tableRows('cka_production', 'boundary_terminal_tickets');
  assert.ok(storedTicketRows.some((r) => r.ticket_hash === sha256Hex(directTicket)));
  assert.equal(
    storedTicketRows.some((r) => Object.values(r).includes(directTicket)),
    false,
    'Raw terminal ticket must never be persisted in Neon',
  );
  const race = await Promise.allSettled([
    neon.tickets.redeem(directTicket, owner.accountId, sessionId, 2010),
    neon.tickets.redeem(directTicket, owner.accountId, sessionId, 2010),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(race.filter((r) => r.status === 'rejected').length, 1);

  const liveSession = {
    id: sessionId,
    status: 'running' as const,
    cluster: { name: 'cka-term-live', context: 'kind-cka-term-live', kubeconfig: '/tmp/fake-k' },
    createdAt: '2026-06-01T00:00:00.000Z',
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
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => {
      ptyCreations += 1;
      return makeFakePty({ initialPrompt: 'root@controlplane:~# ' }).pty;
    },
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
      CKA_ALLOWED_ORIGINS: PROD_ORIGIN,
    },
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    authNow: () => new Date('2026-06-01T00:00:00.000Z'),
    metricsRegistry,
    monotonicNowMs: () => wsMonotonicMs,
    terminalTicketHandshakeTimeoutMs: 120,
    productionBoundary: {
      jobs: neon.jobs,
      runnerVerifier: new EnvelopeVerifier(PROD_RUNNER_SECRET, 60_000, neon.nonces, 'production:runner-nonces', 'cka-runner', 'current', {}, true, 'production'),
      callbackVerifier: new EnvelopeVerifier(PROD_CALLBACK_SECRET, 60_000, neon.nonces, 'production:callback-nonces', 'cka-callback', 'current', {}, true, 'production'),
      tickets: neon.tickets,
      environment: 'production',
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`;
  const validHeaders = { origin: PROD_ORIGIN, cookie: owner.cookie };

  const mintTicket = async (): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/production/sessions/${sessionId}/terminal-ticket`,
      headers: validHeaders,
      payload: { runner: 'production' },
    });
    assert.equal(res.statusCode, 201);
    return res.json().ticket as string;
  };

  try {
    // Pre-attach WS failures: invalid ticket, non-ticket first frame, idle timeout -> all close 1008 with 0 PTYs.
    assert.equal(
      await expectWsCloseCode(wsUrl, validHeaders, (ws) => ws.send(JSON.stringify({ type: 'ticket', ticket: 'bogus' }))),
      1008,
    );
    assert.equal(
      await expectWsCloseCode(wsUrl, validHeaders, (ws) => ws.send(JSON.stringify({ type: 'input', data: 'id\n' }))),
      1008,
    );
    assert.equal(await expectWsCloseCode(wsUrl, validHeaders), 1008);
    assert.equal(ptyCreations, 0);

    // Concurrent WS race with one ticket: exactly 1 attaches PTY and receives prompt; loser closes 1008.
    const racedTicket = await mintTicket();
    const openAttempt = () =>
      new Promise<{ attached: boolean; ws?: WebSocket; code?: number }>((resolveAttempt) => {
        const ws = new WebSocket(wsUrl, { headers: validHeaders });
        let settled = false;
        ws.once('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket: racedTicket })));
        ws.on('message', (raw) => {
          if (settled) return;
          const frame = JSON.parse(raw.toString()) as { type: string; data?: string };
          if (frame.type !== 'output') return;
          settled = true;
          assert.equal(frame.data, 'root@controlplane:~# ');
          resolveAttempt({ attached: true, ws });
        });
        ws.once('close', (code) => {
          if (settled) return;
          settled = true;
          resolveAttempt({ attached: false, code });
        });
      });

    const [a, b] = await Promise.all([openAttempt(), openAttempt()]);
    const winners = [a, b].filter((x) => x.attached);
    const losers = [a, b].filter((x) => !x.attached);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0]!.code, 1008);
    assert.equal(ptyCreations, 1);

    // Replaying the redeemed ticket closes 1008 without spawning a PTY.
    assert.equal(
      await expectWsCloseCode(wsUrl, validHeaders, (ws) => ws.send(JSON.stringify({ type: 'ticket', ticket: racedTicket }))),
      1008,
    );
    assert.equal(ptyCreations, 1);

    // Enforce max 4 concurrent WS connections per session (5th rejected at upgrade).
    const openSockets: WebSocket[] = [winners[0]!.ws!];
    for (let i = 1; i < TERMINAL_MAX_CONNECTIONS_PER_SESSION; i += 1) {
      const t = await mintTicket();
      const ws = new WebSocket(wsUrl, { headers: validHeaders });
      await new Promise<void>((resMsg, rejMsg) => {
        ws.once('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket: t })));
        ws.once('message', () => resMsg());
        ws.once('error', rejMsg);
      });
      openSockets.push(ws);
    }
    await expectWsUpgradeRejected(wsUrl, validHeaders);

    await Promise.all(
      openSockets.map(
        (s) =>
          new Promise<void>((resClose) => {
            s.once('close', () => resClose());
            s.close();
          }),
      ),
    );

    // WSRATE-01: Per-connection token-bucket burst enforcement is non-fatal.
    const limitTicket = await mintTicket();
    const limitSocket = await new Promise<WebSocket>((resolveSocket, rejectSocket) => {
      const ws = new WebSocket(wsUrl, { headers: validHeaders });
      ws.once('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket: limitTicket })));
      ws.once('message', () => {
        for (let i = 0; i < TERMINAL_WS_MESSAGE_BURST + 1; i += 1) {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'input', data: `k${i}` }));
        }
        resolveSocket(ws);
      });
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

test('local SQLite fallback (including Docker NODE_ENV=production with CKA_PUBLIC_MODE=false) stays hermetic and attaches un-ticketed WS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-topo-local-'));
  const dbPath = join(dir, 'isolated-local.db');
  try {
    const cli = await createCliServer({
      dbPath,
      workDir: join(dir, 'kubeconfigs'),
      skipKubectlDetection: true,
      env: {
        NODE_ENV: 'production',
        CKA_PUBLIC_MODE: 'false',
      },
      logger: false,
    });

    try {
      assert.equal(cli.neonPool, undefined);
      assert.equal(cli.productionBoundary, undefined);
      const health = await cli.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(existsSync(dbPath), true);

      // Local API routes work without public allowlist/cookies.
      const exercises = await cli.app.inject({ method: 'GET', url: '/api/exercises' });
      assert.equal(exercises.statusCode, 200);
      assert.ok(Array.isArray(exercises.json()));

      // Local store persists learner state cleanly inside the isolated temp SQLite file.
      cli.store.setLearnerState('topology:local-check', { ok: true });
      assert.deepEqual(cli.store.getLearnerState('topology:local-check'), { ok: true });
    } finally {
      await cli.app.close();
    }

    // Preview SQLite/memory fallback boots cleanly with CKA_PREVIEW_MOCK_RUNNER=true without Neon.
    const previewLocal = createMainServer({
      dbPath: join(dir, 'preview-fallback.db'),
      workDir: join(dir, 'preview-sessions'),
      env: {
        CKA_ENVIRONMENT: 'preview',
        CKA_PREVIEW_MOCK_RUNNER: 'true',
        CKA_STORAGE_ADAPTER: 'sqlite',
        CKA_PREVIEW_RUNNER_SIGNING_SECRET: PREVIEW_RUNNER_SECRET,
        CKA_PREVIEW_CALLBACK_SIGNING_SECRET: PREVIEW_CALLBACK_SECRET,
      },
      logger: false,
    });
    try {
      assert.equal(previewLocal.neonPool, undefined);
      assert.equal(previewLocal.productionBoundary?.environment, 'preview');
      const health = await previewLocal.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
    } finally {
      await previewLocal.app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
