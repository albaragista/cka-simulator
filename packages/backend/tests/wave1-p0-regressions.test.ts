import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { examShellBootstrap } from '../src/examEnv.ts';
import { loadContent } from '../src/content.ts';
import { detectKubectl } from '../src/cli.ts';
import {
  actionableCheckFromCheck,
  checkSetFor,
} from '../src/grader/registry.ts';
import { TerminalSessionBroker, validateBrokerStdin, validateBrokerStdinCommand } from '../src/terminalSandbox.ts';
import { createProcessRunner } from '../src/shell.ts';
import {
  classifyTerminalCommand,
  isLab17AllowlistedDebugNode,
  isExactLab17ChrootHostCommand,
  lab17DebugNodeFromCommand,
  lab17InteractiveDebugNodeFromCommand,
  resolveLab17AllowlistedDebugNode,
  TerminalInputLineTracker,
} from '../src/terminalPolicy.ts';

test('US-1 kubectl detection skips an unrunnable PATH hit and selects the first runnable candidate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cka-kubectl-detect-'));
  const badDir = join(root, 'bad');
  const goodDir = join(root, 'good');
  mkdirSync(badDir);
  mkdirSync(goodDir);
  const bad = join(badDir, 'kubectl');
  const good = join(goodDir, 'kubectl');
  writeFileSync(bad, 'bad');
  writeFileSync(good, 'good');
  try {
    const runner = {
      async run(command: string) {
        return { code: command === bad ? 126 : 0, stdout: '', stderr: '' };
      },
    };
    assert.equal(await detectKubectl(runner, { PATH: `${badDir}${delimiter}${goodDir}` }), good);
  } finally {
    assert.equal(existsSync(good), true);
    rmSync(root, { recursive: true, force: true });
  }
});

test('Wave 1 kubectl bootstrap resolves the selected binary first and self-checks locally', () => {
  const rc = examShellBootstrap({ kubectlBinary: '/opt/kubectl', kubeconfig: '/tmp/k', clusterName: 'cka-test' });
  assert.match(rc, /export PATH='\/opt':"\$PATH"/);
  assert.match(rc, /kubectl\(\) \{ '\/opt\/kubectl' "\$@"; \}/);
  assert.doesNotMatch(rc, /kubectl version --client/);
});

test('DEBUG ssh routing is newline-tolerant, policy-checked, and stdin-safe', () => {
  const rc = examShellBootstrap({
    clusterName: 'cka-test',
    kubeconfig: '/etc/cka-sandbox/kubeconfig',
    sandboxBroker: { socketPath: '/run/cka/broker.sock', token: 'token', context: 'workstation' },
  });
  const manifestRoute = rc.indexOf('*"/etc/kubernetes/manifests/"*)');
  assert.ok(manifestRoute >= 0, 'manifest forwarding must remain available');
  assert.match(rc, /while \[\[ "\$cmd" == \$'\\n'\* \]\]/);
  assert.match(rc, /read -r -t 1 -N 1/);
  assert.match(rc, /control byte in argument/);
  assert.match(rc, /wait "\$__cka_head_pid"/);
});

test('US-2 materializes kubeconfig from the mounted source after an empty or restored workspace', () => {
  const rc = examShellBootstrap({
    kubeconfig: '/etc/cka-sandbox/kubeconfig',
    initialWorkspaceSubpath: 'lab-11-node-filesystem',
    sandboxBroker: { socketPath: '/run/cka/broker.sock', token: 'token', context: 'workstation' },
  });
  assert.match(rc, /command cp -- '\/etc\/cka-sandbox\/kubeconfig' "\$HOME\/\.kube\/config"/);
  assert.match(rc, /mkdir -p -- "\/workspace\/\$__sub".*__cka_materialize_kubeconfig/);
  assert.equal(rc.includes("cp -- '/workspace"), false, 'workspace wipe/restore must not be the kubeconfig source');
  assert.equal(rc.includes("cp -- '/etc/cka-sandbox/kubeconfig'"), true);
  assert.match(rc, /if \[ -e "\$HOME\/\.kube\/config" \] && \[ ! -f "\$HOME\/\.kube\/config" \]/);
  assert.match(rc, /command chmod 600 "\$HOME\/\.kube\/config"/);
  assert.match(rc, /FUNCNAME\[1\]:-.*__cka_materialize_kubeconfig/);
});

