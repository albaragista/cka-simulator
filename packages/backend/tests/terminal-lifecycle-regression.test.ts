import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  TerminalSandboxManager,
  sandboxContainerNameFor,
  sandboxNetworkNameFor,
} from '../src/terminalSandbox.ts';
import { labWorkspaceSubpath } from '../src/workspace.ts';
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

    // (b) Rate-limit flood (message_limit -> 1008, +1 message_limit)
    const beforeRate = spy.snapshot();
    const rateConn = await openWs(rejectSession.id);
    const rateClose = new Promise<{ code: number; reason: string }>((resolve) =>
      rateConn.ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') })),
    );
    for (let i = 0; i < TERMINAL_WS_MESSAGE_BURST + 10; i += 1) {
      if (rateConn.ws.readyState === WebSocket.OPEN) {
        rateConn.ws.send(JSON.stringify({ type: 'input', data: 'a' }));
      }
    }
    assert.deepEqual(await rateClose, { code: 1008, reason: 'terminal message rate limit exceeded' });
    const afterRate = spy.snapshot();
    assert.equal(afterRate.callCount - beforeRate.callCount, 1);
    assert.equal(spy.calls[spy.calls.length - 1], 'message_limit');
    assert.equal(parseRejectionSample(metricsRegistry.renderPrometheusText(), 'message_limit'), 1);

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
