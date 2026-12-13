/**
 * A `ClusterClient` backed by the real `kubectl` binary and the exam shell
 * bootstrap. This is the production implementation of the interface the grader
 * and task setup depend on.
 */

import { examShellBootstrap } from '../examEnv.ts';
import type { ClusterClient, CommandResult } from '../grader/types.ts';
import type { CommandRunner } from '../shell.ts';

export interface ClusterClientOptions {
  runner: CommandRunner;
  kubeconfig: string;
  clusterName: string;
  kubectlBinary?: string;
  bashBinary?: string;
}

/**
 * Where `kubectl` lives for spawned scripts. `kubectl` is passed as argv, so a
 * PATH lookup would hide a broken (wrong-arch) copy earlier on PATH, while the
 * exam shell's `kg`/`k` functions run bare `kubectl` and hit it.
 */
export function resolveKubectlBinary(explicit?: string): string {
  return explicit ?? process.env.CKA_KUBECTL ?? 'kubectl';
}

export function createClusterClient(options: ClusterClientOptions): ClusterClient {
  const kubectl = resolveKubectlBinary(options.kubectlBinary);
  const bash = options.bashBinary ?? 'bash';
  const bootstrap = examShellBootstrap({
    clusterName: options.clusterName,
    kubeconfig: options.kubeconfig,
    kubectlBinary: kubectl,
  });
  const env: NodeJS.ProcessEnv = { ...process.env, KUBECONFIG: options.kubeconfig, CKA_CLUSTER: options.clusterName };

  return {
    kubectl(args, opts): Promise<CommandResult> {
      return options.runner.run(kubectl, ['--kubeconfig', options.kubeconfig, ...args], {
        stdin: opts?.stdin,
        timeoutMs: opts?.timeoutMs,
      });
    },
    shell(script, opts): Promise<CommandResult> {
      return options.runner.run(bash, ['-c', `${bootstrap}\n${script}`], {
        env,
        timeoutMs: opts?.timeoutMs,
      });
    },
  };
}
