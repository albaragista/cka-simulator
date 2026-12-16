/**
 * CLI runner for backend services (mock exam / exercise server).
 */
import { ClusterManager } from './cluster/kind.ts';
import { createClusterClient } from './cluster/client.ts';
import { loadContent } from './content.ts';
import { SessionManager } from './sessions.ts';
import { buildServer } from './server.ts';
import { openStore } from './store.ts';
import { createProcessRunner, type CommandRunner } from './shell.ts';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * kubectl for this machine. The first PATH hit can be a foreign-arch binary
 * (e.g. an x86-64 Linux build on Apple Silicon) that fails with `posix_spawnp`
 * from argv and "cannot execute binary file" in the shell, so probe `version`
 * and fall through to the next match. `CKA_KUBECTL` overrides detection.
 */
async function detectKubectl(runner: CommandRunner): Promise<string | undefined> {
  const isRunnable = async (binary: string) => {
    const result = await runner
      .run(binary, ['version', '--client'], { timeoutMs: 4000 })
      .catch(() => ({ code: 1 }));
    return result.code === 0;
  };

  const override = process.env.CKA_KUBECTL;
  if (override) {
    if (await isRunnable(override)) return override;
    console.warn(`CKA_KUBECTL=${override} is not runnable; falling back to PATH detection.`);
  }

  // Common install locations that a non-login shell (IDE, launchd, npm script)
  // may not have on PATH.
  const home = homedir();
  const extraDirs = ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, 'bin'), join(home, '.cka-simulator', 'bin')];
  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...extraDirs].filter(Boolean);

  const seen = new Set<string>();
  const unrunnable: string[] = [];
  for (const dir of dirs) {
    const candidate = join(dir, 'kubectl');
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!existsSync(candidate)) continue;
    if (await isRunnable(candidate)) return candidate;
    unrunnable.push(candidate);
  }

  if (unrunnable.length > 0) {
    console.warn(
      `Found kubectl at ${unrunnable.join(', ')} but none could run (wrong architecture or not executable). ` +
        'Install a kubectl build for this machine or set CKA_KUBECTL; grading and the terminal are disabled until then.',
    );
  } else {
    console.warn(
      'kubectl is not installed (not on PATH or in common install locations). ' +
        'Install it (https://kubernetes.io/docs/tasks/tools/) or set CKA_KUBECTL; grading and the terminal are disabled until then.',
    );
  }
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
