/**
 * In-process Preview mock runner, cluster manager, cluster client, and simulated terminal.
 *
 * Activated ONLY when `CKA_ENVIRONMENT === 'preview' && CKA_PREVIEW_MOCK_RUNNER === 'true'`
 * (never in Production or native local `./run.sh`). Executes zero OS shell commands,
 * spawns zero `node-pty` processes, and never invokes `docker`, `kind`, or `kubectl`.
 */

import type { ClusterHandle, ClusterManagerLike } from './cluster/kind.ts';
import type { ClusterClient, CommandResult } from './grader/types.ts';
import type { PtyProcessLike, TerminalShell } from './terminal.ts';
import { assertValidWorkspaceSubpath } from './workspace.ts';

export interface PreviewWorkspaceAdapter {
  list(): string[];
  read(path: string): string | null;
  write(path: string, content: string, append?: boolean): void;
  touch(path: string): void;
}

export const PREVIEW_MOCK_NODE_VERSION = 'v1.35.1';

interface MockClusterRecord {
  handle: ClusterHandle;
  state: 'running' | 'stopped';
}

export class PreviewMockClusterManager implements ClusterManagerLike {
  private readonly clusters = new Map<string, MockClusterRecord>();

  contextFor(name: string): string {
    return `kind-${name}`;
  }

  kubeconfigFor(name: string): string {
    return `/preview-mock/${name}.kubeconfig`;
  }

  async list(): Promise<string[]> {
    return [...this.clusters.keys()];
  }

  async exists(name: string): Promise<boolean> {
    return this.clusters.has(name);
  }

  async create(name: string): Promise<ClusterHandle> {
    const handle: ClusterHandle = {
      name,
      context: this.contextFor(name),
      kubeconfig: this.kubeconfigFor(name),
    };
    this.clusters.set(name, { handle, state: 'running' });
    return handle;
  }

  async delete(name: string): Promise<void> {
    this.clusters.delete(name);
  }

  async checkPrerequisites(): Promise<{ id: string; label: string; ok: boolean; detail: string }[]> {
    return [
      { id: 'docker', label: 'Docker', ok: true, detail: 'preview mock' },
      { id: 'kind', label: 'kind', ok: true, detail: 'preview mock' },
      { id: 'kubectl', label: 'kubectl', ok: true, detail: 'preview mock' },
    ];
  }

  async containerState(name: string): Promise<'running' | 'stopped' | 'missing'> {
    const record = this.clusters.get(name);
    return record ? record.state : 'missing';
  }

  async stop(name: string): Promise<void> {
    const record = this.clusters.get(name);
    if (record) record.state = 'stopped';
  }

  async start(name: string): Promise<void> {
    const record = this.clusters.get(name);
    if (record) record.state = 'running';
  }
}

function formatNodesTable(clusterName: string): string {
  return [
    'NAME                           STATUS   ROLES           AGE   VERSION',
    `${clusterName}-control-plane   Ready    control-plane   2m    ${PREVIEW_MOCK_NODE_VERSION}`,
    `${clusterName}-worker          Ready    <none>          2m    ${PREVIEW_MOCK_NODE_VERSION}`,
  ].join('\n');
}

function formatNamespacesTable(): string {
  return [
    'NAME              STATUS   AGE',
    'default           Active   2m',
    'kube-node-lease   Active   2m',
    'kube-public       Active   2m',
    'kube-system       Active   2m',
    'dev               Active   1m',
    'prod              Active   1m',
    'staging           Active   1m',
  ].join('\n');
}