test('node-filesystem labs normalize sudo across learner task, hint, and solution text', () => {
  const content = loadContent();
  for (const number of [10, 11, 12, 29]) {
    const exercise = content.byNumber.get(number)!;
    const text = JSON.stringify(exercise);
    assert.equal(/\bsudo\s+/.test(text), false, `lab ${number} still exposes sudo`);
  }
});

test('ActionableCheck preserves argv/script mode, expectation metadata, and explicit-set authority', () => {
  const set = checkSetFor({
    number: 29,
    verifyBlocks: [{ lang: 'bash', content: 'kubectl get pods' }],
    actionableChecks: [
      { id: 'a', title: 'script', script: 'set -e\nkubectl get pods | awk \'NR > 1\'', expectationKind: 'matches', pattern: '^pod', flags: 'm' },
      { id: 'b', title: 'argv', argv: ['get', 'nodes'], expectationKind: 'contains', expectedValue: 'Ready' },
      { id: 'b-duplicate', title: 'duplicate', command: 'k   get   nodes', expectationKind: 'contains', expectedValue: 'Ready' },
    ],
  });
  assert.equal(set.checks.length, 2);
  assert.equal(set.checks[0]?.executionMode, 'script');
  assert.equal(set.checks[0]?.script, "set -e\nkubectl get pods | awk 'NR > 1'");
  assert.equal(set.checks[0]?.pattern, '^pod');
  assert.equal(set.checks[0]?.flags, 'm');
  assert.deepEqual(actionableCheckFromCheck(set.checks[1]!), {
    id: 'b', title: 'argv', executionMode: 'argv', argv: ['get', 'nodes'],
    expectationKind: 'contains', expectedValue: 'Ready', expectedOutput: 'Ready',
  });
});

test('Lab 10 authored checks preserve static-pod verification order and own UID semantics', () => {
  const checks = checkSetFor({ number: 10, verifyBlocks: [] }).checks;
  assert.deepEqual(checks.map((check) => check.id), [
    '10-static-path', '10-ready-image-port', '10-uid-node',
    '10-delete-recreate', '10-manifest-removed', '10-mirror-absent',
  ]);
  assert.deepEqual(checks.map((check) => check.phase), ['live', 'live', 'live', 'live', 'post-cleanup', 'post-cleanup']);
  assert.match(checks[2]!.script!, /UID=.*metadata\.uid/);
});

test('Lab 17 chroot exception requires exact command and server provenance', () => {
  assert.equal(isExactLab17ChrootHostCommand('chroot /host'), true);
  assert.equal(isExactLab17ChrootHostCommand('chroot /host /bin/sh'), false);
  assert.equal(lab17DebugNodeFromCommand('kubectl debug node/worker1 -it --image=busybox'), 'worker1');
  assert.equal(lab17DebugNodeFromCommand('kubectl debug node/cka-test-worker2 -it --image=busybox'), 'cka-test-worker2');
  assert.equal(isLab17AllowlistedDebugNode('cka-test-worker2', 'cka-test'), true);
  assert.equal(isLab17AllowlistedDebugNode('evil-worker', 'cka-test'), false);
  assert.equal(lab17DebugNodeFromCommand('kubectl debug node/evil; chroot /host'), null);
  assert.equal(lab17InteractiveDebugNodeFromCommand('k debug node/worker -it --image=busybox'), 'worker');
  assert.equal(lab17InteractiveDebugNodeFromCommand('kubectl debug node/worker -i -t --image=busybox'), 'worker');
  assert.equal(lab17InteractiveDebugNodeFromCommand('kubectl debug node/worker --stdin=false --tty=true'), null);
  assert.equal(lab17InteractiveDebugNodeFromCommand('kubectl debug node/worker'), null);
  assert.equal(lab17InteractiveDebugNodeFromCommand('kubectl debug node/worker -- true -it'), null);
  assert.equal(lab17InteractiveDebugNodeFromCommand('kubectl debug node/worker -- ls -it'), null);
  assert.equal(lab17InteractiveDebugNodeFromCommand('kubectl debug node/worker -- sh -c echo'), null);
  assert.equal(resolveLab17AllowlistedDebugNode('worker', 'cka-test'), 'cka-test-worker');
  assert.equal(resolveLab17AllowlistedDebugNode('cka-test-worker', 'cka-test'), 'cka-test-worker');
  assert.equal(classifyTerminalCommand('chroot /host', { context: 'node' }).action, 'blocked');
  assert.equal(classifyTerminalCommand('chroot /host', { context: 'node', allowLab17ChrootHost: true }).action, 'allow');
  assert.equal(classifyTerminalCommand('chroot /host', { context: 'workstation', allowLab17ChrootHost: true }).action, 'blocked');
});

