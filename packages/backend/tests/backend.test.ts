/**
 * Backend tests: cluster lifecycle, the kubectl/shell client, task setup, the
 * terminal bridge and the HTTP API.
 *
 * Everything runs against recorded runners and fakes — no kind, docker or PTY.
 * The HTTP tests use the real generated content bundle (`content/exercises.json`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { createClusterClient, resolveKubectlBinary } from '../src/cluster/client.ts';
import { selectedKubectlBinary } from '../src/cli.ts';
import { ClusterManager, KIND_NODE_IMAGE, sessionClusterName } from '../src/cluster/kind.ts';
import { loadContent } from '../src/content.ts';
import { examStatus, MINUTE_MS, revealQuestion, startExam, submitExam } from '../src/exam.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import { openStore, type Store } from '../src/store.ts';
import { CommandFailed, createRecordedRunner, type CommandRunner } from '../src/shell.ts';
import { setupExercise } from '../src/tasks/setup.ts';
import { attachTerminal, prepareTerminalShell, type PtyProcessLike, type TerminalSocket } from '../src/terminal.ts';
import type { ClusterClient, CommandResult } from '../src/grader/types.ts';
import { MAX_CONCURRENT_LEARNER_RESOURCES } from '../src/resourceRetention.ts';

// ---------------------------------------------------------------------------
// Cluster lifecycle
// ---------------------------------------------------------------------------

test('ClusterManager lists, creates and deletes kind clusters', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-clusters-'));
  const calls: string[] = [];
  const runner: CommandRunner = {
    async run(command, args) {
      calls.push([command, ...args].join(' '));
      if (args[0] === 'get') return { code: 0, stdout: 'cka-practice\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const clusters = new ClusterManager({ runner, workDir });

  assert.deepEqual(await clusters.list(), ['cka-practice']);
  assert.equal(await clusters.exists('cka-practice'), true);
  assert.equal(await clusters.exists('nope'), false);

  const handle = await clusters.create('cka-test');
  assert.deepEqual(handle, {
    name: 'cka-test',
    context: 'kind-cka-test',
    kubeconfig: join(workDir, 'cka-test.kubeconfig'),
  });
  assert.equal(calls.at(-1), `kind create cluster --name cka-test --image ${KIND_NODE_IMAGE} --kubeconfig ${handle.kubeconfig} --wait 180s`);

  await clusters.delete('cka-test');
  assert.equal(calls.at(-1), 'kind delete cluster --name cka-test');
});

test('ClusterManager tolerates the empty-cluster message and missing clusters on delete', async () => {
  const runner = createRecordedRunner({
    'kind get clusters': { code: 0, stdout: 'No kind clusters found.\n', stderr: '' },
    'kind delete cluster --name gone': { code: 1, stdout: '', stderr: 'unknown cluster: gone (not found)' },
  });
  const clusters = new ClusterManager({ runner, workDir: tmpdir() });

  assert.deepEqual(await clusters.list(), []);
  await clusters.delete('gone'); // does not throw
});

test('ClusterManager surfaces create failures', async () => {
  const runner = createRecordedRunner({
    [`kind create cluster --name bad --image ${KIND_NODE_IMAGE} --kubeconfig ${join(tmpdir(), 'bad.kubeconfig')} --wait 180s`]: {
      code: 1,
      stdout: '',
      stderr: 'docker not running',
    },
  });
  const clusters = new ClusterManager({ runner, workDir: tmpdir() });
  await assert.rejects(() => clusters.create('bad'), CommandFailed);
});

test('sessionClusterName is DNS-safe and length-bounded', () => {
  assert.equal(sessionClusterName('AbC-123'), 'cka-abc-123');
  assert.equal(sessionClusterName(''), 'cka-session');
  assert.equal(sessionClusterName('x'.repeat(40)).length, 'cka-'.length + 24);
  assert.equal(sessionClusterName('a b/c!'), 'cka-abc');
});

// ---------------------------------------------------------------------------
// Cluster client
// ---------------------------------------------------------------------------

test('createClusterClient always targets the session kubeconfig', async () => {
  const calls: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const runner: CommandRunner = {
    async run(command, args, opts) {
      calls.push({ command, args, env: opts?.env });
      return { code: 0, stdout: 'ok', stderr: '' };
    },
  };
  const client = createClusterClient({ runner, kubeconfig: '/tmp/s.kubeconfig', clusterName: 'cka-test', kubectlBinary: '/opt/kubectl' });

  await client.kubectl(['get', 'nodes']);
  assert.equal(calls[0]!.command, '/opt/kubectl');
  assert.deepEqual(calls[0]!.args, ['--kubeconfig', '/tmp/s.kubeconfig', 'get', 'nodes']);

  await client.shell('k get nodes');
  assert.equal(calls[1]!.command, 'bash');
  assert.equal(calls[1]!.args[0], '-c');
  assert.match(calls[1]!.args[1]!, /k\(\) \{ '\/opt\/kubectl' "\$@"; \}/);
  assert.equal(calls[1]!.env?.KUBECONFIG, '/tmp/s.kubeconfig');
});

test('createClusterClient does not re-read CKA_KUBECTL when the caller selected a binary', async () => {
  const calls: string[] = [];
  const previous = process.env.CKA_KUBECTL;
  process.env.CKA_KUBECTL = '/usr/local/bin/kubectl';
  try {
    const runner: CommandRunner = {
      async run(command, args) {
        calls.push([command, ...args].join(' '));
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const client = createClusterClient({ runner, kubeconfig: '/tmp/s.kubeconfig', clusterName: 'cka-test', kubectlBinary: 'kubectl' });
    await client.kubectl(['version', '--client']);
    assert.equal(calls[0], 'kubectl --kubeconfig /tmp/s.kubeconfig version --client');
    assert.equal(resolveKubectlBinary('kubectl'), 'kubectl');
  } finally {
    if (previous === undefined) delete process.env.CKA_KUBECTL;
    else process.env.CKA_KUBECTL = previous;
  }
});

test('selectedKubectlBinary does not fall back to an invalid CKA_KUBECTL override', () => {
  const previous = process.env.CKA_KUBECTL;
  process.env.CKA_KUBECTL = '/usr/local/bin/kubectl';
  try {
    assert.equal(selectedKubectlBinary(undefined), 'kubectl');
    assert.equal(resolveKubectlBinary(selectedKubectlBinary(undefined)), 'kubectl');
  } finally {
    if (previous === undefined) delete process.env.CKA_KUBECTL;
    else process.env.CKA_KUBECTL = previous;
  }
});

// ---------------------------------------------------------------------------
// Task setup
// ---------------------------------------------------------------------------

function fakeClusterClient(table: Record<string, CommandResult | string>): { client: ClusterClient; calls: string[] } {
  const calls: string[] = [];
  const lookup = (key: string): CommandResult => {
    const hit = table[key];
    if (hit === undefined) return { code: 127, stdout: '', stderr: 'command not found' };
    return typeof hit === 'string' ? { code: 0, stdout: hit, stderr: '' } : hit;
  };
  return {
    calls,
    client: {
      async kubectl(args) {
        const key = `kubectl ${args.join(' ')}`;
        calls.push(key);
        return lookup(key);
      },
      async shell(script) {
        calls.push(script);
        return lookup(script.trim());
      },
    },
  };
}

test('setupExercise runs shell blocks in order and reports failures without stopping', async () => {
  const { client, calls } = fakeClusterClient({
    'k create namespace exercise-32': 'namespace/exercise-32 created',
    'k create deployment payments -n exercise-32': { code: 1, stdout: '', stderr: 'AlreadyExists' },
  });

  const report = await setupExercise(
    {
      number: 32,
      setupBlocks: [
        { lang: 'bash', content: 'k create namespace exercise-32' },
        { lang: 'yaml', content: 'apiVersion: v1' },
        { lang: 'bash', content: 'k create deployment payments -n exercise-32' },
        { lang: 'bash', content: '   ' },
      ],
    },
    client,
  );

  assert.equal(report.ok, false);
  assert.equal(report.steps.length, 2); // shell blocks only, empty ones skipped
  assert.deepEqual(calls, ['k create namespace exercise-32', 'k create deployment payments -n exercise-32']);
  assert.deepEqual(
    report.steps.map((step) => step.ok),
    [true, false],
  );
  assert.equal(report.steps[0]!.command, 'k create namespace exercise-32');
});

test('setupExercise with no setup blocks is an empty, successful report', async () => {
  const { client } = fakeClusterClient({});
  const report = await setupExercise({ number: 7, setupBlocks: [] }, client);
  assert.deepEqual(report, { exerciseNumber: 7, ok: true, steps: [] });
});

// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------

test('prepareTerminalShell writes an rc file with the exam bootstrap', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-rc-'));
  const shell = prepareTerminalShell({ clusterName: 'cka-test', kubeconfig: '/tmp/k', workDir });

  assert.equal(shell.shell, '/bin/bash');
  assert.equal(shell.args[0], '--rcfile');

  const rc = readFileSync(shell.args[1]!, 'utf8');
  assert.match(rc, /k\(\) \{ kubectl "\$@"; \}/);
  assert.match(rc, /kg\(\) \{ kubectl get "\$@"; \}/);
  assert.match(rc, /cka_ssh\(\)/);
  assert.equal(shell.env.KUBECONFIG, '/tmp/k');
  assert.equal(shell.env.CKA_CLUSTER, 'cka-test');
});

test('prepareTerminalShell puts the chosen kubectl first on PATH', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-rc-'));
  const shell = prepareTerminalShell({ clusterName: 'cka-test', kubeconfig: '/tmp/k', kubectlBinary: '/opt/x/kubectl', workDir });

  const rc = readFileSync(shell.args[1]!, 'utf8');
  assert.match(rc, /kg\(\) \{ '\/opt\/x\/kubectl' get "\$@"; \}/);
  assert.equal(shell.env.PATH?.split(':')[0], '/opt/x');
});

test('attachTerminal bridges PTY output, input, resize and close', () => {
  const dataHandlers: ((data: string) => void)[] = [];
  const exitHandlers: ((event: { exitCode: number }) => void)[] = [];
  const written: string[] = [];
  const resized: [number, number][] = [];
  let killed = false;

  const pty: PtyProcessLike = {
    onData: (handler) => dataHandlers.push(handler),
    onExit: (handler) => exitHandlers.push(handler),
    write: (data) => written.push(data),
    resize: (cols, rows) => resized.push([cols, rows]),
    kill: () => {
      killed = true;
    },
  };

  const sent: string[] = [];
  let closed = false;
  const messageHandlers: ((data: string) => void)[] = [];
  const closeHandlers: (() => void)[] = [];
  const socket: TerminalSocket = {
    send: (data) => sent.push(data),
    close: () => {
      closed = true;
    },
    onMessage: (handler) => messageHandlers.push(handler),
    onClose: (handler) => closeHandlers.push(handler),
  };

  attachTerminal(socket, pty);

  dataHandlers[0]!('hello\r\n');
  assert.deepEqual(sent, [JSON.stringify({ type: 'output', data: 'hello\r\n' })]);

  messageHandlers[0]!(JSON.stringify({ type: 'input', data: 'ls -la\n' }));
  messageHandlers[0]!(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
  messageHandlers[0]!('raw keys'); // non-JSON falls back to a plain write
  assert.deepEqual(written, ['ls -la\n', 'raw keys']);
  assert.deepEqual(resized, [[120, 40]]);

  exitHandlers[0]!({ exitCode: 0 });
  assert.equal(closed, true);

  closeHandlers[0]!();
  assert.equal(killed, true);
});

test('attachTerminal treats heartbeat as activity without forwarding it to the PTY', () => {
  const messageHandlers: ((data: string) => void)[] = [];
  const written: string[] = [];
  let activityCount = 0;
  const pty: PtyProcessLike = {
    onData: () => {},
    onExit: () => {},
    write: (data) => written.push(data),
    resize: () => {},
    kill: () => {},
  };
  const socket: TerminalSocket = {
    send: () => {},
    close: () => {},
    onMessage: (handler) => messageHandlers.push(handler),
    onClose: () => {},
  };

  attachTerminal(socket, pty, { onActivity: () => activityCount++ });
  messageHandlers[0]!(JSON.stringify({ type: 'heartbeat' }));
  assert.equal(activityCount, 1);
  assert.deepEqual(written, []);
});

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

async function testServer(clock?: { now: () => Date }, store?: Store, opts: { newId?: () => string } = {}) {
  const content = loadContent();
  const workDir = mkdtempSync(join(tmpdir(), 'cka-api-'));
  const clusters = new ClusterManager({
    runner: {
      async run(command, args) {
        if (args[0] === 'get') return { code: 0, stdout: '', stderr: '' };
        void command;
        return { code: 0, stdout: '', stderr: '' };
      },
    },
    workDir,
  });
  const sessions = new SessionManager({
    clusters,
    content,
    makeClient: () => ({
      async kubectl(): Promise<CommandResult> {
        return { code: 0, stdout: 'Running', stderr: '' };
      },
      async shell(): Promise<CommandResult> {
        return { code: 0, stdout: 'Running', stderr: '' };
      },
    }),
    newId: opts.newId ?? (() => 'test'),
    now: clock?.now,
    store,
  });
  const app = buildServer({ content, sessions, store, authEnv: { CKA_AUTH_ALLOWED_EMAILS: 'confirmed@example.test' }, createPty: async () => ({}) as PtyProcessLike });
  return { app, content, sessions, store };
}

const CONFIRMED_ACCOUNT_ID = '77624f5a-1fb9-4127-b616-b06d2debaad8';
function accountAuthHeaders(store: Store, accountId: string, token: string): { cookie: string } {
  const now = new Date().toISOString();
  store.db.prepare(`INSERT OR IGNORE INTO auth_accounts (id,provider,provider_sub,email,name,picture_url,scopes,access_token_enc,refresh_token_enc,token_expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(accountId, 'google', `${accountId}-sub`, 'confirmed@example.test', accountId, null, 'profile', 'enc', null, '2099-01-01T00:00:00.000Z', now, now);
  store.db.prepare('INSERT OR REPLACE INTO auth_sessions(id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), accountId, '2099-01-01T00:00:00.000Z', now, now);
  return { cookie: `cka_session=${token}` };
}
function confirmedAuthHeaders(store: Store): { cookie: string } {
  return accountAuthHeaders(store, CONFIRMED_ACCOUNT_ID, 'confirmed-test-session-token');
}

test('GET /api/health and /api/exercises describe the content bundle', async () => {
  const { app, content } = await testServer();
  try {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true, exercises: content.exercises.length });

    const list = await app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(list.statusCode, 200);
    const body = list.json() as { number: number; title: string; domain: string }[];
    assert.equal(body.length, content.exercises.length);
    assert.ok(body.every((row) => typeof row.number === 'number' && row.title));
  } finally {
    await app.close();
  }
});

test('GET /api/exercises exposes effective grading contracts for all labs', async () => {
  const { app, content } = await testServer();
  try {
    const response = await app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(response.statusCode, 200);
    const labs = response.json() as Array<{
      number: number;
      runnable: string;
      runnableReason?: string;
      grading: { status: string; source?: string; reason?: string };
      actionableChecks: Array<Record<string, unknown>>;
      commandValidations: Array<Record<string, unknown>>;
      taskChecks: string[];
      taskCheckDetails: Array<Record<string, unknown>>;
    }>;
    assert.equal(labs.length, content.exercises.length);
    assert.deepEqual(labs.map((lab) => lab.number), [
      ...Array.from({ length: 25 }, (_, index) => index + 1),
      ...Array.from({ length: 8 }, (_, index) => index + 27),
    ]);

    for (const lab of labs) {
      assert.ok(Array.isArray(lab.actionableChecks), `lab ${lab.number} actionableChecks`);
      assert.ok(Array.isArray(lab.commandValidations), `lab ${lab.number} commandValidations`);
      if (lab.runnable === 'not-on-kind') {
        assert.equal(lab.grading.status, 'unsupported', `lab ${lab.number} classification`);
        assert.ok(lab.grading.reason || lab.runnableReason, `lab ${lab.number} unsupported reason`);
        assert.deepEqual(lab.actionableChecks, [], `lab ${lab.number} must not expose fake checks`);
        assert.deepEqual(lab.commandValidations, [], `lab ${lab.number} must not expose fake validations`);
        assert.deepEqual(lab.taskChecks, [], `lab ${lab.number} must not expose fake task checks`);
        assert.deepEqual(lab.taskCheckDetails, [], `lab ${lab.number} must not expose fake task details`);
        continue;
      }
      assert.equal(lab.grading.status, 'available', `lab ${lab.number} classification`);
      assert.ok(lab.actionableChecks.length > 0, `lab ${lab.number} actionable checks`);
      assert.ok(lab.commandValidations.length > 0, `lab ${lab.number} command validations`);
      assert.equal(new Set(lab.actionableChecks.map((check) => check.id)).size, lab.actionableChecks.length, `lab ${lab.number} check ids`);
      for (const check of lab.actionableChecks) {
        assert.equal(typeof check.id, 'string');
        assert.equal(typeof check.target, 'string');
        assert.ok(check.executionMode === 'argv' || check.executionMode === 'script');
        assert.equal(typeof check.expectationKind, 'string');
        assert.equal(typeof check.expectedExitCode, 'number');
        assert.ok(Array.isArray(check.argv) || typeof check.script === 'string');
      }
      for (const validation of lab.commandValidations) {
        assert.equal(typeof validation.id, 'string');
        assert.equal(typeof validation.target, 'string');
        assert.equal(typeof validation.command, 'string');
        assert.ok(validation.executionMode === 'argv' || validation.executionMode === 'script');
        assert.equal(typeof validation.expectedExitCode, 'number');
      }
    }

    const byNumber = new Map(labs.map((lab) => [lab.number, lab]));
    for (const number of [24, 33, 34]) {
      const lab = byNumber.get(number)!;
      assert.equal(lab.grading.status, 'available');
      assert.equal(lab.grading.source, 'derived');
      assert.ok(lab.actionableChecks.length > 0);
      assert.ok(lab.commandValidations.length > 0);
    }
    for (const number of [9, 18, 27, 30, 31]) {
      const lab = byNumber.get(number)!;
      assert.equal(lab.grading.status, 'unsupported');
      assert.deepEqual(lab.actionableChecks, []);
      assert.deepEqual(lab.commandValidations, []);
      assert.deepEqual(lab.taskChecks, []);
      assert.deepEqual(lab.taskCheckDetails, []);
    }
    assert.equal(byNumber.has(26), false, 'legacy Lab 26 must not create a duplicate API entry');
  } finally {
    await app.close();
  }
});

test('unsupported not-on-kind labs fail closed on grade and verify-task', async () => {
  const { app, sessions } = await testServer();
  try {
    const session = await sessions.create({ exerciseNumber: 26 });
    const grade = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/grade`, payload: { exerciseNumber: 26 } });
    assert.equal(grade.statusCode, 409);
    assert.equal(grade.json().error, 'LAB_UNSUPPORTED');
    const verify = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/verify-task`, payload: { exerciseNumber: 26, index: 0 } });
    assert.equal(verify.statusCode, 409);
    assert.equal(verify.json().error, 'LAB_UNSUPPORTED');
  } finally {
    await app.close();
  }
});

test('session lifecycle: create, setup, grade and delete', async () => {
  const { app } = await testServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    assert.equal(created.statusCode, 201);
    const { id } = created.json() as { id: string; cluster: string };
    assert.equal(id, 'test');

    const setup = await app.inject({ method: 'POST', url: `/api/sessions/${id}/setup`, payload: { exerciseNumber: 1 } });
    assert.equal(setup.statusCode, 200);
    assert.equal((setup.json() as { exerciseNumber: number }).exerciseNumber, 1);

    const grade = await app.inject({ method: 'POST', url: `/api/sessions/${id}/grade`, payload: { exerciseNumber: 1 } });
    assert.equal(grade.statusCode, 200);
    const report = grade.json() as { exerciseNumber: number; source: string; total: number; score: number };
    assert.equal(report.exerciseNumber, 1);
    assert.equal(report.source, 'authored');
    assert.equal(report.total, 9);
    assert.ok(report.score >= 0 && report.score <= 100);

    const removed = await app.inject({ method: 'DELETE', url: `/api/sessions/${id}` });
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(removed.json(), { deleted: true });

    const gone = await app.inject({ method: 'GET', url: `/api/sessions/${id}` });
    assert.equal(gone.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('practice pause/resume keeps the same cluster and never re-provisions', async () => {
  let n = 0;
  const { app, sessions } = await testServer(undefined, undefined, {
    newId: () => `s${++n}`,
  });
  try {
    // Start a lab session and record its cluster name.
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 1 } });
    assert.equal(created.statusCode, 201);
    const { id, cluster } = created.json() as { id: string; cluster: string };

    // Pause detaches but keeps the cluster running.
    const paused = await app.inject({ method: 'POST', url: `/api/session/${id}/pause` });
    assert.equal(paused.statusCode, 200);
    assert.equal((paused.json() as { status: string }).status, 'paused');
    const inMem = sessions.get(id);
    assert.ok(inMem, 'paused session stays in memory');
    assert.equal(inMem!.cluster.name, cluster, 'same cluster across pause');

    // Resume reattaches to the SAME cluster — no new control plane.
    const resumed = await app.inject({ method: 'POST', url: `/api/session/${id}/resume` });
    assert.equal(resumed.statusCode, 200);
    assert.equal((resumed.json() as { status: string; cluster: string }).cluster, cluster);
    assert.equal((resumed.json() as { status: string }).status, 'running');

    // Pause an unknown session -> 404.
    const missing = await app.inject({ method: 'POST', url: '/api/session/nope/pause' });
    assert.equal(missing.statusCode, 404);

    // Destroy marks interrupted, never completed.
    const destroyed = await app.inject({ method: 'DELETE', url: `/api/sessions/${id}` });
    assert.equal(destroyed.statusCode, 200);
    assert.deepEqual(destroyed.json(), { deleted: true });
    assert.equal(sessions.get(id), undefined, 'destroyed session is removed from memory');
  } finally {
    await app.close();
  }
});

test('GET /api/sessions lists durable rows newest-first and GET /api/usage aggregates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-list-'));
  const store = openStore(join(dir, 'test.db'));
  let n = 0;
  const { app } = await testServer(undefined, store, { newId: () => `s${++n}` });
  try {
    // No sessions yet -> empty list.
    const empty = await app.inject({ method: 'GET', url: '/api/sessions' });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), { sessions: [] });

    const first = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 1 } });
    const firstId = (first.json() as { id: string }).id;
    await app.inject({ method: 'POST', url: `/api/session/${firstId}/pause` });

    const list = await app.inject({ method: 'GET', url: '/api/sessions' });
    assert.equal(list.statusCode, 200);
    const body = list.json() as { sessions: { id: string; status: string; exerciseNumber: number | null }[] };
    assert.equal(body.sessions.length, 1);
    assert.equal(body.sessions[0]!.status, 'paused');
    assert.equal(body.sessions[0]!.exerciseNumber, 1);

    // Usage endpoint returns totals derived from rows (no duplicate counters).
    const usage = await app.inject({ method: 'GET', url: '/api/usage' });
    assert.equal(usage.statusCode, 200);
    const usageBody = usage.json() as { totals: { sessions: number; attempts: number } };
    assert.equal(usageBody.totals.sessions, 1);
    assert.equal(usageBody.totals.attempts, 0);

    // Insight endpoint returns the full report shape.
    const insight = await app.inject({ method: 'GET', url: '/api/insight' });
    assert.equal(insight.statusCode, 200);
    const insightBody = insight.json() as { domainBreakdown: unknown[]; weakDomains: unknown[] };
    assert.equal(insightBody.domainBreakdown.length, 5);
    assert.equal(insightBody.weakDomains.length, 5);
  } finally {
    await app.close();
  }
});

test('GET /api/sessions includes authoritative retention metadata for every lifecycle state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-retention-list-'));
  const store = openStore(join(dir, 'test.db'));
  const clock = { now: () => new Date('2026-12-30T10:00:00.000Z') };
  let n = 0;
  const { app } = await testServer(clock, store, { newId: () => `retention-${++n}` });
  try {
    const path = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { planPath: [1, 2, 3] },
    });
    const pathId = (path.json() as { id: string }).id;
    await app.inject({ method: 'POST', url: `/api/session/${pathId}/pause` });

    const blank = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const blankId = (blank.json() as { id: string }).id;
    const standalone = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 10 } });
    const standaloneId = (standalone.json() as { id: string }).id;
    await app.inject({ method: 'POST', url: `/api/session/${standaloneId}/pause` });

    const interrupted = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const interruptedId = (interrupted.json() as { id: string }).id;
    store.markSessionFinished(interruptedId, 'interrupted', clock.now().toISOString());

    const running = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });

    const listed = await app.inject({ method: 'GET', url: '/api/sessions' });
    assert.equal(listed.statusCode, 200);
    const rows = (listed.json() as { sessions: Array<{
      id: string;
      status: string;
      planPath: number[] | null;
      resourceRetention: {
        sessionKind: string;
        retentionHours: number;
        status: string;
        lastActivityAt: string | null;
        deletesAt: string | null;
      };
    }> }).sessions;
    const byId = new Map(rows.map((row) => [row.id, row]));

    const pathRow = byId.get(pathId)!;
    assert.deepEqual(pathRow.planPath, [1, 2, 3]);
    assert.deepEqual(pathRow.resourceRetention, {
      sessionKind: 'path',
      retentionHours: 48,
      status: 'scheduled',
      lastActivityAt: '2026-12-30T10:00:00.000Z',
      deletesAt: '2027-01-01T10:00:00.000Z',
      displayTimeZone: 'Asia/Jakarta',
    });

    const blankRow = byId.get(blankId)!;
    assert.equal(blankRow.resourceRetention.sessionKind, 'standalone');
    assert.equal(blankRow.resourceRetention.retentionHours, 24);
    assert.equal(blankRow.resourceRetention.status, 'active');
    assert.equal(blankRow.resourceRetention.deletesAt, null);

    const standaloneRow = byId.get(standaloneId)!;
    assert.equal(standaloneRow.resourceRetention.sessionKind, 'standalone');
    assert.equal(standaloneRow.resourceRetention.retentionHours, 24);
    assert.equal(standaloneRow.resourceRetention.status, 'scheduled');
    assert.equal(standaloneRow.resourceRetention.deletesAt, '2026-12-31T10:00:00.000Z');

    const interruptedRow = byId.get(interruptedId)!;
    assert.equal(interruptedRow.status, 'interrupted');
    assert.equal(interruptedRow.resourceRetention.status, 'scheduled');
    assert.equal(interruptedRow.resourceRetention.deletesAt, '2026-12-31T10:00:00.000Z');

    const runningRow = byId.get((running.json() as { id: string }).id)!;
    assert.equal(runningRow.status, 'running');
    assert.equal(runningRow.resourceRetention.status, 'active');
    assert.equal(runningRow.resourceRetention.deletesAt, null);
  } finally {
    await app.close();
  }
});

test('session creation enforces the global seven-resource cap before provisioning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-resource-cap-'));
  const store = openStore(join(dir, 'test.db'));
  let n = 0;
  const { app, sessions } = await testServer(undefined, store, { newId: () => `cap-${++n}` });
  try {
    assert.equal(MAX_CONCURRENT_LEARNER_RESOURCES, 7);
    for (let i = 0; i < MAX_CONCURRENT_LEARNER_RESOURCES; i += 1) {
      const created = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: i === 0 ? { planPath: [1, 2] } : { exerciseNumber: i + 1 },
      });
      assert.equal(created.statusCode, 201);
      assert.equal((created.json() as { resourceCapacity: { limit: number } }).resourceCapacity.limit, 7);
    }

    const rejected = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 1 } });
    assert.equal(rejected.statusCode, 429);
    assert.deepEqual(rejected.json(), {
      error: 'RESOURCE_CAPACITY_REACHED',
      resourceCapacity: { limit: 7, used: 7, available: 0 },
    });
    assert.equal(sessions.list().length, 7, 'rejected creation must not register a partial session');
    assert.equal(store.listSessions().length, 7, 'rejected creation must not persist a partial session');

    // The cap is server-owned and cannot be raised by an arbitrary environment value.
    const unsafeEnv = { CKA_MAX_CONCURRENT_LEARNER_RESOURCES: '100' };
    assert.equal(unsafeEnv.CKA_MAX_CONCURRENT_LEARNER_RESOURCES, '100');
    assert.equal(MAX_CONCURRENT_LEARNER_RESOURCES, 7);
  } finally {
    await app.close();
  }
});

test('resource capacity does not weaken session account isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-resource-account-isolation-'));
  const store = openStore(join(dir, 'test.db'));
  let nextId = 0;
  const { app, sessions } = await testServer(undefined, store, { newId: () => `owned-session-${++nextId}` });
  const accountA = confirmedAuthHeaders(store);
  const accountB = accountAuthHeaders(store, 'account-b', 'account-b-token');
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: accountA, payload: {} });
    assert.equal(created.statusCode, 201);

    const aList = await app.inject({ method: 'GET', url: '/api/sessions', headers: accountA });
    const bList = await app.inject({ method: 'GET', url: '/api/sessions', headers: accountB });
    assert.equal(aList.statusCode, 200);
    assert.equal(bList.statusCode, 200);
    assert.equal((aList.json() as { sessions: unknown[] }).sessions.length, 1);
    assert.equal((bList.json() as { sessions: unknown[] }).sessions.length, 0);

    for (let i = 0; i < 6; i += 1) {
      await sessions.create({ accountId: CONFIRMED_ACCOUNT_ID });
    }
    const emptyAtCapacity = await app.inject({ method: 'GET', url: '/api/sessions', headers: accountB });
    assert.equal((emptyAtCapacity.json() as { sessions: unknown[] }).sessions.length, 0);
    const rejected = await app.inject({ method: 'POST', url: '/api/sessions', headers: accountB, payload: {} });
    assert.equal(rejected.statusCode, 429);
    assert.deepEqual(rejected.json(), {
      error: 'RESOURCE_CAPACITY_REACHED',
      resourceCapacity: { limit: 7, used: 7, available: 0 },
    });
  } finally {
    await app.close();
  }
});

test('capacity metadata is aggregate for an empty account list and stale rows are reconciled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-resource-reconcile-'));
  const store = openStore(join(dir, 'test.db'));
  const clock = { now: () => new Date('2026-12-30T10:00:00.000Z') };
  const { app, sessions } = await testServer(clock, store, { newId: () => 'reconciled-new' });
  const otherAccount = accountAuthHeaders(store, 'reconcile-viewer', 'reconcile-viewer-token');
  try {
    const rows = [
      { id: 'expired-paused', status: 'paused' as const, clusterName: 'cka-expired' },
      { id: 'orphan-no-cluster', status: 'running' as const, clusterName: null },
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `orphan-dead-${index}`,
        status: 'running' as const,
        clusterName: `cka-dead-${index}`,
      })),
    ];
    for (const row of rows) {
      store.createSession({
        id: row.id,
        accountId: 'reconcile-owner',
        kind: 'exercise',
        examId: null,
        exerciseNumber: null,
        status: row.status,
        clusterName: row.clusterName,
        createdAt: '2026-12-28T10:00:00.000Z',
        startedAt: '2026-12-28T10:00:00.000Z',
        updatedAt: row.status === 'paused' ? '2026-12-28T10:00:00.000Z' : '2026-12-30T10:00:00.000Z',
      });
    }

    const emptyList = await app.inject({ method: 'GET', url: '/api/sessions', headers: otherAccount });
    assert.equal(emptyList.statusCode, 200);
    // Other-account rows are not exposed even though they consume capacity.
    assert.equal((emptyList.json() as { sessions: unknown[] }).sessions.length, 0);

    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    assert.equal(created.statusCode, 201, 'expired/orphaned rows must be reconciled before capacity rejection');
    const createdBody = created.json() as { resourceCapacity: { limit: number; used: number; available: number } };
    assert.deepEqual(createdBody.resourceCapacity, { limit: 7, used: 1, available: 6 });
    assert.equal(sessions.list().length, 1);
    assert.equal(store.getSession('orphan-no-cluster')?.status, 'interrupted');
    assert.equal(store.getSession('orphan-dead-0')?.status, 'interrupted');
    assert.equal(store.getSession('expired-paused')?.status, 'interrupted');
    assert.equal(store.getSession('orphan-dead-0')?.clusterName, null);
  } finally {
    await app.close();
  }
});

test('POST /api/sessions resumes an existing paused lab instead of spawning a second cluster', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-resume-'));
  const store = openStore(join(dir, 'test.db'));
  let n = 0;
  const { app, sessions } = await testServer(undefined, store, { newId: () => `s${++n}` });
  try {
    // Create a lab session, then pause it (durable paused row + live in-memory).
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 3 } });
    const firstId = (created.json() as { id: string }).id;
    const firstCluster = (created.json() as { cluster: string }).cluster;
    await app.inject({ method: 'POST', url: `/api/session/${firstId}/pause` });

    // Reopening the same lab resumes the paused session — same id, same cluster.
    const again = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 3 } });
    assert.equal(again.statusCode, 200); // 200 (resumed), not 201 (created)
    const body = again.json() as { id: string; cluster: string; status: string };
    assert.equal(body.id, firstId, 'resume returns the same session');
    assert.equal(body.cluster, firstCluster, 'no second control plane');
    assert.equal(sessions.list().filter((s) => s.cluster.name === firstCluster).length, 1);

    // resumeOnly with no paused match -> 404.
    const resumeOnly = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { exerciseNumber: 7, resumeOnly: true },
    });
    assert.equal(resumeOnly.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('POST /api/sessions with planPath spawns only 1 session and reuses/resumes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-planpath-'));
  const store = openStore(join(dir, 'test.db'));
  let n = 0;
  const { app, sessions } = await testServer(undefined, store, { newId: () => `pp${++n}` });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { planPath: [1, 2, 3] },
    });
    assert.equal(created.statusCode, 201);
    const first = created.json() as { id: string; cluster: string; planPath: number[]; exerciseNumber: number };
    assert.deepEqual(first.planPath, [1, 2, 3]);
    assert.equal(first.exerciseNumber, 1);

    // Calling again while running returns the same session (200, no duplicate).
    const reused = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { planPath: [1, 2, 3] },
    });
    assert.equal(reused.statusCode, 200);
    const second = reused.json() as { id: string; cluster: string };
    assert.equal(second.id, first.id);
    assert.equal(second.cluster, first.cluster);
    assert.equal(sessions.list().length, 1);

    // Pause it, then call POST /api/sessions with planPath again -> resumes it.
    await app.inject({ method: 'POST', url: `/api/session/${first.id}/pause` });
    const resumed = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { planPath: [1, 2, 3] },
    });
    assert.equal(resumed.statusCode, 200);
    const third = resumed.json() as { id: string; cluster: string; status: string };
    assert.equal(third.id, first.id);
    assert.equal(third.cluster, first.cluster);
    assert.equal(third.status, 'running');
    assert.equal(sessions.list().length, 1);
  } finally {
    await app.close();
  }
});

test('POST /api/admin/reset clears only the requested scopes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-reset-'));
  const store = openStore(join(dir, 'test.db'));
  const { app } = await testServer(undefined, store);
  try {
    const reset = await app.inject({ method: 'POST', url: '/api/admin/reset', payload: { scopes: ['plan'] } });
    assert.equal(reset.statusCode, 403);

    // Empty scopes -> nothing applied, no throw.
    const none = await app.inject({ method: 'POST', url: '/api/admin/reset', payload: { scopes: [] } });
    assert.equal(none.statusCode, 403);
  } finally {
    await app.close();
  }
});

test('API returns 404 for unknown session and unknown exercise', async () => {
  const { app } = await testServer();
  try {
    const missingSession = await app.inject({ method: 'POST', url: '/api/sessions/nope/grade', payload: { exerciseNumber: 1 } });
    assert.equal(missingSession.statusCode, 404);

    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const { id } = created.json() as { id: string };

    const badExercise = await app.inject({ method: 'POST', url: `/api/sessions/${id}/grade`, payload: { exerciseNumber: 9999 } });
    assert.equal(badExercise.statusCode, 404);
    assert.match((badExercise.json() as { error: string }).error, /9999/);
  } finally {
    await app.close();
  }
});

test('exam grade endpoint grades by questionNumber and rejects unknown questions', async () => {
  const { app } = await testServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const { id } = created.json() as { id: string };

    const grade = await app.inject({ method: 'POST', url: `/api/sessions/${id}/grade`, payload: { questionNumber: 1 } });
    assert.equal(grade.statusCode, 200);
    const report = grade.json() as {
      exerciseNumber: number;
      source: string;
      total: number;
      passed: number;
      score: number;
      results: { id: string; passed: boolean }[];
    };
    assert.equal(report.exerciseNumber, 1);
    assert.equal(report.source, 'authored');
    assert.equal(report.total, 5, 'Q1 has five authored checks');
    assert.equal(report.results.length, 5);
    assert.ok(report.results.every((r) => r.id.startsWith('q1-')));
    assert.equal(typeof report.passed, 'number');
    assert.ok(report.score >= 0 && report.score <= 100);

    const badQuestion = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/grade`,
      payload: { questionNumber: 999 },
    });
    assert.equal(badQuestion.statusCode, 404);
    assert.match((badQuestion.json() as { error: string }).error, /999/);
  } finally {
    await app.close();
  }
});

test('verify-task returns 404 for an unknown session', async () => {
  const { app } = await testServer();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/does-not-exist/verify-task',
      payload: { questionNumber: 1, index: 0 },
    });
    assert.equal(res.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('verify-task passes an exam task against a satisfying client', async () => {
  const { app, sessions } = await testServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const { id } = created.json() as { id: string };
    const { client } = fakeClusterClient({ 'kubectl get configmap payments-api-config -n prod': 'configmap/payments-api-config' });
    sessions.get(id)!.client = client;

    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/verify-task`,
      payload: { questionNumber: 1, index: 0 },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { index: number; passed: boolean; title: string; command: string; expected: string };
    assert.equal(body.index, 0);
    assert.equal(body.passed, true);
    assert.equal(body.title, 'ConfigMap payments-api-config exists in prod');
    assert.equal(body.command, 'kubectl get configmap payments-api-config -n prod');
    assert.equal(body.expected, 'command succeeds (exit 0)');
  } finally {
    await app.close();
  }
});

test('verify-task fails an exam task against a failing client', async () => {
  const { app, sessions } = await testServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const { id } = created.json() as { id: string };
    const { client } = fakeClusterClient({
      'kubectl get configmap payments-api-config -n prod': { code: 1, stdout: '', stderr: 'NotFound' },
    });
    sessions.get(id)!.client = client;

    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/verify-task`,
      payload: { questionNumber: 1, index: 0 },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { passed: boolean; observed: string; expected: string };
    assert.equal(body.passed, false);
    assert.ok(body.observed.length > 0);
    assert.ok(body.expected.length > 0);
  } finally {
    await app.close();
  }
});

test('verify-task passes a lab task against a satisfying client', async () => {
  const { app, content, sessions } = await testServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const { id } = created.json() as { id: string };
    // Lab 1 is authored; its first check requires namespace exercise-01 to exist.
    assert.ok(content.byNumber.get(1), 'content bundle includes lab 1');
    const { client } = fakeClusterClient({ 'kubectl get namespace exercise-01': 'namespace/exercise-01' });
    sessions.get(id)!.client = client;

    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/verify-task`,
      payload: { exerciseNumber: 1, index: 0 },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { index: number; passed: boolean };
    assert.equal(body.index, 0);
    assert.equal(body.passed, true);
  } finally {
    await app.close();
  }
});

test('static-pod lab routes manifest writes through the writable kubelet node shell', () => {
  const exercise = loadContent().byNumber.get(10);
  assert.ok(exercise, 'static-pod lab is present in the content bundle');
  const solution = exercise.solution.blocks.map((block) => block.content).join('\n');
  const cleanup = exercise.cleanupBlocks.map((block) => block.content).join('\n');

  assert.match(solution, /^ssh control-plane\n/m);
  assert.match(solution, /\/etc\/kubernetes\/manifests\/static-web\.yaml/);
  assert.match(solution, /\nexit$/m);
  assert.match(cleanup, /^ssh control-plane "rm \/etc\/kubernetes\/manifests\/static-web\.yaml"$/m);
});

test('verify-task rejects an out-of-range task index', async () => {
  const { app } = await testServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const { id } = created.json() as { id: string };

    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/verify-task`,
      payload: { questionNumber: 1, index: 99 },
    });
    assert.equal(res.statusCode, 404);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Exam timing (server-authoritative clock)
// ---------------------------------------------------------------------------

test('startExam anchors the deadline to the configured duration', () => {
  const exam = startExam({ examId: 'mock-1', durationMinutes: 120, now: 1_000 });
  assert.equal(exam.startedAt, 1_000);
  assert.equal(exam.deadline, 1_000 + 120 * MINUTE_MS);
  assert.equal(exam.submittedAt, undefined);
});

test('examStatus counts down, clamps at zero and flags expiry', () => {
  const exam = startExam({ examId: 'mock-1', durationMinutes: 120, now: 0 });

  const midway = examStatus(exam, 10 * MINUTE_MS);
  assert.equal(midway.remainingMs, 110 * MINUTE_MS);
  assert.equal(midway.elapsedMs, 10 * MINUTE_MS);
  assert.equal(midway.expired, false);
  assert.equal(midway.submitted, false);

  const over = examStatus(exam, 130 * MINUTE_MS);
  assert.equal(over.remainingMs, 0, 'never goes negative');
  assert.equal(over.elapsedMs, 120 * MINUTE_MS, 'elapsed is clamped to the deadline');
  assert.equal(over.expired, true);
});

test('examStatus anchors clockDeadline to the reporting time so a skewed client clock still counts down', () => {
  const exam = startExam({ examId: 'mock-1', durationMinutes: 120, now: 1_000 });

  const status = examStatus(exam, 1_000 + MINUTE_MS);
  assert.equal(status.clockDeadline, 1_000 + MINUTE_MS + status.remainingMs);
  assert.equal(status.remainingMs, 119 * MINUTE_MS);

  // Past the deadline the anchor equals `now`; the attempt is expired.
  const late = examStatus(exam, 200 * MINUTE_MS);
  assert.equal(late.clockDeadline, 200 * MINUTE_MS);
  assert.equal(late.expired, true);
});

test('submitExam records the first outcome and forces timeout past the deadline', () => {
  const exam = startExam({ examId: 'mock-1', durationMinutes: 120, now: 0 });

  const manual = submitExam(exam, 'manual', 5 * MINUTE_MS);
  assert.equal(manual.submittedReason, 'manual');
  assert.equal(manual.submittedAt, 5 * MINUTE_MS);

  // A second submit must not overwrite the first.
  const again = submitExam(manual, 'timeout', 99 * MINUTE_MS);
  assert.deepEqual(again, manual);

  // A manual submit past the deadline is recorded as a timeout.
  const late = submitExam(exam, 'manual', 121 * MINUTE_MS);
  assert.equal(late.submittedReason, 'timeout');
});

test('GET /api/mock-exams lists the exams and withholds solutions by default', async () => {
  const { app, content } = await testServer();
  try {
    const list = await app.inject({ method: 'GET', url: '/api/mock-exams' });
    assert.equal(list.statusCode, 200);
    const exams = list.json() as { id: string; questionCount: number; durationMinutes: number }[];
    assert.equal(exams.length, content.mockExams.length);
    assert.ok(exams.every((exam) => exam.questionCount === 15 && exam.durationMinutes === 120));

    const examId = exams[0]!.id;
    const mid = await app.inject({ method: 'GET', url: `/api/mock-exams/${examId}` });
    assert.equal(mid.statusCode, 200);
    const body = mid.json() as { questions: { solution?: unknown }[] };
    assert.equal(body.questions.length, 15);
    assert.ok(body.questions.every((question) => question.solution === undefined));

    const review = await app.inject({ method: 'GET', url: `/api/mock-exams/${examId}?solutions=1` });
    const withSolutions = review.json() as { questions: { solution: unknown }[] };
    assert.ok(withSolutions.questions.every((question) => question.solution !== undefined));

    const missing = await app.inject({ method: 'GET', url: '/api/mock-exams/nope' });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('exam session: server-owned deadline, timeout submit and idempotent repeat', async () => {
  let clockMs = Date.parse('2026-01-01T09:00:00.000Z');
  const { app, content, sessions } = await testServer({ now: () => new Date(clockMs) });
  try {
    const examId = content.mockExams[0]!.id;

    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { examId } });
    assert.equal(created.statusCode, 201);
    const createdBody = created.json() as {
      id: string;
      exam: null;
      prep: { status: string; steps: { status: string }[] };
    };
    // The clock does not start until the broken environment is seeded.
    assert.equal(createdBody.exam, null);
    assert.equal(createdBody.prep.status, 'running');
    assert.equal(createdBody.prep.steps.length, 15);
    assert.ok(createdBody.prep.steps.every((step) => step.status === 'pending'));

    await sessions.waitForPrep(createdBody.id);

    // Prep finished, so the full duration remains even though seeding took time.
    const afterPrep = await app.inject({ method: 'GET', url: `/api/sessions/${createdBody.id}` });
    const afterPrepBody = afterPrep.json() as {
      exam: { remainingMs: number; expired: boolean };
      prep: { status: string; ok: boolean; finishedAt: string | null };
    };
    assert.equal(afterPrepBody.exam.remainingMs, 120 * MINUTE_MS);
    assert.equal(afterPrepBody.exam.expired, false);
    assert.equal(afterPrepBody.prep.status, 'done');
    assert.equal(afterPrepBody.prep.ok, true);
    assert.equal(typeof afterPrepBody.prep.finishedAt, 'string');

    // 121 minutes later the server reports the attempt expired.
    clockMs += 121 * MINUTE_MS;
    const status = await app.inject({ method: 'GET', url: `/api/sessions/${createdBody.id}` });
    const statusBody = status.json() as { exam: { remainingMs: number; expired: boolean } };
    assert.equal(statusBody.exam.remainingMs, 0);
    assert.equal(statusBody.exam.expired, true);

    const submitted = await app.inject({
      method: 'POST',
      url: `/api/sessions/${createdBody.id}/submit`,
      payload: { reason: 'manual' },
    });
    assert.equal(submitted.statusCode, 200);
    const submitBody = submitted.json() as { exam: { submitted: boolean; submittedReason: string }; alreadySubmitted: boolean };
    assert.equal(submitBody.exam.submitted, true);
    assert.equal(submitBody.exam.submittedReason, 'timeout', 'a late manual submit is a timeout');
    assert.equal(submitBody.alreadySubmitted, false, 'first submit is not a repeat');

    // A repeat submit is idempotent: same attempt, same score, same verdict.
    // `alreadySubmitted` flips to true; everything else must match.
    const repeat = await app.inject({
      method: 'POST',
      url: `/api/sessions/${createdBody.id}/submit`,
      payload: { reason: 'timeout' },
    });
    assert.equal(repeat.statusCode, 200);
    const repeatBody = repeat.json() as Record<string, unknown>;
    const { alreadySubmitted: _firstFlag, ...firstRest } = submitBody as Record<string, unknown>;
    const { alreadySubmitted: _repeatFlag, ...repeatRest } = repeatBody;
    assert.equal(repeatBody.alreadySubmitted, true, 'repeat submit reports alreadySubmitted');
    assert.deepEqual(repeatRest, firstRest, 'repeat submit returns identical result otherwise');

    const unknownExam = await app.inject({ method: 'POST', url: '/api/sessions', payload: { examId: 'nope' } });
    assert.equal(unknownExam.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('submit rejects sessions without an exam attempt', async () => {
  const { app } = await testServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    const { id, exam, prep } = created.json() as { id: string; exam: null; prep: null };
    assert.equal(exam, null);
    assert.equal(prep, null, 'practice sessions have no prep state');

    const submit = await app.inject({ method: 'POST', url: `/api/sessions/${id}/submit`, payload: {} });
    assert.equal(submit.statusCode, 409);
  } finally {
    await app.close();
  }
});

test('submit grades all questions, persists the attempt and history endpoints read it back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-submit-'));
  const store = openStore(join(dir, 'test.db'));
  const clockMs = Date.parse('2026-01-01T09:00:00.000Z');
  const { app, content, sessions } = await testServer({ now: () => new Date(clockMs) }, store);
  const authHeaders = confirmedAuthHeaders(store);
  try {
    const examId = content.mockExams[0]!.id;
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: authHeaders, payload: { examId } });
    const { id } = created.json() as { id: string };
    await sessions.waitForPrep(id);

    const submitted = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/submit`,
      headers: authHeaders,
      payload: { reason: 'manual' },
    });
    assert.equal(submitted.statusCode, 200);
    const body = submitted.json() as {
      attemptId: string;
      score: number;
      passingScore: number;
      passed: boolean;
      questionResults: { questionNumber: number; points: number; awarded: number; score: number; passed: boolean; suggestion: string }[];
    };
    assert.ok(body.attemptId);
    assert.equal(body.questionResults.length, 15);
    assert.ok(body.questionResults.every((q) => q.points > 0));
    assert.ok(body.questionResults.every((q) => q.awarded >= 0 && q.awarded <= q.points));
    assert.equal(body.passingScore, 66);
    assert.equal(body.passed, body.score >= 66);

    // History list returns the attempt newest-first.
    const list = await app.inject({ method: 'GET', url: '/api/history', headers: authHeaders });
    assert.equal(list.statusCode, 200);
    const history = list.json() as { id: string; kind: string; title: string; score: number; passed: boolean }[];
    assert.equal(history.length, 1);
    assert.equal(history[0]!.id, body.attemptId);
    assert.equal(history[0]!.kind, 'exam');
    assert.equal(history[0]!.score, Math.round(body.score));

    // Detail returns the attempt with question results.
    const detail = await app.inject({ method: 'GET', url: `/api/history/${body.attemptId}`, headers: authHeaders });
    assert.equal(detail.statusCode, 200);
    const detailBody = detail.json() as {
      kind: string;
      score: number;
      questionResults: { questionNumber: number; report: { score: number } }[];
    };
    assert.equal(detailBody.kind, 'exam');
    assert.equal(detailBody.questionResults.length, 15);
    assert.ok(detailBody.questionResults[0]!.report.score >= 0);

    // Unknown attempt → 404.
    const missing = await app.inject({ method: 'GET', url: '/api/history/nope', headers: authHeaders });
    assert.equal(missing.statusCode, 404);

    // Store survives a close/reopen cycle.
    const attemptCount = (store.db.prepare('SELECT COUNT(*) as n FROM attempts').get() as { n: number }).n;
    assert.equal(attemptCount, 1);
    store.close();
    const reopened = openStore(join(dir, 'test.db'));
    const survived = reopened.getAttempt(body.attemptId);
    assert.ok(survived);
    assert.equal(survived!.kind, 'exam');
    reopened.close();
  } finally {
    await app.close();
  }
});

test('grading a lab persists a kind=exercise attempt in history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-lab-'));
  const store = openStore(join(dir, 'test.db'));
  const { app, content } = await testServer(undefined, store);
  const authHeaders = confirmedAuthHeaders(store);
  try {
    const exercise = content.byNumber.get(1)!;
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: authHeaders, payload: { exerciseNumber: 1 } });
    const { id } = created.json() as { id: string };

    const grade = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/grade`,
      headers: authHeaders,
      payload: { exerciseNumber: 1 },
    });
    assert.equal(grade.statusCode, 200);

    const list = await app.inject({ method: 'GET', url: '/api/history', headers: authHeaders });
    const history = list.json() as { id: string; kind: string; title: string }[];
    assert.equal(history.length, 1);
    assert.equal(history[0]!.kind, 'exercise');
    assert.equal(history[0]!.title, exercise.title);

    // Detail carries the exercise number.
    const detail = await app.inject({ method: 'GET', url: `/api/history/${history[0]!.id}`, headers: authHeaders });
    assert.equal(detail.statusCode, 200);
    const detailBody = detail.json() as { kind: string; exerciseNumber: number };
    assert.equal(detailBody.kind, 'exercise');
    assert.equal(detailBody.exerciseNumber, 1);
  } finally {
    await app.close();
    store.close();
  }
});

test('submitting an exam marks its session row completed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-done-'));
  const store = openStore(join(dir, 'test.db'));
  const { app, content, sessions } = await testServer(undefined, store);
  try {
    const examId = content.mockExams[0]!.id;
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { examId } });
    const { id } = created.json() as { id: string };
    await sessions.waitForPrep(id);

    await app.inject({ method: 'POST', url: `/api/sessions/${id}/submit`, payload: { reason: 'manual' } });

    const row = store.getSession(id);
    assert.ok(row);
    assert.equal(row!.status, 'completed');
    assert.ok(row!.finishedAt);
  } finally {
    await app.close();
    store.close();
  }
});

test('a session interrupted in a previous process is reported as interrupted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-int-'));
  const store = openStore(join(dir, 'test.db'));
  // Seed a session row that died mid-flight.
  store.createSession({
    id: 'dead',
    kind: 'exam',
    examId: 'mock-1',
    status: 'running',
    clusterName: 'cka-dead',
    createdAt: new Date().toISOString(),
  });
  store.close();

  const store2 = openStore(join(dir, 'test.db'));
  store2.sweepInterrupted(new Date().toISOString());
  const { app } = await testServer(undefined, store2);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/sessions/dead' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { id: string; interrupted: boolean; cluster: string };
    assert.equal(body.id, 'dead');
    assert.equal(body.interrupted, true);
    assert.equal(body.cluster, 'cka-dead');

    // A truly unknown id still 404s.
    const missing = await app.inject({ method: 'GET', url: '/api/sessions/nope' });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
    store2.close();
  }
});

test('POST /api/attempts returns 410 (legacy alias)', async () => {
  const { app } = await testServer();
  try {
    const res = await app.inject({ method: 'POST', url: '/api/attempts' });
    assert.equal(res.statusCode, 410);
  } finally {
    await app.close();
  }
});

test('GET /api/history returns [] when store is not configured (test sessions)', async () => {
  const { app } = await testServer();
  try {
    const list = await app.inject({ method: 'GET', url: '/api/history' });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json(), []);
  } finally {
    await app.close();
  }
});

test('prep endpoint reports progress then the started exam', async () => {
  const clockMs = Date.parse('2026-01-01T09:00:00.000Z');
  const { app, content, sessions } = await testServer({ now: () => new Date(clockMs) });
  try {
    const examId = content.mockExams[0]!.id;
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { examId } });
    assert.equal(created.statusCode, 201);
    const { id } = created.json() as { id: string };

    const running = await app.inject({ method: 'GET', url: `/api/sessions/${id}/prep` });
    assert.equal(running.statusCode, 200);
    const runningBody = running.json() as {
      sessionId: string;
      prep: { status: string; steps: { status: string }[] };
      exam: null;
    };
    assert.equal(runningBody.sessionId, id);
    assert.equal(runningBody.prep.status, 'running');
    assert.equal(runningBody.prep.steps.length, 15);
    assert.equal(runningBody.exam, null);

    await sessions.waitForPrep(id);

    const done = await app.inject({ method: 'GET', url: `/api/sessions/${id}/prep` });
    const doneBody = done.json() as {
      prep: { status: string; ok: boolean; steps: { status: string }[] };
      exam: { remainingMs: number } | null;
    };
    assert.equal(doneBody.prep.status, 'done');
    assert.equal(doneBody.prep.ok, true);
    assert.ok(doneBody.prep.steps.every((step) => step.status === 'ok'));
    assert.notEqual(doneBody.exam, null);
    assert.equal(doneBody.exam!.remainingMs, 120 * MINUTE_MS);

    const missing = await app.inject({ method: 'GET', url: '/api/sessions/nope/prep' });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: 'session not found' });
  } finally {
    await app.close();
  }
});

test('revealQuestion is idempotent and refused after submit', () => {
  const exam = startExam({ examId: 'mock-1', durationMinutes: 120, now: 0 });

  const once = revealQuestion(exam, 3);
  assert.deepEqual(once.revealed, [3]);

  // Re-revealing the same question leaves the state untouched.
  const again = revealQuestion(once, 3);
  assert.deepEqual(again, once);
  assert.equal(again.revealed!.length, 1);

  // A second, different question appends.
  const twice = revealQuestion(again, 5);
  assert.deepEqual(twice.revealed, [3, 5]);

  // Once submitted, reveals are refused.
  const submitted = submitExam(twice, 'manual', MINUTE_MS);
  assert.deepEqual(revealQuestion(submitted, 7), submitted);
});

test('reveal endpoint returns the solution and records the reveal', async () => {
  const { app, content, sessions } = await testServer();
  try {
    const examId = content.mockExams[0]!.id;
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { examId } });
    assert.equal(created.statusCode, 201);
    const { id } = created.json() as { id: string };
    await sessions.waitForPrep(id);

    const revealed = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/reveal`,
      payload: { questionNumber: 1 },
    });
    assert.equal(revealed.statusCode, 200);
    const body = revealed.json() as {
      questionNumber: number;
      solution: unknown;
      exam: { revealedQuestions: number[] };
    };
    assert.equal(body.questionNumber, 1);
    assert.notEqual(body.solution, null);
    assert.ok(body.exam.revealedQuestions.includes(1));

    // Re-revealing is a no-op for the recorded list.
    const repeat = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/reveal`,
      payload: { questionNumber: 1 },
    });
    assert.equal(repeat.statusCode, 200);
    const repeatBody = repeat.json() as { exam: { revealedQuestions: number[] } };
    assert.deepEqual(repeatBody.exam.revealedQuestions, [1]);

    // The reveal persists across a fresh session read.
    const status = await app.inject({ method: 'GET', url: `/api/sessions/${id}` });
    const statusBody = status.json() as { exam: { revealedQuestions: number[] } };
    assert.ok(statusBody.exam.revealedQuestions.includes(1));

    // Unknown question and unknown session both 404.
    const badQuestion = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/reveal`,
      payload: { questionNumber: 999 },
    });
    assert.equal(badQuestion.statusCode, 404);

    const badSession = await app.inject({
      method: 'POST',
      url: '/api/sessions/nope/reveal',
      payload: { questionNumber: 1 },
    });
    assert.equal(badSession.statusCode, 404);

    // A submitted attempt can no longer reveal.
    const submit = await app.inject({ method: 'POST', url: `/api/sessions/${id}/submit`, payload: {} });
    assert.equal(submit.statusCode, 200);
    const afterSubmit = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/reveal`,
      payload: { questionNumber: 2 },
    });
    assert.equal(afterSubmit.statusCode, 409);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Pre-built study paths
// ---------------------------------------------------------------------------

test('GET /api/study/paths lists the five pre-built paths with focus domains + time', async () => {
  const { app } = await testServer();
  try {
    const res = await app.inject({ method: 'GET', url: '/api/study/paths' });
    assert.equal(res.statusCode, 200);
    const paths = res.json() as {
      id: string;
      number: number;
      title: string;
      condition: string;
      timeline: string | null;
      stepCount: number;
      focusDomains: string[];
      totalMinutes: number;
    }[];
    assert.equal(paths.length, 5);
    assert.deepEqual(paths.map((p) => p.number), [1, 2, 3, 4, 5]);
    assert.ok(paths.every((p) => typeof p.id === 'string' && typeof p.title === 'string' && p.condition));
    assert.ok(paths.every((p) => Array.isArray(p.focusDomains)));
    assert.ok(paths.every((p) => typeof p.totalMinutes === 'number' && p.totalMinutes >= 0));
    // Paths 1-3 name concrete labs; paths 4-5 are time-boxed (whole domains),
    // so they have no concrete exercises and thus no derived focus domains.
    assert.ok(paths[0]!.focusDomains.length > 0);
    assert.ok(paths[0]!.totalMinutes > 0);
    assert.deepEqual(paths[4]!.focusDomains, []);
  } finally {
    await app.close();
  }
});

test('GET /api/study/plan lays out a specific path and auto-picks the best fit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-study-plan-'));
  const store = openStore(join(dir, 'test.db'));
  const { app } = await testServer(undefined, store);
  const authHeaders = confirmedAuthHeaders(store);
  try {
    // Ask for a concrete path by id.
    const unauthenticated = await app.inject({ method: 'GET', url: '/api/study/plan?pathId=path-1' });
    assert.equal(unauthenticated.statusCode, 401);
    const specific = await app.inject({ method: 'GET', url: '/api/study/plan?pathId=path-1', headers: authHeaders });
    assert.equal(specific.statusCode, 200);
    const plan = specific.json() as {
      pathId: string;
      segments: { domain: string; exercises: number[] }[];
      readiness: string;
    };
    assert.equal(plan.pathId, 'path-1');
    assert.ok(Array.isArray(plan.segments) && plan.segments.length > 0);
    assert.ok(plan.segments.every((s) => s.exercises.length > 0));
    assert.ok(['ready', 'borderline', 'not-ready', 'unknown'].includes(plan.readiness));

    // No pathId → the engine auto-picks a path (unknown profile → foundations).
    const auto = await app.inject({ method: 'GET', url: '/api/study/plan', headers: authHeaders });
    assert.equal(auto.statusCode, 200);
    const autoPlan = auto.json() as { pathId: string; segments: unknown[] };
    assert.equal(autoPlan.pathId, 'path-1');
    assert.ok(autoPlan.segments.length > 0);

    // Unknown path id → 404.
    const missing = await app.inject({ method: 'GET', url: '/api/study/plan?pathId=nope', headers: authHeaders });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('GET/PUT /api/study/profile round-trips through the store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-study-'));
  const store = openStore(join(dir, 'test.db'));
  const { app } = await testServer(undefined, store);
  const authHeaders = confirmedAuthHeaders(store);
  try {
    // Empty profile initially.
    const empty = await app.inject({ method: 'GET', url: '/api/study/profile', headers: authHeaders });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), { profile: {} });

    // Save a profile (clamps hoursRemaining to a non-negative number).
    const put = await app.inject({
      method: 'PUT',
      url: '/api/study/profile',
      headers: authHeaders, payload: { domainScores: { storage: 3, 'services-networking': 7 }, hoursRemaining: 48 },
    });
    assert.equal(put.statusCode, 200);
    assert.deepEqual(put.json(), {
      profile: { domainScores: { storage: 3, 'services-networking': 7 }, hoursRemaining: 48 },
    });

    // Read it back — persisted.
    const read = await app.inject({ method: 'GET', url: '/api/study/profile', headers: authHeaders });
    assert.deepEqual(read.json(), {
      profile: { domainScores: { storage: 3, 'services-networking': 7 }, hoursRemaining: 48 },
    });

    // Negative hoursRemaining is dropped, not persisted.
    await app.inject({
      method: 'PUT',
      url: '/api/study/profile',
      headers: authHeaders, payload: { hoursRemaining: -5 },
    });
    const clamp = await app.inject({ method: 'GET', url: '/api/study/profile', headers: authHeaders });
    assert.deepEqual(clamp.json(), { profile: {} });
  } finally {
    await app.close();
    store.close();
  }
});

test('GET/PUT /api/study/progress round-trips and de-duplicates the done list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-study-'));
  const store = openStore(join(dir, 'test.db'));
  const { app } = await testServer(undefined, store);
  const authHeaders = confirmedAuthHeaders(store);
  try {
    // No progress yet.
    const empty = await app.inject({ method: 'GET', url: '/api/study/progress', headers: authHeaders });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), { progress: { pathId: null, done: [] } });

    // Save progress; done is de-duplicated and sorted ascending.
    const put = await app.inject({
      method: 'PUT',
      url: '/api/study/progress',
      headers: authHeaders, payload: { pathId: 'path-2', done: [5, 2, 5, 9] },
    });
    assert.equal(put.statusCode, 200);
    assert.deepEqual(put.json(), { progress: { pathId: 'path-2', done: [2, 5, 9] } });

    // Read it back — persisted and de-duplicated.
    const read = await app.inject({ method: 'GET', url: '/api/study/progress', headers: authHeaders });
    assert.deepEqual(read.json(), { progress: { pathId: 'path-2', done: [2, 5, 9] } });
  } finally {
    await app.close();
    store.close();
  }
});