function formatPodsTable(allNamespaces: boolean, namespace: string): string {
  if (allNamespaces) {
    return [
      'NAMESPACE     NAME                                     READY   STATUS    RESTARTS   AGE',
      'kube-system   coredns-7db6d8ff4d-mock1                 1/1     Running   0          2m',
      'kube-system   kube-apiserver-preview-control-plane     1/1     Running   0          2m',
      'default       nginx-preview                            1/1     Running   0          1m',
      'prod          payments-api-preview                     1/1     Running   0          1m',
    ].join('\n');
  }
  if (namespace === 'kube-system') {
    return [
      'NAME                                     READY   STATUS    RESTARTS   AGE',
      'coredns-7db6d8ff4d-mock1                 1/1     Running   0          2m',
      'kube-apiserver-preview-control-plane     1/1     Running   0          2m',
    ].join('\n');
  }
  if (namespace === 'prod') {
    return [
      'NAME                   READY   STATUS    RESTARTS   AGE',
      'payments-api-preview   1/1     Running   0          1m',
    ].join('\n');
  }
  return [
    'NAME            READY   STATUS    RESTARTS   AGE',
    'nginx-preview   1/1     Running   0          1m',
  ].join('\n');
}

function simulateKubectlArgs(clusterName: string, context: string, args: string[]): CommandResult {
  const cleaned = args.filter((a) => a.length > 0);
  if (cleaned.length === 0) {
    return {
      code: 0,
      stdout: 'kubectl controls the Kubernetes cluster manager (Preview mock).\n',
      stderr: '',
    };
  }

  const allNs = cleaned.includes('-A') || cleaned.includes('--all-namespaces');
  let namespace = 'default';
  const nsFlagIdx = cleaned.findIndex((a) => a === '-n' || a === '--namespace');
  if (nsFlagIdx >= 0 && cleaned[nsFlagIdx + 1]) {
    namespace = cleaned[nsFlagIdx + 1]!;
  } else {
    const eqNs = cleaned.find((a) => a.startsWith('--namespace=') || a.startsWith('-n='));
    if (eqNs) namespace = eqNs.split('=', 2)[1] || 'default';
  }

  const cmd = cleaned[0];
  const sub = cleaned[1] ?? '';

  if (cmd === 'version') {
    return {
      code: 0,
      stdout: `Client Version: ${PREVIEW_MOCK_NODE_VERSION} (preview-mock)\nServer Version: ${PREVIEW_MOCK_NODE_VERSION} (preview-mock)\n`,
      stderr: '',
    };
  }

  if (cmd === 'config' && sub === 'current-context') {
    return { code: 0, stdout: `${context}\n`, stderr: '' };
  }

  if (cmd === 'get') {
    if (sub === 'node' || sub === 'nodes' || sub === 'no') {
      return { code: 0, stdout: `${formatNodesTable(clusterName)}\n`, stderr: '' };
    }
    if (sub === 'ns' || sub === 'namespace' || sub === 'namespaces') {
      return { code: 0, stdout: `${formatNamespacesTable()}\n`, stderr: '' };
    }
    if (sub === 'po' || sub === 'pod' || sub === 'pods') {
      return { code: 0, stdout: `${formatPodsTable(allNs, namespace)}\n`, stderr: '' };
    }
    if (sub === 'all') {
      return {
        code: 0,
        stdout: `${formatPodsTable(allNs, namespace)}\n\nNAME                 TYPE        CLUSTER-IP   EXTERNAL-IP   PORT(S)   AGE\nservice/kubernetes   ClusterIP   10.96.0.1    <none>        443/TCP   2m\n`,
        stderr: '',
      };
    }
  }

  return {
    code: 0,
    stdout: `[preview-mock] simulated: kubectl ${cleaned.join(' ')}\n`,
    stderr: '',
  };
}

/**
 * In-process `ClusterClient` for Preview mode: never spawns `kubectl` or `bash`.
 */
export function createPreviewMockClusterClient(handle: ClusterHandle): ClusterClient {
  return {
    async kubectl(args): Promise<CommandResult> {
      return simulateKubectlArgs(handle.name, handle.context, args);
    },
    async shell(script): Promise<CommandResult> {
      const firstLine =
        script
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith('#')) ?? 'script';
      return {
        code: 0,
        stdout: `[preview-mock] simulated shell: ${firstLine}\n`,
        stderr: '',
      };
    },
  };
}

const PREVIEW_PROMPT = 'preview@cka:~$ ';