test('Lab 17 prompt provenance uses a bounded ANSI-stripped rolling tail and numeric exits', () => {
  const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('lab17PromptTail = `${lab17PromptTail}${chunk}`.slice(-2048);'));
  assert.ok(source.includes('.replace(/\\x1b\\][^\\x07]*(?:\\x07|\\x1b\\\\)/g, \'\')'));
  assert.ok(source.includes('learner@cka-sandbox:[^\\r\\n]*[$#]'));
  assert.ok(source.includes('/^(?:exit|logout)(?:\\s+\\d+)?\\s*$/'));
});

test('terminal input flushes Ctrl+C and Ctrl+D before same-chunk command classification', () => {
  for (const cancel of ['\x03', '\x04']) {
    const tracker = new TerminalInputLineTracker();
    let allowLab17Chroot = true;
    const forwarded: string[] = [];
    const decisions: string[] = [];
    tracker.processChunk(`${cancel}chroot /host\r`, {
      onPassthrough: (data) => {
        forwarded.push(data);
        if (data === cancel) allowLab17Chroot = false;
      },
      onSubmitLine: (line) => {
        decisions.push(classifyTerminalCommand(line, {
          context: 'node',
          allowLab17ChrootHost: allowLab17Chroot,
        }).action);
        return 'block';
      },
    });
    assert.deepEqual(forwarded, [cancel]);
    assert.deepEqual(decisions, ['blocked']);
  }
});

test('DEBUG does not bypass policy checks for unsafe ssh redirections', () => {
  const rc = examShellBootstrap({
    clusterName: 'cka-test',
    kubeconfig: '/etc/cka-sandbox/kubeconfig',
    sandboxBroker: { socketPath: '/run/cka/broker.sock', token: 'token', context: 'workstation' },
  });
  assert.doesNotMatch(rc, /ssh\\ \*\|cka_ssh\\ \*\) return 0/);
  assert.match(rc, /--data-binary "\$cmd"/);
  assert.match(rc, /\*"\/etc\/kubernetes\/manifests\/"\*\)/);
  assert.match(rc, /\$cmd.*\*";"\*/);
  assert.match(rc, /\$cmd.*\*\$'\\n'\*/);
});

