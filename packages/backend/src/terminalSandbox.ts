/**
 * Layer 1: Strict PTY env scrubbing, Ephemeral Per-Session Docker Container
 * Sandbox (SRE EC2 `t3.small` hardened), `--internal` per-session network pool
 * reuse & ordered teardown, startup/shutdown orphan sweep, `0555` deny-shims,
 * and Zero-Docker-Socket Host-Mediated `ssh <node>` + Out-of-Band Policy Broker.
 *
 * Security & SRE invariants (`TSB-EDGE-01..04` + EC2 `t3.small` `888 MiB` RAM):
 * - Zero `{ ...process.env }` inheritance in any learner terminal / broker spawn.
 * - Separate `0600` container-scoped `kubeconfig` mounted `:ro` targeting
 *   `https://${clusterName}-control-plane:6443` — host grader `kubeconfig` is
 *   NEVER modified (`TSB-EDGE-01`).
 * - All Docker CLI invocations use strict argv arrays (`shell: false`), never
 *   shell-string interpolation (`TSB-EDGE-02`).
 * - Out-of-band `0600` Unix domain socket broker authenticated with a random
 *   256-bit per-session token handles `DEBUG` trap / `0555` deny-shim policy
 *   notifications and `ssh <node>` — NEVER parsing stdout magic strings
 *   (`TSB-EDGE-03` / `TSB-EDGE-04`).
 * - At most 1 active sandbox container per `sessionId` (replaces prior container
 *   on WS reconnect), bounded globally by `CKA_TERMINAL_MAX_SANDBOXES` (default
 *   `3` in public/prod, `8` locally), force-reaped on WS close, `1008` lockout,
 *   pause, delete, idle TTL (`.unref()`'d), and startup/shutdown orphan sweep.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  chownSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import {
  NODE_POLICY_BASHRC,
  NODE_POLICY_BIN_DIR,
  NODE_POLICY_DIR,
  SANDBOX_LEARNER_HOSTNAME,
  buildNodeDenyShimScript,
  buildNodePolicyBashrc,
  examShellBootstrap,
  shellQuote,
} from './examEnv.ts';
import { createProcessRunner, type CommandRunner } from './shell.ts';
import {
  TERMINAL_POLICY_DENY_BINARIES,
  classifyTerminalCommand,
  type TerminalPolicyContext,
  type TerminalPolicyDecision,
} from './terminalPolicy.ts';
import { assertValidWorkspaceSubpath, resolveWorkspaceRoot } from './workspace.ts';
import {
  captureWorkspaceDirectory,
  restoreWorkspaceDirectory,
  type WorkspaceFileRecord,
  type WorkspaceSnapshot,
  validateWorkspaceFileRecord,
  normalizeWorkspacePath,
  workspaceRevision,
} from './sync/workspace.ts';
import type { PreviewWorkspaceAdapter } from './previewMockRunner.ts';

export const SANDBOX_LABEL_KEY = 'cka.sandbox';
export const SANDBOX_LABEL_VALUE = 'terminal';
export const SANDBOX_SESSION_LABEL_KEY = 'cka.session';

export const DEFAULT_PUBLIC_MAX_SANDBOXES = 3;
export const DEFAULT_LOCAL_MAX_SANDBOXES = 8;
export const MIN_MAX_SANDBOXES = 1;
export const MAX_MAX_SANDBOXES = 32;
export const DEFAULT_SANDBOX_IDLE_TTL_MS = 15 * 60 * 1000; // 15 minutes
/** Docker create may briefly contend with kind/containerd on a loaded host. */
export const SANDBOX_CREATE_TIMEOUT_MS = 60_000;

export const SANDBOX_STD_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const SANDBOX_CONTAINER_HOSTNAME = SANDBOX_LEARNER_HOSTNAME;
export const SANDBOX_CONTAINER_BIN_DIR = '/etc/cka-sandbox/bin';
export const SANDBOX_CONTAINER_KUBECONFIG = '/etc/cka-sandbox/kubeconfig';
export const SANDBOX_CONTAINER_BASHRC = '/etc/cka-sandbox/bashrc';
export const SANDBOX_CONTAINER_BROKER_DIR = '/run/cka-ssh';
export const SANDBOX_CONTAINER_BROKER_SOCKET = `${SANDBOX_CONTAINER_BROKER_DIR}/broker.sock`;

export const DEFAULT_SANDBOX_RUNTIME_DIR = '/run/cka-sandbox';
export const FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR = '/run/cka-simulator';
export const MACOS_SANDBOX_RUNTIME_SUBDIR = '.cka-simulator/sandbox';
/** Strict XNU `sun_path` safety cap for default macOS `~/.cka-simulator/sandbox` broker socket paths (well below 104-byte limit). */
export const MACOS_SANDBOX_BROKER_SOCKET_MAX_BYTES = 80;
export const UNIX_SOCKET_PATH_HARD_LIMIT_BYTES = 103;
export const SANDBOX_MOUNT_INTEGRITY_EXIT_CODE = 78;
export const SANDBOX_MOUNT_GUARD_SCRIPT =
  `[ -f ${SANDBOX_CONTAINER_BASHRC} ] && [ -f ${SANDBOX_CONTAINER_KUBECONFIG} ] && ` +
  `[ -d ${SANDBOX_CONTAINER_BIN_DIR} ] && [ -S ${SANDBOX_CONTAINER_BROKER_SOCKET} ] || ` +
  `{ printf 'cka-sandbox: mount integrity check failed\\n' >&2; exit ${SANDBOX_MOUNT_INTEGRITY_EXIT_CODE}; }; ` +
  `exec /bin/bash --rcfile ${SANDBOX_CONTAINER_BASHRC} -i`;

export const VALID_CLUSTER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const VALID_NODE_SUFFIX_RE = /^(control-plane|worker[0-9]*)$/;
export const VALID_IMAGE_REF_RE = /^[a-z0-9][a-z0-9._\/:-]{0,200}$/i;
/**
 * Strict safe-token allowlist for Docker container/network IDs and session
 * filter tokens (defense-in-depth against leading-`-` CLI flag injection,
 * whitespace, label filter separators, and shell metacharacters).
 */
export const VALID_DOCKER_SAFE_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export function isSafeDockerToken(value: unknown): value is string {
  return typeof value === 'string' && VALID_DOCKER_SAFE_TOKEN_RE.test(value);
}

export class SandboxCapacityError extends Error {
  readonly code = 'SANDBOX_CAPACITY_EXCEEDED';
  constructor(maxSandboxes: number) {
    super(`Terminal sandbox capacity exceeded (max ${maxSandboxes} active sandboxes)`);
    this.name = 'SandboxCapacityError';
  }
}

