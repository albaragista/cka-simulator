/**
 * kind cluster lifecycle.
 *
 * Every session gets its own disposable cluster on the pinned node image, so a
 * learner's changes never leak between sessions. All shelling out goes through
 * a `CommandRunner`, which is what makes this testable with a recorded runner.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as readYaml, stringify as stringifyYaml } from 'yaml';

import { CommandFailed, type CommandRunner } from '../shell.ts';

/** Pinned so grading behaviour matches the exam's Kubernetes version. */
export const KIND_NODE_IMAGE = 'kindest/node:v1.35.1';
export const DEFAULT_KIND_BINARY = 'kind';
export const DEFAULT_WAIT = '180s';
export const PREREQUISITE_CHECK_TIMEOUT_MS = 4000;

/** Minimal kubeconfig shape, enough to splice one context in or out. */
interface KubeconfigFile {
  apiVersion?: string;
  kind?: string;
  preferences?: Record<string, unknown>;
  clusters?: { name: string; cluster?: unknown }[];
  contexts?: { name: string; context?: unknown }[];
  users?: { name: string; user?: unknown }[];
}

export interface ClusterHandle {
  name: string;
  /** kubectl context for the cluster (`kind-<name>`). */
  context: string;
  /** Path to a session-scoped kubeconfig. */
  kubeconfig: string;
}

export interface ClusterManagerLike {
  contextFor(name: string): string;
  kubeconfigFor(name: string): string;
  list(): Promise<string[]>;
  exists(name: string): Promise<boolean>;
  create(name: string): Promise<ClusterHandle>;
  delete(name: string): Promise<void>;
  checkPrerequisites?(): Promise<{ id: string; label: string; ok: boolean; detail: string }[]>;
  containerState?(name: string): Promise<'running' | 'stopped' | 'missing'>;
  stop?(name: string): Promise<void>;
  start?(name: string, kubeconfig?: string): Promise<void>;
}

export interface ClusterManagerOptions {
  runner: CommandRunner;
  /** Directory holding per-session kubeconfigs. */
  workDir: string;
  kindBinary?: string;
  kubectlBinary?: string;
  nodeImage?: string;
  wait?: string;
}

export class ClusterManager {
  private readonly runner: CommandRunner;
  private readonly workDir: string;
  private readonly kindBinary: string;
  private readonly kubectlBinary: string;
  private readonly nodeImage: string;
  private readonly wait: string;
  private inFlightPrerequisites:
    | Promise<{ id: string; label: string; ok: boolean; detail: string }[]>
    | null = null;

  constructor(options: ClusterManagerOptions) {
    this.runner = options.runner;
    this.workDir = options.workDir;
    this.kindBinary = options.kindBinary ?? DEFAULT_KIND_BINARY;
    this.kubectlBinary = options.kubectlBinary ?? 'kubectl';
    this.nodeImage = options.nodeImage ?? KIND_NODE_IMAGE;
    this.wait = options.wait ?? DEFAULT_WAIT;
  }

  contextFor(name: string): string {
    return `kind-${name}`;
  }

  kubeconfigFor(name: string): string {
    return join(this.workDir, `${name}.kubeconfig`);
  }