test('broker stdin is ordered, bounded, and rejects control injection without logging bytes', () => {
  assert.equal(validateBrokerStdin('line-1\nline-2\r\n'), 'line-1\nline-2\r\n');
  assert.throws(() => validateBrokerStdin('x'.repeat(4097)), /too_large/);
  assert.throws(() => validateBrokerStdin('ok\u0000bad'), /control_byte/);
  assert.throws(() => validateBrokerStdin('ok\u0007bad'), /control_byte/);
  validateBrokerStdinCommand('cat > /etc/kubernetes/manifests/static-web.yaml');
  validateBrokerStdinCommand('tee -a /var/lib/kubelet/config.yaml');
  assert.throws(() => validateBrokerStdinCommand('cat > /tmp/escape'), /not_allowlisted/);
  assert.throws(() => validateBrokerStdinCommand('cat $(echo /etc/kubernetes/manifests/x)'), /interpolation/);
  assert.throws(() => validateBrokerStdinCommand('cat > /etc/kubernetes/../passwd'), /traversal/);
  for (const interpreter of ['bash -c cat', 'sh -c cat', 'dash -c cat', 'zsh -c cat', 'ash -c cat', 'python -c x', 'perl -e x', 'ruby -e x', 'node -e x', 'awk 1', 'sed s/x/y/']) {
    assert.throws(() => validateBrokerStdinCommand(interpreter), /interpreter_forbidden/);
  }
  assert.throws(() => validateBrokerStdinCommand('tee /etc/kubernetes/manifests/x | cat'), /interpolation/);
});

test('shell runner captures stdout when bounded stdin is supplied', async () => {
  const result = await createProcessRunner().run('/bin/sh', ['-c', 'cat'], { stdin: 'ordered\nbytes\n' });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'ordered\nbytes\n');
});

test('Linux bash 5.2 broker path preserves stdin bytes and remains single-wrapped', async (t) => {
  let bashVersion = '';
  try { bashVersion = execFileSync('/bin/bash', ['--version'], { encoding: 'utf8' }); } catch { /* skip below */ }
  if (process.platform !== 'linux' || !/^GNU bash, version 5\.2\./.test(bashVersion)) {
    // Linux CI executes the full bash 5.2 path; macOS workers retain the
    // portable shell regressions above and skip this platform-specific check.
    t.skip('requires Linux bash 5.2');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'cka-wave1-stdin-'));
  const socketPath = join(dir, 'broker.sock');
  const seen: { stdin?: string; calls: number } = { calls: 0 };
  const broker = new TerminalSessionBroker({
    sessionId: 'wave1-stdin', clusterName: 'cka-wave1', socketPath, token: 'wave1-token',
    runner: { async run(_command, _args, opts) { seen.calls += 1; seen.stdin = opts?.stdin; return { code: 0, stdout: 'ok\n', stderr: '' }; } },
    isAdminOverrideActive: () => false, onPolicyEvent: () => {},
  });
  try {
    await broker.start();
    const rcPath = join(dir, 'rc.sh');
    writeFileSync(rcPath, examShellBootstrap({ clusterName: 'cka-wave1', kubeconfig: '/tmp/k', sandboxBroker: { socketPath, token: 'wave1-token', context: 'workstation' } }), 'utf8');
    await new Promise<void>((resolve, reject) => {
      execFile('/bin/bash', ['-c', `source ${JSON.stringify(rcPath)}; source ${JSON.stringify(rcPath)}; printf 'ordered\\nbytes\\n' | cka_ssh control-plane "tee /etc/kubernetes/manifests/static-web.yaml"`], { env: { ...process.env, HOME: dir } }, (error) => error ? reject(error) : resolve());
    });
    assert.equal(seen.stdin, 'ordered\nbytes\n');
    const callsAfterValid = seen.calls;
    const runInvalid = (byte: string): Promise<{ code: number; stderr: string }> => new Promise((resolve) => {
      execFile('/bin/bash', ['-c', `source ${JSON.stringify(rcPath)}; printf '${byte}' | cka_ssh control-plane "tee /etc/kubernetes/manifests/static-web.yaml"`], {
        env: { ...process.env, HOME: dir },
      }, (error, _stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stderr }));
    });
    const invalid = await runInvalid('\\001');
    assert.equal(invalid.code, 255);
    assert.match(invalid.stderr, /control byte in stdin/);
    assert.equal(seen.calls, callsAfterValid, 'invalid C0 stdin must fail before any broker request');
    const bell = await runInvalid('\\007');
    assert.equal(bell.code, 255);
    assert.match(bell.stderr, /control byte in stdin/);
    assert.equal(seen.calls, callsAfterValid, 'bell stdin must fail before any broker request');
  } finally {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