export class SandboxUnavailableError extends Error {
  readonly code = 'SANDBOX_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

// ---------------------------------------------------------------------------
// Strict Env Allowlist & Dynamic Non-Root UID/GID
// ---------------------------------------------------------------------------

export function assertValidClusterName(clusterName: string): string {
  if (typeof clusterName !== 'string' || !VALID_CLUSTER_NAME_RE.test(clusterName)) {
    throw new Error(`Invalid CKA cluster name: ${String(clusterName)}`);
  }
  return clusterName;
}

export function sanitizeSessionIdForDocker(sessionId: string): string {
  const cleaned = sessionId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
  return cleaned || 'session';
}

export function sandboxContainerNameFor(sessionId: string): string {
  return `cka-sbx-${sanitizeSessionIdForDocker(sessionId)}`;
}

export function sandboxNetworkNameFor(sessionId: string): string {
  return `cka-sbx-net-${sanitizeSessionIdForDocker(sessionId)}`;
}

/**
 * Dynamic non-root UID/GID matching the host Node process (SRE EC2 `t3.small`
 * runs backend as `uid=1001(cka)`). Falls back to `1000:1000` only when running
 * as `uid === 0` or on platforms without `process.getuid`.
 */
export function computeSandboxUidGid(
  getuid: (() => number) | undefined = typeof process.getuid === 'function' ? () => process.getuid!() : undefined,
  getgid: (() => number) | undefined = typeof process.getgid === 'function' ? () => process.getgid!() : undefined,
): { uid: number; gid: number } {
  const rawUid = typeof getuid === 'function' ? getuid() : 1000;
  const rawGid = typeof getgid === 'function' ? getgid() : 1000;
  const uid = rawUid > 0 ? rawUid : 1000;
  const gid = rawUid > 0 && rawGid > 0 ? rawGid : 1000;
  return { uid, gid };
}

export interface SanitizedTerminalEnvOptions {
  clusterName: string;
  kubeconfig: string;
  home: string;
  denyShimDir?: string;
  extraBinDirs?: readonly string[];
}

/**
 * Build a strictly minimal PTY / sandbox environment containing ONLY the 7
 * allowlisted variables. Never spreads `process.env`!
 */
export function buildSanitizedTerminalEnv(
  options: SanitizedTerminalEnvOptions,
): Record<string, string> {
  const clusterName = assertValidClusterName(options.clusterName);
  const pathParts: string[] = [];
  const pushUnique = (dir: string | undefined) => {
    if (!dir) return;
    if (!pathParts.includes(dir)) pathParts.push(dir);
  };

  // Deny-shim dir MUST come first on PATH so restricted binaries resolve to
  // `0555` policy shims ahead of any system binary.
  pushUnique(options.denyShimDir);
  for (const dir of options.extraBinDirs ?? []) {
    pushUnique(dir);
  }
  for (const dir of SANDBOX_STD_PATH.split(':')) {
    pushUnique(dir);
  }

  return {
    PATH: pathParts.join(':'),
    HOME: options.home,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    KUBECONFIG: options.kubeconfig,
    CKA_CLUSTER: clusterName,
    ETCDCTL_API: '3',
  };
}

/**
 * Strictly minimal environment for `docker exec` into a kind node container.
 */
export function buildSanitizedNodeExecEnv(): Record<string, string> {
  return {
    PATH: SANDBOX_STD_PATH,
    HOME: '/root',
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    KUBECONFIG: '/etc/kubernetes/admin.conf',
    ETCDCTL_API: '3',
  };
}

/**
 * Confine a host workspace directory under `resolveWorkspaceRoot()` via
 * `realpathSync`, rejecting traversal or symlinks escaping the workspace root.
 */
export function confineHostWorkspacePath(
  candidate: string | undefined,
  workspaceRoot = resolveWorkspaceRoot(),
): string | undefined {
  if (!candidate) return undefined;
  try {
    const realRoot = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot);
    if (!existsSync(candidate)) return undefined;
    const realTarget = realpathSync(candidate);
    if (realTarget === realRoot || realTarget.startsWith(`${realRoot}${sep}`)) {
      return realTarget;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// TSB-EDGE-01: Separate `:ro` Container-Scoped Kubeconfig
// ---------------------------------------------------------------------------

interface KubeconfigDoc {
  clusters?: Array<{
    name?: string;
    cluster?: {
      server?: string;
      [key: string]: unknown;
    };
  }>;
  [key: string]: unknown;
}

/**
 * Create a separate `0600` container-scoped kubeconfig targeting
 * `https://${clusterName}-control-plane:6443` while preserving TLS CA data.
 * NEVER mutates `hostKubeconfigPath` (`TSB-EDGE-01`).
 */
export function createSandboxKubeconfig(
  hostKubeconfigPath: string,
  clusterName: string,
  destPath: string,
): string {
  const safeCluster = assertValidClusterName(clusterName);
  const raw = readFileSync(hostKubeconfigPath, 'utf8');
  const parsed = parseYaml(raw) as KubeconfigDoc;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.clusters)) {
    throw new SandboxUnavailableError('Invalid kubeconfig structure for sandbox container');
  }
  const targetServer = `https://${safeCluster}-control-plane:6443`;
  const cloned: KubeconfigDoc = {
    ...parsed,
    clusters: parsed.clusters.map((entry) => ({
      ...entry,
      cluster: {
        ...(entry.cluster ?? {}),
        server: targetServer,
      },
    })),
  };
  writeFileSync(destPath, stringifyYaml(cloned), { encoding: 'utf8', mode: 0o600 });
  chmodSync(destPath, 0o600);
  return destPath;
}

// ---------------------------------------------------------------------------
// TSB-EDGE-02: Strict Server-Side `ssh <node>` Target Pinning
// ---------------------------------------------------------------------------

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type SshTargetPinResult =
  | {
      ok: true;
      containerName: string;
      nodeSuffix: string;
      remoteCommand: string | null;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Strictly validate and pin `ssh <node> [cmd...]` arguments against the
 * server-side `pinnedClusterName`.
 *
 * Security invariants (`TSB-EDGE-02`):
 * - Rejects ANY leading `-` argument (`-oProxyCommand=...`, `-J`, `-L`, `-R`,
 *   `-D`, `-i`, `--...`) before target resolution.
 * - Ignores client-supplied `$CKA_CLUSTER`; pins strictly to `pinnedClusterName`.
 * - Accepts optional `root@` prefix and optional `${pinnedClusterName}-` prefix
 *   plus `node01` -> `worker` alias; validates node suffix against
 *   `/^(control-plane|worker[0-9]*)$/`.
 * - Final resolved container name MUST match
 *   `^${escapeRegExp(pinnedClusterName)}-(control-plane|worker[0-9]*)$`.
 */
export function parseAndPinSshArgs(
  args: readonly string[],
  pinnedClusterName: string,
): SshTargetPinResult {
  if (!VALID_CLUSTER_NAME_RE.test(pinnedClusterName)) {
    return { ok: false, error: 'ssh: invalid session cluster state' };
  }
  if (!Array.isArray(args) || args.length === 0) {
    return { ok: false, error: 'usage: ssh <control-plane|worker> [command...]' };
  }

  const rawTarget = args[0] ?? '';
  // Reject ANY leading flag/option argument (e.g. -oProxyCommand=..., -J, -L, --)
  if (rawTarget.length === 0 || rawTarget.startsWith('-')) {
    return {
      ok: false,
      error: 'ssh: option flags are disabled in the CKA lab broker; use `ssh control-plane` or `ssh worker`',
    };
  }
  // Reject whitespace, control chars, or shell metacharacters in target
  if (/[\s\x00-\x1f\x7f;|&$`\\'"<>(){}[\]*?!#]/.test(rawTarget)) {
    return { ok: false, error: `ssh: invalid target host "${rawTarget.slice(0, 32)}"` };
  }

  let hostPart = rawTarget;
  if (hostPart.includes('@')) {
    const atParts = hostPart.split('@');
    if (atParts.length !== 2 || atParts[0] !== 'root' || !atParts[1]) {
      return { ok: false, error: `ssh: unsupported user/host target "${rawTarget.slice(0, 32)}"` };
    }
    hostPart = atParts[1];
  }

  const clusterPrefix = `${pinnedClusterName}-`;
  let nodeSuffix = hostPart.startsWith(clusterPrefix)
    ? hostPart.slice(clusterPrefix.length)
    : hostPart;

  if (nodeSuffix === 'node01') {
    nodeSuffix = 'worker';
  }

  if (!VALID_NODE_SUFFIX_RE.test(nodeSuffix)) {
    return {
      ok: false,
      error: `ssh: host "${hostPart.slice(0, 48)}" is not an allowed node in cluster ${pinnedClusterName}`,
    };
  }

  const containerName = `${pinnedClusterName}-${nodeSuffix}`;
  const strictRe = new RegExp(`^${escapeRegExp(pinnedClusterName)}-(control-plane|worker[0-9]*)$`);
  if (!strictRe.test(containerName)) {
    return { ok: false, error: 'ssh: target container failed cluster pinning check' };
  }

  const rest = args.slice(1);
  const remoteCommand = rest.length > 0 ? rest.join(' ') : null;
  return { ok: true, containerName, nodeSuffix, remoteCommand };
}

// ---------------------------------------------------------------------------
// SBXSTAGE-01..04: Fail-Closed Runtime Directory, --mount Formatter & lstat Verification
// ---------------------------------------------------------------------------

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function stripTrailingSlashes(p: string): string {
  const cleaned = p.replace(/\/+$/, '');
  return cleaned.length > 0 ? cleaned : '/';
}

function isPathEqualOrUnder(candidate: string, prefix: string): boolean {
  const cleanCandidate = stripTrailingSlashes(candidate);
  const cleanPrefix = stripTrailingSlashes(prefix);
  if (cleanPrefix === '/') return true;
  return cleanCandidate === cleanPrefix || cleanCandidate.startsWith(`${cleanPrefix}/`);
}

function collectForbiddenRuntimePrefixes(
  mandatoryContainer: boolean,
  osTmpdirFn: () => string,
  realpathSyncFn: typeof realpathSync,
): string[] {
  const forbidden = new Set<string>([
    FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR,
    `/private${FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR}`,
  ]);
  if (mandatoryContainer) {
    forbidden.add('/tmp');
    forbidden.add('/private/tmp');
    forbidden.add('/var/tmp');
    forbidden.add('/private/var/tmp');
    const osTmp = stripTrailingSlashes(normalize(osTmpdirFn()));
    forbidden.add(osTmp);
    try {
      forbidden.add(stripTrailingSlashes(realpathSyncFn(osTmp)));
    } catch {
      // Ignore if os.tmpdir() cannot be resolved
    }
  }
  return [...forbidden];
}

export interface ResolveSandboxRuntimeDirOptions {
  mandatoryContainer: boolean;
  /** Optional programmatic base directory (validated identically under mandatoryContainer). */
  tempBaseDir?: string;
  /** Target OS platform (`SBXSTAGE-MAC-01..03`, defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Injectable filesystem/process hooks for deterministic unit tests. */
  lstatSyncFn?: typeof lstatSync;
  realpathSyncFn?: typeof realpathSync;
  accessSyncFn?: typeof accessSync;
  getuidFn?: () => number;
  osTmpdirFn?: () => string;
  homedirFn?: () => string;
}

function ensureDefaultDarwinSandboxRuntimeDir(params: {
  homedirFn: () => string;
  lstatFn: typeof lstatSync;
  realpathFn: typeof realpathSync;
  accessFn: typeof accessSync;
  getuidFn?: () => number;
}): string {
  const home = params.homedirFn();
  if (!home || !isAbsolute(home)) {
    throw new SandboxUnavailableError(
      'Unable to resolve absolute home directory for macOS sandbox runtime staging',
    );
  }
  const parentDir = join(home, '.cka-simulator');
  const sandboxDir = join(parentDir, 'sandbox');

  // Verify neither `.cka-simulator` nor `.cka-simulator/sandbox` is a symlink; create with 0700 if absent.
  for (const [label, dirPath, enforceStrictMode] of [
    ['.cka-simulator parent', parentDir, false],
    ['macOS sandbox runtime directory', sandboxDir, true],
  ] as const) {
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = params.lstatFn(dirPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw new SandboxUnavailableError(
          `${label} (${dirPath}) is inaccessible: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (st === null) {
      try {
        mkdirSync(dirPath, { mode: 0o700 });
        chmodSync(dirPath, 0o700);
        st = params.lstatFn(dirPath);
      } catch (err) {
        throw new SandboxUnavailableError(
          `Failed to create ${label} (${dirPath}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (st.isSymbolicLink()) {
      throw new SandboxUnavailableError(`${label} (${dirPath}) must not be a symbolic link`);
    }
    if (!st.isDirectory()) {
      throw new SandboxUnavailableError(`${label} (${dirPath}) must be a directory`);
    }
    if (enforceStrictMode) {
      if (typeof params.getuidFn === 'function' && st.uid !== params.getuidFn()) {
        throw new SandboxUnavailableError(
          `macOS sandbox runtime directory (${dirPath}) must be owned by uid ${params.getuidFn()} (got uid ${st.uid})`,
        );
      }
      if ((st.mode & 0o077) !== 0) {
        throw new SandboxUnavailableError(
          `macOS sandbox runtime directory (${dirPath}) must have mode 0700 (got 0${(st.mode & 0o777).toString(8)})`,
        );
      }
    }
  }

  try {
    params.accessFn(sandboxDir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
  } catch (err) {
    throw new SandboxUnavailableError(
      `macOS sandbox runtime directory (${sandboxDir}) is not readable/writable/traversable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let real: string;
  try {
    real = stripTrailingSlashes(params.realpathFn(sandboxDir));
  } catch (err) {
    throw new SandboxUnavailableError(
      `macOS sandbox runtime directory (${sandboxDir}) could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (real.includes(',') || real.includes(':') || CONTROL_CHAR_RE.test(real)) {
    throw new SandboxUnavailableError(
      'Resolved macOS sandbox runtime directory contains forbidden characters',
    );
  }
  return real;
}

/**
 * Resolve and fail-closed validate the host directory used to stage ephemeral
 * per-session Docker bind-mount artifacts (`SBXSTAGE-01`, `SBXSTAGE-MAC-01..03`).
 *
 * - Under `mandatoryContainer` (`CKA_PUBLIC_MODE=true` or `CKA_PRODUCTION_BOUNDARY=true`),
 *   regardless of `platform`:
 *   defaults to `/run/cka-sandbox`, rejects `/run/cka-simulator` (+ subpaths),
 *   rejects `/tmp`, `/var/tmp`, and `os.tmpdir()` (+ subpaths, preventing
 *   systemd `PrivateTmp=yes` mount-namespace divergence from host `dockerd`),
 *   and `lstatSync`-verifies non-symlink directory, matching process UID,
 *   strict `0700` permissions (`(mode & 0o077) === 0`), and `R_OK|W_OK|X_OK`.
 * - Under local non-mandatory dev mode (`./run.sh`):
 *   - Validates explicitly set `CKA_SANDBOX_RUNTIME_DIR` (rejecting symlinks and `/run/cka-simulator`).
 *   - When unset on macOS (`platform === 'darwin'`): defaults to short `0700`
 *     user-owned `~/.cka-simulator/sandbox` canonicalized with `realpathSync`
 *     (staying well below XNU's 104-byte `sun_path` limit and avoiding `/var` -> `/private/var` symlink drift).
 *   - When unset on Linux/other: falls back cleanly to `options.tempBaseDir ?? os.tmpdir()`.
 */
export function resolveSandboxRuntimeDir(
  env: NodeJS.ProcessEnv,
  options: ResolveSandboxRuntimeDirOptions,
): string {
  const platform = options.platform ?? process.platform;
  const lstatFn = options.lstatSyncFn ?? lstatSync;
  const realpathFn = options.realpathSyncFn ?? realpathSync;
  const accessFn = options.accessSyncFn ?? accessSync;
  const getuidFn =
    options.getuidFn ??
    (typeof process.getuid === 'function' ? () => process.getuid!() : undefined);
  const osTmpdirFn = options.osTmpdirFn ?? tmpdir;
  const homedirFn = options.homedirFn ?? homedir;

  const envRaw = env.CKA_SANDBOX_RUNTIME_DIR;

  if (!options.mandatoryContainer) {
    if (envRaw === undefined || envRaw.trim() === '') {
      if (options.tempBaseDir !== undefined) {
        if (platform === 'darwin') {
          try {
            return stripTrailingSlashes(realpathFn(options.tempBaseDir));
          } catch {
            return options.tempBaseDir;
          }
        }
        return options.tempBaseDir;
      }
      if (platform === 'darwin') {
        return ensureDefaultDarwinSandboxRuntimeDir({
          homedirFn,
          lstatFn,
          realpathFn,
          accessFn,
          getuidFn,
        });
      }
      return osTmpdirFn();
    }
  }

  let rawCandidate: string;
  if (envRaw !== undefined) {
    rawCandidate = envRaw.trim();
    if (!rawCandidate) {
      throw new SandboxUnavailableError(
        'CKA_SANDBOX_RUNTIME_DIR must not be empty when configured',
      );
    }
  } else if (options.tempBaseDir !== undefined) {
    rawCandidate = options.tempBaseDir.trim();
    if (!rawCandidate) {
      throw new SandboxUnavailableError('Sandbox runtime directory must not be empty');
    }
  } else {
    rawCandidate = DEFAULT_SANDBOX_RUNTIME_DIR;
  }

  if (rawCandidate.includes(',') || CONTROL_CHAR_RE.test(rawCandidate)) {
    throw new SandboxUnavailableError(
      'CKA_SANDBOX_RUNTIME_DIR contains forbidden characters (comma or control characters)',
    );
  }
  if (!isAbsolute(rawCandidate)) {
    throw new SandboxUnavailableError(
      `CKA_SANDBOX_RUNTIME_DIR must be an absolute path: ${rawCandidate}`,
    );
  }
  if (rawCandidate.split('/').includes('..')) {
    throw new SandboxUnavailableError(
      `CKA_SANDBOX_RUNTIME_DIR must not contain path traversal segments: ${rawCandidate}`,
    );
  }

  const normalized = stripTrailingSlashes(normalize(rawCandidate));
  const forbiddenPrefixes = collectForbiddenRuntimePrefixes(
    options.mandatoryContainer,
    osTmpdirFn,
    realpathFn,
  );
  for (const prefix of forbiddenPrefixes) {
    if (isPathEqualOrUnder(normalized, prefix)) {
      throw new SandboxUnavailableError(
        `CKA_SANDBOX_RUNTIME_DIR (${normalized}) is forbidden under ${prefix}; use a dedicated host-visible tmpfs directory such as ${DEFAULT_SANDBOX_RUNTIME_DIR}`,
      );
    }
  }

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatFn(normalized);
  } catch (err) {
    throw new SandboxUnavailableError(
      `CKA_SANDBOX_RUNTIME_DIR (${normalized}) is inaccessible: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new SandboxUnavailableError(
      `CKA_SANDBOX_RUNTIME_DIR (${normalized}) must not be a symbolic link`,
    );
  }
  if (!st.isDirectory()) {
    throw new SandboxUnavailableError(
      `CKA_SANDBOX_RUNTIME_DIR (${normalized}) must be a directory`,
    );
  }

  if (options.mandatoryContainer) {
    if (typeof getuidFn === 'function' && st.uid !== getuidFn()) {
      throw new SandboxUnavailableError(
        `CKA_SANDBOX_RUNTIME_DIR (${normalized}) must be owned by uid ${getuidFn()} (got uid ${st.uid})`,
      );
    }
    if ((st.mode & 0o077) !== 0) {
      throw new SandboxUnavailableError(
        `CKA_SANDBOX_RUNTIME_DIR (${normalized}) must have mode 0700 (no group/other permissions; got 0${(st.mode & 0o777).toString(8)})`,
      );
    }
  }

  try {
    accessFn(normalized, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
  } catch (err) {
    throw new SandboxUnavailableError(
      `CKA_SANDBOX_RUNTIME_DIR (${normalized}) is not readable/writable/traversable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let real: string;
  try {
    real = stripTrailingSlashes(realpathFn(normalized));
  } catch (err) {
    throw new SandboxUnavailableError(
      `CKA_SANDBOX_RUNTIME_DIR (${normalized}) could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (real.includes(',') || CONTROL_CHAR_RE.test(real)) {
    throw new SandboxUnavailableError(
      'Resolved CKA_SANDBOX_RUNTIME_DIR contains forbidden characters',
    );
  }
  for (const prefix of forbiddenPrefixes) {
    if (isPathEqualOrUnder(real, prefix)) {
      throw new SandboxUnavailableError(
        `CKA_SANDBOX_RUNTIME_DIR resolves into forbidden path ${prefix}`,
      );
    }
  }

  return real;
}

/**
 * Return `true` only when `runtimeDir` is a dedicated configured sandbox
 * runtime directory (never shared `/tmp`, `/var/tmp`, `os.tmpdir()`, or
 * `/run/cka-simulator`) and therefore safe for startup/shutdown stale
 * `cka-sbx-*` artifact sweeps (`SBXSTAGE-04`).
 */
export function isDedicatedSandboxRuntimeDir(
  runtimeDir: string,
  env: NodeJS.ProcessEnv,
  mandatoryContainer: boolean,
  osTmpdirFn: () => string = tmpdir,
  realpathSyncFn: typeof realpathSync = realpathSync,
  platform: NodeJS.Platform = process.platform,
  homedirFn: () => string = homedir,
): boolean {
  if (!runtimeDir || !isAbsolute(runtimeDir)) return false;
  const clean = stripTrailingSlashes(normalize(runtimeDir));
  const isDefaultDarwinDir = (() => {
    if (platform !== 'darwin') return false;
    const rawDefault = stripTrailingSlashes(normalize(join(homedirFn(), '.cka-simulator', 'sandbox')));
    if (clean === rawDefault) return true;
    try {
      return clean === stripTrailingSlashes(realpathSyncFn(rawDefault));
    } catch {
      return false;
    }
  })();

  if (!mandatoryContainer && !(env.CKA_SANDBOX_RUNTIME_DIR?.trim()) && !isDefaultDarwinDir) {
    return false;
  }
  const forbiddenShared = new Set<string>([
    '/',
    '/tmp',
    '/private/tmp',
    '/var/tmp',
    '/private/var/tmp',
    FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR,
    `/private${FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR}`,
    stripTrailingSlashes(normalize(osTmpdirFn())),
  ]);
  try {
    forbiddenShared.add(stripTrailingSlashes(realpathSyncFn(osTmpdirFn())));
  } catch {
    // Ignore
  }
  if (forbiddenShared.has(clean)) return false;
  if (
    isPathEqualOrUnder(clean, FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR) ||
    isPathEqualOrUnder(clean, `/private${FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR}`)
  ) {
    return false;
  }
  return true;
}

/**
 * Format a macOS Docker Desktop `-v <source>:<target>` bind specification
 * strictly for the single `broker.sock` file (`SBXSTAGE-MAC-02` / `SBXSTAGE-MAC-03`).
 * Rejects colons, commas, control characters, and relative paths.
 */
export function formatDarwinBrokerSocketBind(source: string, target: string): string {
  if (
    typeof source !== 'string' ||
    typeof target !== 'string' ||
    !source ||
    !target ||
    !isAbsolute(source) ||
    !isAbsolute(target) ||
    source.includes(':') ||
    target.includes(':') ||
    source.includes(',') ||
    target.includes(',') ||
    CONTROL_CHAR_RE.test(source) ||
    CONTROL_CHAR_RE.test(target)
  ) {
    throw new SandboxUnavailableError(
      'Invalid macOS Docker broker socket bind path (must be absolute without colons, commas, or control characters)',
    );
  }
  return `${source}:${target}`;
}

/**
 * Format a Docker `--mount type=bind,...` specification (`SBXSTAGE-03`).
 * Unlike `-v`, Docker `--mount` fails closed immediately when the source path
 * does not exist in `dockerd`'s mount namespace instead of silently creating
 * empty host directories.
 */
export function formatDockerBindMount(
  source: string,
  target: string,
  readonly: boolean,
): string {
  if (
    typeof source !== 'string' ||
    typeof target !== 'string' ||
    !source ||
    !target ||
    !isAbsolute(source) ||
    !isAbsolute(target) ||
    source.includes(',') ||
    target.includes(',') ||
    CONTROL_CHAR_RE.test(source) ||
    CONTROL_CHAR_RE.test(target)
  ) {
    throw new SandboxUnavailableError(
      'Invalid Docker bind mount source or target path (must be absolute without commas or control characters)',
    );
  }
  return readonly
    ? `type=bind,source=${source},target=${target},readonly`
    : `type=bind,source=${source},target=${target}`;
}

export interface StagedSandboxArtifactPaths {
  artifactDir: string;
  bashrcPath: string;
  kubeconfigPath: string;
  denyShimDir: string;
  brokerDir: string;
  brokerSocketPath: string;
}

/**
 * Pre-`docker run` `lstatSync` artifact verification (`SBXSTAGE-02`): ensures
 * every staged bind-mount source is the exact expected non-symlink type and
 * permission mode before spawning the container.
 */
export function assertStagedSandboxArtifacts(
  paths: StagedSandboxArtifactPaths,
  fns: {
    lstatSyncFn?: typeof lstatSync;
    readdirSyncFn?: typeof readdirSync;
    getuidFn?: () => number;
    maxSocketPathBytes?: number;
  } = {},
): void {
  const lstatFn = fns.lstatSyncFn ?? lstatSync;
  const readdirFn = fns.readdirSyncFn ?? readdirSync;
  const getuidFn =
    fns.getuidFn ??
    (typeof process.getuid === 'function' ? () => process.getuid!() : undefined);

  const statOrThrow = (label: string, target: string) => {
    try {
      return lstatFn(target);
    } catch (err) {
      throw new SandboxUnavailableError(
        `Staged sandbox ${label} missing or unreadable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const dirStat = statOrThrow('artifactDir', paths.artifactDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || (dirStat.mode & 0o077) !== 0) {
    throw new SandboxUnavailableError(
      'Staged sandbox artifactDir must be a non-symlink 0700 directory',
    );
  }
  if (typeof getuidFn === 'function' && getuidFn() !== 0 && dirStat.uid !== getuidFn()) {
    throw new SandboxUnavailableError(
      `Staged sandbox artifactDir must be owned by uid ${getuidFn()} (got uid ${dirStat.uid})`,
    );
  }

  for (const [label, filePath] of [
    ['bashrc', paths.bashrcPath],
    ['kubeconfig', paths.kubeconfigPath],
  ] as const) {
    const st = statOrThrow(label, filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SandboxUnavailableError(
        `Staged sandbox ${label} must be a non-symlink regular file`,
      );
    }
    if ((st.mode & 0o777) !== 0o600) {
      throw new SandboxUnavailableError(
        `Staged sandbox ${label} must have mode 0600 (got 0${(st.mode & 0o777).toString(8)})`,
      );
    }
  }

  const binStat = statOrThrow('bin directory', paths.denyShimDir);
  if (binStat.isSymbolicLink() || !binStat.isDirectory()) {
    throw new SandboxUnavailableError(
      'Staged sandbox bin directory must be a non-symlink directory',
    );
  }
  let binEntries: string[];
  try {
    binEntries = readdirFn(paths.denyShimDir);
  } catch (err) {
    throw new SandboxUnavailableError(
      `Failed to read staged sandbox bin directory: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  for (const entry of binEntries) {
    const entryPath = join(paths.denyShimDir, entry);
    const est = statOrThrow(`deny-shim ${entry}`, entryPath);
    if (est.isSymbolicLink() || !est.isFile() || (est.mode & 0o222) !== 0) {
      throw new SandboxUnavailableError(
        `Staged sandbox deny-shim ${entry} must be a non-symlink read-only regular file`,
      );
    }
  }

  const brokerDirStat = statOrThrow('broker directory', paths.brokerDir);
  if (brokerDirStat.isSymbolicLink() || !brokerDirStat.isDirectory() || (brokerDirStat.mode & 0o077) !== 0) {
    throw new SandboxUnavailableError(
      'Staged sandbox broker directory must be a non-symlink 0700 directory',
    );
  }

  const sockStat = statOrThrow('broker socket', paths.brokerSocketPath);
  if (sockStat.isSymbolicLink() || !sockStat.isSocket()) {
    throw new SandboxUnavailableError(
      'Staged sandbox broker.sock must be a non-symlink Unix domain socket',
    );
  }

  if (
    fns.maxSocketPathBytes !== undefined &&
    Buffer.byteLength(paths.brokerSocketPath, 'utf8') > fns.maxSocketPathBytes
  ) {
    throw new SandboxUnavailableError(
      `Staged sandbox broker.sock path exceeds ${fns.maxSocketPathBytes}-byte Unix socket limit`,
    );
  }
}

/**
 * Sweep leftover `cka-sbx-*` artifact directories strictly inside a dedicated
 * sandbox runtime directory (`SBXSTAGE-04`). Never sweeps shared `/tmp`,
 * `/var/tmp`, `os.tmpdir()`, or `/run/cka-simulator`.
 */
export function sweepOrphanedSandboxArtifacts(
  runtimeDir: string,
  activeArtifactDirs: ReadonlySet<string> = new Set(),
  fns: {
    osTmpdirFn?: () => string;
    realpathSyncFn?: typeof realpathSync;
  } = {},
): string[] {
  const osTmpdirFn = fns.osTmpdirFn ?? tmpdir;
  const realpathFn = fns.realpathSyncFn ?? realpathSync;

  if (!runtimeDir || !isAbsolute(runtimeDir)) return [];
  const clean = stripTrailingSlashes(normalize(runtimeDir));
  const forbiddenShared = new Set<string>([
    '/',
    '/tmp',
    '/private/tmp',
    '/var/tmp',
    '/private/var/tmp',
    FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR,
    `/private${FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR}`,
    stripTrailingSlashes(normalize(osTmpdirFn())),
  ]);
  try {
    forbiddenShared.add(stripTrailingSlashes(realpathFn(osTmpdirFn())));
  } catch {
    // Ignore
  }
  if (
    forbiddenShared.has(clean) ||
    isPathEqualOrUnder(clean, FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR) ||
    isPathEqualOrUnder(clean, `/private${FORBIDDEN_CKA_SIMULATOR_RUNTIME_DIR}`)
  ) {
    return [];
  }

  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(clean);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

  const activeNormalized = new Set<string>();
  for (const active of activeArtifactDirs) {
    activeNormalized.add(stripTrailingSlashes(normalize(active)));
    try {
      activeNormalized.add(stripTrailingSlashes(realpathFn(active)));
    } catch {
      // Ignore unresolvable active path
    }
  }

  const removed: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(clean);
  } catch {
    return [];
  }

  for (const name of entries) {
    if (!name.startsWith('cka-sbx-')) continue;
    const candidate = join(clean, name);
    const normCandidate = stripTrailingSlashes(normalize(candidate));
    if (activeNormalized.has(normCandidate)) continue;
    try {
      const realCandidate = stripTrailingSlashes(realpathFn(candidate));
      if (activeNormalized.has(realCandidate)) continue;
    } catch {
      // Proceed to lstat check
    }
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const binDir = join(candidate, 'bin');
      if (existsSync(binDir)) {
        try {
          chmodSync(binDir, 0o700);
        } catch {
          // Best-effort
        }
      }
      rmSync(candidate, { recursive: true, force: true });
      removed.push(candidate);
    } catch {
      // Best-effort sweep
    }
  }

  return removed;
}

// ---------------------------------------------------------------------------
// `docker run` Argv Builder (SRE `t3.small` Hardened Flags)
// ---------------------------------------------------------------------------

export interface SandboxDockerRunArgsOptions {
  sessionId: string;
  clusterName: string;
  image: string;
  networkName: string;
  sandboxKubeconfigPath: string;
  rcFilePath: string;
  denyShimDir: string;
  /** Single `0600` Unix domain socket file path (`SEC-40-02`: bind-mount file ONLY, never parent dir!). */
  hostBrokerSocket: string;
  uid: number;
  gid: number;
  controlPlaneAddHost?: string;
  /** Target OS platform (`SBXSTAGE-MAC-01..03`, defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /**
   * Fail-closed default `true`: Production/Public mode ALWAYS uses `--mount type=bind`
   * for all 4 mounts regardless of `platform` (`SBXSTAGE-MAC-01`). Only explicit
   * `mandatoryContainer: false` on `platform === 'darwin'` engages Docker Desktop's
   * single-file `-v` `/socket_mnt` Unix socket forwarder (`SBXSTAGE-MAC-03`).
   */
  mandatoryContainer?: boolean;
}

/**
 * Pure builder for the exact hardened `docker run` argv array (`shell: false`).
 *
 * Security (`SEC-40-02`, `SBXSTAGE-03`, `SBXSTAGE-MAC-01..03`):
 * - Always bind-mounts ONLY the single `broker.sock` socket file (never parent `/run/cka-ssh`).
 * - Linux & all `mandatoryContainer` runs use `--mount type=bind` for all 4 mounts.
 * - Non-mandatory macOS dev (`platform === 'darwin' && mandatoryContainer === false`)
 *   keeps `--mount type=bind,...,readonly` on `kubeconfig`, `bashrc`, and `bin`, and
 *   uses single-file `-v <sock>:/run/cka-ssh/broker.sock` + `--group-add 0` so Docker
 *   Desktop's `/socket_mnt` VM proxy (`0660 root:root`) forwards container `AF_UNIX`
 *   connections to the macOS host broker.
 */
export function buildSandboxDockerRunArgs(opts: SandboxDockerRunArgsOptions): string[] {
  const clusterName = assertValidClusterName(opts.clusterName);
  if (!VALID_IMAGE_REF_RE.test(opts.image)) {
    throw new SandboxUnavailableError(`Invalid sandbox container image reference: ${opts.image}`);
  }
  const effectivePlatform = opts.platform ?? process.platform;
  const effectiveMandatory = opts.mandatoryContainer ?? true;
  const useDarwinDevSocketBind = effectivePlatform === 'darwin' && !effectiveMandatory;

  const containerName = sandboxContainerNameFor(opts.sessionId);
  const env = buildSanitizedTerminalEnv({
    clusterName,
    kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
    home: '/workspace',
    denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
  });

  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '-it',
    '--name',
    containerName,
    '--hostname',
    SANDBOX_CONTAINER_HOSTNAME,
    '--label',
    `${SANDBOX_LABEL_KEY}=${SANDBOX_LABEL_VALUE}`,
    '--label',
    `${SANDBOX_SESSION_LABEL_KEY}=${opts.sessionId}`,
    '--user',
    `${opts.uid}:${opts.gid}`,
    ...(useDarwinDevSocketBind ? ['--group-add', '0'] : []),
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--tmpfs',
    `/workspace:rw,noexec,nosuid,nodev,size=64m,uid=${opts.uid},gid=${opts.gid},mode=0700`,
    '-w',
    '/workspace',
    '--pids-limit=64',
    '--memory=192m',
    '--memory-swap=192m',
    '--cpus=0.5',
    '--ulimit',
    'fsize=67108864:67108864',
    '--ulimit',
    'nofile=1024:1024',
    '--network',
    opts.networkName,
    '--pull=never',
    '--entrypoint',
    '/bin/bash',
  ];

  if (opts.controlPlaneAddHost) {
    args.push('--add-host', `${clusterName}-control-plane:${opts.controlPlaneAddHost}`);
  }

  for (const [key, value] of Object.entries(env)) {
    args.push('-e', `${key}=${value}`);
  }

  args.push(
    '--mount',
    formatDockerBindMount(opts.sandboxKubeconfigPath, SANDBOX_CONTAINER_KUBECONFIG, true),
    '--mount',
    formatDockerBindMount(opts.rcFilePath, SANDBOX_CONTAINER_BASHRC, true),
    '--mount',
    formatDockerBindMount(opts.denyShimDir, SANDBOX_CONTAINER_BIN_DIR, true),
    ...(useDarwinDevSocketBind
      ? ['-v', formatDarwinBrokerSocketBind(opts.hostBrokerSocket, SANDBOX_CONTAINER_BROKER_SOCKET)]
      : ['--mount', formatDockerBindMount(opts.hostBrokerSocket, SANDBOX_CONTAINER_BROKER_SOCKET, false)]),
    opts.image,
    '-c',
    SANDBOX_MOUNT_GUARD_SCRIPT,
  );

  return args;
}

/**
 * Provision immutable root-owned (`0:0`) `/etc/cka-node-policy/{bashrc,bin}`
 * inside a `kind` node container via argv-only `docker exec` (`shell: false`)
 * before launching an interactive `ssh <node>` shell (`SEC-40-01 (b)`).
 */
export async function provisionNodePolicyInContainer(
  containerName: string,
  runner: CommandRunner = createProcessRunner(),
): Promise<void> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}-(control-plane|worker[0-9]*)$/.test(containerName)) {
    throw new SandboxUnavailableError(`Invalid kind node container name: ${containerName}`);
  }

  const bashrcB64 = Buffer.from(buildNodePolicyBashrc(), 'utf8').toString('base64');
  const lines: string[] = [
    'set -eu',
    `mkdir -p ${NODE_POLICY_BIN_DIR}`,
    `chown 0:0 ${NODE_POLICY_DIR} ${NODE_POLICY_BIN_DIR}`,
    `chmod 0755 ${NODE_POLICY_DIR} ${NODE_POLICY_BIN_DIR}`,
    `printf '%s' '${bashrcB64}' | base64 -d > ${NODE_POLICY_BASHRC}`,
    `chown 0:0 ${NODE_POLICY_BASHRC}`,
    `chmod 0644 ${NODE_POLICY_BASHRC}`,
  ];
  for (const bin of TERMINAL_POLICY_DENY_BINARIES) {
    const shimB64 = Buffer.from(buildNodeDenyShimScript(bin), 'utf8').toString('base64');
    const target = `${NODE_POLICY_BIN_DIR}/${bin}`;
    lines.push(
      `printf '%s' '${shimB64}' | base64 -d > ${target}`,
      `chown 0:0 ${target}`,
      `chmod 0555 ${target}`,
    );
  }

  const res = await runner.run(
    'docker',
    ['exec', '-u', '0:0', containerName, '/bin/sh', '-c', lines.join('\n')],
    { timeoutMs: 10_000 },
  );
  if (res.code !== 0) {
    throw new SandboxUnavailableError(
      `Failed to provision node policy inside ${containerName}: ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }
}

/**
 * Build the argv array for interactive `ssh <node>` (`docker exec -it ... /bin/bash --rcfile /etc/cka-node-policy/bashrc -i`).
 */
export function buildInteractiveNodeExecArgs(containerName: string): string[] {
  const nodeEnv = buildSanitizedNodeExecEnv();
  const dockerExecArgs = ['exec', '-it'];
  for (const [k, v] of Object.entries(nodeEnv)) {
    dockerExecArgs.push('-e', `${k}=${v}`);
  }
  dockerExecArgs.push(containerName, '/bin/bash', '--rcfile', NODE_POLICY_BASHRC, '-i');
  return dockerExecArgs;
}

// ---------------------------------------------------------------------------
// Read-Only `0555` Deny-Shims (Out-of-Band Broker Reporting, Zero Magic Strings)
// ---------------------------------------------------------------------------

/**
 * Populate a directory with read-only `0555` policy deny-shim scripts for all
 * restricted binaries. Shims query the per-session `0600` Unix domain socket
 * broker out-of-band (authenticated by a random 256-bit token) and NEVER emit
 * magic stdout strings (`TSB-EDGE-03` / `TSB-EDGE-04`).
 */
export function writeDenyShims(
  shimDir: string,
  brokerSocketPath: string,
  brokerToken: string,
): void {
  mkdirSync(shimDir, { recursive: true, mode: 0o755 });
  const quotedSock = `'${brokerSocketPath.replace(/'/g, `'\\''`)}'`;
  const quotedToken = `'${brokerToken.replace(/'/g, `'\\''`)}'`;
  const quotedShimDir = `'${shimDir.replace(/'/g, `'\\''`)}'`;

  for (const bin of TERMINAL_POLICY_DENY_BINARIES) {
    const script = [
      '#!/bin/sh',
      `__bin='${bin}'`,
      `__sock=${quotedSock}`,
      `__tok=${quotedToken}`,
      `__cmd="$__bin $*"`,
      'if command -v curl >/dev/null 2>&1 && [ -S "$__sock" ]; then',
      '  __resp=$(curl -sS --max-time 2 --unix-socket "$__sock" \\',
      '    -H "X-CKA-Broker-Token: $__tok" \\',
      '    -H "X-CKA-Policy-Source: shim" \\',
      '    -H "X-CKA-Policy-Context: ${CKA_POLICY_CONTEXT:-workstation}" \\',
      '    -H "Content-Type: text/plain" \\',
      '    --data-binary "$__cmd" \\',
      '    http://localhost/policy-check 2>/dev/null || true)',
      '  if [ "$__resp" = "ALLOW" ]; then',
      `    __clean_path=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF ${quotedShimDir} | grep -vxF '${SANDBOX_CONTAINER_BIN_DIR}' | paste -sd ':' -)`,
      '    PATH="$__clean_path" exec "$__bin" "$@"',
      '  fi',
      'fi',
      'printf "cka-policy: command \\"%s\\" is restricted in the CKA lab terminal.\\n" "$__bin" >&2',
      'exit 126',
      '',
    ].join('\n');
    const target = join(shimDir, bin);
    writeFileSync(target, script, { encoding: 'utf8', mode: 0o555 });
    chmodSync(target, 0o555);
  }
}

// ---------------------------------------------------------------------------
// Out-of-Band Per-Session Unix Domain Socket Broker (`ssh <node>` + Policy)
// ---------------------------------------------------------------------------

export interface BrokerPolicyEvent {
  command: string;
  context: TerminalPolicyContext;
  source: 'debug_trap' | 'shim' | 'ssh';
  decision: Extract<TerminalPolicyDecision, { action: 'warning' | 'blocked' }>;
}

export interface TerminalSessionBrokerOptions {
  sessionId: string;
  clusterName: string;
  socketPath: string;
  token: string;
  runner: CommandRunner;
  isAdminOverrideActive: () => boolean;
  onPolicyEvent: (event: BrokerPolicyEvent) => void;
  /** Server-tracked Lab 17 debug-node provenance, never read from request headers. */
  isLab17ChrootAllowed?: () => boolean;
  onInteractiveSsh?: (containerName: string, nodeSuffix: string) => Promise<void> | void;
}

export const BROKER_STDIN_MAX_BYTES = 4 * 1024;
export const BROKER_STDIN_IDLE_TIMEOUT_MS = 5_000;
export const BROKER_STDIN_TOTAL_TIMEOUT_MS = 60_000;

/** Validate broker-provided stdin without logging or interpreting its bytes. */
export function validateBrokerStdin(stdin: unknown): string | null {
  if (stdin === undefined) return null;
  if (typeof stdin !== 'string') throw new Error('broker_stdin_must_be_string');
  const bytes = Buffer.byteLength(stdin, 'utf8');
  if (bytes > BROKER_STDIN_MAX_BYTES) throw new Error('broker_stdin_too_large');
  // NUL and other C0 controls are never valid heredoc payload bytes. Newline,
  // CR, and TAB remain valid ordered script bytes.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(stdin)) throw new Error('broker_stdin_control_byte');
  return stdin;
}

const BROKER_SAFE_DESTINATION = String.raw`(?:/etc/kubernetes/manifests|/var/lib/kubelet)/[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*`;

/** Guard the shell command paired with heredoc bytes; never interpolate bytes into it. */
export function validateBrokerStdinCommand(command: string): void {
  if (typeof command !== 'string' || command.length === 0) throw new Error('broker_command_empty');
  if (/[\x00\r\n]/.test(command) || /\.\.(?:\/|$)/.test(command)) throw new Error('broker_command_traversal');
  if (/[|;&`$(){}\\]/.test(command) || /\s(?:&&|\|\|)\s?/.test(command)) {
    throw new Error('broker_command_interpolation');
  }
  if (/(?:^|[\s/])(?:bash|sh|dash|zsh|ash|python(?:3)?|perl|ruby|node|awk|sed)(?:$|[\s/])/.test(command)) {
    throw new Error('broker_interpreter_forbidden');
  }
  const destination = `(?:${BROKER_SAFE_DESTINATION})`;
  const tee = new RegExp(`^tee(?:\\s+-a)?\\s+(${destination})$`);
  const cat = new RegExp(`^cat\\s+>{1,2}\\s*(${destination})$`);
  if (!tee.test(command) && !cat.test(command)) throw new Error('broker_write_command_not_allowlisted');
}

export class TerminalSessionBroker {
  readonly socketPath: string;
  readonly token: string;
  private readonly opts: TerminalSessionBrokerOptions;
  private server: HttpServer | null = null;
  private closed = false;

  constructor(opts: TerminalSessionBrokerOptions) {
    this.opts = opts;
    this.socketPath = opts.socketPath;
    this.token = opts.token;
  }

  private verifyToken(supplied: string | string[] | undefined): boolean {
    if (typeof supplied !== 'string') return false;
    const a = Buffer.from(supplied, 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  async start(): Promise<void> {
    if (this.server || this.closed) return;
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      chmodSync(dirname(this.socketPath), 0o700);
    } catch {
      // Ignore chmod error on exotic filesystems
    }
    rmSync(this.socketPath, { force: true });

    const server = createHttpServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(this.socketPath, () => {
        server.off('error', rejectListen);
        try {
          chmodSync(this.socketPath, 0o600);
        } catch {
          // Best-effort socket chmod
        }
        resolveListen();
      });
    });
  }

  private readBody(req: import('node:http').IncomingMessage, maxBytes = 16 * 1024): Promise<string> {
    return new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        // IncomingMessage.setTimeout configures the underlying socket. Clear
        // it once the request body is complete so a slow docker exec cannot be
        // mistaken for a slow request body while the response is being built.
        // The timer remains active until this point for slow-body protection.
        req.setTimeout(0);
        fn();
      };
      const totalTimer = setTimeout(() => {
        req.destroy();
        finish(() => rejectBody(new Error('broker_request_timeout')));
      }, BROKER_STDIN_TOTAL_TIMEOUT_MS);
      totalTimer.unref?.();
      req.setTimeout(BROKER_STDIN_IDLE_TIMEOUT_MS, () => {
        req.destroy();
        finish(() => rejectBody(new Error('broker_request_idle_timeout')));
      });
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          finish(() => rejectBody(new Error('broker_payload_too_large')));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => finish(() => resolveBody(Buffer.concat(chunks).toString('utf8'))));
      req.on('error', (error) => finish(() => rejectBody(error)));
    });
  }

  private async handleRequest(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    if (!this.verifyToken(req.headers['x-cka-broker-token'])) {
      res.statusCode = 403;
      res.end('FORBIDDEN');
      return;
    }

    const path = (req.url ?? '/').split('?', 1)[0];
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end('METHOD_NOT_ALLOWED');
      return;
    }

    let body = '';
    try {
      body = await this.readBody(req);
    } catch {
      res.statusCode = 413;
      res.end('PAYLOAD_TOO_LARGE');
      return;
    }

    if (path === '/policy-check') {
      const rawCtx = req.headers['x-cka-policy-context'];
      const context: TerminalPolicyContext = rawCtx === 'node' ? 'node' : 'workstation';
      const rawSource = req.headers['x-cka-policy-source'];
      const source: 'debug_trap' | 'shim' = rawSource === 'shim' ? 'shim' : 'debug_trap';
      const decision = classifyTerminalCommand(body, {
        context,
        adminOverrideActive: this.opts.isAdminOverrideActive(),
        allowLab17ChrootHost: Boolean(this.opts.isLab17ChrootAllowed?.()),
      });
      if (decision.action === 'blocked') {
        this.opts.onPolicyEvent({ command: body, context, source, decision });
        res.statusCode = 403;
        res.end(`BLOCK:${decision.code}`);
        return;
      }
      if (decision.action === 'warning') {
        this.opts.onPolicyEvent({ command: body, context, source, decision });
      }
      res.statusCode = 200;
      res.end('ALLOW');
      return;
    }

    if (path === '/ssh/exec') {
      const result = await this.executeSshRequest(body);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(result));
      return;
    }

    if (path === '/ssh/interactive') {
      let args: string[];
      try {
        const parsed = JSON.parse(body) as { args?: unknown };
        args = Array.isArray(parsed.args) ? parsed.args.filter((a): a is string => typeof a === 'string') : [];
      } catch {
        res.statusCode = 400;
        res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
        return;
      }
      const pinned = parseAndPinSshArgs(args, this.opts.clusterName);
      if (!pinned.ok) {
        res.statusCode = 403;
        res.end(JSON.stringify({ ok: false, error: pinned.error, exitCode: 255 }));
        return;
      }
      if (pinned.remoteCommand !== null) {
        res.statusCode = 400;
        res.end(JSON.stringify({ ok: false, error: 'expected interactive ssh without command' }));
        return;
      }
      await this.opts.onInteractiveSsh?.(pinned.containerName, pinned.nodeSuffix);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, containerName: pinned.containerName }));
      return;
    }

    res.statusCode = 404;
    res.end('NOT_FOUND');
  }

  /**
   * Execute a one-shot `ssh <node> <cmd...>` via host-side `docker exec -i`
   * using strictly pinned argv arrays (`shell: false`) and node-mode Layer 2
   * command policy classification.
   */
  async executeSshArgs(args: readonly string[], stdin?: string): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    const pinned = parseAndPinSshArgs(args, this.opts.clusterName);
    if (!pinned.ok) {
      return { exitCode: 255, stdout: '', stderr: `${pinned.error}\n` };
    }
    if (pinned.remoteCommand === null) {
      return {
        exitCode: 255,
        stdout: '',
        stderr: 'ssh: interactive mode requires a TTY session\n',
      };
    }

    const decision = classifyTerminalCommand(pinned.remoteCommand, {
      context: 'node',
      adminOverrideActive: this.opts.isAdminOverrideActive(),
      allowLab17ChrootHost: Boolean(this.opts.isLab17ChrootAllowed?.()),
    });
    if (decision.action === 'blocked') {
      this.opts.onPolicyEvent({
        command: pinned.remoteCommand,
        context: 'node',
        source: 'ssh',
        decision,
      });
      return {
        exitCode: 126,
        stdout: '',
        stderr: `cka-policy: ${decision.message}\n`,
      };
    }

    const nodeEnv = buildSanitizedNodeExecEnv();
    const dockerArgs: string[] = ['exec', '-i'];
    for (const [key, value] of Object.entries(nodeEnv)) {
      dockerArgs.push('-e', `${key}=${value}`);
    }
    dockerArgs.push(pinned.containerName, '/bin/bash', '-c', pinned.remoteCommand);

    let safeStdin: string | null;
    try {
      safeStdin = validateBrokerStdin(stdin);
      if (safeStdin !== null) validateBrokerStdinCommand(pinned.remoteCommand);
    } catch (error) {
      return { exitCode: 126, stdout: '', stderr: `ssh: ${(error as Error).message}\n` };
    }
    const res = await this.opts.runner.run('docker', dockerArgs, {
      timeoutMs: safeStdin === null ? 60_000 : BROKER_STDIN_TOTAL_TIMEOUT_MS,
      ...(safeStdin === null ? {} : { stdin: safeStdin }),
    });
    return {
      exitCode: res.code,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  private async executeSshRequest(body: string): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    let args: string[];
    let parsed: { args?: unknown; stdin?: unknown };
    try {
      parsed = JSON.parse(body) as { args?: unknown; stdin?: unknown };
      if (!Array.isArray(parsed.args)) {
        return { exitCode: 255, stdout: '', stderr: 'ssh: invalid arguments\n' };
      }
      args = parsed.args.filter((a): a is string => typeof a === 'string');
    } catch {
      return { exitCode: 255, stdout: '', stderr: 'ssh: malformed broker payload\n' };
    }
    let stdin: string | undefined;
    try {
      stdin = validateBrokerStdin(parsed.stdin) ?? undefined;
    } catch (error) {
      return { exitCode: 126, stdout: '', stderr: `ssh: ${(error as Error).message}\n` };
    }
    return this.executeSshArgs(args, stdin);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolveClose) => {
        srv.close(() => resolveClose());
        srv.closeAllConnections?.();
      });
    }
    rmSync(this.socketPath, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Config Parsing & Orphan Sweep (`SRE` Requirements #1, #2, #3)
// ---------------------------------------------------------------------------

export function parseMaxSandboxes(
  env: NodeJS.ProcessEnv,
  cloudOrPublicMode: boolean,
): number {
  const raw = env.CKA_TERMINAL_MAX_SANDBOXES;
  if (raw === undefined || raw.trim() === '') {
    return cloudOrPublicMode ? DEFAULT_PUBLIC_MAX_SANDBOXES : DEFAULT_LOCAL_MAX_SANDBOXES;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `CKA_TERMINAL_MAX_SANDBOXES must be an integer between ${MIN_MAX_SANDBOXES} and ${MAX_MAX_SANDBOXES}`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_MAX_SANDBOXES || parsed > MAX_MAX_SANDBOXES) {
    throw new Error(
      `CKA_TERMINAL_MAX_SANDBOXES must be an integer between ${MIN_MAX_SANDBOXES} and ${MAX_MAX_SANDBOXES}`,
    );
  }
  return parsed;
}

export function parseSandboxIdleTtlMs(env: NodeJS.ProcessEnv): number {
  const raw = env.CKA_TERMINAL_SANDBOX_IDLE_TTL_MS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_SANDBOX_IDLE_TTL_MS;
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1_000 || parsed > 24 * 60 * 60 * 1000) {
    throw new Error('CKA_TERMINAL_SANDBOX_IDLE_TTL_MS must be an integer between 1000 and 86400000');
  }
  return parsed;
}

export type RequestedSandboxMode = 'auto' | 'container' | 'host';

export function resolveSandboxMode(
  env: NodeJS.ProcessEnv,
  mandatoryContainer: boolean,
): RequestedSandboxMode {
  const raw = (env.CKA_TERMINAL_SANDBOX_MODE ?? 'auto').trim().toLowerCase();
  if (raw === 'host') {
    if (mandatoryContainer) {
      throw new SandboxUnavailableError(
        'CKA_TERMINAL_SANDBOX_MODE=host is forbidden when CKA_PUBLIC_MODE=true or CKA_PRODUCTION_BOUNDARY=true',
      );
    }
    return 'host';
  }
  if (raw === 'container') return 'container';
  if (raw === 'auto' || raw === '') return 'auto';
  throw new SandboxUnavailableError(`Invalid CKA_TERMINAL_SANDBOX_MODE: ${raw}`);
}

/**
 * Startup & shutdown orphan sweep (`SRE` Requirement #2):
 * 1. Force-remove any containers labeled `cka.sandbox=terminal`.
 * 2. For any networks labeled `cka.sandbox=terminal`, disconnect every attached
 *    container (`docker network disconnect -f`) BEFORE removing the network
 *    (`docker network rm`) so Docker IPAM bridge pools are never exhausted.
 */
export async function sweepOrphanedTerminalSandboxes(
  runner: CommandRunner = createProcessRunner(),
  preserveSessionIds: ReadonlySet<string> = new Set(),
): Promise<{ containersRemoved: string[]; networksRemoved: string[] }> {
  const containersRemoved: string[] = [];
  const networksRemoved: string[] = [];

  try {
    const ps = await runner.run(
      'docker',
      ['ps', '-aq', '--filter', `label=${SANDBOX_LABEL_KEY}=${SANDBOX_LABEL_VALUE}`],
      { timeoutMs: 8_000 },
    );
    if (ps.code === 0) {
      const ids = ps.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (ids.length > 0) {
        const removable: string[] = [];
        for (const id of ids) {
          if (preserveSessionIds.size === 0) {
            removable.push(id);
            continue;
          }
          const inspect = await runner.run(
            'docker',
            ['inspect', '--format', '{{index .Config.Labels "cka.session"}}', id],
            { timeoutMs: 4_000 },
          ).catch(() => null);
          if (!inspect || inspect.code !== 0 || !preserveSessionIds.has(inspect.stdout.trim())) {
            removable.push(id);
          }
        }
        if (removable.length > 0) {
          await runner.run('docker', ['rm', '-f', ...removable], { timeoutMs: 10_000 });
          containersRemoved.push(...removable);
        }
      }
    }
  } catch {
    // Best-effort sweep when Docker CLI is absent (e.g. unit tests / preview mock).
    return { containersRemoved, networksRemoved };
  }

  try {
    const netLs = await runner.run(
      'docker',
      ['network', 'ls', '-q', '--filter', `label=${SANDBOX_LABEL_KEY}=${SANDBOX_LABEL_VALUE}`],
      { timeoutMs: 8_000 },
    );
    if (netLs.code === 0) {
      const netIds = netLs.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const netId of netIds) {
        if (preserveSessionIds.size > 0) {
          const netOwner = await runner.run(
            'docker',
            ['network', 'inspect', '--format', '{{index .Labels "cka.session"}}', netId],
            { timeoutMs: 4_000 },
          ).catch(() => null);
          if (netOwner && netOwner.code === 0 && preserveSessionIds.has(netOwner.stdout.trim())) {
            continue;
          }
        }
        const inspect = await runner.run(
          'docker',
          ['network', 'inspect', '--format', '{{range $id, $c := .Containers}}{{$id}}\n{{end}}', netId],
          { timeoutMs: 8_000 },
        );
        if (inspect.code === 0) {
          const attached = inspect.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          for (const containerId of attached) {
            await runner
              .run('docker', ['network', 'disconnect', '-f', netId, containerId], { timeoutMs: 8_000 })
              .catch(() => {});
          }
        }
        const rmRes = await runner
          .run('docker', ['network', 'rm', netId], { timeoutMs: 8_000 })
          .catch(() => ({ code: 1, stdout: '', stderr: '' }));
        if (rmRes.code === 0) {
          networksRemoved.push(netId);
        }
      }
    }
  } catch {
    // Best-effort sweep
  }

  return { containersRemoved, networksRemoved };
}

// ---------------------------------------------------------------------------
// TerminalSandboxManager (Per-Session Container, Network & Broker Lifecycle)
// ---------------------------------------------------------------------------

export interface TerminalSandboxManagerOptions {
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  publicMode?: boolean;
  productionBoundary?: boolean;
  previewMockRunner?: boolean;
  /** Optional base directory for temp sandbox artifacts (defaults to `~/.cka-simulator/sandbox` on macOS dev or `os.tmpdir()` on Linux dev). */
  tempBaseDir?: string;
  /** Optional OS platform override for deterministic cross-platform tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** When true, run global labeled Docker orphan sweep on `close()`. */
  sweepOnClose?: boolean;
  /** Injectable `process.getuid` override for root fallback (`uid === 0`) tests (`SRE P1-3`). */
  getuid?: () => number;
  /** Injectable `process.getgid` override for root fallback (`uid === 0`) tests (`SRE P1-3`). */
  getgid?: () => number;
  /** Injectable `fs.chownSync` override for root fallback (`uid === 0`) tests (`SRE P1-3`). */
  chownSyncFn?: (path: string, uid: number, gid: number) => void;
}

export interface CreatedSandboxContainer {
  containerId: string;
  startArgs: string[];
}

export interface PreparedSandboxLaunch {
  mode: 'container' | 'host';
  shell: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  containerName?: string;
  networkName?: string;
  /** Monotonic per-session generation token so stale WS cleanups never reap newer launches (`SRE P0-3`). */
  launchGeneration: number;
  broker: TerminalSessionBroker;
  artifactDir: string;
  /**
   * Atomically create the container via awaited `docker create --rm ...` before
   * spawning the interactive PTY (`docker start -ai <id>`), eliminating the
   * killed-`docker run` `ContainerCreate`-in-flight orphan & 409 name-collision window.
   */
  createContainer?: () => Promise<CreatedSandboxContainer | null>;
  cleanupContainerOnly: () => Promise<void>;
  clearContainerNameForRetry?: () => Promise<void>;
}

interface SessionSandboxState {
  sessionId: string;
  clusterName: string;
  containerName: string;
  networkName: string | null;
  networkConnectedControlPlane: boolean;
  cachedImage: string | null;
  cachedControlPlaneIp: string | null | undefined;
  launchGeneration: number;
  launchToken: symbol;
  usedContainer: boolean;
  createdContainerIds: Set<string>;
  active: boolean;
  broker: TerminalSessionBroker | null;
  artifactDir: string | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  workspaceRoot?: string;
  /** Validated lab-relative directory inside a managed container workspace. */
  workspaceSubpath?: string;
  /** Set when a recovered container was verified running by the combined inspect. */
  workspaceReady?: boolean;
  onForceClose?: () => void;
}

export class TerminalSandboxManager {
  private readonly runner: CommandRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly mandatoryContainer: boolean;
  private readonly previewMockRunner: boolean;
  private readonly platform: NodeJS.Platform;
  readonly maxSandboxes: number;
  readonly idleTtlMs: number;
  private readonly configuredTempBaseDir?: string;
  private resolvedRuntimeDir: string | null = null;
  private readonly sweepOnClose: boolean;
  private readonly getuidFn?: () => number;
  private readonly getgidFn?: () => number;
  private readonly chownSyncFn: (path: string, uid: number, gid: number) => void;
  private readonly sessions = new Map<string, SessionSandboxState>();
  /** Synchronously reserved container slots (eliminates async `maxSandboxes` TOCTOU — `SRE P0-3`). */
  private readonly reservedContainerSlots = new Set<string>();
  /** Per-session promise mutex serializing overlapping reconnects (`SRE P0-3`). */
  private readonly sessionLaunchChains = new Map<string, Promise<unknown>>();
  /** Number of queued `prepareLaunch` calls awaiting the per-session mutex so reaps preserve their slot. */
  private readonly pendingLaunchCounts = new Map<string, number>();
  /**
   * Last safely captured workspace for a session whose terminal transport has
   * already closed.  The browser performs its final Drive sync immediately
   * after the WebSocket closes, so the sandbox may be reaped before the HTTP
   * sync request arrives.  Keep this bounded, account/session-scoped snapshot
   * until the sync succeeds or the session is explicitly torn down.
   */
  private readonly retainedWorkspaceSnapshots = new Map<string, WorkspaceSnapshot>();
  /** Snapshots extracted from a surviving container after backend state loss. */
  private readonly recoveredWorkspaceSnapshots = new Map<string, WorkspaceSnapshot>();

  constructor(options: TerminalSandboxManagerOptions = {}) {
    this.runner = options.runner ?? createProcessRunner();
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.previewMockRunner = Boolean(options.previewMockRunner);
    this.mandatoryContainer =
      !this.previewMockRunner &&
      (Boolean(options.publicMode) ||
        Boolean(options.productionBoundary) ||
        this.env.CKA_PUBLIC_MODE === 'true' ||
        this.env.CKA_PRODUCTION_BOUNDARY === 'true');
    this.maxSandboxes = parseMaxSandboxes(this.env, this.mandatoryContainer);
    this.idleTtlMs = parseSandboxIdleTtlMs(this.env);
    this.getuidFn =
      options.getuid ?? (typeof process.getuid === 'function' ? () => process.getuid!() : undefined);
    this.getgidFn =
      options.getgid ?? (typeof process.getgid === 'function' ? () => process.getgid!() : undefined);
    this.configuredTempBaseDir = options.tempBaseDir;
    this.sweepOnClose = Boolean(options.sweepOnClose);
    this.chownSyncFn = options.chownSyncFn ?? chownSync;
  }

  /** Validate and return the host runtime directory used for staging sandbox artifacts. */
  validateRuntimeDir(): string {
    const dir = resolveSandboxRuntimeDir(this.env, {
      mandatoryContainer: this.mandatoryContainer,
      tempBaseDir: this.configuredTempBaseDir,
      platform: this.platform,
      getuidFn: this.getuidFn,
    });
    this.resolvedRuntimeDir = dir;
    return dir;
  }

  activeContainerCount(): number {
    return this.reservedContainerSlots.size;
  }

  hasActiveContainer(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.active === true;
  }

  clearRetainedWorkspaceSnapshot(sessionId: string): void {
    this.retainedWorkspaceSnapshots.delete(sessionId);
  }

  /** Keep Drive workspace operations aligned with an in-place lab switch. */
  setWorkspaceSubpath(sessionId: string, workspaceSubpath: string): void {
    const state = this.sessions.get(sessionId);
    if (state) state.workspaceSubpath = assertValidWorkspaceSubpath(workspaceSubpath);
  }

  /**
   * Invalidate cached warm-reconnect discovery metadata (`image`, `controlPlaneIp`,
   * and network-attached state) for a session if `docker run` fails or cluster state changes (`SRE P2-1`).
   */
  invalidateSessionCache(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.cachedImage = null;
    state.cachedControlPlaneIp = undefined;
    state.networkConnectedControlPlane = false;
  }

  async provisionNodePolicy(containerName: string): Promise<void> {
    await provisionNodePolicyInContainer(containerName, this.runner);
  }

  private async removeContainerAndWait(containerName: string, timeoutMs = 8_000): Promise<void> {
    if (!isSafeDockerToken(containerName)) {
      return;
    }
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remainingMs = deadline - Date.now();
      let res: { code: number; stdout: string; stderr: string };
      try {
        res = await this.runner.run('docker', ['rm', '-f', containerName], {
          timeoutMs: Math.min(5_000, Math.max(1_000, remainingMs)),
        });
      } catch {
        return;
      }
      if (res.code === 0 || /no such container|not found/i.test(res.stderr)) {
        return;
      }
      if (
        Date.now() >= deadline ||
        !/removal of container .* is already in progress|already in progress|marked for removal|is already in use/i.test(
          res.stderr,
        )
      ) {
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  private async reapContainersBySessionLabel(sessionId: string, timeoutMs = 5_000): Promise<void> {
    if (!isSafeDockerToken(sessionId)) {
      return;
    }
    let ps: { code: number; stdout: string; stderr: string };
    try {
      ps = await this.runner.run(
        'docker',
        [
          'ps',
          '-aq',
          '--filter',
          `label=${SANDBOX_LABEL_KEY}=${SANDBOX_LABEL_VALUE}`,
          '--filter',
          `label=${SANDBOX_SESSION_LABEL_KEY}=${sessionId}`,
        ],
        { timeoutMs },
      );
    } catch {
      return;
    }
    if (ps.code !== 0) return;
    const ids = ps.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(isSafeDockerToken);
    for (const id of ids) {
      await this.removeContainerAndWait(id, timeoutMs);
    }
  }

  private async removeNetworkAndWait(networkName: string, timeoutMs = 8_000): Promise<void> {
    if (!isSafeDockerToken(networkName)) {
      return;
    }
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remainingMs = deadline - Date.now();
      let res: { code: number; stdout: string; stderr: string };
      try {
        res = await this.runner.run('docker', ['network', 'rm', networkName], {
          timeoutMs: Math.min(5_000, Math.max(1_000, remainingMs)),
        });
      } catch {
        return;
      }
      if (res.code === 0 || /no such network|not found/i.test(res.stderr)) {
        return;
      }
      if (
        Date.now() >= deadline ||
        !/has active endpoints|is in use|already in progress/i.test(res.stderr)
      ) {
        return;
      }
      // Best-effort force-disconnect any remaining endpoints before retrying network rm.
      try {
        const inspect = await this.runner.run(
          'docker',
          ['network', 'inspect', '--format', '{{range $id, $c := .Containers}}{{$id}}\n{{end}}', networkName],
          { timeoutMs: Math.min(3_000, Math.max(1_000, deadline - Date.now())) },
        );
        if (inspect.code === 0) {
          const attached = inspect.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(isSafeDockerToken);
          for (const containerId of attached) {
            await this.runner
              .run('docker', ['network', 'disconnect', '-f', networkName, containerId], {
                timeoutMs: Math.min(3_000, Math.max(1_000, deadline - Date.now())),
              })
              .catch(() => {});
          }
        }
      } catch {
        // Best-effort endpoint disconnect
      }
      // Keep the retry timer ref'd (same rationale as removeContainerAndWait:
      // prevents Node 22 event loop exit mid-SIGTERM teardown; strictly bounded by deadline).
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  private async createContainerForLaunch(params: {
    sessionId: string;
    launchGeneration: number;
    launchToken: symbol;
    containerName: string;
    dockerRunArgs: readonly string[];
  }): Promise<CreatedSandboxContainer | null> {
    return this.runSerializedForSession(params.sessionId, async () => {
      const state = this.sessions.get(params.sessionId);
      if (
        !state ||
        !state.active ||
        state.launchGeneration !== params.launchGeneration ||
        state.launchToken !== params.launchToken
      ) {
        return null;
      }

      const createArgs = ['create', ...params.dockerRunArgs.slice(1)];
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await this.runner.run('docker', createArgs, { timeoutMs: SANDBOX_CREATE_TIMEOUT_MS });
        if (res.code === 0) {
          const containerId =
            res.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .pop() ?? '';
          if (!isSafeDockerToken(containerId)) {
            await this.removeContainerAndWait(params.containerName, 5_000);
            throw new SandboxUnavailableError(
              'Docker create returned an invalid sandbox container identifier',
            );
          }
          state.createdContainerIds.add(containerId);
          return {
            containerId,
            startArgs: ['start', '-ai', containerId],
          };
        }
        if (
          attempt === 0 &&
          /Conflict\.|is already in use|removal of container .* is already in progress|marked for removal/i.test(
            res.stderr,
          )
        ) {
          await this.removeContainerAndWait(params.containerName, 5_000);
          continue;
        }
        throw new SandboxUnavailableError(
          `Failed to create terminal sandbox container: ${res.stderr.trim() || `exit ${res.code}`}`,
        );
      }
      throw new SandboxUnavailableError('Failed to create terminal sandbox container');
    });
  }

  private runSerializedForSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLaunchChains.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.sessionLaunchChains.set(sessionId, tail);
    void tail.finally(() => {
      if (this.sessionLaunchChains.get(sessionId) === tail) {
        this.sessionLaunchChains.delete(sessionId);
      }
    });
    return next;
  }

  private chownForRootFallbackIfNeeded(
    uid: number,
    gid: number,
    paths: readonly string[],
  ): void {
    if (typeof this.getuidFn !== 'function' || this.getuidFn() !== 0) return;
    for (const target of paths) {
      this.chownSyncFn(target, uid, gid);
    }
  }

  /**
   * Discover a locally cached `kindest/node:*` image (or optional validated
   * `CKA_TERMINAL_SANDBOX_IMAGE`) with zero registry pulls (`--pull=never`).
   */
  async resolveSandboxImage(clusterName: string): Promise<string> {
    const override = this.env.CKA_TERMINAL_SANDBOX_IMAGE?.trim();
    if (override) {
      if (!VALID_IMAGE_REF_RE.test(override)) {
        throw new SandboxUnavailableError('Invalid CKA_TERMINAL_SANDBOX_IMAGE reference');
      }
      return override;
    }

    // 1. Prefer the exact image running the session's control-plane container.
    const cpContainer = `${clusterName}-control-plane`;
    const inspect = await this.runner
      .run('docker', ['inspect', '--format', '{{.Config.Image}}', cpContainer], { timeoutMs: 4_000 })
      .catch(() => ({ code: 1, stdout: '', stderr: '' }));
    if (inspect.code === 0) {
      const img = inspect.stdout.trim();
      if (img && VALID_IMAGE_REF_RE.test(img)) {
        return img;
      }
    }

    // 2. Fallback to any locally cached `kindest/node:*` image on the Docker host.
    const images = await this.runner
      .run('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { timeoutMs: 4_000 })
      .catch(() => ({ code: 1, stdout: '', stderr: '' }));
    if (images.code === 0) {
      const hit = images.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => /^kindest\/node:[^\s<>]+$/.test(line) && !line.endsWith(':<none>'));
      if (hit && VALID_IMAGE_REF_RE.test(hit)) {
        return hit;
      }
    }

    throw new SandboxUnavailableError(
      'No cached kindest/node image found on Docker host (cold pulls disabled via --pull=never)',
    );
  }

  private async isKindControlPlaneRunning(clusterName: string): Promise<boolean> {
    const cpContainer = `${clusterName}-control-plane`;
    try {
      const res = await this.runner.run(
        'docker',
        ['inspect', '--format', '{{.State.Running}}', cpContainer],
        { timeoutMs: 3_000 },
      );
      return res.code === 0 && res.stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  private async ensureSessionInternalNetwork(
    state: SessionSandboxState,
  ): Promise<{ networkName: string; controlPlaneIp?: string }> {
    const netName = state.networkName ?? sandboxNetworkNameFor(state.sessionId);
    state.networkName = netName;

    // SRE P2-1 warm reconnect fast path: when this session already created its
    // `--internal` network, connected its control-plane container, and cached
    // its IP, skip redundant sequential Docker CLI forks (<500 ms p95 SLO).
    if (state.networkConnectedControlPlane && state.cachedControlPlaneIp !== undefined) {
      return {
        networkName: netName,
        controlPlaneIp: state.cachedControlPlaneIp ?? undefined,
      };
    }

    // Reuse existing per-session `--internal` network across WS reconnects.
    const inspectNet = await this.runner
      .run('docker', ['network', 'inspect', '--format', '{{.Id}}', netName], { timeoutMs: 4_000 })
      .catch(() => ({ code: 1, stdout: '', stderr: '' }));

    if (inspectNet.code !== 0) {
      const createRes = await this.runner.run(
        'docker',
        [
          'network',
          'create',
          '--driver',
          'bridge',
          '--internal',
          '--label',
          `${SANDBOX_LABEL_KEY}=${SANDBOX_LABEL_VALUE}`,
          '--label',
          `${SANDBOX_SESSION_LABEL_KEY}=${state.sessionId}`,
          netName,
        ],
        { timeoutMs: 8_000 },
      );
      if (createRes.code !== 0) {
        throw new SandboxUnavailableError(
          `Failed to create internal sandbox network: ${createRes.stderr.trim() || `exit ${createRes.code}`}`,
        );
      }
    }

    const cpContainer = `${state.clusterName}-control-plane`;
    // Docker can report a transient process termination as exit -1 while the
    // control-plane endpoint is still settling. Retry only that narrow signal;
    // every other failure remains fail-closed and never falls back to a host
    // terminal in mandatory-container mode.
    let connectRes: { code: number; stdout: string; stderr: string } = { code: -1, stdout: '', stderr: '' };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      connectRes = await this.runner
        .run(
          'docker',
          ['network', 'connect', '--alias', cpContainer, netName, cpContainer],
          { timeoutMs: 6_000 },
        )
        .catch((err) => ({
          code: 1,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
        }));
      if (connectRes.code !== -1 || attempt === 2) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
    if (
      connectRes.code !== 0 &&
      !/already exists in network|already connected/i.test(connectRes.stderr)
    ) {
      throw new SandboxUnavailableError(
        `Failed to connect ${cpContainer} to internal sandbox network: ${connectRes.stderr.trim() || `exit ${connectRes.code}`}`,
      );
    }
    state.networkConnectedControlPlane = true;

    // Optionally inspect the control-plane IP on the internal bridge for --add-host
    let controlPlaneIp: string | undefined;
    const ipRes = await this.runner
      .run(
        'docker',
        [
          'inspect',
          '--format',
          `{{(index .NetworkSettings.Networks "${netName}").IPAddress}}`,
          cpContainer,
        ],
        { timeoutMs: 4_000 },
      )
      .catch(() => ({ code: 1, stdout: '', stderr: '' }));
    if (ipRes.code === 0) {
      const ip = ipRes.stdout.trim();
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
        controlPlaneIp = ip;
      }
    }
    state.cachedControlPlaneIp = controlPlaneIp ?? null;

    return { networkName: netName, controlPlaneIp };
  }

  private clearIdleTimer(state: SessionSandboxState): void {
    if (state.idleTimer !== null) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  touchActivity(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state || !state.active) return;
    const generation = state.launchGeneration;
    this.clearIdleTimer(state);
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.launchGeneration !== generation) return;
      void this.reapSessionContainer(sessionId, generation);
      try {
        state.onForceClose?.();
      } catch {
        // Ignore close errors
      }
    }, this.idleTtlMs);
    state.idleTimer.unref?.();
  }

  private cleanupArtifactDir(dir: string | null): void {
    if (!dir) return;
    try {
      const binDir = join(dir, 'bin');
      if (existsSync(binDir)) {
        chmodSync(binDir, 0o700);
      }
    } catch {
      // Best-effort
    }
    rmSync(dir, { recursive: true, force: true });
  }

  /**
   * Prepare a hardened terminal launch for `sessionId`.
   *
   * - Synchronously reserves a `maxSandboxes` capacity slot BEFORE the first
   *   `await` to prevent concurrent-upgrade TOCTOU over-allocation (`SRE P0-3`).
   * - Serializes overlapping reconnects per `sessionId` and assigns a monotonic
   *   `launchGeneration` so stale WS `close` / `cleanupPty` callbacks never reap
   *   a newly spawned replacement container, broker, or `artifactDir` (`SRE P0-3`).
   * - Fails closed in `publicMode` / `productionBoundary` if Docker, cached
   *   `kindest/node` image, kubeconfig, or `--internal` network setup fails.
   */
  async prepareLaunch(params: {
    sessionId: string;
    clusterName: string;
    kubeconfig: string;
    kubectlBinary?: string;
    hostWorkspaceDir?: string;
    workspaceSubpath?: string;
    workspaceLabNumber?: number;
    isAdminOverrideActive: () => boolean;
    onPolicyEvent: (event: BrokerPolicyEvent) => void;
    isLab17ChrootAllowed?: () => boolean;
    onInteractiveSsh?: (containerName: string, nodeSuffix: string) => Promise<void> | void;
    onForceClose?: () => void;
  }): Promise<PreparedSandboxLaunch> {
    const clusterName = assertValidClusterName(params.clusterName);
    const requestedMode = resolveSandboxMode(this.env, this.mandatoryContainer);
    const mayUseContainer = this.mandatoryContainer || requestedMode !== 'host';

    // SRE P0-3: Reserve capacity slot SYNCHRONOUSLY before the very first `await`!
    // Reconnecting an already-reserved/active session reuses its own slot.
    let reservedHere = false;
    if (mayUseContainer && !this.reservedContainerSlots.has(params.sessionId)) {
      if (this.reservedContainerSlots.size >= this.maxSandboxes) {
        throw new SandboxCapacityError(this.maxSandboxes);
      }
      this.reservedContainerSlots.add(params.sessionId);
      reservedHere = true;
    }

    this.pendingLaunchCounts.set(
      params.sessionId,
      (this.pendingLaunchCounts.get(params.sessionId) ?? 0) + 1,
    );
    let decremented = false;
    const decrementPending = (): void => {
      if (decremented) return;
      decremented = true;
      const next = (this.pendingLaunchCounts.get(params.sessionId) ?? 1) - 1;
      if (next <= 0) this.pendingLaunchCounts.delete(params.sessionId);
      else this.pendingLaunchCounts.set(params.sessionId, next);
    };

    try {
      return await this.runSerializedForSession(params.sessionId, async () => {
        decrementPending();
        let useContainer: boolean;
        if (this.mandatoryContainer || requestedMode === 'container') {
          useContainer = true;
        } else if (requestedMode === 'host') {
          useContainer = false;
        } else {
          // Local `auto`: enable Docker container sandbox whenever the session's
          // real `kind` control-plane container is running on the Docker host.
          useContainer = await this.isKindControlPlaneRunning(clusterName);
        }

        if (!useContainer && reservedHere) {
          this.reservedContainerSlots.delete(params.sessionId);
          reservedHere = false;
        }

        let existing = this.sessions.get(params.sessionId);
        if (!existing && params.workspaceLabNumber !== undefined) {
          const recovered = await this.recoverExistingContainerState(params.sessionId, params.workspaceSubpath);
          if (recovered) {
            // Extract the bounded /workspace snapshot before replacing the old
            // broker/container with a fresh launch owned by this backend.
            const snapshot = await this.captureWorkspace(params.sessionId, params.workspaceLabNumber);
            this.recoveredWorkspaceSnapshots.set(params.sessionId, snapshot);
            existing = recovered;
          }
        }
        // 1-container-per-session replacement: reap prior container & broker cleanly
        // while preserving this session's reserved capacity slot!
        if (existing) {
          await this.reapSessionContainerInternal(params.sessionId, undefined, useContainer);
        }

        const state: SessionSandboxState = existing ?? {
          sessionId: params.sessionId,
          clusterName,
          containerName: sandboxContainerNameFor(params.sessionId),
          networkName: null,
          networkConnectedControlPlane: false,
          cachedImage: null,
          cachedControlPlaneIp: undefined,
          launchGeneration: 0,
          launchToken: Symbol('sandbox-launch-init'),
          usedContainer: false,
          createdContainerIds: new Set<string>(),
          active: false,
          broker: null,
          artifactDir: null,
          idleTimer: null,
          workspaceRoot: undefined,
          workspaceSubpath: undefined,
        };
        if (state.clusterName !== clusterName) {
          state.clusterName = clusterName;
          state.cachedImage = null;
          state.cachedControlPlaneIp = undefined;
          state.networkConnectedControlPlane = false;
        }
        state.workspaceReady = false;
        state.workspaceSubpath = params.workspaceSubpath !== undefined
          ? assertValidWorkspaceSubpath(params.workspaceSubpath)
          : undefined;
        state.launchGeneration += 1;
        const launchGeneration = state.launchGeneration;
        const launchToken = Symbol(`sandbox-launch-${params.sessionId}-${launchGeneration}`);
        state.launchToken = launchToken;
        state.onForceClose = params.onForceClose;
        this.sessions.set(params.sessionId, state);

        const validatedRuntimeDir = this.validateRuntimeDir();
        const rawArtifactDir = mkdtempSync(join(validatedRuntimeDir, 'cka-sbx-'));
        chmodSync(rawArtifactDir, 0o700);
        // Canonicalize staging path on macOS so Docker Desktop's `/socket_mnt`
        // forwarder never encounters `/var` -> `/private/var` symlink indirection.
        const artifactDir =
          this.platform === 'darwin' ? realpathSync(rawArtifactDir) : rawArtifactDir;
        const brokerDir = join(artifactDir, 'broker');
        mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
        chmodSync(brokerDir, 0o700);
        const hostBrokerSocket = join(brokerDir, 'broker.sock');
        const maxSocketPathBytes =
          this.platform === 'darwin'
            ? !this.mandatoryContainer &&
              !this.configuredTempBaseDir &&
              !(this.env.CKA_SANDBOX_RUNTIME_DIR?.trim())
              ? MACOS_SANDBOX_BROKER_SOCKET_MAX_BYTES
              : UNIX_SOCKET_PATH_HARD_LIMIT_BYTES
            : undefined;
        if (
          maxSocketPathBytes !== undefined &&
          Buffer.byteLength(hostBrokerSocket, 'utf8') > maxSocketPathBytes
        ) {
          this.cleanupArtifactDir(artifactDir);
          throw new SandboxUnavailableError(
            `Staged sandbox broker.sock path exceeds ${maxSocketPathBytes}-byte Unix socket limit`,
          );
        }
        const brokerToken = randomBytes(32).toString('hex');

        const broker = new TerminalSessionBroker({
          sessionId: params.sessionId,
          clusterName,
          socketPath: hostBrokerSocket,
          token: brokerToken,
          runner: this.runner,
          isAdminOverrideActive: params.isAdminOverrideActive,
          onPolicyEvent: params.onPolicyEvent,
          isLab17ChrootAllowed: params.isLab17ChrootAllowed,
          onInteractiveSsh: params.onInteractiveSsh,
        });

        try {
          await broker.start();

          if (useContainer) {
            if (!existsSync(params.kubeconfig)) {
              throw new SandboxUnavailableError(
                `Session kubeconfig not found for container sandbox: ${params.kubeconfig}`,
              );
            }
            // SRE P2-1: Reuse cached image across warm WS reconnects
            const image = state.cachedImage ?? (await this.resolveSandboxImage(clusterName));
            state.cachedImage = image;
            const { networkName, controlPlaneIp } = await this.ensureSessionInternalNetwork(state);

            // TSB-EDGE-01: write a SEPARATE 0600 sandbox kubeconfig (never mutate host grader kubeconfig)
            const sandboxKubeconfigPath = join(artifactDir, 'kubeconfig');
            createSandboxKubeconfig(params.kubeconfig, clusterName, sandboxKubeconfigPath);

            const denyShimDir = join(artifactDir, 'bin');
            writeDenyShims(denyShimDir, SANDBOX_CONTAINER_BROKER_SOCKET, brokerToken);

            const validatedWorkspaceSubpath =
              params.workspaceSubpath !== undefined
                ? assertValidWorkspaceSubpath(params.workspaceSubpath)
                : undefined;
            const rcFilePath = join(artifactDir, 'bashrc');
            const rcContent = examShellBootstrap({
              clusterName,
              kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
              rcFilePath: SANDBOX_CONTAINER_BASHRC,
              initialWorkspaceSubpath: validatedWorkspaceSubpath,
              sandboxBroker: {
                socketPath: SANDBOX_CONTAINER_BROKER_SOCKET,
                token: brokerToken,
                denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
                context: 'workstation',
              },
            });
            writeFileSync(rcFilePath, `${rcContent}\n`, { encoding: 'utf8', mode: 0o600 });
            chmodSync(rcFilePath, 0o600);

            const { uid, gid } = computeSandboxUidGid(this.getuidFn, this.getgidFn);

            // SRE P1-3: When backend runs as uid=0 (root) falling back to container
            // uid/gid 1000:1000, chown all 0600/0700 bind-mounted artifacts so the
            // unprivileged container user can read kubeconfig/bashrc and connect to broker.sock.
            const shimFilePaths = TERMINAL_POLICY_DENY_BINARIES.map((bin) => join(denyShimDir, bin));
            this.chownForRootFallbackIfNeeded(uid, gid, [
              artifactDir,
              sandboxKubeconfigPath,
              rcFilePath,
              denyShimDir,
              ...shimFilePaths,
              brokerDir,
              hostBrokerSocket,
            ]);

            // SBXSTAGE-02: Verify every staged bind-mount source type & permissions via lstatSync
            // immediately before constructing the docker run invocation.
            assertStagedSandboxArtifacts(
              {
                artifactDir,
                bashrcPath: rcFilePath,
                kubeconfigPath: sandboxKubeconfigPath,
                denyShimDir,
                brokerDir,
                brokerSocketPath: hostBrokerSocket,
              },
              {
                getuidFn: this.getuidFn,
                maxSocketPathBytes,
              },
            );

            const dockerArgs = buildSandboxDockerRunArgs({
              sessionId: params.sessionId,
              clusterName,
              image,
              networkName,
              sandboxKubeconfigPath,
              rcFilePath,
              denyShimDir,
              hostBrokerSocket,
              uid,
              gid,
              controlPlaneAddHost: controlPlaneIp,
              platform: this.platform,
              mandatoryContainer: this.mandatoryContainer,
            });

            // Pre-reap any stale container with the deterministic name before spawn
            await this.removeContainerAndWait(state.containerName, 5_000);

            this.reservedContainerSlots.add(params.sessionId);
            state.usedContainer = true;
            state.active = true;
            state.broker = broker;
            state.artifactDir = artifactDir;
            state.workspaceRoot = '/workspace';
            this.touchActivity(params.sessionId);

            const hostMinimalEnv: Record<string, string> = {
              PATH: SANDBOX_STD_PATH,
              HOME: artifactDir,
              TERM: 'xterm-256color',
              LANG: 'C.UTF-8',
            };
            if (this.env.DOCKER_HOST) {
              hostMinimalEnv.DOCKER_HOST = this.env.DOCKER_HOST;
            }

            const containerName = state.containerName;
            return {
              mode: 'container',
              shell: 'docker',
              args: dockerArgs,
              env: hostMinimalEnv,
              cwd: artifactDir,
              containerName,
              networkName,
              launchGeneration,
              broker,
              artifactDir,
              createContainer: () =>
                this.createContainerForLaunch({
                  sessionId: params.sessionId,
                  launchGeneration,
                  launchToken,
                  containerName,
                  dockerRunArgs: dockerArgs,
                }),
              cleanupContainerOnly: () =>
                this.reapSessionContainer(params.sessionId, launchGeneration, {
                  expectedToken: launchToken,
                  fallbackContainerName: containerName,
                }),
              clearContainerNameForRetry: () =>
                this.removeContainerAndWait(containerName, 5_000),
            };
          }

          // Local non-Docker host fallback (hermetic unit/E2E tests & local dev
          // without live kind container): strictly scrubbed env, isolated temp
          // $HOME (never host user's $HOME), `0555` deny-shims, `DEBUG` trap +
          // out-of-band Unix socket broker!
          const isolatedHome = join(artifactDir, 'home');
          mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
          const denyShimDir = join(artifactDir, 'bin');
          writeDenyShims(denyShimDir, hostBrokerSocket, brokerToken);

          const rcFilePath = join(artifactDir, 'bashrc');
          const rcContent = examShellBootstrap({
            clusterName,
            kubeconfig: params.kubeconfig,
            kubectlBinary: params.kubectlBinary,
            rcFilePath,
            sandboxBroker: {
              socketPath: hostBrokerSocket,
              token: brokerToken,
              denyShimDir,
              context: 'workstation',
            },
          });
          writeFileSync(rcFilePath, `${rcContent}\n`, { encoding: 'utf8', mode: 0o600 });
          chmodSync(rcFilePath, 0o600);

          const extraBinDirs: string[] = [];
          if (params.kubectlBinary && params.kubectlBinary.includes('/')) {
            extraBinDirs.push(dirname(params.kubectlBinary));
          }
          const env = buildSanitizedTerminalEnv({
            clusterName,
            kubeconfig: params.kubeconfig,
            home: isolatedHome,
            denyShimDir,
            extraBinDirs,
          });

          const confinedWorkspace = confineHostWorkspacePath(params.hostWorkspaceDir);
          state.active = false;
          state.broker = broker;
          state.artifactDir = artifactDir;
          state.workspaceRoot = confinedWorkspace ?? isolatedHome;

          return {
            mode: 'host',
            shell: '/bin/bash',
            args: ['--rcfile', rcFilePath, '-i'],
            env,
            cwd: confinedWorkspace ?? isolatedHome,
            launchGeneration,
            broker,
            artifactDir,
            cleanupContainerOnly: () =>
              this.reapSessionContainer(params.sessionId, launchGeneration, {
                expectedToken: launchToken,
              }),
          };
        } catch (err) {
          if (
            state.launchGeneration === launchGeneration &&
            !state.active &&
            (this.pendingLaunchCounts.get(params.sessionId) ?? 0) === 0
          ) {
            this.reservedContainerSlots.delete(params.sessionId);
          }
          state.cachedImage = null;
          state.cachedControlPlaneIp = undefined;
          state.networkConnectedControlPlane = false;
          await broker.close().catch(() => {});
          this.cleanupArtifactDir(artifactDir);
          if (err instanceof SandboxCapacityError || err instanceof SandboxUnavailableError) {
            throw err;
          }
          throw new SandboxUnavailableError(err instanceof Error ? err.message : String(err));
        }
      });
    } catch (err) {
      decrementPending();
      if (
        reservedHere &&
        !this.sessions.get(params.sessionId)?.active &&
        (this.pendingLaunchCounts.get(params.sessionId) ?? 0) === 0
      ) {
        this.reservedContainerSlots.delete(params.sessionId);
      }
      throw err;
    } finally {
      decrementPending();
    }
  }

  /** Capture only regular files below the sandbox's learner workspace. */
  async captureWorkspace(sessionId: string, labNumber: number): Promise<WorkspaceSnapshot> {
    // Preview terminals use a virtual `/preview-workspace/...` cwd and never
    // launch a managed sandbox. Keep the Drive handoff in the same bounded,
    // session-scoped snapshot store used after normal terminal transport
    // cleanup instead of treating the virtual path as a host directory.
    if (this.previewMockRunner) {
      const retained = this.retainedWorkspaceSnapshots.get(sessionId);
      if (retained) {
        const files = retained.files.filter((file) => file.labNumber === labNumber);
        return { files, revision: workspaceRevision(files), updatedAt: retained.updatedAt };
      }
      const snapshot: WorkspaceSnapshot = {
        revision: workspaceRevision([]),
        updatedAt: new Date().toISOString(),
        files: [],
      };
      this.retainedWorkspaceSnapshots.set(sessionId, snapshot);
      return snapshot;
    }
    const retained = this.retainedWorkspaceSnapshots.get(sessionId);
    const state = await this.waitForWorkspaceState(sessionId);
    if (!state || !state.workspaceRoot || (!state.active && state.artifactDir === null)) {
      if (retained) return retained;
      throw new SandboxUnavailableError('Terminal workspace is not ready');
    }
    if (!state.usedContainer) {
      const snapshot = captureWorkspaceDirectory(state.workspaceRoot, labNumber);
      this.retainedWorkspaceSnapshots.set(sessionId, snapshot);
      return snapshot;
    }
    const workspaceSubpath = state.workspaceSubpath;
    const workspaceDir = workspaceSubpath ? `/workspace/${workspaceSubpath}` : '/workspace';
    const script = [
      'set -e',
      `root=${shellQuote(workspaceDir)}`,
      'mkdir -p -- "$root"',
      'find "$root" -xdev -type f -print0 | while IFS= read -r -d "" file; do',
      '  rel=${file#"$root"/}',
      '  path=$(printf %s "$rel" | base64 | tr -d "\\n")',
      '  meta=$(stat -c "%a\\t%Y" "$file")',
      '  mode=${meta%%$"\\t"*}',
      '  epoch=${meta#*$"\\t"}',
      '  content=$(base64 "$file" | tr -d "\\n")',
      '  printf "%s\\t%s\\t%s\\t%s\\n" "$path" "$mode" "$epoch" "$content"',
      'done',
    ].join('\n');
    // The terminal WebSocket handshake can win the race with Docker's final
    // transition to `running` (notably on Docker Desktop).  Keep the workspace
    // handoff bounded and retry the harmless read rather than turning a
    // transient container-state race into an empty Drive snapshot.
    let result: Awaited<ReturnType<CommandRunner['run']>> | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      result = await this.runner.run('docker', ['exec', state.containerName, '/bin/bash', '-lc', script], { timeoutMs: 15_000 });
      if (result.code === 0) break;
      if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
    if (!result) throw new SandboxUnavailableError('Could not capture terminal workspace');
    if (result.code !== 0) throw new SandboxUnavailableError('Could not capture terminal workspace');
    const files: WorkspaceFileRecord[] = [];
    for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
      const parts = line.split('\t');
      if (parts.length !== 4) throw new SandboxUnavailableError('Terminal workspace capture was malformed');
      const path = Buffer.from(parts[0]!, 'base64').toString('utf8');
      const epoch = Number(parts[2]);
      // `stat -c %a` emits permissions as octal text (e.g. `600`), while the
      // workspace record stores the numeric mode used by chmod (0o600).
      const row = validateWorkspaceFileRecord({ labNumber, path, contentBase64: parts[3], sha256: createHash('sha256').update(Buffer.from(parts[3]!, 'base64')).digest('hex'), mode: Number.parseInt(parts[1]!, 8), modifiedAt: new Date(epoch * 1000).toISOString() }, labNumber);
      files.push(row);
    }
    const snapshot = { files, revision: workspaceRevision(files), updatedAt: new Date().toISOString() };
    this.retainedWorkspaceSnapshots.set(sessionId, snapshot);
    return snapshot;
  }

  /** Restore validated workspace files atomically into an active sandbox. */
  async restoreWorkspace(sessionId: string, labNumber: number, files: readonly WorkspaceFileRecord[]): Promise<void> {
    if (this.previewMockRunner) {
      const valid = files.map((file) => validateWorkspaceFileRecord(file, labNumber));
      const other = (this.retainedWorkspaceSnapshots.get(sessionId)?.files ?? []).filter((file) => file.labNumber !== labNumber);
      const merged = [...other, ...valid].sort((a, b) => a.path.localeCompare(b.path));
      this.retainedWorkspaceSnapshots.set(sessionId, {
        revision: workspaceRevision(merged),
        updatedAt: new Date().toISOString(),
        files: merged,
      });
      return;
    }
    const recovered = this.recoveredWorkspaceSnapshots.get(sessionId);
    const restoreFiles = files.length === 0 && recovered
      ? recovered.files.filter((file) => file.labNumber === labNumber)
      : files;
    const state = await this.waitForWorkspaceState(sessionId);
    if (!state || !state.workspaceRoot) throw new SandboxUnavailableError('Terminal workspace is not ready');
    const workspaceSubpath = state.workspaceSubpath;
    const legacyPrefix = workspaceSubpath ? `${workspaceSubpath}/` : '';
    const valid = restoreFiles.map((file) => {
      const normalized = workspaceSubpath && file.path.startsWith(legacyPrefix)
        ? { ...file, path: file.path.slice(legacyPrefix.length) }
        : file;
      return validateWorkspaceFileRecord(normalized, labNumber);
    });
    if (!state.usedContainer) {
      restoreWorkspaceDirectory(state.workspaceRoot, valid);
      if (recovered) this.recoveredWorkspaceSnapshots.delete(sessionId);
      return;
    }
    const input = valid.map((file) => [Buffer.from(file.path).toString('base64'), file.mode.toString(8), file.contentBase64].join('\t')).join('\n') + (valid.length ? '\n' : '');
    // Stage validated files inside the allowlisted workspace, then clear only
    // regular files/empty directories with `find -delete`. This avoids raw
    // recursive rm (which the command safety layer rejects) and ensures an
    // invalid/incomplete input fails before the existing workspace is touched.
    const workspaceDir = workspaceSubpath ? `/workspace/${workspaceSubpath}` : '/workspace';
    const script = [
      'set -euo pipefail',
      `root=${shellQuote(workspaceDir)}`,
      'mkdir -p -- "$root"',
      'stage=/workspace/.cka-restore-$$',
      'mkdir -m 700 -- "$stage"',
      'cleanup_stage() { if [ -d "$stage" ]; then find "$stage" -depth -type f -delete; find "$stage" -depth -type d -empty -delete; fi; }',
      'trap cleanup_stage EXIT',
      "while IFS=$'\\t' read -r path mode content; do",
      '  [ -n "$path" ] || continue',
      '  rel=$(printf %s "$path" | base64 -d)',
      '  case "$rel" in /*|*../*|../*) exit 78 ;; esac',
      '  target=$stage/$rel',
      '  mkdir -p "$(dirname "$target")"',
      '  printf %s "$content" | base64 -d > "$target"',
      '  chmod "$mode" "$target"',
      'done',
      'find "$root" -mindepth 1 -xdev ! -path "$stage" ! -path "$stage/*" ! -type f ! -type d | grep -q . && exit 78 || true',
      'find "$root" -mindepth 1 -xdev ! -path "$stage" ! -path "$stage/*" -depth -type f -delete',
      'find "$root" -mindepth 1 -xdev ! -path "$stage" ! -path "$stage/*" -depth -type d -empty -delete',
      'find "$stage" -mindepth 1 -type f -print0 | while IFS= read -r -d "" file; do',
      '  rel=${file#"$stage"/}',
      '  target=$root/$rel',
      '  mkdir -p "$(dirname "$target")"',
      '  mv -- "$file" "$target"',
      'done',
      'mkdir -p -- "$root"',
      'find "$stage" -depth -type d -empty -delete',
      ...(workspaceSubpath ? [] : [
        // The mounted kubeconfig lives outside the wiped workspace. Restore it
        // only for the legacy root workspace, and never follow learner symlinks
        // or replace a non-regular destination.
        `if [ -f ${shellQuote(SANDBOX_CONTAINER_KUBECONFIG)} ] && [ ! -L "$root/.kube" ] && [ ! -L "$root/.kube/config" ]; then`,
        '  mkdir -p -- "$root/.kube"',
        '  if [ -e "$root/.kube/config" ] && [ ! -f "$root/.kube/config" ]; then exit 78; fi',
        '  if [ ! -e "$root/.kube/config" ] || [ ! -s "$root/.kube/config" ]; then umask 077; cp -- ' + shellQuote(SANDBOX_CONTAINER_KUBECONFIG) + ' "$root/.kube/config"; fi',
        '  chmod 600 "$root/.kube/config"',
        '  [ -f "$root/.kube/config" ] && [ -r "$root/.kube/config" ] || exit 78',
        'fi',
      ]),
    ].join('\n');
    let result: Awaited<ReturnType<CommandRunner['run']>> | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      result = await this.runner.run('docker', ['exec', '-i', state.containerName, '/bin/bash', '-lc', script], { stdin: input, timeoutMs: 15_000 });
      if (result.code === 0) break;
      if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
    if (!result) throw new SandboxUnavailableError('Could not restore terminal workspace');
    if (result.code !== 0) throw new SandboxUnavailableError('Could not restore terminal workspace');
    if (recovered) this.recoveredWorkspaceSnapshots.delete(sessionId);
  }

  previewWorkspace(sessionId: string, labNumber: number): PreviewWorkspaceAdapter | undefined {
    if (!this.previewMockRunner) return undefined;
    const current = new Map((this.retainedWorkspaceSnapshots.get(sessionId)?.files ?? []).filter((f) => f.labNumber === labNumber).map((f) => [f.path, f]));
    const commit = (): void => {
      const other = (this.retainedWorkspaceSnapshots.get(sessionId)?.files ?? []).filter((f) => f.labNumber !== labNumber);
      const files = [...other, ...current.values()].sort((a, b) => a.path.localeCompare(b.path));
      this.retainedWorkspaceSnapshots.set(sessionId, { files, revision: workspaceRevision(files), updatedAt: new Date().toISOString() });
    };
    const validPath = (path: string): string => normalizeWorkspacePath(path);
    return {
      list: () => [...current.keys()].sort(),
      read: (path) => current.get(validPath(path)) ? Buffer.from(current.get(validPath(path))!.contentBase64, 'base64').toString() : null,
      write: (path, content, append = false) => {
        const safe = validPath(path); const prior = current.get(safe); const old = prior ? Buffer.from(prior.contentBase64, 'base64').toString() : '';
        const body = append ? old + content : content; const b64 = Buffer.from(body).toString('base64');
        current.set(safe, { labNumber, path: safe, contentBase64: b64, sha256: createHash('sha256').update(body).digest('hex'), mode: 0o600, modifiedAt: new Date().toISOString() }); commit();
      },
      touch: (path) => { const safe = validPath(path); if (!current.has(safe)) { const b64 = ''; current.set(safe, { labNumber, path: safe, contentBase64: b64, sha256: createHash('sha256').update('').digest('hex'), mode: 0o600, modifiedAt: new Date().toISOString() }); commit(); } },
    };
  }

  /**
   * The HTTP restore follows the terminal WS handshake, while launch cleanup
   * and reconnects are serialized on a separate queue. Give that handoff a
   * short bounded window to publish the sandbox state before declaring the
   * workspace unavailable. This avoids a false 503 on a healthy new session
   * without leaving retry/leave requests hanging.
   */
  private async waitForWorkspaceState(sessionId: string): Promise<SessionSandboxState | undefined> {
    const deadline = Date.now() + 5_000;
    let state = this.sessions.get(sessionId);
    // A backend restart clears the in-memory manager state while the durable
    // session and its managed Docker sandbox may still be alive. Reattach only
    // after verifying the deterministic container's ownership labels; never
    // trust a same-name container without both sandbox and session labels.
    while (Date.now() < deadline) {
      if (state?.workspaceRoot && (!state.usedContainer || state.workspaceReady || await this.isWorkspaceContainerRunning(state))) {
        return state;
      }
      const recovered = await this.recoverExistingContainerState(sessionId);
      if (recovered && (!state || !state.workspaceRoot)) state = recovered;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      state = this.sessions.get(sessionId);
    }
    return state;
  }

  /** A launch publishes its workspace root before Docker create/start completes. */
  private async isWorkspaceContainerRunning(state: SessionSandboxState): Promise<boolean> {
    const result = await this.runner.run(
      'docker',
      ['inspect', '--format', '{{.State.Running}}', state.containerName],
      { timeoutMs: 4_000 },
    ).catch(() => null);
    return result?.code === 0 && result.stdout.trim() === 'true';
  }

  private async recoverExistingContainerState(
    sessionId: string,
    workspaceSubpath?: string,
  ): Promise<SessionSandboxState | undefined> {
    // Backend restarts can leave a valid labeled sandbox behind even when its
    // deterministic name is no longer the only usable lookup key (for example
    // after Docker recreated/renamed the container). Discover running labeled
    // candidates first so recovery captures the real /workspace before launch
    // is allowed to replace anything. Keep the name lookup as a compatibility
    // fallback for older Docker/test implementations without `ps` output.
    const listed = await this.runner.run(
      'docker',
      [
        'ps',
        '-q',
        '--filter',
        'status=running',
        '--filter',
        `label=${SANDBOX_LABEL_KEY}=${SANDBOX_LABEL_VALUE}`,
        '--filter',
        `label=${SANDBOX_SESSION_LABEL_KEY}=${sessionId}`,
      ],
      { timeoutMs: 4_000 },
    ).catch(() => null);
    const candidates = listed?.code === 0
      ? listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(isSafeDockerToken)
      : [];
    const deterministicName = sandboxContainerNameFor(sessionId);
    if (candidates.length === 0) candidates.push(deterministicName);

    let containerName: string | undefined;
    for (const candidate of candidates) {
      const result = await this.runner.run(
        'docker',
        [
          'inspect',
          '--format',
          '{{index .Config.Labels "cka.sandbox"}}\t{{index .Config.Labels "cka.session"}}\t{{.State.Running}}',
          candidate,
        ],
        { timeoutMs: 4_000 },
      ).catch(() => null);
      if (!result || result.code !== 0) continue;
      const [sandboxLabel, ownerLabel, running] = result.stdout.trim().split('\t');
      if (sandboxLabel === SANDBOX_LABEL_VALUE && ownerLabel === sessionId && running === 'true') {
        containerName = candidate;
        break;
      }
    }
    if (!containerName && !candidates.includes(deterministicName)) {
      const result = await this.runner.run(
        'docker',
        [
          'inspect',
          '--format',
          '{{index .Config.Labels "cka.sandbox"}}\t{{index .Config.Labels "cka.session"}}\t{{.State.Running}}',
          deterministicName,
        ],
        { timeoutMs: 4_000 },
      ).catch(() => null);
      if (result?.code === 0) {
        const [sandboxLabel, ownerLabel, running] = result.stdout.trim().split('\t');
        if (sandboxLabel === SANDBOX_LABEL_VALUE && ownerLabel === sessionId && running === 'true') {
          containerName = deterministicName;
        }
      }
    }
    if (!containerName) return undefined;
    const state: SessionSandboxState = {
      sessionId,
      clusterName: '',
      containerName,
      networkName: null,
      networkConnectedControlPlane: false,
      cachedImage: null,
      cachedControlPlaneIp: undefined,
      launchGeneration: 0,
      launchToken: Symbol(`sandbox-recovered-${sessionId}`),
      usedContainer: true,
      createdContainerIds: new Set<string>(),
      active: true,
      broker: null,
      artifactDir: null,
      idleTimer: null,
      workspaceRoot: '/workspace',
      workspaceSubpath: workspaceSubpath ? assertValidWorkspaceSubpath(workspaceSubpath) : undefined,
      workspaceReady: true,
    };
    this.sessions.set(sessionId, state);
    this.reservedContainerSlots.add(sessionId);
    return state;
  }

  private async reapSessionContainerInternal(
    sessionId: string,
    expectedGeneration: number | undefined,
    preserveSlot: boolean,
    options: {
      expectedToken?: symbol;
      forceRemoveContainer?: boolean;
      fallbackContainerName?: string;
    } = {},
  ): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      if (!preserveSlot) this.reservedContainerSlots.delete(sessionId);
      if (options.fallbackContainerName) {
        await this.removeContainerAndWait(options.fallbackContainerName, 5_000);
      }
      return;
    }
    // SRE P0-3: Ignore stale cleanup callbacks from superseded WS/PTY generations!
    if (expectedGeneration !== undefined && state.launchGeneration !== expectedGeneration) {
      return;
    }
    if (options.expectedToken !== undefined && state.launchToken !== options.expectedToken) {
      return;
    }

    this.clearIdleTimer(state);

    const wasActive = state.active;
    state.active = false;
    const keepSlot = preserveSlot || (this.pendingLaunchCounts.get(sessionId) ?? 0) > 0;
    if (!keepSlot) {
      this.reservedContainerSlots.delete(sessionId);
    }

    const artifactDir = state.artifactDir;
    state.artifactDir = null;

    const broker = state.broker;
    state.broker = null;
    if (broker) {
      await broker.close().catch(() => {});
    }

    const createdIds = [...state.createdContainerIds];
    state.createdContainerIds.clear();
    if (wasActive || (options.forceRemoveContainer && state.usedContainer)) {
      await this.removeContainerAndWait(state.containerName);
      for (const id of createdIds) {
        if (id && id !== state.containerName) {
          await this.removeContainerAndWait(id, 5_000);
        }
      }
      if (options.forceRemoveContainer) {
        await this.reapContainersBySessionLabel(sessionId, 5_000);
      }
    }

    this.cleanupArtifactDir(artifactDir);
  }

  /**
   * Force-reap a session's active sandbox container & broker (called on WS
   * close, `1008` policy/lockout disconnect, idle TTL expiry, and session
   * pause). When `expectedGeneration` is provided, no-ops if a newer launch
   * generation has already superseded that connection (`SRE P0-3`).
   */
  async reapSessionContainer(
    sessionId: string,
    expectedGeneration?: number,
    options: { expectedToken?: symbol; fallbackContainerName?: string } = {},
  ): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (
      state &&
      ((expectedGeneration !== undefined && state.launchGeneration !== expectedGeneration) ||
        (options.expectedToken !== undefined && state.launchToken !== options.expectedToken))
    ) {
      return;
    }
    await this.runSerializedForSession(sessionId, async () => {
      await this.reapSessionContainerInternal(sessionId, expectedGeneration, false, options);
    });
  }

  /**
   * Full session teardown (called on session destroy/delete/cluster removal):
   * 1. Unconditionally force-reap session containers (by deterministic name,
   *    tracked container IDs, and `cka.sandbox=terminal` + `cka.session` label)
   *    & close broker, even when `state.active` was already cleared.
   * 2. Disconnect `${clusterName}-control-plane` (`docker network disconnect -f`)
   *    BEFORE calling bounded-retry `docker network rm` (`SRE` Requirement #2).
   */
  async teardownSessionSandbox(sessionId: string): Promise<void> {
    await this.runSerializedForSession(sessionId, async () => {
      const state = this.sessions.get(sessionId);
      if (!state) {
        if ((this.pendingLaunchCounts.get(sessionId) ?? 0) === 0) {
          this.reservedContainerSlots.delete(sessionId);
        }
        return;
      }

      await this.reapSessionContainerInternal(sessionId, undefined, false, {
        forceRemoveContainer: true,
      });

      const netName = state.networkName;
      state.networkName = null;
      state.cachedImage = null;
      state.cachedControlPlaneIp = undefined;
      state.networkConnectedControlPlane = false;
      this.sessions.delete(sessionId);
      if ((this.pendingLaunchCounts.get(sessionId) ?? 0) === 0) {
        this.reservedContainerSlots.delete(sessionId);
      }
      this.retainedWorkspaceSnapshots.delete(sessionId);
      this.recoveredWorkspaceSnapshots.delete(sessionId);

      if (netName) {
        const cpContainer = `${state.clusterName}-control-plane`;
        await this.runner
          .run('docker', ['network', 'disconnect', '-f', netName, cpContainer], { timeoutMs: 8_000 })
          .catch(() => {});
        await this.removeNetworkAndWait(netName, 8_000);
      }
    });
  }

  /**
   * Clean up all active session sandboxes and sweep any labeled orphan
   * containers/networks (called on server `onClose`).
   */
  async close(): Promise<void> {
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      await this.teardownSessionSandbox(id).catch(() => {});
    }
    if (this.sweepOnClose && !this.previewMockRunner) {
      await sweepOrphanedTerminalSandboxes(this.runner).catch(() => {});
    }
    if (
      this.resolvedRuntimeDir &&
      !this.previewMockRunner &&
      isDedicatedSandboxRuntimeDir(
        this.resolvedRuntimeDir,
        this.env,
        this.mandatoryContainer,
        tmpdir,
        realpathSync,
        this.platform,
      )
    ) {
      sweepOrphanedSandboxArtifacts(this.resolvedRuntimeDir);
    }
  }
}
