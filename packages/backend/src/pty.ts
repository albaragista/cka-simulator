/**
 * Production PTY adapter: the only place `node-pty` is touched. Kept behind a
 * lazy import and a narrow interface so the server module stays importable even
 * where the native binding is unavailable.
 *
 * On macOS/arm64 the prebuilt `spawn-helper` and `pty.node` binaries must carry
 * the executable bit. Archives and some installs drop it, which surfaces as
 * `posix_spawnp failed`. We repair the bit before the first spawn.
 */

import { accessSync, chmodSync, constants } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import type { PtyProcessLike, TerminalShell } from './terminal.ts';

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

/** Ensure the native binaries next to `node-pty` are executable. */
function ensureExecutableBits(): void {
  if (process.platform === 'win32') return;
  try {
    const require = createRequire(import.meta.url);
    const ptyDir = dirname(require.resolve('node-pty/package.json'));
    const arch = `${process.platform}-${process.arch}`;
    const dir = join(ptyDir, 'prebuilds', arch);
    for (const name of ['spawn-helper', 'pty.node']) {
      const file = join(dir, name);
      try {
        accessSync(file, constants.X_OK);
      } catch {
        chmodSync(file, 0o755);
      }
    }
  } catch {
    // Non-fatal: spawn will surface a clear error if the binaries are missing.
  }
}

export async function createPty(shell: TerminalShell): Promise<PtyProcessLike> {
  ensureExecutableBits();
  const pty = await import('node-pty');
  const proc = pty.spawn(shell.shell, shell.args, {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: shell.cwd,
    env: stringEnv(shell.env),
  });

  return {
    onData: (handler) => {
      proc.onData(handler);
    },
    onExit: (handler) => {
      proc.onExit((event) => handler({ exitCode: event.exitCode }));
    },
    write: (data) => proc.write(data),
    resize: (cols, rows) => proc.resize(cols, rows),
    kill: () => proc.kill(),
  };
}
