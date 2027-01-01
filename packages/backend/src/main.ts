/**
 * Backend entry point.
 *
 *   node --experimental-strip-types packages/backend/src/main.ts
 *
 * Loads the content bundle, opens the durable store (local SQLite in development
 * or lazy Neon PostgreSQL in Production/Preview), wires a session manager around
 * kind, and listens on localhost.
 */

import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveAuthConfig, type AuthEnvInput, type FetchLike } from './auth/google.ts';
import { assertValidPreviewAuthBypassConfig } from './auth/previewBypass.ts';
import {
  NeonLockscreenStore,
  SqliteLockscreenStore,
  UpstashLockscreenStore,
  resolveLockscreenConfig,
  resolveLockscreenEnvironment,
  resolveUpstashConfig,
  type LockscreenAuditLogger,
  type LockscreenStore,
  type ScryptDeriveFn,
} from './lockscreen.ts';
import { createClusterClient } from './cluster/client.ts';
import { detectKubectl, selectedKubectlBinary } from './kubectl.ts';
import { ClusterManager, type ClusterManagerLike } from './cluster/kind.ts';
import { defaultContentDir, loadContent, REPO_ROOT } from './content.ts';
import {
  createPreviewMockClusterClient,
  createPreviewMockPty,
  PreviewMockClusterManager,
} from './previewMockRunner.ts';
import {
  createNeonEnvironmentAdapter,
  createNeonAuthUserLookup,
  createNeonAuthUserRoleUpdater,
  type NeonEnvironmentAdapter,
  type PgPoolLike,
} from './neonBoundary.ts';
import { createResendApprovalEmailSender } from './approvalEmail.ts';
import {
  EnvelopeVerifier,
  InMemoryJobStore,
  TerminalTicketStore,
  assertDistinctSigningSecrets,
  assertSeparateNeonProjects,
  requireNeonAdapter,
  requireStrongSecret,
} from './productionBoundary.ts';
import {
  createLokiShipperFromConfig,
  resolveLokiShipperConfig,
  resolveMetricsConfig,
  type LokiHttpBatchShipper,
  type MetricsRegistry,
} from './observability.ts';
import { buildServer, type ServerDeps } from './server.ts';
import { SessionManager } from './sessions.ts';
import { createProcessRunner, type CommandRunner } from './shell.ts';
import { openStore, type SessionRow, type Store } from './store.ts';
import { resolveTerminalAdminConfig } from './terminalAdmin.ts';
import {
  TerminalSandboxManager,
  isDedicatedSandboxRuntimeDir,
  parseMaxSandboxes,
  parseSandboxIdleTtlMs,
  resolveSandboxMode,
  resolveSandboxRuntimeDir,
  sweepOrphanedSandboxArtifacts,
  sweepOrphanedTerminalSandboxes,
} from './terminalSandbox.ts';

const PORT = Number(process.env.PORT ?? 5174);
const HOST = process.env.HOST ?? '127.0.0.1';

/** Keep a briefly interrupted session's labeled sandbox through one restart. */
export const RECOVERABLE_INTERRUPTED_SANDBOX_MAX_AGE_MS = 15 * 60 * 1000;

export function recoverableSandboxSessionIds(
  rows: readonly Pick<SessionRow, 'id' | 'status' | 'clusterName' | 'updatedAt'>[],
  nowMs = Date.now(),
  maxAgeMs = RECOVERABLE_INTERRUPTED_SANDBOX_MAX_AGE_MS,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.status === 'running' || row.status === 'preparing') {
      ids.add(row.id);
      continue;
    }
    if (row.status !== 'interrupted' || !row.clusterName) continue;
    const updatedMs = Date.parse(row.updatedAt);
    const ageMs = nowMs - updatedMs;
    if (Number.isFinite(updatedMs) && ageMs >= 0 && ageMs <= maxAgeMs) ids.add(row.id);
  }
  return ids;
}

