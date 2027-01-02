import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import { loadContent } from '../src/content.ts';
import { MetricsRegistry, type WsRejectionReason } from '../src/observability.ts';
import {
  TERMINAL_MAX_PAYLOAD_BYTES,
  TERMINAL_WS_MESSAGE_BURST,
  buildServer,
} from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import { createProcessRunner, type CommandResult, type CommandRunner } from '../src/shell.ts';
import type { ServerTerminalFrame } from '../src/terminalPolicy.ts';
import {
  SandboxUnavailableError,
  SANDBOX_CREATE_TIMEOUT_MS,
  TerminalSandboxManager,
  isSafeDockerToken,
  sandboxContainerNameFor,
  sandboxNetworkNameFor,
} from '../src/terminalSandbox.ts';
import { labWorkspaceSubpath, resolveWorkspaceRoot } from '../src/workspace.ts';
import { workspaceRevision } from '../src/sync/workspace.ts';
import { createPreviewMockPty, type PreviewWorkspaceAdapter } from '../src/previewMockRunner.ts';
import { createTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';
import { makeFakePty } from './topology/acceptance-fixtures.ts';

const MINIMAL_KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
- name: kind-cka-lifecycle
  cluster:
    server: https://127.0.0.1:6443
contexts:
- name: kind-cka-lifecycle
  context:
    cluster: kind-cka-lifecycle
    user: kind-cka-lifecycle
current-context: kind-cka-lifecycle
users:
- name: kind-cka-lifecycle
  user: {}
`;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  timeoutMs = 15_000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(stepMs);
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function sumWsRejections(promText: string): number {
  let total = 0;
  for (const line of promText.split('\n')) {
    const m = /^cka_ws_terminal_rejections_total\{[^}]*\}\s+([0-9.eE+-]+)$/.exec(line);
    if (m && m[1]) total += Number(m[1]);
  }
  return total;
}

test('retains the last workspace snapshot across terminal transport cleanup for final Drive sync', async () => {
  const rt = createTestSandboxRuntimeDir('workspace-retain-');
  const kubeconfig = join(rt.dir, 'kc.yaml');
  writeFileSync(kubeconfig, MINIMAL_KUBECONFIG, 'utf8');
  const sessionId = 'sess-workspace-retain';
  const workspaceDir = join(resolveWorkspaceRoot(), `retain-${Date.now()}`);
  mkdirSync(workspaceDir, { recursive: true });
  const manager = new TerminalSandboxManager({
    env: { CKA_TERMINAL_SANDBOX_MODE: 'host' },
    tempBaseDir: rt.dir,
  });

  try {
    await manager.prepareLaunch({
      sessionId,
      clusterName: 'cka-retain01',
      kubeconfig,
      hostWorkspaceDir: workspaceDir,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    const restoredContent = Buffer.from('restored before terminal use\n').toString('base64');
    await manager.restoreWorkspace(sessionId, 12, [{
      labNumber: 12,
      path: 'round-trip.txt',
      contentBase64: restoredContent,
      sha256: createHash('sha256').update(Buffer.from(restoredContent, 'base64')).digest('hex'),
      mode: 0o600,
      modifiedAt: new Date().toISOString(),
    }]);
    assert.equal(readFileSync(join(workspaceDir, 'round-trip.txt'), 'utf8'), 'restored before terminal use\n');
    writeFileSync(join(workspaceDir, 'lab-12.txt'), 'persist me\n', 'utf8');

    const captured = await manager.captureWorkspace(sessionId, 12);
    await manager.reapSessionContainer(sessionId);
    const afterTransportClose = await manager.captureWorkspace(sessionId, 12);

    assert.deepEqual(afterTransportClose, captured);
    assert.equal(afterTransportClose.files[0]?.path, 'lab-12.txt');
    manager.clearRetainedWorkspaceSnapshot(sessionId);
    await assert.rejects(
      () => manager.captureWorkspace(sessionId, 12),
      (error: unknown) => error instanceof SandboxUnavailableError,
    );
  } finally {
    await manager.close();
    rmSync(workspaceDir, { recursive: true, force: true });
    rt.cleanup();
  }
});

test('CBB-51: retries a transient Docker network connect exit -1 without falling back to host workspace', async () => {
  const rt = createTestSandboxRuntimeDir('workspace-network-retry-');
  const kubeconfig = join(rt.dir, 'kc.yaml');
  writeFileSync(kubeconfig, MINIMAL_KUBECONFIG, 'utf8');
  const calls: string[][] = [];
  let connectAttempts = 0;
  const runner: CommandRunner = {
    async run(_command, args): Promise<CommandResult> {
      calls.push([...args]);
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      if (args[0] === 'network' && args[1] === 'inspect') return { code: 0, stdout: 'network-id\n', stderr: '' };
      if (args[0] === 'network' && args[1] === 'connect') {
        connectAttempts += 1;
        return connectAttempts === 1 ? { code: -1, stdout: '', stderr: '' } : { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2]?.includes('.NetworkSettings.Networks')) return { code: 0, stdout: '172.20.0.2\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({
    env: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_TERMINAL_SANDBOX_IMAGE: 'kindest/node:v1.35.1' },
    runner,
    tempBaseDir: rt.dir,
  });
  try {
    const launch = await manager.prepareLaunch({
      sessionId: 'sess-cbb-51',
      clusterName: 'cka-cbb51',
      kubeconfig,
      workspaceLabNumber: 1,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.equal(launch.mode, 'container');
    assert.equal(connectAttempts, 2);
    assert.equal(calls.filter((args) => args[0] === 'network' && args[1] === 'connect').length, 2);
  } finally {
    await manager.close();
    rt.cleanup();
  }
});

test('preview virtual terminals retain Drive workspace snapshots without a managed sandbox state', async () => {
  const manager = new TerminalSandboxManager({
    env: { CKA_TERMINAL_SANDBOX_MODE: 'host' },
    previewMockRunner: true,
  });
  const sessionId = 'preview-workspace-session';
  const contentBase64 = Buffer.from('persisted in Drive\n').toString('base64');
  const file = {
    labNumber: 1,
    path: 'lab-1.txt',
    contentBase64,
    sha256: createHash('sha256').update(Buffer.from(contentBase64, 'base64')).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };

  try {
    await manager.restoreWorkspace(sessionId, 1, [file]);
    const captured = await manager.captureWorkspace(sessionId, 1);
    assert.deepEqual(captured.files, [file]);
    assert.equal(captured.revision, workspaceRevision([file]));
    manager.clearRetainedWorkspaceSnapshot(sessionId);
    assert.deepEqual((await manager.captureWorkspace(sessionId, 1)).files, []);
  } finally {
    await manager.close();
  }
});

test('preview PTY writes session-scoped virtual files that capture and restore across terminal reopen', async () => {
  const manager = new TerminalSandboxManager({
    env: { CKA_TERMINAL_SANDBOX_MODE: 'host' },
    previewMockRunner: true,
  });
  const sessionId = 'preview-pty-round-trip';
  const outputs: string[] = [];
  const connect = async (): Promise<ReturnType<typeof createPreviewMockPty> extends Promise<infer T> ? T : never> => {
    const pty = await createPreviewMockPty(
      { shell: 'preview-mock', args: [], env: { CKA_CLUSTER: 'cka-preview' }, cwd: '/preview-workspace/lab-01-pod-basics' },
      manager.previewWorkspace(sessionId, 1) as PreviewWorkspaceAdapter,
    );
    pty.onData((chunk) => outputs.push(chunk));
    return pty;
  };

  try {
    const first = await connect();
    first.write('touch nested/empty.txt\r');
    first.write("echo hello > nested/file.txt\r");
    first.write("echo -n world >> nested/file.txt\r");
    first.write("printf '!' >> nested/file.txt\r");
    first.write('touch /absolute.txt\r');
    first.write('cat ../escape.txt\r');
    first.write('echo bad > one > two\r');
    first.write('cat nested/file.txt\r');
    first.write('ls\r');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(outputs.join(''), /hello\r\nworld!/);
    assert.match(outputs.join(''), /touch: invalid path/);
    assert.match(outputs.join(''), /cat: unsupported path/);
    assert.match(outputs.join(''), /echo: unsupported syntax/);
    assert.match(outputs.join(''), /nested\/empty\.txt/);
    assert.match(outputs.join(''), /nested\/file\.txt/);
    first.kill();

    const captured = await manager.captureWorkspace(sessionId, 1);
    const file = captured.files.find((entry) => entry.path === 'nested/file.txt');
    assert.ok(file);
    assert.equal(Buffer.from(file.contentBase64, 'base64').toString(), 'hello\nworld!');
    assert.equal(captured.files.find((entry) => entry.path === 'nested/empty.txt')?.contentBase64, '');
    manager.clearRetainedWorkspaceSnapshot(sessionId);
    await manager.restoreWorkspace(sessionId, 1, captured.files);

    outputs.length = 0;
    const reopened = await connect();
    reopened.write('cat nested/file.txt\r');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(outputs.join(''), /hello\r\nworld!\r\n/);
    reopened.kill();
  } finally {
    await manager.close();
  }
});

test('reattaches a surviving managed sandbox after backend state loss before Drive restore', async () => {
  const sessionId = 'sess-restart-recovery';
  const fileContent = Buffer.from('restored after restart\n');
  const contentBase64 = fileContent.toString('base64');
  const file = {
    labNumber: 1,
    path: 'restart.txt',
    contentBase64,
    sha256: createHash('sha256').update(fileContent).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };
  const calls: string[][] = [];
  let restoreInput = '';
  const runner: CommandRunner = {
    async run(_command, args, options): Promise<CommandResult> {
      calls.push([...args]);
      if (args[0] === 'exec' && args.includes('-i')) restoreInput = options?.stdin ?? '';
      if (args[0] === 'inspect' && args[1] === '--format') {
        return { code: 0, stdout: `terminal\t${sessionId}\ttrue\n`, stderr: '' };
      }
      if (args[0] === 'exec' && args.includes('-i')) {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'exec') {
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({
    runner,
    env: { CKA_TERMINAL_SANDBOX_MODE: 'container' },
  });
  try {
    await manager.restoreWorkspace(sessionId, 1, [file]);
    assert.ok(calls.some((args) => args[0] === 'inspect' && args.at(-1) === 'cka-sbx-sess-restart-recovery'));
    assert.match(restoreInput, /cmVzdGFydC50eHQ=/);
  } finally {
    await manager.close();
  }
});

test('captures an actual workspace file from a running labeled survivor before replacement cleanup', async () => {
  const sessionId = 'sess-labeled-survivor';
  const content = Buffer.from('survived backend restart\n');
  const encodedPath = Buffer.from('from-survivor.txt').toString('base64');
  const encodedContent = content.toString('base64');
  const calls: string[] = [];
  const runner: CommandRunner = {
    async run(_command, args): Promise<CommandResult> {
      if (args[0] === 'ps') {
        calls.push('ps');
        return { code: 0, stdout: 'survivor-id\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[1] === '--format') {
        calls.push('inspect');
        return { code: 0, stdout: `terminal\t${sessionId}\ttrue\n`, stderr: '' };
      }
      if (args[0] === 'exec') {
        calls.push('exec');
        return { code: 0, stdout: `${encodedPath}\t600\t1735550000\t${encodedContent}\n`, stderr: '' };
      }
      if (args[0] === 'rm' && args[1] === '-f') {
        calls.push('rm');
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({ runner, env: { CKA_TERMINAL_SANDBOX_MODE: 'container' } });
  try {
    const recover = (manager as unknown as { recoverExistingContainerState: (id: string) => Promise<unknown> }).recoverExistingContainerState;
    assert.ok(await recover.call(manager, sessionId));
    const captured = await manager.captureWorkspace(sessionId, 1);
    assert.equal(captured.files.length, 1);
    assert.equal(captured.files[0]?.path, 'from-survivor.txt');
    assert.equal(Buffer.from(captured.files[0]!.contentBase64, 'base64').toString(), 'survived backend restart\n');
    await manager.reapSessionContainer(sessionId);
    assert.ok(calls.indexOf('exec') >= 0 && calls.indexOf('exec') < calls.indexOf('rm'), `capture must precede replacement cleanup: ${calls.join(',')}`);
  } finally {
    await manager.close();
  }
});

test('restores a file recovered from surviving /workspace when Drive has no files', async () => {
  const sessionId = 'sess-recovered-workspace-file';
  const root = mkdtempSync(join(tmpdir(), 'cka-recovered-workspace-'));
  const content = Buffer.from('created under /workspace\n');
  const file = {
    labNumber: 1,
    path: 'created.txt',
    contentBase64: content.toString('base64'),
    sha256: createHash('sha256').update(content).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };
  const manager = new TerminalSandboxManager({ env: { CKA_TERMINAL_SANDBOX_MODE: 'host' } });
  try {
    const internals = manager as unknown as {
      sessions: Map<string, { workspaceRoot: string; usedContainer: boolean; active: boolean; artifactDir: string | null }>;
      recoveredWorkspaceSnapshots: Map<string, { files: typeof file[]; revision: string; updatedAt: string }>;
    };
    internals.sessions.set(sessionId, { workspaceRoot: root, usedContainer: false, active: true, artifactDir: null });
    internals.recoveredWorkspaceSnapshots.set(sessionId, {
      files: [file],
      revision: workspaceRevision([file]),
      updatedAt: new Date().toISOString(),
    });

    await manager.restoreWorkspace(sessionId, 1, []);
    assert.equal(readFileSync(join(root, 'created.txt'), 'utf8'), 'created under /workspace\n');
  } finally {
    await manager.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('reattaches when an existing sandbox record lost its workspace root', async () => {
  const sessionId = 'sess-missing-workspace-root';
  const fileContent = Buffer.from('recovered root\n');
  const file = {
    labNumber: 1,
    path: 'root-recovery.txt',
    contentBase64: fileContent.toString('base64'),
    sha256: createHash('sha256').update(fileContent).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };
  let inspectCalls = 0;
  let restoreInput = '';
  const runner: CommandRunner = {
    async run(_command, args, options): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[1] === '--format') {
        inspectCalls += 1;
        return { code: 0, stdout: `terminal\t${sessionId}\ttrue\n`, stderr: '' };
      }
      if (args[0] === 'exec' && args.includes('-i')) restoreInput = options?.stdin ?? '';
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({ runner, env: { CKA_TERMINAL_SANDBOX_MODE: 'container' } });
  try {
    const sessions = (manager as unknown as { sessions: Map<string, { workspaceRoot?: string }> }).sessions;
    sessions.set(sessionId, { workspaceRoot: undefined });
    await manager.restoreWorkspace(sessionId, 1, [file]);
    assert.equal(inspectCalls, 1);
    assert.match(restoreInput, /cm9vdC1yZWNvdmVyeS50eHQ=/);
  } finally {
    await manager.close();
  }
});

test('retries label-verified reattachment while a surviving container is still appearing', async () => {
  const sessionId = 'sess-delayed-recovery';
  const fileContent = Buffer.from('delayed recovery\n');
  const file = {
    labNumber: 1,
    path: 'delayed.txt',
    contentBase64: fileContent.toString('base64'),
    sha256: createHash('sha256').update(fileContent).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };
  let inspectCalls = 0;
  let restoreInput = '';
  const runner: CommandRunner = {
    async run(_command, args, options): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[1] === '--format') {
        inspectCalls += 1;
        if (inspectCalls < 3) return { code: 1, stdout: '', stderr: 'No such container' };
        return { code: 0, stdout: `terminal\t${sessionId}\ttrue\n`, stderr: '' };
      }
      if (args[0] === 'exec' && args.includes('-i')) restoreInput = options?.stdin ?? '';
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({ runner, env: { CKA_TERMINAL_SANDBOX_MODE: 'container' } });
  try {
    await manager.restoreWorkspace(sessionId, 1, [file]);
    assert.ok(inspectCalls >= 3);
    assert.match(restoreInput, /ZGVsYXllZC50eHQ=/);
  } finally {
    await manager.close();
  }
});

test('fresh managed launch waits for Docker running state before workspace restore', async () => {
  const sessionId = 'sess-fresh-readiness';
  const fileContent = Buffer.from('fresh session restore\n');
  const file = {
    labNumber: 1,
    path: 'fresh.txt',
    contentBase64: fileContent.toString('base64'),
    sha256: createHash('sha256').update(fileContent).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };
  let runningChecks = 0;
  let restoreInput = '';
  const runner: CommandRunner = {
    async run(_command, args, options): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[2] === '{{.State.Running}}') {
        runningChecks += 1;
        return { code: 0, stdout: runningChecks < 3 ? 'false\n' : 'true\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[1] === '--format') {
        return { code: 1, stdout: '', stderr: 'No such container' };
      }
      if (args[0] === 'exec' && args.includes('-i')) {
        restoreInput = options?.stdin ?? '';
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({ runner, env: { CKA_TERMINAL_SANDBOX_MODE: 'container' } });
  try {
    const sessions = (manager as unknown as { sessions: Map<string, { sessionId: string; containerName: string; usedContainer: boolean; active: boolean; workspaceRoot: string }> }).sessions;
    sessions.set(sessionId, {
      sessionId,
      containerName: sandboxContainerNameFor(sessionId),
      usedContainer: true,
      active: true,
      workspaceRoot: '/workspace',
    });
    await manager.restoreWorkspace(sessionId, 1, [file]);
    assert.ok(runningChecks >= 3);
    assert.match(restoreInput, /ZnJlc2gudHh0/);
  } finally {
    await manager.close();
  }
});

test('container workspace restore uses allowlisted atomic staging for empty and populated snapshots', async () => {
  const scripts: string[] = [];
  const inputs: string[] = [];
  const runner: CommandRunner = {
    async run(_command, args, options): Promise<CommandResult> {
      if (args[0] === 'inspect') return { code: 0, stdout: ['terminal', 'sess-restore-script', 'true'].join('\t') + '\n', stderr: '' };
      if (args[0] === 'exec') { scripts.push(args.at(-1) ?? ''); inputs.push(options?.stdin ?? ''); }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({ runner, env: { CKA_TERMINAL_SANDBOX_MODE: 'container' } });
  const content = Buffer.from('staged content\\n');
  const file = {
    labNumber: 1,
    path: 'nested/staged.txt',
    contentBase64: content.toString('base64'),
    sha256: createHash('sha256').update(content).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };
  try {
    await manager.restoreWorkspace('sess-restore-script', 1, []);
    await manager.restoreWorkspace('sess-restore-script', 1, [file]);
    assert.equal(inputs[0], '');
    assert.match(inputs[1]!, /bmVzdGVkL3N0YWdlZC50eHQ=/);
    assert.equal(scripts.length, 2);
    for (const script of scripts) {
      assert.doesNotMatch(script, /rm\s+-rf/);
      assert.match(script, /stage=\/workspace\/.cka-restore-\$\$/);
      assert.match(script, /cleanup_stage\(\) \{ if \[ -d "\$stage" \]\;/);
      assert.match(script, /while IFS=\$'\\t' read -r path mode content; do/);
      assert.match(script, /-type f -delete/);
      assert.match(script, /-type d -empty -delete/);
      assert.match(script, /mv --/);
      assert.match(script, /\/etc\/cka-sandbox\/kubeconfig/);
      assert.match(script, /\[ ! -L "\$root\/\.kube" \] && \[ ! -L "\$root\/\.kube\/config" \]/);
      assert.match(script, /if \[ -e "\$root\/\.kube\/config" \] && \[ ! -f "\$root\/\.kube\/config" \]; then exit 78; fi/);
      assert.match(script, /chmod 600 "\$root\/\.kube\/config"/);
    }
    const cleanupScript = scripts[0]!;
    const cleanupStage = cleanupScript.split('\n').find((line) => line.startsWith('cleanup_stage()'));
    assert.ok(cleanupStage);
    const cleanupRoot = mkdtempSync(join(tmpdir(), 'cka-restore-cleanup-'));
    try {
      execFileSync('/bin/bash', ['-lc', [
        'set -euo pipefail',
        `stage=${cleanupRoot}/stage`,
        'mkdir -m 700 -- "$stage"',
        cleanupStage,
        'find "$stage" -depth -type d -empty -delete',
        'cleanup_stage',
      ].join('\n')], { stdio: 'pipe' });
    } finally {
      rmSync(cleanupRoot, { recursive: true, force: true });
    }

    const restoreRoot = mkdtempSync(join(tmpdir(), 'cka-restore-parser-'));
    try {
      const restoreScript = scripts[1]!.replaceAll('/workspace', restoreRoot);
      execFileSync('/bin/bash', ['-lc', restoreScript], { input: inputs[1], stdio: ['pipe', 'pipe', 'pipe'] });
      assert.equal(readFileSync(join(restoreRoot, 'nested/staged.txt'), 'utf8'), 'staged content\\n');
    } finally {
      rmSync(restoreRoot, { recursive: true, force: true });
    }
  } finally {
    await manager.close();
  }
});

test('managed container Drive workspace stays lab-scoped across capture and restore', async () => {
  const sessionId = 'sess-lab-scoped-workspace';
  const content = Buffer.from('lab file\n');
  const file = {
    labNumber: 1,
    path: 'notes.txt',
    contentBase64: content.toString('base64'),
    sha256: createHash('sha256').update(content).digest('hex'),
    mode: 0o600,
    modifiedAt: new Date().toISOString(),
  };
  const scripts: string[] = [];
  let restoreInput = '';
  const runner: CommandRunner = {
    async run(_command, args, options): Promise<CommandResult> {
      if (args[0] === 'exec') {
        scripts.push(args.at(-1) ?? '');
        restoreInput = options?.stdin ?? restoreInput;
        if (!args.includes('-i')) {
          const row = [
            Buffer.from('notes.txt').toString('base64'),
            '600',
            String(Math.floor(Date.now() / 1000)),
            file.contentBase64,
          ].join('\t');
          return { code: 0, stdout: `${row}\n`, stderr: '' };
        }
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const manager = new TerminalSandboxManager({ runner, env: { CKA_TERMINAL_SANDBOX_MODE: 'container' } });
  try {
    const sessions = (manager as unknown as { sessions: Map<string, { workspaceRoot: string; workspaceSubpath: string; usedContainer: boolean; active: boolean; artifactDir: string | null }> }).sessions;
    sessions.set(sessionId, {
      workspaceRoot: '/workspace',
      workspaceSubpath: 'lab-01-pod-basics',
      usedContainer: true,
      active: true,
      artifactDir: null,
    });

    const captured = await manager.captureWorkspace(sessionId, 1);
    assert.deepEqual(captured.files.map((entry) => entry.path), ['notes.txt']);
    assert.match(scripts[0]!, /root='\/workspace\/lab-01-pod-basics'/);
    assert.match(scripts[0]!, /find \"\$root\" -xdev -type f/);

    // A pre-fix/legacy snapshot may include the lab directory in its path;
    // restore normalizes it back to the same lab-relative contract.
    await manager.restoreWorkspace(sessionId, 1, [{ ...file, path: 'lab-01-pod-basics/notes.txt' }]);
    assert.match(scripts[1]!, /root='\/workspace\/lab-01-pod-basics'/);
    assert.match(restoreInput, /bm90ZXMudHh0/);
    assert.doesNotMatch(restoreInput, /bGFiLTAxLXBvZC1iYXNpY3Mvbm90ZXMudHh0/);
    assert.match(scripts[1]!, /mkdir -p -- \"\$root\"/);

    const restoreRoot = mkdtempSync(join(tmpdir(), 'cka-lab-boundary-'));
    try {
      mkdirSync(join(restoreRoot, 'lab-02-other'), { recursive: true });
      writeFileSync(join(restoreRoot, 'lab-02-other', 'keep.txt'), 'other lab\n');
      const executable = scripts[1]!.replaceAll('/workspace', restoreRoot);
      execFileSync('/bin/bash', ['-lc', executable], { input: restoreInput, stdio: ['pipe', 'pipe', 'pipe'] });
      assert.equal(readFileSync(join(restoreRoot, 'lab-01-pod-basics', 'notes.txt'), 'utf8'), 'lab file\n');
      assert.equal(readFileSync(join(restoreRoot, 'lab-02-other', 'keep.txt'), 'utf8'), 'other lab\n');
      assert.deepEqual(readdirSync(restoreRoot).sort(), ['lab-01-pod-basics', 'lab-02-other']);
    } finally {
      rmSync(restoreRoot, { recursive: true, force: true });
    }
  } finally {
    await manager.close();
  }
});

function parseRejectionSample(promText: string, reason: WsRejectionReason): number {
  const re = new RegExp(`^cka_ws_terminal_rejections_total\\{reason="${reason}"\\}\\s+([0-9.eE+-]+)$`, 'm');
  const m = re.exec(promText);
  return m && m[1] ? Number(m[1]) : 0;
}

function attachRejectionSpy(registry: MetricsRegistry): {
  calls: WsRejectionReason[];
  assertZeroDelta: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  snapshot: () => { callCount: number; promTotal: number };
} {
  const calls: WsRejectionReason[] = [];
  const orig = registry.recordWsRejection.bind(registry);
  registry.recordWsRejection = (reason: WsRejectionReason) => {
    calls.push(reason);
    orig(reason);
  };
  const snapshot = () => ({
    callCount: calls.length,
    promTotal: sumWsRejections(registry.renderPrometheusText()),
  });
  const assertZeroDelta = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const before = snapshot();
    const result = await fn();
    const after = snapshot();
    assert.equal(
      after.callCount - before.callCount,
      0,
      `${label}: expected recordWsRejection delta === 0, got ${after.callCount - before.callCount} (calls=${JSON.stringify(calls.slice(before.callCount))})`,
    );
    assert.equal(
      after.promTotal - before.promTotal,
      0,
      `${label}: expected cka_ws_terminal_rejections_total delta === 0, got ${after.promTotal - before.promTotal}`,
    );
    return result;
  };
  return { calls, assertZeroDelta, snapshot };
}

function findLocalKindestImage(): string | undefined {
  try {
    const out = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^kindest\/node:[^\s<>]+$/.test(line) && !line.endsWith(':<none>'));
  } catch {
    return undefined;
  }
}

function listDockerContainersByExactName(name: string): string[] {
  const out = execFileSync(
    'docker',
    ['ps', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}} {{.Status}}'],
    { encoding: 'utf8', timeout: 5_000 },
  ).trim();
  return out ? out.split(/\r?\n/).filter(Boolean) : [];
}

function listDockerContainersBySessionLabel(sessionId: string): string[] {
  const out = execFileSync(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      'label=cka.sandbox=terminal',
      '--filter',
      `label=cka.session=${sessionId}`,
      '--format',
      '{{.ID}} {{.Names}} {{.State}} {{.Status}}',
    ],
    { encoding: 'utf8', timeout: 5_000 },
  ).trim();
  return out ? out.split(/\r?\n/).filter(Boolean) : [];
}

function listDockerNetworksByExactName(name: string): string[] {
  const out = execFileSync(
    'docker',
    ['network', 'ls', '--filter', `name=^${name}$`, '--format', '{{.Name}}'],
    { encoding: 'utf8', timeout: 5_000 },
  ).trim();
  return out ? out.split(/\r?\n/).filter(Boolean) : [];
}

function hasDockerLaunchError(output: string): boolean {
  return /Conflict\.|is already in use|removal of container .* is already in progress|marked for removal|bind source path does not exist|mount integrity check failed/i.test(
    output,
  );
}

// ---------------------------------------------------------------------------
// 1. Deterministic Unit Regression: Serialized reap/teardown & rm -f retry
// ---------------------------------------------------------------------------

test('TerminalSandboxManager serializes reap/teardown with prepareLaunch, preserves live artifactDir, and retries docker rm -f while removal is in progress', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-sbx-ser-'));
  const rt = createTestSandboxRuntimeDir('sbxser-');
  const hostKc = join(dir, 'kc.yaml');
  writeFileSync(hostKc, MINIMAL_KUBECONFIG, 'utf8');

  const sessionId = 'sess-serial-01';
  const ctrName = sandboxContainerNameFor(sessionId);
  const createdNets = new Set<string>();
  const rmCalls: number[] = [];
  let inProgressFailuresLeft = 0;

  const runner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2]?.includes('IPAddress')) {
        return { code: 0, stdout: '172.27.0.2\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        const net = args[args.length - 1]!;
        return createdNets.has(net)
          ? { code: 0, stdout: `net-${net}\n`, stderr: '' }
          : { code: 1, stdout: '', stderr: 'not found' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        const net = args[args.length - 1]!;
        createdNets.add(net);
        return { code: 0, stdout: `net-${net}\n`, stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'rm') {
        createdNets.delete(args[args.length - 1]!);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'rm' && args[1] === '-f' && args[2] === ctrName) {
        rmCalls.push(Date.now());
        if (inProgressFailuresLeft > 0) {
          inProgressFailuresLeft -= 1;
          await delay(20);
          return {
            code: 1,
            stdout: '',
            stderr: `Error response from daemon: removal of container ${ctrName} is already in progress`,
          };
        }
        return { code: 0, stdout: '', stderr: `Error response from daemon: No such container: ${ctrName}` };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const mgr = new TerminalSandboxManager({
    runner,
    env: {
      CKA_PUBLIC_MODE: 'true',
      CKA_TERMINAL_MAX_SANDBOXES: '1',
      CKA_SANDBOX_RUNTIME_DIR: rt.dir,
    },
    publicMode: true,
  });

  try {
    const launch1 = await mgr.prepareLaunch({
      sessionId,
      clusterName: 'cka-ser01',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.equal(launch1.launchGeneration, 1);
    assert.equal(mgr.activeContainerCount(), 1);

    // Queue reap(gen 1) and overlapping prepareLaunch (gen 2) under maxSandboxes=1.
    // While reap(gen 1) retries `removal of container ... is already in progress`,
    // gen 2 must keep the reserved slot, wait for reap(gen 1) to complete, and
    // retain its own live artifactDir & broker.sock.
    const rmCountBefore = rmCalls.length;
    inProgressFailuresLeft = 2;
    const reap1Promise = mgr.reapSessionContainer(sessionId, launch1.launchGeneration);
    const launch2Promise = mgr.prepareLaunch({
      sessionId,
      clusterName: 'cka-ser01',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });

    const [, launch2] = await Promise.all([reap1Promise, launch2Promise]);
    assert.equal(launch2.launchGeneration, 2);
    assert.ok(
      rmCalls.length - rmCountBefore >= 3,
      `Expected docker rm -f to retry until in-progress removal finished; calls=${rmCalls.length - rmCountBefore}`,
    );
    assert.equal(existsSync(launch1.artifactDir), false, 'gen 1 artifactDir must be removed');
    assert.equal(existsSync(launch2.artifactDir), true, 'gen 2 artifactDir must remain live');
    assert.equal(existsSync(launch2.broker.socketPath), true, 'gen 2 broker.sock must remain live');
    assert.equal(mgr.activeContainerCount(), 1);

    // Stale gen 1 reap after gen 2 is active must no-op cleanly.
    await launch1.cleanupContainerOnly();
    assert.equal(existsSync(launch2.artifactDir), true);
    assert.equal(existsSync(launch2.broker.socketPath), true);

    // teardownSessionSandbox serializes cleanly behind active state and releases slot.
    await mgr.teardownSessionSandbox(sessionId);
    assert.equal(mgr.activeContainerCount(), 0);
    assert.equal(existsSync(launch2.artifactDir), false);
    assert.equal(createdNets.size, 0);
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
    rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Real-Docker Same-Name Container Collision Regression (live Docker Desktop)
// ---------------------------------------------------------------------------

test(
  'Real-Docker same-name container collision: rapid replacement, early abort, pause/resume, and teardown-then-recreate reuse deterministic container name cleanly with zero orphans and zero spurious WS 1005',
  { timeout: 90_000 },
  async (t) => {
    const kindestImage = findLocalKindestImage();
    if (!kindestImage) {
      t.skip('Docker daemon or local kindest/node:* image unavailable on this host');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'cka-docker-col-'));
    const rt = createTestSandboxRuntimeDir('col-');
    const hostKc = join(dir, 'kc.yaml');
    writeFileSync(hostKc, MINIMAL_KUBECONFIG, 'utf8');

    const sessionId = `collision-reg-${process.pid}`;
    const clusterName = `cka-col${process.pid % 10000}`;
    const cpName = `${clusterName}-control-plane`;
    const ctrName = sandboxContainerNameFor(sessionId);
    const netName = sandboxNetworkNameFor(sessionId);

    const realRunner = createProcessRunner();
    const hybridRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        if (cmd === 'docker') {
          if (args[0] === 'inspect' && args[args.length - 1] === cpName) {
            if (args[2] === '{{.Config.Image}}') {
              return { code: 0, stdout: `${kindestImage}\n`, stderr: '' };
            }
            if (args[2] === '{{.State.Running}}') {
              return { code: 0, stdout: 'true\n', stderr: '' };
            }
            if (args[2]?.includes('IPAddress')) {
              return { code: 0, stdout: '', stderr: '' };
            }
          }
          if (
            args[0] === 'network' &&
            (args[1] === 'connect' || args[1] === 'disconnect') &&
            args[args.length - 1] === cpName
          ) {
            return { code: 0, stdout: '', stderr: '' };
          }
        }
        return realRunner.run(cmd, args, opts);
      },
    };

    const content = loadContent();
    const sessions = new SessionManager({
      clusters: {
        create: async () => ({ name: clusterName, context: `kind-${clusterName}`, kubeconfig: hostKc }),
        delete: async () => {},
        exists: async () => true,
        list: async () => [clusterName],
        contextFor: (n) => `kind-${n}`,
        kubeconfigFor: () => hostKc,
        stop: async () => {},
        start: async () => {},
      },
      content,
      makeClient: () => ({
        kubectl: async () => ({ code: 0, stdout: '', stderr: '' }),
        shell: async () => ({ code: 0, stdout: '', stderr: '' }),
      }),
      newId: () => sessionId,
      sandboxWorkspaceOnly: true,
    });

    const mgr = new TerminalSandboxManager({
      runner: hybridRunner,
      env: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_SANDBOX_RUNTIME_DIR: rt.dir },
    });
    const metricsRegistry = new MetricsRegistry({ environment: 'local' });
    const spy = attachRejectionSpy(metricsRegistry);

    const app = buildServer({
      content,
      sessions,
      terminalSandboxManager: mgr,
      terminalEnv: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_SANDBOX_RUNTIME_DIR: rt.dir },
      metricsRegistry,
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    assert.ok(addr && typeof addr !== 'string');
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`;

    interface TrackedWs {
      ws: WebSocket;
      output: () => string;
      closes: Array<{ code: number; reason: string }>;
      waitForOutput: (needle: string, timeoutMs?: number) => Promise<void>;
      waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
    }

    const connectTracked = (): TrackedWs => {
      const ws = new WebSocket(wsUrl);
      let rawOut = '';
      const closes: Array<{ code: number; reason: string }> = [];
      let closeWaiters: Array<(ev: { code: number; reason: string }) => void> = [];
      ws.on('message', (data) => {
        try {
          const frame = JSON.parse(data.toString()) as ServerTerminalFrame;
          if (frame.type === 'output') rawOut += frame.data;
        } catch {
          rawOut += data.toString();
        }
      });
      ws.on('close', (code, reason) => {
        const ev = { code, reason: reason.toString('utf8') };
        closes.push(ev);
        const pending = closeWaiters;
        closeWaiters = [];
        for (const fn of pending) fn(ev);
      });
      return {
        ws,
        output: () => stripAnsi(rawOut),
        closes,
        waitForOutput: (needle, timeoutMs = 20_000) =>
          waitForCondition(
            () => stripAnsi(rawOut).includes(needle) || closes.length > 0,
            `output "${needle}" (closes=${JSON.stringify(closes)}, tail=${JSON.stringify(stripAnsi(rawOut).slice(-240))})`,
            timeoutMs,
          ).then(() => {
            if (!stripAnsi(rawOut).includes(needle)) {
              assert.fail(
                `WebSocket closed before "${needle}" appeared; closes=${JSON.stringify(closes)}, tail=${JSON.stringify(stripAnsi(rawOut).slice(-200))}`,
              );
            }
          }),
        waitForClose: (timeoutMs = 10_000) => {
          if (closes.length > 0) return Promise.resolve(closes[0]!);
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
            closeWaiters.push((ev) => {
              clearTimeout(timer);
              resolve(ev);
            });
          });
        },
      };
    };

    const verifyEcho = async (conn: TrackedWs, marker: string) => {
      conn.ws.send(JSON.stringify({ type: 'input', data: `printf "ECHO_%s\\n" "${marker}"\n` }));
      await conn.waitForOutput(`ECHO_${marker}`, 10_000);
      assert.equal(hasDockerLaunchError(conn.output()), false, `Unexpected Docker error: ${conn.output()}`);
      assert.equal(conn.ws.readyState, WebSocket.OPEN);
      assert.equal(
        conn.closes.some((c) => c.code === 1005),
        false,
        `Unexpected WS 1005 close: ${JSON.stringify(conn.closes)}`,
      );
    };

    try {
      await sessions.create({ exerciseNumber: 8 });

      await spy.assertZeroDelta('Real-Docker collision phases A-E', async () => {
        // Phase A: 3-way simultaneous WS replacement for same sessionId.
        const burst = [connectTracked(), connectTracked(), connectTracked()];
        await waitForCondition(
          () => burst.filter((c) => c.closes.length > 0).length === 2,
          '2 superseded burst sockets to close',
          10_000,
        );
        const closedBurst = burst.filter((c) => c.closes.length > 0);
        for (const c of closedBurst) {
          assert.equal(
            c.closes[0]!.code,
            1000,
            `Superseded sock must close cleanly with 1000, got ${JSON.stringify(c.closes[0])}`,
          );
        }
        const winner = burst.find((c) => c.closes.length === 0)!;
        assert.ok(winner, 'Expected exactly 1 winning burst socket');
        await winner.waitForOutput('learner@cka-sandbox');
        await verifyEcho(winner, 'PHASE_A');
        assert.equal(listDockerContainersByExactName(ctrName).length, 1, 'Expected exactly 1 running sandbox container');

        // Phase B: Rapid close + 5ms reconnect x4.
        let current = winner;
        for (let round = 0; round < 4; round += 1) {
          current.ws.close(1000, 'rapid_reconnect');
          await delay(5);
          const next = connectTracked();
          await next.waitForOutput('learner@cka-sandbox');
          await verifyEcho(next, `PHASE_B_${round}`);
          assert.equal(listDockerContainersByExactName(ctrName).length, 1);
          current = next;
        }
        current.ws.close(1000, 'before_phase_c');
        await current.waitForClose();
        await waitForCondition(
          () => mgr.activeContainerCount() === 0 && listDockerContainersByExactName(ctrName).length === 0,
          'cleanup before Phase C',
        );

        // Phase C: Early WS close immediately on 'open' mid-launch leaves zero orphans.
        const earlyAbort = connectTracked();
        await new Promise<void>((resolve, reject) => {
          earlyAbort.ws.once('open', () => resolve());
          earlyAbort.ws.once('error', reject);
        });
        earlyAbort.ws.close(1000, 'early_abort');
        await earlyAbort.waitForClose();
        await delay(500);
        await waitForCondition(
          () => mgr.activeContainerCount() === 0 && listDockerContainersByExactName(ctrName).length === 0,
          'early abort container & slot cleanup',
        );
        assert.deepEqual(listDockerContainersByExactName(ctrName), []);
        assert.equal(mgr.activeContainerCount(), 0);

        // Phase D: Pause -> Resume -> immediate WS connect reuses container name cleanly.
        const prePause = connectTracked();
        await prePause.waitForOutput('learner@cka-sandbox');
        await verifyEcho(prePause, 'PRE_PAUSE');

        const pauseRes = await app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/pause` });
        assert.equal(pauseRes.statusCode, 200);
        const pausedClose = await prePause.waitForClose();
        assert.equal(pausedClose.code, 1000, `Pause must close WS cleanly with 1000, got ${JSON.stringify(pausedClose)}`);
        assert.deepEqual(listDockerContainersByExactName(ctrName), []);

        const resumeRes = await app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/resume` });
        assert.equal(resumeRes.statusCode, 200);
        const afterResume = connectTracked();
        await afterResume.waitForOutput('learner@cka-sandbox');
        await verifyEcho(afterResume, 'POST_RESUME');

        // Phase E: DELETE -> immediate recreate with identical deterministic sessionId & container name -> final DELETE.
        const del1 = await app.inject({ method: 'DELETE', url: `/api/sessions/${sessionId}` });
        assert.equal(del1.statusCode, 200);
        const delClose = await afterResume.waitForClose();
        assert.equal(delClose.code, 1000, `Delete must close WS cleanly with 1000, got ${JSON.stringify(delClose)}`);
        assert.deepEqual(listDockerContainersByExactName(ctrName), []);
        assert.deepEqual(listDockerNetworksByExactName(netName), []);

        await sessions.create({ exerciseNumber: 7 });
        const recreated = connectTracked();
        await recreated.waitForOutput('learner@cka-sandbox:~/lab-07-statefulset-deployment$ ');
        await verifyEcho(recreated, 'RECREATED');

        const del2 = await app.inject({ method: 'DELETE', url: `/api/sessions/${sessionId}` });
        assert.equal(del2.statusCode, 200);
        const del2Close = await recreated.waitForClose();
        assert.equal(del2Close.code, 1000, `Final delete must close WS cleanly with 1000, got ${JSON.stringify(del2Close)}`);
      });

      assert.deepEqual(listDockerContainersByExactName(ctrName), [], 'Zero orphaned containers must remain');
      assert.deepEqual(listDockerNetworksByExactName(netName), [], 'Zero orphaned networks must remain');
      assert.equal(mgr.activeContainerCount(), 0);
    } finally {
      await app.close();
      await mgr.close();
      try { execFileSync('docker', ['rm', '-f', ctrName], { stdio: 'ignore' }); } catch { /* already gone */ }
      try { execFileSync('docker', ['network', 'rm', netName], { stdio: 'ignore' }); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
      rt.cleanup();
    }
  },
);

