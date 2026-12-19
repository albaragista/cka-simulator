import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Short non-`/tmp` base directory under `$HOME` so full `AF_UNIX` paths
 * (`<dir>/cka-sbx-XXXXXX/broker/broker.sock`) stay well under the POSIX
 * 104-byte `sun_path` limit on macOS (108 bytes on Linux).
 */
const TEST_SANDBOX_RUNTIME_BASE = join(homedir(), '.cka-sbx-rt');

let sharedRuntimeDir: string | null = null;
let exitHookRegistered = false;

/**
 * Create an isolated `0700` non-`/tmp` directory for tests exercising
 * `mandatoryContainer` (`CKA_PUBLIC_MODE=true` or
 * `CKA_PRODUCTION_BOUNDARY=true`) fail-closed `CKA_SANDBOX_RUNTIME_DIR` checks.
 */
export function createTestSandboxRuntimeDir(prefix = 'r-'): {
  dir: string;
  cleanup: () => void;
} {
  mkdirSync(TEST_SANDBOX_RUNTIME_BASE, { recursive: true, mode: 0o700 });
  chmodSync(TEST_SANDBOX_RUNTIME_BASE, 0o700);
  const shortPrefix = prefix.slice(0, 6);
  const dir = mkdtempSync(join(TEST_SANDBOX_RUNTIME_BASE, shortPrefix));
  chmodSync(dir, 0o700);
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Return a process-scoped `0700` non-`/tmp` sandbox runtime directory that is
 * automatically removed on process exit.
 */
export function getSharedTestSandboxRuntimeDir(): string {
  if (!sharedRuntimeDir) {
    const created = createTestSandboxRuntimeDir('shared-');
    sharedRuntimeDir = created.dir;
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once('exit', () => {
        if (sharedRuntimeDir) {
          try {
            rmSync(sharedRuntimeDir, { recursive: true, force: true });
          } catch {
            // Best-effort exit cleanup
          }
          sharedRuntimeDir = null;
        }
      });
    }
  }
  return sharedRuntimeDir;
}
