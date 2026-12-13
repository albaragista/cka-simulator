import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { prepareTerminalShell } from '../src/terminal.ts';
import {
  ensureLabWorkspace,
  ensureMockWorkspace,
  slugifyTitle,
} from '../src/workspace.ts';

test('slugifyTitle normalizes titles into clean folder slugs', () => {
  assert.equal(slugifyTitle('Pod Basics & Probes!'), 'pod-basics-probes');
});

test('ensureLabWorkspace creates padded reusable lab-NN-title directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'cka-ws-test-'));
  try {
    const dir1 = ensureLabWorkspace(root, 1, 'Pod Basics');
    assert.equal(dir1, join(root, 'lab-01-pod-basics'));
    assert.ok(existsSync(dir1));

    const dir2 = ensureLabWorkspace(root, 1, 'Pod Basics');
    assert.equal(dir2, dir1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureMockWorkspace creates fresh timestamped directory under mock-exam', () => {
  const root = mkdtempSync(join(tmpdir(), 'cka-ws-test-'));
  try {
    const d1 = new Date(2026, 11, 8, 16, 15, 0);
    const d2 = new Date(2026, 11, 8, 16, 15, 5);
    const dir1 = ensureMockWorkspace(root, 'mock-1', d1);
    const dir2 = ensureMockWorkspace(root, 'mock-1', d2);

    assert.equal(dir1, join(root, 'mock-exam', 'mock-1-20261208-161500'));
    assert.equal(dir2, join(root, 'mock-exam', 'mock-1-20261208-161505'));
    assert.notEqual(dir1, dir2);
    assert.ok(existsSync(dir1));
    assert.ok(existsSync(dir2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prepareTerminalShell uses provided cwd instead of HOME', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-shell-test-'));
  try {
    const shell = prepareTerminalShell({
      clusterName: 'cka-test',
      kubeconfig: '/tmp/kubeconfig',
      workDir,
      cwd: '/tmp/custom-lab-dir',
    });
    assert.equal(shell.cwd, '/tmp/custom-lab-dir');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