const PREVIEW_HELP_TEXT = [
  'CKA Simulator Preview Mock Terminal (no OS shell / kind cluster spawned):',
  '  help                            Show this help message',
  '  kubectl get nodes               List simulated cluster nodes',
  '  kubectl get pods [-A|-n <ns>]   List simulated pods',
  '  kubectl get ns                  List simulated namespaces',
  '  kubectl get all                 List simulated pods and services',
  '  kubectl config current-context  Show active mock cluster context',
  '  kubectl version                 Show simulated Kubernetes version',
  '  k <args...>                     Alias for kubectl',
  '  pwd / whoami                    Show virtual workspace and user',
  '  clear                           Clear terminal screen',
  '  exit                            Close terminal session',
].join('\r\n');

/**
 * Deterministic in-process simulated PTY for Preview mode.
 * Zero `node-pty` and zero OS process spawning.
 */
export async function createPreviewMockPty(shell: TerminalShell, workspace?: PreviewWorkspaceAdapter): Promise<PtyProcessLike> {
  const clusterName = shell.env.CKA_CLUSTER || 'cka-preview';
  const context = `kind-${clusterName}`;
  let cwd = shell.cwd || '/preview-workspace';
  let dataHandler: ((data: string) => void) | null = null;
  let exitHandler: ((event: { exitCode: number }) => void) | null = null;
  let lineBuffer = '';
  let exited = false;

  const emit = (text: string) => {
    if (!exited) dataHandler?.(text);
  };

  const finish = (exitCode = 0) => {
    if (exited) return;
    exited = true;
    exitHandler?.({ exitCode });
  };

  const executeLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      emit(PREVIEW_PROMPT);
      return;
    }

    const tokens = trimmed.split(/\s+/);
    const cmd = tokens[0]!;
    const rest = tokens.slice(1);

    if (cmd === 'exit' || cmd === 'logout') {
      emit('logout (preview mock)\r\n');
      finish(0);
      return;
    }

    if (cmd === 'clear') {
      emit(`\x1b[2J\x1b[H${PREVIEW_PROMPT}`);
      return;
    }

    if (cmd === 'help') {
      emit(`${PREVIEW_HELP_TEXT}\r\n${PREVIEW_PROMPT}`);
      return;
    }

    if (cmd === 'whoami') {
      emit(`preview-learner\r\n${PREVIEW_PROMPT}`);
      return;
    }

    if (cmd === 'pwd') {
      emit(`${cwd}\r\n${PREVIEW_PROMPT}`);
      return;
    }

    if (workspace && (cmd === 'touch' || cmd === 'ls' || cmd === 'cat' || cmd === 'echo' || cmd === 'printf')) {
      const args = trimmed.slice(cmd.length).trim();
      const redirection = /^(.*?)\s*(>>|>)\s*([^\s]+)$/.exec(args);
      if (cmd === 'touch') {
        if (!args || /\s/.test(args) || args.startsWith('-')) { emit(`touch: unsupported path\r\n${PREVIEW_PROMPT}`); return; }
        try { workspace.touch(args); } catch { emit(`touch: invalid path\r\n${PREVIEW_PROMPT}`); return; }
        emit(PREVIEW_PROMPT); return;
      }
      if (cmd === 'ls') {
        if (args) { emit(`ls: unsupported syntax\r\n${PREVIEW_PROMPT}`); return; }
        emit(`${workspace.list().join('\r\n')}${workspace.list().length ? '\r\n' : ''}${PREVIEW_PROMPT}`); return;
      }
      if (cmd === 'cat') {
        if (!args || /\s/.test(args) || args.startsWith('-')) { emit(`cat: unsupported path\r\n${PREVIEW_PROMPT}`); return; }
        let content: string | null;
        try { content = workspace.read(args); } catch { emit(`cat: unsupported path\r\n${PREVIEW_PROMPT}`); return; }
        if (content === null) { emit(`cat: ${args}: No such file\r\n${PREVIEW_PROMPT}`); return; }
        emit(`${content.replace(/\n/g, '\r\n')}${content.endsWith('\n') ? '' : '\r\n'}${PREVIEW_PROMPT}`); return;
      }
      const redirectionCount = args.match(/>>|>/g)?.length ?? 0;
      if (!redirection || redirectionCount !== 1 || /[<;&|`$()]/.test(args)) {
        emit(`${cmd}: unsupported syntax\r\n${PREVIEW_PROMPT}`); return;
      }
      let value = redirection[1]!.trim();
      let newline = cmd === 'echo';
      if (cmd === 'echo' && value.startsWith('-n') && (value.length === 2 || /\s/.test(value[2]!))) {
        value = value.slice(2).trimStart();
        newline = false;
      }
      value = value.replace(/^(['"])(.*)\1$/, '$2');
      const path = redirection[3]!;
      try { workspace.write(path, `${value}${newline ? '\n' : ''}`, redirection[2] === '>>'); } catch { emit(`${cmd}: invalid path\r\n${PREVIEW_PROMPT}`); return; }
      emit(PREVIEW_PROMPT); return;
    }

    if (cmd === '__cka_switch_lab') {
      const rawArg = trimmed.slice('__cka_switch_lab'.length).trim();
      let candidate: string | null = null;
      if (rawArg.startsWith("'")) {
        if (rawArg.length >= 3 && rawArg.endsWith("'") && !rawArg.slice(1, -1).includes("'")) {
          candidate = rawArg.slice(1, -1);
        }
      } else if (rawArg.length > 0 && !/[\s'"]/.test(rawArg)) {
        candidate = rawArg;
      }
      if (candidate !== null) {
        try {
          const safeSubpath = assertValidWorkspaceSubpath(candidate);
          cwd = `/preview-workspace/${safeSubpath}`;
        } catch {
          // Fail closed: keep current cwd unchanged on invalid subpath.
        }
      }
      emit(PREVIEW_PROMPT);
      return;
    }

    if (cmd === 'cd') {
      const target = trimmed.slice(2).trim().replace(/^['"]|['"]$/g, '');
      if (target) cwd = target;
      emit(PREVIEW_PROMPT);
      return;
    }

    if (cmd === 'kubectl' || cmd === 'k') {
      const res = simulateKubectlArgs(clusterName, context, rest);
      const formatted = res.stdout.replace(/\r?\n/g, '\r\n');
      emit(`${formatted}${PREVIEW_PROMPT}`);
      return;
    }

    emit(`[preview-mock] command not simulated: ${cmd}. Type "help" for available commands.\r\n${PREVIEW_PROMPT}`);
  };

  return {
    onData(handler) {
      dataHandler = handler;
      queueMicrotask(() => {
        emit(
          `[CKA Preview Mock Terminal — cluster: ${clusterName}]\r\nType "help" for available simulated commands.\r\n${PREVIEW_PROMPT}`,
        );
      });
    },
    onExit(handler) {
      exitHandler = handler;
    },
    write(data) {
      if (exited) return;
      for (let i = 0; i < data.length; i += 1) {
        const ch = data[i]!;
        if (ch === '\r' || ch === '\n') {
          // Swallow paired \n after \r
          if (ch === '\r' && data[i + 1] === '\n') i += 1;
          emit('\r\n');
          const line = lineBuffer;
          lineBuffer = '';
          executeLine(line);
          if (exited) return;
        } else if (ch === '\x03') {
          // Ctrl+C
          lineBuffer = '';
          emit(`^C\r\n${PREVIEW_PROMPT}`);
        } else if (ch === '\x15') {
          // Ctrl+U: kill current line buffer before server-injected commands
          if (lineBuffer.length > 0) {
            emit('\b \b'.repeat(lineBuffer.length));
            lineBuffer = '';
          }
        } else if (ch === '\x0c') {
          // Ctrl+L
          emit(`\x1b[2J\x1b[H${PREVIEW_PROMPT}${lineBuffer}`);
        } else if (ch === '\x7f' || ch === '\b') {
          if (lineBuffer.length > 0) {
            lineBuffer = lineBuffer.slice(0, -1);
            emit('\b \b');
          }
        } else if (ch >= ' ' && ch <= '~') {
          lineBuffer += ch;
          emit(ch);
        }
      }
    },
    resize() {
      // Simulated terminal is line-oriented; resize is accepted as a no-op.
    },
    kill() {
      finish(0);
    },
  };
}
