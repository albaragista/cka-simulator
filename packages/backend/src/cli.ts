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
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { assertValidPreviewAuthBypassConfig } from './auth/previewBypass.ts';
import { hashPassphrase } from './lockscreen.ts';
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

/** Keep the startup probe's decision authoritative for downstream clients. */
export function selectedKubectlBinary(detected: string | undefined): string {
  return detected ?? 'kubectl';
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
  const authEnv = options.authEnv ?? runtimeEnv;
  const productionEnabled = options.productionBoundary ?? runtimeEnv.CKA_PRODUCTION_BOUNDARY === 'true';
  assertValidPreviewAuthBypassConfig(runtimeEnv, { productionBoundaryEnabled: productionEnabled });
  assertValidPreviewAuthBypassConfig(
    { ...runtimeEnv, ...authEnv },
    { productionBoundaryEnabled: productionEnabled },
  );
  const hadInjectedRunner = options.runner !== undefined;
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
    kubectlBinary: selectedKubectlBinary(kubectl),
    workDir,
    logger: options.logger ?? false,
    sweepOrphanSandboxesOnStartup:
      options.sweepOrphanSandboxesOnStartup ?? (!previewMockRunner && !hadInjectedRunner),
  });
}

export interface HashPassphraseIo {
  stdin?: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  stdout?: Writable;
  stderr?: Writable;
}

/**
 * Read a passphrase from stdin without ever echoing characters on TTY.
 * Piped stdin strips a single trailing `\r?\n`.
 */
export async function readPassphraseFromStdin(
  stdin: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => void } = process.stdin,
  stderr: Writable = process.stderr,
): Promise<string> {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stderr.write('Enter admin passphrase: ');
    const wasRaw = (stdin as { isRaw?: boolean }).isRaw ?? false;
    stdin.setRawMode(true);
    stdin.resume();

    return new Promise<string>((resolvePromise, rejectPromise) => {
      const chars: string[] = [];
      const cleanup = () => {
        stdin.off('data', onData);
        stdin.off('error', onError);
        try {
          stdin.setRawMode?.(wasRaw);
        } catch {
          // Ignore raw-mode restore errors on closed TTY.
        }
        stdin.pause();
      };
      const onError = (err: Error) => {
        cleanup();
        rejectPromise(err);
      };
      const onData = (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const ch of text) {
          if (ch === '\u0003') {
            cleanup();
            stderr.write('\n');
            rejectPromise(new Error('Passphrase entry cancelled'));
            return;
          }
          if (ch === '\r' || ch === '\n' || ch === '\u0004') {
            cleanup();
            stderr.write('\n');
            resolvePromise(chars.join(''));
            return;
          }
          if (ch === '\u007f' || ch === '\b') {
            chars.pop();
            continue;
          }
          if (ch >= ' ') {
            chars.push(ch);
          }
        }
      };
      stdin.on('data', onData);
      stdin.on('error', onError);
    });
  }

  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

/**
 * Execute `cli.ts hash-passphrase` in a secret-safe manner:
 * - Refuses any extra CLI argv so passphrases never appear in `ps`/shell history.
 * - Reads from stdin (raw no-echo TTY or piped stdin), validates strength, and
 *   prints `scrypt$N=16384,r=8,p=1$<salt>$<hash>\n` to stdout.
 */
export async function runHashPassphraseCommand(
  extraArgs: readonly string[],
  io: HashPassphraseIo = {},
): Promise<number> {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  if (extraArgs.length > 0) {
    stderr.write(
      'Error: refusing to accept passphrase via CLI arguments. Pipe passphrase on stdin or enter it interactively.\n',
    );
    return 1;
  }

  try {
    const passphrase = await readPassphraseFromStdin(stdin, stderr);
    const encoded = await hashPassphrase(passphrase);
    stdout.write(`${encoded}\n`);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to hash passphrase';
    stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

async function main() {
  const command = process.argv[2] ?? 'serve';
  if (command === 'hash-passphrase') {
    const exitCode = await runHashPassphraseCommand(process.argv.slice(3));
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
    return;
  }
  if (command !== 'serve') {
    console.error(
      `Unknown command: ${command}. Usage: node --experimental-strip-types cli.ts <serve|hash-passphrase>`,
    );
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