export interface MainServerOptions {
  dbPath?: string;
  workDir?: string;
  contentDir?: string;
  kubectlBinary?: string;
  runner?: CommandRunner;
  logger?: boolean;
  authEnv?: AuthEnvInput;
  productionBoundary?: boolean;
  /** Optional runtime environment override for isolated tests (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional lazy Postgres pool factory override for tests (invoked only on first DB query). */
  neonPoolFactory?: () => PgPoolLike;
  /** Optional terminal ticket WS handshake timeout override (ms) for tests. */
  terminalTicketHandshakeTimeoutMs?: number;
  /** Optional PTY factory override for tests. */
  createPty?: ServerDeps['createPty'];
  /** Optional frontend dist directory override (`null` disables static SPA serving). */
  webDistDir?: string | null;
  /** Optional pluggable lockscreen lockout/KV store override for tests. */
  lockscreenStore?: LockscreenStore;
  /** Optional `fetch` override for Upstash REST calls in tests. */
  lockscreenFetchFn?: FetchLike;
  /** Optional clock override for lockscreen timestamps in tests. */
  lockscreenNow?: () => Date;
  /** Optional async scrypt derivation override for tests. */
  lockscreenScrypt?: ScryptDeriveFn;
  /** Optional structured redacted audit log callback for tests. */
  lockscreenAuditLog?: LockscreenAuditLogger;
  /** Optional Prometheus metrics registry override for tests. */
  metricsRegistry?: MetricsRegistry;
  /** Optional pre-configured Loki HTTP batch shipper override (`null` disables). */
  lokiShipper?: LokiHttpBatchShipper | null;
  /** Optional `fetch` override for Loki HTTP batch shipper in tests. */
  lokiFetchFn?: FetchLike;
  /** Optional Loki push timeout override (ms) for tests (clamped <= 2500ms). */
  lokiTimeoutMs?: number;
  /** Optional terminal admin override TTL override (ms) for tests. */
  terminalAdminOverrideTtlMs?: number;
  /** Optional clock override for terminal admin override timestamps/lockouts in tests. */
  terminalAdminNow?: () => Date;
  /** Optional async scrypt derivation override for terminal admin override tests. */
  terminalAdminScrypt?: ScryptDeriveFn;
  /** Optional terminal sandbox manager override for tests. */
  terminalSandboxManager?: TerminalSandboxManager;
  /** Optional CommandRunner for terminal sandbox & SSH broker in tests. */
  terminalSandboxRunner?: CommandRunner;
  /** Optional structured redacted terminal policy audit log callback for tests. */
  terminalPolicyAuditLog?: ServerDeps['terminalPolicyAuditLog'];
  /** Optional stdout writer for Production journald audit fallback (`SRE P1-2`). */
  terminalAuditStdout?: ServerDeps['terminalAuditStdout'];
  /** Optional startup orphan sandbox sweep toggle (defaults to true in real non-preview server). */
  sweepOrphanSandboxesOnStartup?: boolean;
}