// ---------------------------------------------------------------------------
// 3. Rejection-Delta Regression (0 on clean paths, +1 on unexpected paths)
// ---------------------------------------------------------------------------

test('Before/after recordWsRejection and cka_ws_terminal_rejections_total delta === 0 on intentional teardown, pause/leave, and same-session lab-switch paths while policy and rate-limit rejections increment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-rej-delta-'));
  const rt = createTestSandboxRuntimeDir('rejdel-');
  const hostKc = join(dir, 'kc.yaml');
  writeFileSync(hostKc, MINIMAL_KUBECONFIG, 'utf8');

  const content = loadContent();
  let seq = 0;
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
      if (args[0] === 'network' && args[1] === 'rm') {
        createdNets.delete(args[args.length - 1]!);
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const sessions = new SessionManager({
    clusters: {
      create: async (name) => ({ name, context: `kind-${name}`, kubeconfig: hostKc }),
      delete: async () => {},
      exists: async () => true,
      list: async () => ['cka-rejdelta'],
      contextFor: (name) => `kind-${name}`,
      kubeconfigFor: () => hostKc,
      stop: async () => {},
      start: async () => {},
    },
    content,
    makeClient: () => ({
      kubectl: async () => ({ code: 0, stdout: '', stderr: '' }),
      shell: async () => ({ code: 0, stdout: '', stderr: '' }),
    }),
    newId: () => `sess-rej-delta-${++seq}`,
    sandboxWorkspaceOnly: true,
  });

  const metricsRegistry = new MetricsRegistry({ environment: 'local' });
  const spy = attachRejectionSpy(metricsRegistry);
  const ptyCtrls: Array<ReturnType<typeof makeFakePty>> = [];
  let nowMs = 1_000;

  const app = buildServer({
    content,
    sessions,
    createPty: async () => {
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
    metricsRegistry,
    monotonicNowMs: () => nowMs,
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const openWs = async (sid: string): Promise<{ ws: WebSocket; frames: ServerTerminalFrame[] }> => {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sid}`);
    const frames: ServerTerminalFrame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerTerminalFrame));
    await waitForCondition(() => frames.some((f) => f.type === 'admin_override'), 'admin_override frame');
    return { ws, frames };
  };

  try {
    const session = await sessions.create({ exerciseNumber: 8 });
    const lab7Subpath = labWorkspaceSubpath(7, content.exercises.find((e) => e.number === 7)!.title);
    const lab12Subpath = labWorkspaceSubpath(12, content.exercises.find((e) => e.number === 12)!.title);

    // 1. Same-session lab-switch path: delta === 0
    const labSwitchConn = await spy.assertZeroDelta('same-session lab-switch', async () => {
      const conn = await openWs(session.id);
      const wsPty = ptyCtrls[ptyCtrls.length - 1]!;

      const p7 = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${session.id}`,
        payload: { exerciseNumber: 7 },
      });
      assert.equal(p7.statusCode, 200);
      assert.ok(wsPty.writes.includes(`\x15__cka_switch_lab '${lab7Subpath}'\r`));

      // Defer Lab 12 switch while inside interactive ssh <node>, then flush on exit.
      const countBeforeNode = ptyCtrls.length;
      conn.ws.send(JSON.stringify({ type: 'input', data: 'ssh control-plane\n' }));
      await waitForCondition(() => ptyCtrls.length === countBeforeNode + 1, 'child node PTY spawn');
      const nodePty = ptyCtrls[ptyCtrls.length - 1]!;

      const p12 = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${session.id}`,
        payload: { exerciseNumber: 12 },
      });
      assert.equal(p12.statusCode, 200);
      assert.equal(nodePty.writes.length, 0);

      nodePty.pty.kill();
      assert.ok(wsPty.writes.includes(`\x15__cka_switch_lab '${lab12Subpath}'\r`));

      // Rapid consecutive PATCH switches with typing & resize frames.
      for (const exNum of [7, 8, 12]) {
        const res = await app.inject({
          method: 'PATCH',
          url: `/api/sessions/${session.id}`,
          payload: { exerciseNumber: exNum },
        });
        assert.equal(res.statusCode, 200);
        conn.ws.send(JSON.stringify({ type: 'input', data: 'echo ok\n' }));
        conn.ws.send(JSON.stringify({ type: 'resize', cols: 100 + exNum, rows: 30 }));
        nowMs += 200;
      }
      await delay(50);
      assert.equal(conn.ws.readyState, WebSocket.OPEN);
      return conn;
    });

    // 2. Pause / leave + resume path: delta === 0
    await spy.assertZeroDelta('pause/leave and resume', async () => {
      const leaveClosed = new Promise<number>((resolve) => labSwitchConn.ws.once('close', (c) => resolve(c)));
      labSwitchConn.ws.close(1000, 'leave');
      assert.equal(await leaveClosed, 1000);

      const conn2 = await openWs(session.id);
      const pauseClosed = new Promise<number>((resolve) => conn2.ws.once('close', (c) => resolve(c)));
      const pauseRes = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/pause` });
      assert.equal(pauseRes.statusCode, 200);
      assert.equal(await pauseClosed, 1000);

      const resumeRes = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/resume` });
      assert.equal(resumeRes.statusCode, 200);
      const conn3 = await openWs(session.id);
      conn3.ws.send(JSON.stringify({ type: 'input', data: 'pwd\n' }));
      await delay(30);
      assert.equal(conn3.ws.readyState, WebSocket.OPEN);
      const c3Close = new Promise<number>((resolve) => conn3.ws.once('close', (c) => resolve(c)));
      conn3.ws.close(1000, 'leave_after_resume');
      assert.equal(await c3Close, 1000);
    });

    // 3. Intentional teardown path: delta === 0
    await spy.assertZeroDelta('intentional teardown', async () => {
      const conn = await openWs(session.id);
      const c1 = new Promise<number>((resolve) => conn.ws.once('close', (c) => resolve(c)));
      conn.ws.close(1000, 'client_teardown');
      assert.equal(await c1, 1000);

      const conn2 = await openWs(session.id);
      const delClosed = new Promise<number>((resolve) => conn2.ws.once('close', (c) => resolve(c)));
      const delRes = await app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}` });
      assert.equal(delRes.statusCode, 200);
      assert.equal(await delClosed, 1000);
    });

    // 4. Unexpected rejection paths MUST still increment accurately!
    const rejectSession = await sessions.create({ exerciseNumber: 8 });

    // (a) Policy violation (5/5 blocked strikes -> 1008 POLICY_VIOLATION, +1 policy_violation)
    const beforePolicy = spy.snapshot();
    const policyConn = await openWs(rejectSession.id);
    const policyClose = new Promise<{ code: number; reason: string }>((resolve) =>
      policyConn.ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') })),
    );
    for (let i = 0; i < 5; i += 1) {
      policyConn.ws.send(JSON.stringify({ type: 'input', data: 'reboot\r' }));
    }
    assert.deepEqual(await policyClose, { code: 1008, reason: 'POLICY_VIOLATION' });
    const afterPolicy = spy.snapshot();
    assert.equal(afterPolicy.callCount - beforePolicy.callCount, 1);
    assert.equal(spy.calls[spy.calls.length - 1], 'policy_violation');
    assert.equal(parseRejectionSample(metricsRegistry.renderPrometheusText(), 'policy_violation'), 1);

    // (b) Rate-limit flood is non-fatal (message_limit, +1 message_limit)
    const beforeRate = spy.snapshot();
    const rateConn = await openWs(rejectSession.id);
    for (let i = 0; i < TERMINAL_WS_MESSAGE_BURST + 10; i += 1) {
      if (rateConn.ws.readyState === WebSocket.OPEN) {
        rateConn.ws.send(JSON.stringify({ type: 'input', data: 'a' }));
      }
    }
    await delay(100);
    assert.equal(rateConn.ws.readyState, WebSocket.OPEN, 'rate-limit denials must not close the terminal');
    const afterRate = spy.snapshot();
    assert.equal(afterRate.callCount - beforeRate.callCount, 1);
    assert.equal(spy.calls[spy.calls.length - 1], 'message_limit');
    assert.equal(parseRejectionSample(metricsRegistry.renderPrometheusText(), 'message_limit'), 1);
    const rateClosed = new Promise<number>((resolve) => rateConn.ws.once('close', (code) => resolve(code)));
    rateConn.ws.close(1000, 'test_teardown');
    assert.equal(await rateClosed, 1000);

    // (c) Oversized payload (payload_too_large -> 1009, +1 payload_too_large)
    const beforeBig = spy.snapshot();
    const bigConn = await openWs(rejectSession.id);
    const bigClose = new Promise<number>((resolve) => bigConn.ws.once('close', (code) => resolve(code)));
    bigConn.ws.send('X'.repeat(TERMINAL_MAX_PAYLOAD_BYTES + 256));
    assert.equal(await bigClose, 1009);
    const afterBig = spy.snapshot();
    assert.equal(afterBig.callCount - beforeBig.callCount, 1);
    assert.equal(spy.calls[spy.calls.length - 1], 'payload_too_large');
    assert.equal(parseRejectionSample(metricsRegistry.renderPrometheusText(), 'payload_too_large'), 1);

    // 5. Active WS during app.close() teardown: delta === 0
    await spy.assertZeroDelta('app.close() with active WS', async () => {
      await openWs(rejectSession.id);
      await app.close();
    });
  } finally {
    await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Deterministic Unit Regression: Unconditional teardown reap & network rm retry
// ---------------------------------------------------------------------------

test('TerminalSandboxManager unconditionally reaps containers when wasActive is false, retries docker network rm on active endpoints, and retries docker create on transient 409', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-sbx-td-'));
  const rt = createTestSandboxRuntimeDir('sbxtd-');
  const hostKc = join(dir, 'kc.yaml');
  writeFileSync(hostKc, MINIMAL_KUBECONFIG, 'utf8');

  const sessionId = 'sess-uncond-reap-01';
  const ctrName = sandboxContainerNameFor(sessionId);
  const netName = sandboxNetworkNameFor(sessionId);
  const dockerLog: string[][] = [];
  const createTimeouts: number[] = [];
  let createAttempts = 0;
  let netRmFailuresLeft = 2;

  const runner: CommandRunner = {
    async run(_cmd, args, opts): Promise<CommandResult> {
      dockerLog.push([...args]);
      if (args[0] === 'create' && opts?.timeoutMs !== undefined) createTimeouts.push(opts.timeoutMs);
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2]?.includes('IPAddress')) {
        return { code: 0, stdout: '172.27.0.3\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect' && args[2] === '--format' && args[3] === '{{.Id}}') {
        return { code: 1, stdout: '', stderr: 'not found' };
      }
      if (args[0] === 'network' && args[1] === 'inspect' && args[3]?.includes('.Containers')) {
        return { code: 0, stdout: 'deadbeef1234\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'rm' && args[2] === netName) {
        if (netRmFailuresLeft > 0) {
          netRmFailuresLeft -= 1;
          return {
            code: 1,
            stdout: '',
            stderr: `Error response from daemon: error while removing network: network ${netName} has active endpoints`,
          };
        }
        return { code: 0, stdout: `${netName}\n`, stderr: '' };
      }
      if (args[0] === 'create') {
        createAttempts += 1;
        if (createAttempts === 1) {
          return {
            code: 1,
            stdout: '',
            stderr: `Error response from daemon: Conflict. The container name "/${ctrName}" is already in use`,
          };
        }
        return { code: 0, stdout: 'cid-created-01\n', stderr: '' };
      }
      if (args[0] === 'ps' && args[1] === '-aq') {
        return { code: 0, stdout: 'cid-orphan-created\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const mgr = new TerminalSandboxManager({
    runner,
    env: {
      CKA_PUBLIC_MODE: 'true',
      CKA_TERMINAL_MAX_SANDBOXES: '2',
      CKA_SANDBOX_RUNTIME_DIR: rt.dir,
    },
    publicMode: true,
  });

  try {
    const launch = await mgr.prepareLaunch({
      sessionId,
      clusterName: 'cka-td01',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    assert.ok(launch.createContainer, 'container launch must expose atomic createContainer');
    const created = await launch.createContainer();
    assert.deepEqual(created, {
      containerId: 'cid-created-01',
      startArgs: ['start', '-ai', 'cid-created-01'],
    });
    assert.equal(createAttempts, 2, 'createContainer must pre-reap and retry once on transient 409');
    assert.deepEqual(createTimeouts, [SANDBOX_CREATE_TIMEOUT_MS, SANDBOX_CREATE_TIMEOUT_MS]);

    // First reap sets state.active = false (`wasActive === false` on subsequent teardown).
    await launch.cleanupContainerOnly();
    assert.equal(mgr.hasActiveContainer(sessionId), false);

    // Teardown MUST STILL reap both deterministic name and labeled orphan containers,
    // and retry `docker network rm` until `has active endpoints` clears.
    const logIdxBeforeTeardown = dockerLog.length;
    await mgr.teardownSessionSandbox(sessionId);
    const teardownOps = dockerLog.slice(logIdxBeforeTeardown);

    assert.ok(
      teardownOps.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === ctrName),
      'teardownSessionSandbox must unconditionally docker rm -f container even when wasActive === false',
    );
    assert.ok(
      teardownOps.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === 'cid-orphan-created'),
      'teardownSessionSandbox must reap labeled session containers',
    );
    assert.equal(
      teardownOps.filter((a) => a[0] === 'network' && a[1] === 'rm' && a[2] === netName).length,
      3,
      'teardownSessionSandbox must retry docker network rm on transient active endpoints',
    );
    assert.equal(mgr.activeContainerCount(), 0);
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
    rt.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Real-Docker DELETE vs WS Open Mid-Launch Race (100-140ms) Regression
// ---------------------------------------------------------------------------

test(
  'Real-Docker DELETE /api/sessions/:id racing 100-140ms after WS open leaves zero orphaned Status:created containers and zero leftover networks immediately after HTTP 200',
  { timeout: 120_000 },
  async (t) => {
    const kindestImage = findLocalKindestImage();
    if (!kindestImage) {
      t.skip('Docker daemon or local kindest/node:* image unavailable on this host');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'cka-docker-delrace-'));
    const rt = createTestSandboxRuntimeDir('delr-');
    const hostKc = join(dir, 'kc.yaml');
    writeFileSync(hostKc, MINIMAL_KUBECONFIG, 'utf8');

    const clusterName = `cka-dr${process.pid % 10000}`;
    const cpName = `${clusterName}-control-plane`;
    const createdSessionIds: string[] = [];
    let iterSeq = 0;

    const realRunner = createProcessRunner();
    const hybridRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        if (cmd === 'docker') {
          if (args[0] === 'inspect' && args[args.length - 1] === cpName) {
            if (args[2] === '{{.Config.Image}}') {
              return { code: 0, stdout: `${kindestImage}\n`, stderr: '' };
            }
            if (args[2] === '{{.State.Running}}') {
              return { code: 0, stdout: 'true\n', stderr: '' };
            }
            if (args[2]?.includes('IPAddress')) {
              return { code: 0, stdout: '', stderr: '' };
            }
          }
          if (
            args[0] === 'network' &&
            (args[1] === 'connect' || args[1] === 'disconnect') &&
            args[args.length - 1] === cpName
          ) {
            return { code: 0, stdout: '', stderr: '' };
          }
        }
        return realRunner.run(cmd, args, opts);
      },
    };

    const content = loadContent();
    const sessions = new SessionManager({
      clusters: {
        create: async () => ({ name: clusterName, context: `kind-${clusterName}`, kubeconfig: hostKc }),
        delete: async () => {},
        exists: async () => true,
        list: async () => [clusterName],
        contextFor: (n) => `kind-${n}`,
        kubeconfigFor: () => hostKc,
        stop: async () => {},
        start: async () => {},
      },
      content,
      makeClient: () => ({
        kubectl: async () => ({ code: 0, stdout: '', stderr: '' }),
        shell: async () => ({ code: 0, stdout: '', stderr: '' }),
      }),
      newId: () => {
        const sid = `delrace-${process.pid}-${++iterSeq}`;
        createdSessionIds.push(sid);
        return sid;
      },
      sandboxWorkspaceOnly: true,
    });

    const mgr = new TerminalSandboxManager({
      runner: hybridRunner,
      env: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_SANDBOX_RUNTIME_DIR: rt.dir },
    });
    const metricsRegistry = new MetricsRegistry({ environment: 'local' });
    const spy = attachRejectionSpy(metricsRegistry);

    const app = buildServer({
      content,
      sessions,
      terminalSandboxManager: mgr,
      terminalEnv: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_SANDBOX_RUNTIME_DIR: rt.dir },
      metricsRegistry,
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    assert.ok(addr && typeof addr !== 'string');

    try {
      const raceDelaysMs = [100, 115, 120, 130, 140];
      await spy.assertZeroDelta('DELETE racing 100-140ms after WS open', async () => {
        for (const raceDelayMs of raceDelaysMs) {
          const session = await sessions.create({ exerciseNumber: 8 });
          const sid = session.id;
          const ctrName = sandboxContainerNameFor(sid);
          const netName = sandboxNetworkNameFor(sid);

          const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sid}`);
          const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
            ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
          });
          await new Promise<void>((resolve, reject) => {
            ws.once('open', () => resolve());
            ws.once('error', reject);
          });

          await delay(raceDelayMs);
          const delRes = await app.inject({ method: 'DELETE', url: `/api/sessions/${sid}` });
          assert.equal(delRes.statusCode, 200, `DELETE (${raceDelayMs}ms) must succeed`);

          // IMMEDIATELY after HTTP 200 (zero polling): zero containers (including Status: created) and zero networks.
          assert.deepEqual(
            listDockerContainersByExactName(ctrName),
            [],
            `Expected 0 containers by name immediately after DELETE (${raceDelayMs}ms)`,
          );
          assert.deepEqual(
            listDockerContainersBySessionLabel(sid),
            [],
            `Expected 0 labeled containers (including Status: created) immediately after DELETE (${raceDelayMs}ms)`,
          );
          assert.deepEqual(
            listDockerNetworksByExactName(netName),
            [],
            `Expected 0 leftover networks immediately after DELETE (${raceDelayMs}ms)`,
          );
          assert.equal(mgr.activeContainerCount(), 0, `Expected 0 active sandbox slots after DELETE (${raceDelayMs}ms)`);

          const closeEv = await closedPromise;
          assert.equal(closeEv.code, 1000, `WS must close cleanly with 1000 on DELETE (${raceDelayMs}ms), got ${JSON.stringify(closeEv)}`);

          // Confirm no delayed daemon ContainerCreate materializes an orphan after HTTP 200.
          await delay(250);
          assert.deepEqual(
            listDockerContainersBySessionLabel(sid),
            [],
            `No delayed Status: created container may materialize 250ms after DELETE (${raceDelayMs}ms)`,
          );
          assert.deepEqual(
            listDockerNetworksByExactName(netName),
            [],
            `No leftover network may remain 250ms after DELETE (${raceDelayMs}ms)`,
          );
        }
      });
    } finally {
      await app.close();
      await mgr.close();
      for (const sid of createdSessionIds) {
        try { execFileSync('docker', ['rm', '-f', sandboxContainerNameFor(sid)], { stdio: 'ignore' }); } catch { /* gone */ }
        try { execFileSync('docker', ['network', 'rm', sandboxNetworkNameFor(sid)], { stdio: 'ignore' }); } catch { /* gone */ }
      }
      rmSync(dir, { recursive: true, force: true });
      rt.cleanup();
    }
  },
);

// ---------------------------------------------------------------------------
// 6. Real-Docker Rapid Mid-Launch Reconnect (open -> 30ms -> close -> 30ms -> open)
// ---------------------------------------------------------------------------

test(
  'Real-Docker rapid mid-launch reconnect (open -> 30ms -> close -> 30ms -> open) avoids Docker 409 name collisions with rejection delta === 0',
  { timeout: 120_000 },
  async (t) => {
    const kindestImage = findLocalKindestImage();
    if (!kindestImage) {
      t.skip('Docker daemon or local kindest/node:* image unavailable on this host');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'cka-docker-midrec-'));
    const rt = createTestSandboxRuntimeDir('midr-');
    const hostKc = join(dir, 'kc.yaml');
    writeFileSync(hostKc, MINIMAL_KUBECONFIG, 'utf8');

    const sessionId = `midrec-${process.pid}`;
    const clusterName = `cka-mr${process.pid % 10000}`;
    const cpName = `${clusterName}-control-plane`;
    const ctrName = sandboxContainerNameFor(sessionId);
    const netName = sandboxNetworkNameFor(sessionId);

    const realRunner = createProcessRunner();
    const hybridRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        if (cmd === 'docker') {
          if (args[0] === 'inspect' && args[args.length - 1] === cpName) {
            if (args[2] === '{{.Config.Image}}') {
              return { code: 0, stdout: `${kindestImage}\n`, stderr: '' };
            }
            if (args[2] === '{{.State.Running}}') {
              return { code: 0, stdout: 'true\n', stderr: '' };
            }
            if (args[2]?.includes('IPAddress')) {
              return { code: 0, stdout: '', stderr: '' };
            }
          }
          if (
            args[0] === 'network' &&
            (args[1] === 'connect' || args[1] === 'disconnect') &&
            args[args.length - 1] === cpName
          ) {
            return { code: 0, stdout: '', stderr: '' };
          }
        }
        return realRunner.run(cmd, args, opts);
      },
    };

    const content = loadContent();
    const sessions = new SessionManager({
      clusters: {
        create: async () => ({ name: clusterName, context: `kind-${clusterName}`, kubeconfig: hostKc }),
        delete: async () => {},
        exists: async () => true,
        list: async () => [clusterName],
        contextFor: (n) => `kind-${n}`,
        kubeconfigFor: () => hostKc,
        stop: async () => {},
        start: async () => {},
      },
      content,
      makeClient: () => ({
        kubectl: async () => ({ code: 0, stdout: '', stderr: '' }),
        shell: async () => ({ code: 0, stdout: '', stderr: '' }),
      }),
      newId: () => sessionId,
      sandboxWorkspaceOnly: true,
    });

    const mgr = new TerminalSandboxManager({
      runner: hybridRunner,
      env: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_SANDBOX_RUNTIME_DIR: rt.dir },
    });
    const metricsRegistry = new MetricsRegistry({ environment: 'local' });
    const spy = attachRejectionSpy(metricsRegistry);

    const app = buildServer({
      content,
      sessions,
      terminalSandboxManager: mgr,
      terminalEnv: { CKA_TERMINAL_SANDBOX_MODE: 'container', CKA_SANDBOX_RUNTIME_DIR: rt.dir },
      metricsRegistry,
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    assert.ok(addr && typeof addr !== 'string');
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`;

    const openSocket = () => {
      const ws = new WebSocket(wsUrl);
      let rawOut = '';
      const closes: Array<{ code: number; reason: string }> = [];
      ws.on('message', (data) => {
        try {
          const frame = JSON.parse(data.toString()) as ServerTerminalFrame;
          if (frame.type === 'output') rawOut += frame.data;
        } catch {
          rawOut += data.toString();
        }
      });
      ws.on('close', (code, reason) => {
        closes.push({ code, reason: reason.toString('utf8') });
      });
      const opened = new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      return {
        ws,
        opened,
        output: () => stripAnsi(rawOut),
        closes,
      };
    };

    try {
      await sessions.create({ exerciseNumber: 8 });

      await spy.assertZeroDelta('rapid mid-launch reconnect (open -> 30ms -> close -> 30ms -> open)', async () => {
        for (let round = 0; round < 3; round += 1) {
          // Two consecutive rapid mid-launch aborts (open -> 30ms -> close -> 30ms -> open)
          // mirroring tabA -> 30ms -> tabB -> 30ms -> tabA.
          const first = openSocket();
          await first.opened;
          await delay(30);
          first.ws.close(1000, 'tab_switch_away');
          await delay(30);

          const second = openSocket();
          await second.opened;
          await delay(30);
          second.ws.close(1000, 'tab_switch_away_2');
          await delay(30);

          const finalConn = openSocket();
          await finalConn.opened;
          await waitForCondition(
            () => finalConn.output().includes('learner@cka-sandbox') || finalConn.closes.length > 0,
            `round ${round} finalConn prompt (closes=${JSON.stringify(finalConn.closes)}, tail=${JSON.stringify(finalConn.output().slice(-240))})`,
            20_000,
          );
          assert.equal(
            finalConn.closes.length,
            0,
            `round ${round} finalConn must stay open without 409 disconnect; closes=${JSON.stringify(finalConn.closes)}, output=${JSON.stringify(finalConn.output())}`,
          );
          assert.equal(hasDockerLaunchError(first.output()), false, `round ${round} first socket Docker error: ${first.output()}`);
          assert.equal(hasDockerLaunchError(second.output()), false, `round ${round} second socket Docker error: ${second.output()}`);
          assert.equal(hasDockerLaunchError(finalConn.output()), false, `round ${round} final socket Docker error: ${finalConn.output()}`);

          const marker = `MIDREC_${round}`;
          finalConn.ws.send(JSON.stringify({ type: 'input', data: `printf "ECHO_%s\\n" "${marker}"\n` }));
          await waitForCondition(
            () => finalConn.output().includes(`ECHO_${marker}`),
            `round ${round} echo marker`,
            10_000,
          );
          assert.equal(listDockerContainersByExactName(ctrName).length, 1);

          finalConn.ws.close(1000, 'round_done');
          await waitForCondition(
            () => finalConn.closes.length > 0 && listDockerContainersByExactName(ctrName).length === 0,
            `round ${round} cleanup`,
            15_000,
          );
        }

        const delRes = await app.inject({ method: 'DELETE', url: `/api/sessions/${sessionId}` });
        assert.equal(delRes.statusCode, 200);
      });

      assert.deepEqual(listDockerContainersByExactName(ctrName), [], 'Zero orphaned containers must remain');
      assert.deepEqual(listDockerContainersBySessionLabel(sessionId), [], 'Zero labeled containers must remain');
      assert.deepEqual(listDockerNetworksByExactName(netName), [], 'Zero orphaned networks must remain');
      assert.equal(mgr.activeContainerCount(), 0);
    } finally {
      await app.close();
      await mgr.close();
      try { execFileSync('docker', ['rm', '-f', ctrName], { stdio: 'ignore' }); } catch { /* gone */ }
      try { execFileSync('docker', ['network', 'rm', netName], { stdio: 'ignore' }); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
      rt.cleanup();
    }
  },
);

// ---------------------------------------------------------------------------
// 7. Defense-in-Depth Unit Regression: Strict Docker Safe-Token Validation
// ---------------------------------------------------------------------------

test('TerminalSandboxManager validates Docker IDs and session tokens with strict safe-token regex across createContainer, reapContainersBySessionLabel, and removeNetworkAndWait', async () => {
  for (const valid of [
    'deadbeef1234',
    'a'.repeat(64),
    'cka-sbx-sess-01',
    'sess_01.alpha-2',
    '0',
  ]) {
    assert.equal(isSafeDockerToken(valid), true, `Expected valid token: ${JSON.stringify(valid)}`);
  }
  for (const invalid of [
    '',
    ' ',
    '-f',
    '--all',
    '-deadbeef',
    '.leading-dot',
    'abc def',
    'abc\ndef',
    'abc;rm -rf /',
    'abc$(whoami)',
    'sess=evil',
    'sess,filter',
    'a/b',
    'a'.repeat(129),
    null,
    undefined,
    123,
  ]) {
    assert.equal(isSafeDockerToken(invalid), false, `Expected invalid token: ${JSON.stringify(invalid)}`);
  }

  const rt = createTestSandboxRuntimeDir('tokv-');
  const hostKc = join(rt.dir, 'kc.yaml');
  writeFileSync(hostKc, MINIMAL_KUBECONFIG, 'utf8');

  const dockerLog: string[][] = [];
  let createStdout = '';
  let psStdout = '';
  let netInspectStdout = '';
  let netRmFailuresLeft = 0;

  const runner: CommandRunner = {
    async run(_cmd, args): Promise<CommandResult> {
      dockerLog.push([...args]);
      if (args[0] === 'inspect' && args[2] === '{{.Config.Image}}') {
        return { code: 0, stdout: 'kindest/node:v1.35.1\n', stderr: '' };
      }
      if (args[0] === 'inspect' && args[2]?.includes('IPAddress')) {
        return { code: 0, stdout: '172.27.0.9\n', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect' && args[3] === '{{.Id}}') {
        return { code: 1, stdout: '', stderr: 'not found' };
      }
      if (args[0] === 'network' && args[1] === 'inspect' && args[3]?.includes('.Containers')) {
        return { code: 0, stdout: netInspectStdout, stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'rm') {
        if (netRmFailuresLeft > 0) {
          netRmFailuresLeft -= 1;
          return {
            code: 1,
            stdout: '',
            stderr: 'Error response from daemon: network has active endpoints',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'create') {
        return { code: 0, stdout: createStdout, stderr: '' };
      }
      if (args[0] === 'ps' && args[1] === '-aq') {
        return { code: 0, stdout: psStdout, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const mgr = new TerminalSandboxManager({
    runner,
    env: {
      CKA_PUBLIC_MODE: 'true',
      CKA_TERMINAL_MAX_SANDBOXES: '3',
      CKA_SANDBOX_RUNTIME_DIR: rt.dir,
    },
    publicMode: true,
  });

  try {
    // (a) createContainer must reject malformed/unsafe container IDs (empty, leading `-`, whitespace, shell metacharacters)
    for (const badStdout of [
      '',
      '   \n',
      '--privileged\n',
      '-f\n',
      'bad id with space\n',
      'cid;rm -rf /\n',
      `${'a'.repeat(129)}\n`,
    ]) {
      const sid = `sess-bad-create-${dockerLog.length}`;
      const launch = await mgr.prepareLaunch({
        sessionId: sid,
        clusterName: 'cka-tok1',
        kubeconfig: hostKc,
        isAdminOverrideActive: () => false,
        onPolicyEvent: () => {},
      });
      createStdout = badStdout;
      const before = dockerLog.length;
      await assert.rejects(
        () => launch.createContainer!(),
        (err: unknown) => err instanceof SandboxUnavailableError,
        `createContainer must reject malformed stdout: ${JSON.stringify(badStdout)}`,
      );
      const ops = dockerLog.slice(before);
      assert.ok(
        ops.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor(sid)),
        'Invalid createContainer stdout must still pre-reap deterministic containerName',
      );
      assert.equal(
        ops.some((a) => a[0] === 'start'),
        false,
        'Invalid createContainer stdout must never invoke docker start',
      );
      await mgr.teardownSessionSandbox(sid);
    }

    // (b) reapContainersBySessionLabel & removeNetworkAndWait must skip unsafe/malformed parsed IDs while still reaping/disconnecting valid IDs
    const validSessionId = 'sess-filter-valid-01';
    await mgr.prepareLaunch({
      sessionId: validSessionId,
      clusterName: 'cka-tok2',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    psStdout = [
      '--all',
      '-f',
      'bad id',
      'cid;touch /tmp/pwn',
      '',
      'validcid1234',
    ].join('\n');
    netInspectStdout = [
      '--force',
      'bad endpoint',
      '$(id)',
      'validendpoint5678',
    ].join('\n');
    netRmFailuresLeft = 1;

    const beforeTeardown = dockerLog.length;
    await mgr.teardownSessionSandbox(validSessionId);
    const teardownOps = dockerLog.slice(beforeTeardown);

    const rmTargets = teardownOps.filter((a) => a[0] === 'rm' && a[1] === '-f').map((a) => a[2]);
    assert.ok(rmTargets.includes('validcid1234'), 'Valid parsed container ID must be reaped');
    for (const unsafe of ['--all', '-f', 'bad id', 'cid;touch /tmp/pwn', '']) {
      assert.equal(rmTargets.includes(unsafe), false, `Unsafe ps ID must never be passed to docker rm -f: ${unsafe}`);
    }

    const disconnectTargets = teardownOps
      .filter((a) => a[0] === 'network' && a[1] === 'disconnect' && a[2] === '-f')
      .map((a) => a[4]);
    assert.ok(disconnectTargets.includes('validendpoint5678'), 'Valid parsed endpoint ID must be disconnected');
    for (const unsafe of ['--force', 'bad endpoint', '$(id)']) {
      assert.equal(
        disconnectTargets.includes(unsafe),
        false,
        `Unsafe network inspect ID must never be passed to docker network disconnect: ${unsafe}`,
      );
    }

    // (c) reapContainersBySessionLabel must skip docker ps completely when sessionId fails safe-token validation
    const unsafeSessionId = '-evil=session,foo';
    await mgr.prepareLaunch({
      sessionId: unsafeSessionId,
      clusterName: 'cka-tok3',
      kubeconfig: hostKc,
      isAdminOverrideActive: () => false,
      onPolicyEvent: () => {},
    });
    const beforeUnsafeTeardown = dockerLog.length;
    await mgr.teardownSessionSandbox(unsafeSessionId);
    const unsafeTeardownOps = dockerLog.slice(beforeUnsafeTeardown);
    assert.equal(
      unsafeTeardownOps.some((a) => a[0] === 'ps'),
      false,
      'Unsafe sessionId must never be interpolated into docker ps --filter label',
    );
    assert.ok(
      unsafeTeardownOps.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === sandboxContainerNameFor(unsafeSessionId)),
      'Deterministic sanitized container name must still be reaped for unsafe raw sessionId',
    );
  } finally {
    await mgr.close();
    rt.cleanup();
  }
});
