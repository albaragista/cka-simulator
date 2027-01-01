import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { createClusterClient } from './cluster/client.ts';
import type { CommandRunner } from './shell.ts';

/** Probe the first runnable kubectl candidate, honoring CKA_KUBECTL first. */
export async function detectKubectl(
  runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const isRunnable = async (binary: string): Promise<boolean> => {
    const result = await runner.run(binary, ['version', '--client'], { timeoutMs: 4000 }).catch(() => ({ code: 1 }));
    return result.code === 0;
  };
  const override = env.CKA_KUBECTL;
  if (override) {
    if (await isRunnable(override)) return override;
    console.warn(`CKA_KUBECTL=${override} is not runnable; falling back to PATH detection.`);
  }
  // Common install locations that a non-login shell (IDE, launchd, npm script)
  // may not have on PATH.
  const dirs = [
    ...(env.PATH ?? '').split(delimiter),
    '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'),
    join(homedir(), 'bin'), join(homedir(), '.cka-simulator', 'bin'),
  ].filter(Boolean);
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

export function selectedKubectlBinary(detected: string | undefined): string {
  return detected ?? 'kubectl';
}

/** Run the selected kubectl through the same shell client used by grading. */
export async function assertKubectlParity(runner: CommandRunner, kubectlBinary: string): Promise<void> {
  const client = createClusterClient({
    runner,
    kubeconfig: '/dev/null',
    clusterName: 'startup-parity',
    kubectlBinary,
  });
  const result = await client.shell('kubectl version --client', { timeoutMs: 4_000 });
  if (result.code !== 0) {
    throw new Error(`kubectl startup parity failed for ${kubectlBinary}: ${result.stderr.trim()}`);
  }
}