  /** Cluster names currently known to kind. */
  async list(): Promise<string[]> {
    const result = await this.runner.run(this.kindBinary, ['get', 'clusters']);
    if (result.code !== 0) {
      throw new CommandFailed(`kind get clusters failed: ${result.stderr.trim()}`, result);
    }
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('No kind clusters'));
  }

  async exists(name: string): Promise<boolean> {
    return (await this.list()).includes(name);
  }

  /** Create a fresh cluster and write its kubeconfig under `workDir`. */
  async create(name: string): Promise<ClusterHandle> {
    mkdirSync(this.workDir, { recursive: true });
    // `kind` writes the kubeconfig then atomically locks/replaces it by
    // touching `<file>.lock`. Leftover lock files from a prior attempt that died
    // mid-write make every later create fail with EACCES on the lock path, even
    // though the directory is writable. Clear them before creating.
    const kubeconfig = this.kubeconfigFor(name);
    for (const suffix of ['.lock', '.tmp']) {
      rmSync(`${kubeconfig}${suffix}`, { force: true });
    }
    const createArgs = [
      'create',
      'cluster',
      '--name',
      name,
      '--image',
      this.nodeImage,
    ];
    let result = await this.runner.run(this.kindBinary, [
      ...createArgs,
      '--kubeconfig',
      kubeconfig,
      '--wait',
      this.wait,
    ]);
    // Some kind builds (e.g. 0.20) fail to lock a kubeconfig inside a custom
    // directory with `EACCES … .kubeconfig.lock`, yet succeed with kind's own
    // default export. Retry without `--kubeconfig` and adopt the default one.
    if (result.code !== 0 && /\.kubeconfig\.lock/.test(result.stderr)) {
      // The cluster still exists from the failed attempt; reach it via kind's
      // own export instead of rebuilding. Merge contexts into a scratch file so
      // the user's ~/.kube/config is never touched.
      const exported = join(process.env.HOME ?? '', '.kube', 'config');
      const data = existsSync(exported) ? readFileSync(exported, 'utf8') : '';
      const context = this.contextFor(name);
      if (data.includes(context)) {
        const parsed = readYaml(data) as KubeconfigFile;
        const minified: KubeconfigFile = {
          apiVersion: parsed.apiVersion,
          kind: parsed.kind,
          preferences: parsed.preferences ?? {},
          clusters: (parsed.clusters ?? []).filter((c) => c.name === context),
          contexts: (parsed.contexts ?? []).filter((c) => c.name === context),
          users: (parsed.users ?? []).filter((u) => u.name === context),
        };
        writeFileSync(kubeconfig, stringifyYaml(minified));
        result = { code: 0, stdout: '', stderr: '' };
      } else {
        result = await this.runner.run(this.kindBinary, createArgs);
      }
    }
    if (result.code !== 0) {
      throw new CommandFailed(`kind create cluster "${name}" failed: ${result.stderr.trim()}`, result);
    }
    return { name, context: this.contextFor(name), kubeconfig };
  }

  /** Delete a cluster. Idempotent: a missing cluster is not an error. */
  async delete(name: string): Promise<void> {
    const result = await this.runner.run(this.kindBinary, ['delete', 'cluster', '--name', name]);
    if (result.code !== 0 && !/not found/i.test(result.stderr)) {
      throw new CommandFailed(`kind delete cluster "${name}" failed: ${result.stderr.trim()}`, result);
    }
  }

  /** Find Docker container IDs belonging to a kind cluster. */
  private async containerIds(name: string): Promise<string[]> {
    const res = await this.runner.run('docker', [
      'ps',
      '-a',
      '-q',
      '--filter',
      `label=io.x-k8s.kind.cluster=${name}`,
    ]);
    if (res.code !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /** Check Docker daemon, kind CLI, and kubectl CLI availability (bounded timeout + coalesced in-flight). */
  async checkPrerequisites(): Promise<{ id: string; label: string; ok: boolean; detail: string }[]> {
    if (this.inFlightPrerequisites) {
      return this.inFlightPrerequisites;
    }
    const safeRun = async (cmd: string, args: string[]) => {
      try {
        return await this.runner.run(cmd, args, { timeoutMs: PREREQUISITE_CHECK_TIMEOUT_MS });
      } catch (err) {
        return { code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
      }
    };
    const probe = (async () => {
      const [dockerRes, kindRes, kubectlRes] = await Promise.all([
        safeRun('docker', ['info', '--format', '{{.ServerVersion}}']),
        safeRun(this.kindBinary, ['version']),
        safeRun(this.kubectlBinary, ['version', '--client']),
      ]);
      return [
        {
          id: 'docker',
          label: 'Docker',
          ok: dockerRes.code === 0,
          detail: dockerRes.code === 0 ? `v${dockerRes.stdout.trim() || 'running'}` : 'not running',
        },
        {
          id: 'kind',
          label: 'kind',
          ok: kindRes.code === 0,
          detail: kindRes.code === 0 ? (kindRes.stdout.trim().split(/\s+/).slice(0, 2).join(' ') || 'ready') : 'missing',
        },
        {
          id: 'kubectl',
          label: 'kubectl',
          ok: kubectlRes.code === 0,
          detail: kubectlRes.code === 0 ? 'ready' : 'missing',
        },
      ];
    })();
    this.inFlightPrerequisites = probe;
    try {
      return await probe;
    } finally {
      if (this.inFlightPrerequisites === probe) {
        this.inFlightPrerequisites = null;
      }
    }
  }

  /** Inspect Docker container state for a kind cluster (`running` | `stopped` | `missing`). */
  async containerState(name: string): Promise<'running' | 'stopped' | 'missing'> {
    const res = await this.runner.run('docker', [
      'ps',
      '-a',
      '--filter',
      `label=io.x-k8s.kind.cluster=${name}`,
      '--format',
      '{{.State}}',
    ]);
    if (res.code !== 0) return 'missing';
    const states = res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (states.length === 0) return 'missing';
    return states.some((s) => s === 'running') ? 'running' : 'stopped';
  }

  /** Stop all Docker containers for a cluster (frees CPU & RAM without deleting state). */
  async stop(name: string): Promise<void> {
    const ids = await this.containerIds(name);
    if (ids.length === 0) return;
    await this.runner.run('docker', ['stop', ...ids]);
  }

  /** Start stopped Docker containers for a cluster and wait briefly for API readiness. */
  async start(name: string, kubeconfig?: string): Promise<void> {
    const ids = await this.containerIds(name);
    if (ids.length === 0) return;
    const res = await this.runner.run('docker', ['start', ...ids]);
    if (res.code !== 0) {
      throw new CommandFailed(`docker start for "${name}" failed: ${res.stderr.trim()}`, res);
    }
    const kc = kubeconfig ?? join(this.workDir, `${name}.kubeconfig`);
    if (existsSync(kc)) {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        try {
          const probe = await this.runner.run(this.kubectlBinary, ['--kubeconfig', kc, 'get', 'nodes']);
          if (probe.code === 0) break;
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
}

/** Cluster name for a session id, kept DNS-safe and short. */
export function sessionClusterName(sessionId: string): string {
  const safe = sessionId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24);
  return `cka-${safe || 'session'}`;
}
