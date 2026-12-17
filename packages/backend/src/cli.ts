/**
 * CLI runner for backend services (mock exam / exercise server).
 *
 * Delegates directly to `createMainServer()` so `npm run serve`, `Dockerfile`,
 * and `main.ts` share one single fail-closed bootstrap path (auth allowlist,
 * Neon boundary, single-use terminal tickets, and zero-DB `/health` startup).
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMainServer, type MainServerOptions } from './main.ts';
import { createProcessRunner, type CommandRunner } from './shell.ts';

/**
 * kubectl for this machine. The first PATH hit can be a foreign-arch binary
 * (e.g. an x86-64 Linux build on Apple Silicon) that fails with `posix_spawnp`
 * from argv and "cannot execute binary file" in the shell, so probe `version`
 * and fall through to the next match. `CKA_KUBECTL` overrides detection.
 */
export async function detectKubectl(
  runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const isRunnable = async (binary: string) => {
    const result = await runner
      .run(binary, ['version', '--client'], { timeoutMs: 4000 })
      .catch(() => ({ code: 1 }));
    return result.code === 0;
  };

  const override = env.CKA_KUBECTL;
  if (override) {
    if (await isRunnable(override)) return override;
    console.warn(`CKA_KUBECTL=${override} is not runnable; falling back to PATH detection.`);
  }

  // Common install locations that a non-login shell (IDE, launchd, npm script)
  // may not have on PATH.
  const home = homedir();
  const extraDirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, 'bin'),
    join(home, '.cka-simulator', 'bin'),
  ];
  const dirs = [...(env.PATH ?? '').split(delimiter), ...extraDirs].filter(Boolean);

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

export interface CliServeOptions extends MainServerOptions {
  /** Skip probing PATH for `kubectl` (useful in isolated tests). */
  skipKubectlDetection?: boolean;
}

/**
 * Bootstrap the backend server for `cli.ts serve` through `createMainServer()`.
 */
export async function createCliServer(options: CliServeOptions = {}) {
  const runtimeEnv = options.env ?? process.env;
  const runner = options.runner ?? createProcessRunner();
  const previewMockRunner =
    runtimeEnv.CKA_ENVIRONMENT === 'preview' &&
    runtimeEnv.CKA_PREVIEW_MOCK_RUNNER === 'true' &&
    runtimeEnv.CKA_PRODUCTION_BOUNDARY !== 'true';
  const kubectl =
    options.kubectlBinary !== undefined
      ? options.kubectlBinary
      : options.skipKubectlDetection || previewMockRunner
        ? undefined
        : await detectKubectl(runner, runtimeEnv);

  if (kubectl) {
    console.log(`Using kubectl ${kubectl}`);
  }

  const workDir = options.workDir ?? runtimeEnv.CKA_WORK_DIR ?? join(homedir(), '.cka-simulator', 'kubeconfigs');

  return createMainServer({
    ...options,
    env: runtimeEnv,
    runner,
    kubectlBinary: kubectl,
    workDir,
    logger: options.logger ?? false,
  });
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
  const { app } = await createCliServer();

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await app.listen({ port, host });
    console.log(`Backend server listening at http://${host}:${port}`);
  } catch (err) {
    await app.close();
    console.error(err);
    process.exit(1);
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
