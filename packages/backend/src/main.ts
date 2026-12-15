/**
 * Backend entry point.
 *
 *   node --experimental-strip-types packages/backend/src/main.ts
 *
 * Loads the content bundle, opens the durable SQLite store, wires a session
 * manager around kind and listens on localhost. `docker compose up` will run
 * this once the compose file lands.
 */

import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveAuthConfig, type AuthEnvInput } from './auth/google.ts';
import { createClusterClient } from './cluster/client.ts';
import { ClusterManager } from './cluster/kind.ts';
import { defaultContentDir, loadContent, REPO_ROOT } from './content.ts';
import { buildServer } from './server.ts';
import { SessionManager } from './sessions.ts';
import { createProcessRunner } from './shell.ts';
import { openStore } from './store.ts';
import { DurableJobStore, DurableTerminalTicketStore, EnvelopeVerifier, InMemoryJobStore, TerminalTicketStore, requireProductionAdapter, requireStrongSecret } from './productionBoundary.ts';

const PORT = Number(process.env.PORT ?? 5174);
const HOST = process.env.HOST ?? '127.0.0.1';

export interface MainServerOptions {
  dbPath?: string;
  workDir?: string;
  logger?: boolean;
  authEnv?: AuthEnvInput;
  productionBoundary?: boolean;
}

export function createMainServer(options: MainServerOptions = {}) {
  const authEnv = options.authEnv ?? process.env;
  const authConfig = resolveAuthConfig(authEnv);
  const publicMode = authEnv.CKA_PUBLIC_MODE === 'true';
  if (publicMode && authConfig.allowedEmails.size === 0) {
    throw new Error('CKA_AUTH_ALLOWED_EMAILS is required when CKA_PUBLIC_MODE=true');
  }
  const content = loadContent(defaultContentDir());
  const runner = createProcessRunner();
  const workDir = options.workDir ?? process.env.CKA_WORK_DIR ?? join(REPO_ROOT, '.cka', 'sessions');

  const store = openStore(options.dbPath);
  const interrupted = store.sweepInterrupted(new Date().toISOString());
  if (interrupted.length > 0) {
    console.log(`Marked ${interrupted.length} interrupted session(s) from a previous run.`);
  }

  const clusters = new ClusterManager({ runner, workDir });
  const sessions = new SessionManager({
    clusters,
    content,
    makeClient: (handle) =>
      createClusterClient({ runner, kubeconfig: handle.kubeconfig, clusterName: handle.name }),
    store,
  });

  const productionEnabled = options.productionBoundary ?? process.env.CKA_PRODUCTION_BOUNDARY === 'true';
  const previewEnabled = !productionEnabled && process.env.CKA_ENVIRONMENT === 'preview';
  if (previewEnabled && process.env.CKA_PREVIEW_MOCK_RUNNER !== 'true') {
    throw new Error('Preview requires CKA_PREVIEW_MOCK_RUNNER=true');
  }

  if (process.env.NODE_ENV === 'production' && !productionEnabled) {
    throw new Error('Production requires CKA_PRODUCTION_BOUNDARY=true');
  }

  if (productionEnabled) {
    requireProductionAdapter();
  }

  const app = buildServer({
    content,
    sessions,
    store,
    authEnv: options.authEnv,
    logger: options.logger ?? true,
    productionBoundary: productionEnabled ? {
      jobs: new DurableJobStore(store),
      runnerVerifier: new EnvelopeVerifier(requireStrongSecret('CKA_RUNNER_SIGNING_SECRET', process.env.CKA_RUNNER_SIGNING_SECRET), 60_000, store, 'production:runner-nonces', 'cka-runner', process.env.CKA_RUNNER_KEY_ID ?? 'current', {}, true, 'production'),
      callbackVerifier: new EnvelopeVerifier(requireStrongSecret('CKA_CALLBACK_SIGNING_SECRET', process.env.CKA_CALLBACK_SIGNING_SECRET), 60_000, store, 'production:callback-nonces', 'cka-callback', process.env.CKA_CALLBACK_KEY_ID ?? 'current', {}, true, 'production'),
      tickets: new DurableTerminalTicketStore(store, true),
      environment: 'production',
    } : previewEnabled ? {
      jobs: new InMemoryJobStore(),
      runnerVerifier: new EnvelopeVerifier(requireStrongSecret('CKA_PREVIEW_RUNNER_SIGNING_SECRET', process.env.CKA_PREVIEW_RUNNER_SIGNING_SECRET), 60_000, undefined, 'preview:runner-nonces', 'cka-runner', process.env.CKA_PREVIEW_RUNNER_KEY_ID ?? 'current', {}, false, 'preview'),
      callbackVerifier: new EnvelopeVerifier(requireStrongSecret('CKA_PREVIEW_CALLBACK_SIGNING_SECRET', process.env.CKA_PREVIEW_CALLBACK_SIGNING_SECRET), 60_000, undefined, 'preview:callback-nonces', 'cka-callback', process.env.CKA_PREVIEW_CALLBACK_KEY_ID ?? 'current', {}, false, 'preview'),
      tickets: new TerminalTicketStore(),
      environment: 'preview',
    } : undefined,
  });

  app.addHook('onClose', async () => {
    store.close();
  });

  return { app, store, sessions };
}

async function main(): Promise<void> {
  const { app } = createMainServer();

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
