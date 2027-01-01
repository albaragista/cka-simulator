import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { validateBrokerStdin, validateBrokerStdinCommand } from '../src/terminalSandbox.ts';
import { createProcessRunner } from '../src/shell.ts';
import {
  classifyTerminalCommand,
  isLab17AllowlistedDebugNode,
  isExactLab17ChrootHostCommand,
  lab17DebugNodeFromCommand,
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
});

test('node-filesystem labs normalize sudo across learner task, hint, and solution text', () => {
  const content = loadContent();
  for (const number of [10, 11, 12, 29]) {
    const exercise = content.byNumber.get(number)!;
    const text = JSON.stringify({
      taskText: exercise.taskText,
      tasks: exercise.tasks,
      hints: exercise.hints,
      solution: exercise.solution,
    });
    assert.equal(/\bsudo\s+/.test(text), false, `lab ${number} still exposes sudo`);
  }
});

test('ActionableCheck preserves argv/script mode, expectation metadata, and explicit-set authority', () => {
  const set = checkSetFor({
    number: 29,
    verifyBlocks: [{ lang: 'bash', content: 'kubectl get pods' }],
    actionableChecks: [
      { id: 'a', title: 'script', script: 'kubectl get pods | awk \'NR > 1\'', expectationKind: 'matches', pattern: '^pod', flags: 'm' },
      { id: 'b', title: 'argv', command: 'kubectl get nodes', expectationKind: 'contains', expectedValue: 'Ready' },
      { id: 'b-duplicate', title: 'duplicate', command: 'kubectl get nodes', expectationKind: 'contains', expectedValue: 'Ready' },
    ],
  });
  assert.equal(set.checks.length, 2);
  assert.equal(set.checks[0]?.executionMode, 'script');
  assert.equal(set.checks[0]?.script, "kubectl get pods | awk 'NR > 1'");
  assert.equal(set.checks[0]?.pattern, '^pod');
  assert.equal(set.checks[0]?.flags, 'm');
  assert.deepEqual(actionableCheckFromCheck(set.checks[1]!), {
    id: 'b', title: 'argv', executionMode: 'argv', argv: ['get', 'nodes'],
    expectationKind: 'contains', expectedValue: 'Ready',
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
  assert.equal(classifyTerminalCommand('chroot /host', { context: 'node' }).action, 'blocked');
  assert.equal(classifyTerminalCommand('chroot /host', { context: 'node', allowLab17ChrootHost: true }).action, 'allow');
  assert.equal(classifyTerminalCommand('chroot /host', { context: 'workstation', allowLab17ChrootHost: true }).action, 'blocked');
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
