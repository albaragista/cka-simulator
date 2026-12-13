/**
 * CLI runner for backend services (mock exam / exercise server).
 */
import { ClusterManager } from './cluster/kind.ts';
import { createClusterClient, resolveKubectlBinary } from './cluster/client.ts';
import { loadContent } from './content.ts';
import { SessionManager } from './sessions.ts';
import { buildServer } from './server.ts';
import { openStore } from './store.ts';
import { createProcessRunner, type CommandRunner } from './shell.ts';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * kubectl for this machine. The first PATH hit can be a foreign-arch binary
 * (e.g. an x86-64 Linux build on Apple Silicon) that fails with `posix_spawnp`
 * from argv and "cannot execute binary file" in the shell, so probe `version`
 * and fall through to the next match. `CKA_KUBECTL` overrides detection.
 */
async function detectKubectl(runner: CommandRunner): Promise<string | undefined> {
  if (process.env.CKA_KUBECTL) return process.env.CKA_KUBECTL;
  const seen = new Set<string>();
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, 'kubectl');
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!existsSync(candidate)) continue;
    const result = await runner
      .run(candidate, ['version', '--client'], { timeoutMs: 4000 })
      .catch(() => ({ code: 1 }));
    if (result.code === 0) return candidate;
  }
  const broken = (process.env.PATH ?? '').split(':')[0];
  console.warn(`No runnable kubectl found on PATH (first entry ${broken}); grading and terminal will fail.`);
  return undefined;
}

async function main() {
  const command = process.argv[2] ?? 'serve';
  if (command !== 'serve') {
    console.error(`Unknown command: ${command}. Usage: node --experimental-strip-types cli.ts serve`);
    process.exit(1);
  }

  const port = Number(process.env.PORT ?? 5174);
  const host = process.env.HOST ?? '127.0.0.1';

  console.log('Loading content bundle...');
  const content = loadContent();

  const runner = createProcessRunner();
  const kubectl = await detectKubectl(runner);
  if (kubectl) console.log(`Using kubectl ${kubectl}`);

  // Durable state (sessions, exam history, learner progress). Any session that
  // was mid-flight when the previous process died is marked `interrupted` —
  // its cluster is gone, so a reconnecting client is offered a restart.
  const store = openStore();
  const interrupted = store.sweepInterrupted(new Date().toISOString());
  if (interrupted.length > 0) {
    console.log(`Marked ${interrupted.length} interrupted session(s) from a previous run.`);
  }

  const workDir = join(homedir(), '.cka-simulator', 'kubeconfigs');
  const clusters = new ClusterManager({ runner, workDir, kubectlBinary: kubectl });
  const sessions = new SessionManager({
    clusters,
    content,
    makeClient: (handle) =>
      createClusterClient({ runner, kubeconfig: handle.kubeconfig, clusterName: handle.name, kubectlBinary: kubectl }),
    store,
  });

  const app = buildServer({ content, sessions, store, kubectlBinary: kubectl, logger: false });

  app.addHook('onClose', async () => {
    store.close();
  });

  try {
    await app.listen({ port, host });
    console.log(`Backend server listening at http://${host}:${port}`);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

void main();