export function createMainServer(options: MainServerOptions = {}) {
  const runtimeEnv = options.env ?? process.env;
  const authEnv = options.authEnv ?? runtimeEnv;
  const productionEnabled = options.productionBoundary ?? runtimeEnv.CKA_PRODUCTION_BOUNDARY === 'true';

  // Fail closed on invalid CKA_PREVIEW_AUTH_BYPASS or any Production + bypass combination.
  assertValidPreviewAuthBypassConfig(runtimeEnv, { productionBoundaryEnabled: productionEnabled });
  assertValidPreviewAuthBypassConfig(
    { ...runtimeEnv, ...authEnv },
    { productionBoundaryEnabled: productionEnabled },
  );

  const authConfig = resolveAuthConfig(authEnv);
  const publicMode = authEnv.CKA_PUBLIC_MODE === 'true';
  if (publicMode && authConfig.allowedEmails.size === 0) {
    throw new Error('CKA_AUTH_ALLOWED_EMAILS is required when CKA_PUBLIC_MODE=true');
  }

  if (productionEnabled && runtimeEnv.CKA_ENVIRONMENT === 'preview') {
    throw new Error('CKA_PRODUCTION_BOUNDARY=true cannot be combined with CKA_ENVIRONMENT=preview');
  }
  const previewEnabled = runtimeEnv.CKA_ENVIRONMENT === 'preview';
  if (previewEnabled && runtimeEnv.CKA_PREVIEW_MOCK_RUNNER !== 'true') {
    throw new Error('Preview requires CKA_PREVIEW_MOCK_RUNNER=true');
  }

  if (runtimeEnv.CKA_ENVIRONMENT === 'production' && !productionEnabled) {
    throw new Error('Production requires CKA_PRODUCTION_BOUNDARY=true');
  }

  if (publicMode && runtimeEnv.NODE_ENV === 'production' && !productionEnabled) {
    if (!previewEnabled) {
      throw new Error('Production public mode requires CKA_PRODUCTION_BOUNDARY=true and CKA_STORAGE_ADAPTER=neon');
    }
    if (runtimeEnv.CKA_STORAGE_ADAPTER !== 'neon') {
      throw new Error('Preview public mode requires CKA_STORAGE_ADAPTER=neon and NEON_DATABASE_URL_PREVIEW');
    }
  }

  // Always enforce 2-project isolation, distinct signing secrets, lockscreen
  // startup invariants, optional Upstash KV isolation, and observability
  // (Prometheus metrics + Preview Loki HTTP shipper) fail-closed config.
  assertSeparateNeonProjects(runtimeEnv);
  assertDistinctSigningSecrets(runtimeEnv);
  const lockscreenEnvironment = resolveLockscreenEnvironment(runtimeEnv, productionEnabled);
  const lockscreenConfig = resolveLockscreenConfig(runtimeEnv, lockscreenEnvironment);
  const terminalAdminConfig = resolveTerminalAdminConfig(runtimeEnv);
  const upstashConfig = resolveUpstashConfig(runtimeEnv, lockscreenEnvironment);
  const previewMockRunner =
    !productionEnabled &&
    previewEnabled &&
    runtimeEnv.CKA_PREVIEW_MOCK_RUNNER === 'true';
  const mandatoryContainerSandbox = !previewMockRunner && (publicMode || productionEnabled);
  parseMaxSandboxes(runtimeEnv, mandatoryContainerSandbox);
  parseSandboxIdleTtlMs(runtimeEnv);
  resolveSandboxMode(runtimeEnv, mandatoryContainerSandbox);
  const metricsConfig = resolveMetricsConfig(runtimeEnv, {
    publicMode,
    productionBoundary: productionEnabled,
    previewMockRunner,
    neonStoreSync: runtimeEnv.CKA_STORAGE_ADAPTER === 'neon',
    boundaryEnvironment: productionEnabled ? 'production' : previewEnabled ? 'preview' : undefined,
  });
  const lokiConfig = resolveLokiShipperConfig(runtimeEnv, metricsConfig.environment);

  let neonAdapter: NeonEnvironmentAdapter | undefined;
  let productionBoundary: ServerDeps['productionBoundary'];

  if (productionEnabled) {
    const neonConfig = requireNeonAdapter('production', runtimeEnv);
    const runnerSecret = requireStrongSecret('CKA_RUNNER_SIGNING_SECRET', runtimeEnv.CKA_RUNNER_SIGNING_SECRET);
    const callbackSecret = requireStrongSecret('CKA_CALLBACK_SIGNING_SECRET', runtimeEnv.CKA_CALLBACK_SIGNING_SECRET);
    neonAdapter = createNeonEnvironmentAdapter({
      environment: 'production',
      connectionString: neonConfig.connectionString,
      schema: neonConfig.schema,
      env: runtimeEnv,
      poolFactory: options.neonPoolFactory,
    });
    productionBoundary = {
      jobs: neonAdapter.jobs,
      runnerVerifier: new EnvelopeVerifier(
        runnerSecret,
        60_000,
        neonAdapter.nonces,
        'production:runner-nonces',
        'cka-runner',
        runtimeEnv.CKA_RUNNER_KEY_ID ?? 'current',
        {},
        true,
        'production',
      ),
      callbackVerifier: new EnvelopeVerifier(
        callbackSecret,
        60_000,
        neonAdapter.nonces,
        'production:callback-nonces',
        'cka-callback',
        runtimeEnv.CKA_CALLBACK_KEY_ID ?? 'current',
        {},
        true,
        'production',
      ),
      tickets: neonAdapter.tickets,
      environment: 'production',
    };
  } else if (previewEnabled) {
    const previewRunnerSecret = requireStrongSecret(
      'CKA_PREVIEW_RUNNER_SIGNING_SECRET',
      runtimeEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET,
    );
    const previewCallbackSecret = requireStrongSecret(
      'CKA_PREVIEW_CALLBACK_SIGNING_SECRET',
      runtimeEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET,
    );

    const previewAdapter = (runtimeEnv.CKA_STORAGE_ADAPTER ?? '').trim();
    if (previewAdapter === 'neon') {
      const neonConfig = requireNeonAdapter('preview', runtimeEnv);
      neonAdapter = createNeonEnvironmentAdapter({
        environment: 'preview',
        connectionString: neonConfig.connectionString,
        schema: neonConfig.schema,
        env: runtimeEnv,
        poolFactory: options.neonPoolFactory,
      });
      productionBoundary = {
        jobs: neonAdapter.jobs,
        runnerVerifier: new EnvelopeVerifier(
          previewRunnerSecret,
          60_000,
          neonAdapter.nonces,
          'preview:runner-nonces',
          'cka-runner',
          runtimeEnv.CKA_PREVIEW_RUNNER_KEY_ID ?? 'current',
          {},
          true,
          'preview',
        ),
        callbackVerifier: new EnvelopeVerifier(
          previewCallbackSecret,
          60_000,
          neonAdapter.nonces,
          'preview:callback-nonces',
          'cka-callback',
          runtimeEnv.CKA_PREVIEW_CALLBACK_KEY_ID ?? 'current',
          {},
          true,
          'preview',
        ),
        tickets: neonAdapter.tickets,
        environment: 'preview',
      };
    } else if (previewAdapter !== '' && previewAdapter !== 'sqlite' && previewAdapter !== 'memory') {
      throw new Error(`Unsupported CKA_STORAGE_ADAPTER for preview: ${previewAdapter}`);
    } else {
      productionBoundary = {
        jobs: new InMemoryJobStore(),
        runnerVerifier: new EnvelopeVerifier(
          previewRunnerSecret,
          60_000,
          undefined,
          'preview:runner-nonces',
          'cka-runner',
          runtimeEnv.CKA_PREVIEW_RUNNER_KEY_ID ?? 'current',
          {},
          false,
          'preview',
        ),
        callbackVerifier: new EnvelopeVerifier(
          previewCallbackSecret,
          60_000,
          undefined,
          'preview:callback-nonces',
          'cka-callback',
          runtimeEnv.CKA_PREVIEW_CALLBACK_KEY_ID ?? 'current',
          {},
          false,
          'preview',
        ),
        tickets: new TerminalTicketStore(),
        environment: 'preview',
      };
    }
  } else if (runtimeEnv.CKA_STORAGE_ADAPTER === 'neon') {
    throw new Error('CKA_STORAGE_ADAPTER=neon requires CKA_PRODUCTION_BOUNDARY=true or CKA_ENVIRONMENT=preview');
  }

  const sandboxRuntimeDir = options.terminalSandboxManager
    ? options.terminalSandboxManager.validateRuntimeDir()
    : resolveSandboxRuntimeDir(runtimeEnv, {
        mandatoryContainer: mandatoryContainerSandbox,
      });

  const content = loadContent(options.contentDir ?? defaultContentDir());
  const runner = options.runner ?? createProcessRunner();
  const workDir = options.workDir ?? runtimeEnv.CKA_WORK_DIR ?? join(REPO_ROOT, '.cka', 'sessions');

  let store: Store;
  let preserveSandboxSessions: ReadonlySet<string> = new Set();
  if (neonAdapter) {
    // Under Neon mode, never open a local disk SQLite file and never query Postgres at boot.
    store = neonAdapter.store;
  } else {
    store = openStore(options.dbPath ?? runtimeEnv.CKA_DB_PATH);
    const bootNow = new Date();
    preserveSandboxSessions = recoverableSandboxSessionIds(
      store.listSessions({ status: ['running', 'preparing', 'interrupted'] }),
      bootNow.getTime(),
    );
    const interrupted = store.sweepInterrupted(bootNow.toISOString());
    if (interrupted.length > 0) {
      console.log(`Marked ${interrupted.length} interrupted session(s) from a previous run.`);
    }
  }

  const clusters: ClusterManagerLike = previewMockRunner
    ? new PreviewMockClusterManager()
    : new ClusterManager({ runner, workDir, kubectlBinary: options.kubectlBinary });
  const sessions = new SessionManager({
    clusters,
    content,
    makeClient: previewMockRunner
      ? (handle) => createPreviewMockClusterClient(handle)
      : (handle) =>
          createClusterClient({
            runner,
            kubeconfig: handle.kubeconfig,
            clusterName: handle.name,
            kubectlBinary: options.kubectlBinary,
          }),
    store,
    virtualWorkspace: previewMockRunner,
    sandboxWorkspaceOnly: mandatoryContainerSandbox,
    flushStore: neonAdapter
      ? async () => {
          if (neonAdapter!.storeSync.isDirty()) {
            await neonAdapter!.storeSync.flush();
          }
        }
      : undefined,
    runWithBackgroundStore: neonAdapter
      ? async (fn) =>
          neonAdapter!.storeSync.runWithRequest(async () => {
            const result = await fn();
            if (neonAdapter!.storeSync.isDirty()) {
              await neonAdapter!.storeSync.flush();
            }
            return result;
          })
      : undefined,
  });

  const lockscreenStore: LockscreenStore =
    options.lockscreenStore ??
    (upstashConfig
      ? new UpstashLockscreenStore({
          url: upstashConfig.url,
          token: upstashConfig.token,
          environment: upstashConfig.environment,
          fetchFn: options.lockscreenFetchFn,
        })
      : neonAdapter
        ? new NeonLockscreenStore(neonAdapter.pool, neonAdapter.schema, neonAdapter.bootstrapper)
        : new SqliteLockscreenStore(store.db));

  const lokiShipper =
    options.lokiShipper !== undefined
      ? options.lokiShipper
      : createLokiShipperFromConfig(lokiConfig, {
          fetchFn: options.lokiFetchFn,
          timeoutMs: options.lokiTimeoutMs,
        });

  const shouldSweepOrphans =
    options.sweepOrphanSandboxesOnStartup ?? (!previewMockRunner && !options.runner);
  const terminalSandboxManager =
    options.terminalSandboxManager ??
    new TerminalSandboxManager({
      runner: options.terminalSandboxRunner ?? runner,
      env: runtimeEnv,
      publicMode,
      productionBoundary: productionEnabled,
      previewMockRunner,
      sweepOnClose: shouldSweepOrphans,
    });
  if (shouldSweepOrphans) {
    // Non-blocking best-effort startup sweep of labeled orphan sandbox containers/networks,
    // followed by sweeping stale `cka-sbx-*` artifact dirs inside dedicated CKA_SANDBOX_RUNTIME_DIR.
    const shouldSweepArtifacts = isDedicatedSandboxRuntimeDir(
      sandboxRuntimeDir,
      runtimeEnv,
      mandatoryContainerSandbox,
    );
    void sweepOrphanedTerminalSandboxes(options.terminalSandboxRunner ?? runner, preserveSandboxSessions)
      .then(() => {
        if (shouldSweepArtifacts) {
          sweepOrphanedSandboxArtifacts(sandboxRuntimeDir);
        }
      })
      .catch(() => {});
  }

  const app = buildServer({
    content,
    sessions,
    store,
    neonStoreSync: neonAdapter?.storeSync,
    kubectlBinary: options.kubectlBinary,
    authEnv,
    logger: options.logger ?? true,
    productionBoundary,
    terminalTicketHandshakeTimeoutMs: options.terminalTicketHandshakeTimeoutMs,
    createPty: options.createPty ?? (previewMockRunner ? createPreviewMockPty : undefined),
    previewMockRunner,
    webDistDir: options.webDistDir,
    lockscreen: lockscreenConfig,
    lockscreenEnv: runtimeEnv,
    lockscreenStore,
    lockscreenNow: options.lockscreenNow,
    lockscreenScrypt: options.lockscreenScrypt,
    lockscreenAuditLog: options.lockscreenAuditLog,
    metricsEnv: runtimeEnv,
    metricsConfig,
    metricsRegistry: options.metricsRegistry,
    isNeonPoolInitialized: neonAdapter ? () => neonAdapter.isPoolInitialized() : undefined,
    lokiShipper,
    lokiFetchFn: options.lokiFetchFn,
    lokiTimeoutMs: options.lokiTimeoutMs,
    terminalEnv: runtimeEnv,
    terminalAdminConfig,
    terminalAdminOverrideTtlMs: options.terminalAdminOverrideTtlMs,
    terminalAdminNow: options.terminalAdminNow,
    terminalAdminScrypt: options.terminalAdminScrypt,
    terminalSandboxManager,
    terminalSandboxRunner: options.terminalSandboxRunner,
    terminalPolicyAuditLog: options.terminalPolicyAuditLog,
    terminalAuditStdout: options.terminalAuditStdout,
    neonAuthUserLookup: neonAdapter ? createNeonAuthUserLookup(neonAdapter.pool) : undefined,
    neonAuthUserRoleUpdater: neonAdapter ? createNeonAuthUserRoleUpdater(neonAdapter.pool) : undefined,
    approvalEmailSender: createResendApprovalEmailSender(runtimeEnv),
  });

  // Keep recycle enforcement bounded and independent of health requests. The
  // exact deadline is calculated from each paused row's last activity, while
  // this hourly sweep only removes resources that are already expired.
  const resourceRecycleTimer = setInterval(() => {
    void sessions.recycleExpired().catch(() => {});
  }, 60 * 60 * 1000);
  resourceRecycleTimer.unref?.();

  app.addHook('onClose', async () => {
    clearInterval(resourceRecycleTimer);
    if (!options.terminalSandboxManager) {
      await terminalSandboxManager.close();
    }
    if (options.lokiShipper === undefined && lokiShipper) {
      await lokiShipper.close();
    }
    store.close();
    if (neonAdapter) {
      await neonAdapter.pool.end();
    }
  });

  return {
    app,
    store,
    sessions,
    neonPool: neonAdapter?.pool,
    neonStoreSync: neonAdapter?.storeSync,
    productionBoundary,
    lockscreenConfig,
    lockscreenStore,
    terminalAdminConfig,
    terminalSandboxManager,
    metricsConfig,
    lokiConfig,
    lokiShipper,
  };
}

async function main(): Promise<void> {
  const runner = createProcessRunner();
  const detectedKubectl = await detectKubectl(runner, process.env);
  if (!detectedKubectl) {
    throw new Error('kubectl startup self-check failed: no runnable kubectl detected');
  }
  const parityClient = createClusterClient({
    runner,
    kubeconfig: '/dev/null',
    clusterName: 'startup-parity',
    kubectlBinary: detectedKubectl,
  });
  const parity = await parityClient.shell('kubectl version --client');
  if (parity.code !== 0) {
    throw new Error(`kubectl startup parity failed for ${detectedKubectl}: ${parity.stderr.trim()}`);
  }
  const { app } = createMainServer({ runner, kubectlBinary: selectedKubectlBinary(detectedKubectl) });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await app.listen({ port: PORT, host: HOST });
  } catch (error) {
    await app.close();
    throw error;
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
