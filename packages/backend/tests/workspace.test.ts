import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareTerminalShell } from '../src/terminal.ts';
import {
  assertValidWorkspaceSubpath,
  blankWorkspaceSubpath,
  deriveWorkspaceSubpath,
  ensureLabWorkspace,
  ensureMockWorkspace,
  labWorkspaceSubpath,
  mockWorkspaceSubpath,
  sandboxWorkspacePath,
  slugifyTitle,
} from '../src/workspace.ts';
import {
  captureWorkspaceDirectory,
  normalizeWorkspacePath,
  restoreWorkspaceDirectory,
  sha256Content,
  validateWorkspaceFiles,
  WorkspaceValidationError,
} from '../src/sync/workspace.ts';

test('slugifyTitle normalizes titles into clean folder slugs', () => {
  assert.equal(slugifyTitle('Pod Basics & Probes!'), 'pod-basics-probes');
});

test('ensureLabWorkspace creates padded reusable lab-NN-title directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'cka-ws-test-'));
  try {
    const dir1 = ensureLabWorkspace(root, 1, 'Pod Basics');
    assert.equal(dir1, join(root, 'lab-01-pod-basics'));
    assert.ok(existsSync(dir1));
    assert.equal(ensureLabWorkspace(root, 1, 'Pod Basics'), dir1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ensureMockWorkspace creates timestamped directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'cka-ws-test-'));
  try {
    const dir1 = ensureMockWorkspace(root, 'mock-1', new Date(2026, 11, 8, 16, 15, 0));
    const dir2 = ensureMockWorkspace(root, 'mock-1', new Date(2026, 11, 8, 16, 15, 5));
    assert.equal(dir1, join(root, 'mock-exam', 'mock-1-20261208-161500'));
    assert.equal(dir2, join(root, 'mock-exam', 'mock-1-20261208-161505'));
    assert.ok(existsSync(dir1)); assert.ok(existsSync(dir2));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('prepareTerminalShell uses provided cwd instead of HOME', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-shell-test-'));
  try {
    const shell = prepareTerminalShell({ clusterName: 'cka-test', kubeconfig: '/tmp/kubeconfig', workDir, cwd: '/tmp/custom-lab-dir' });
    assert.equal(shell.cwd, '/tmp/custom-lab-dir');
  } finally { rmSync(workDir, { recursive: true, force: true }); }
});

test('SBXLAB-01 workspace subpaths reject traversal and metacharacters', () => {
  assert.equal(assertValidWorkspaceSubpath('lab-08-node-drain-and-cordon'), 'lab-08-node-drain-and-cordon');
  assert.equal(assertValidWorkspaceSubpath('blank-a1b2c3d4'), 'blank-a1b2c3d4');
  assert.equal(assertValidWorkspaceSubpath('mock-exam/cka-mock-1-20261219'), 'mock-exam/cka-mock-1-20261219');
  assert.equal(sandboxWorkspacePath('lab-08-node-drain-and-cordon'), '/workspace/lab-08-node-drain-and-cordon');
  assert.equal(labWorkspaceSubpath(8, 'Node Drain and Cordon'), 'lab-08-node-drain-and-cordon');
  assert.equal(mockWorkspaceSubpath('cka-mock-1', new Date(2026, 11, 19, 20, 30, 0)), 'mock-exam/cka-mock-1-20261219-203000');
  assert.equal(blankWorkspaceSubpath('a1b2c3d4-9999-0000'), 'blank-a1b2c3d4');
  for (const bad of ['', '../etc', 'lab-01/../etc', '/etc/passwd', '/workspace/lab-01', '-leading-dash', 'a/b/c', 'other-dir/lab-01', 'mock-exam/', 'mock-exam/-bad', 'lab-01;docker ps', "lab-01'$(id)", 'lab-01`id`', 'lab-01\nid', 'LAB-01-UPPER', 'a'.repeat(65), `mock-exam/${'a'.repeat(65)}`]) {
    assert.throws(() => assertValidWorkspaceSubpath(bad), /Invalid workspace subpath/);
  }
});

test('SBXLAB-01 deriveWorkspaceSubpath resolves hydrated sessions', () => {
  assert.equal(deriveWorkspaceSubpath({ exerciseNumber: 8, exerciseTitle: 'Node Drain and Cordon', sessionId: 'sess-hydrated-1' }), 'lab-08-node-drain-and-cordon');
  assert.equal(deriveWorkspaceSubpath({ workspaceDir: '/opt/cka-simulator/lab-workspace/lab-07-statefulset-deployment', sessionId: 'sess-hydrated-2' }), 'lab-07-statefulset-deployment');
  assert.equal(deriveWorkspaceSubpath({ examId: 'mock-1', createdAt: '2026-12-19T12:00:00.000Z', sessionId: 'sess-hydrated-3' })?.startsWith('mock-exam/mock-1-'), true);
  assert.equal(deriveWorkspaceSubpath({ sessionId: 'a1b2c3d4-5555-6666' }), 'blank-a1b2c3d4');
});

test('workspace paths reject absolute, traversal, and control characters', () => {
  assert.equal(normalizeWorkspacePath('manifests/pod.yaml'), 'manifests/pod.yaml');
  for (const path of ['/etc/passwd', '../escape', 'a/../../escape', 'bad\u0000name']) {
    assert.throws(() => normalizeWorkspacePath(path), WorkspaceValidationError);
  }
});

test('workspace records validate checksums, modes, and duplicate paths', () => {
  const contentBase64 = Buffer.from('hello').toString('base64');
  const sha256 = sha256Content(contentBase64);
  const row = { labNumber: 12, path: 'lab-12.txt', contentBase64, sha256, mode: 0o644, modifiedAt: new Date().toISOString() };
  assert.equal(validateWorkspaceFiles([row])[0]?.path, 'lab-12.txt');
  assert.throws(() => validateWorkspaceFiles([row, row]), WorkspaceValidationError);
  assert.throws(() => validateWorkspaceFiles([{ ...row, sha256: '0'.repeat(64) }]), WorkspaceValidationError);
});

test('workspace directory capture and atomic restore round-trip regular files only', () => {
  const root = mkdtempSync(join(tmpdir(), 'cka-workspace-'));
  const restored = mkdtempSync(join(tmpdir(), 'cka-workspace-restored-'));
  try {
    writeFileSync(join(root, 'lab-12.txt'), 'persistent');
    const snapshot = captureWorkspaceDirectory(root, 12);
    assert.equal(snapshot.files[0]?.path, 'lab-12.txt');
    writeFileSync(join(restored, 'old.txt'), 'remove me');
    restoreWorkspaceDirectory(restored, snapshot.files);
    assert.equal(String(readFileSync(join(restored, 'lab-12.txt'))), 'persistent');
    assert.equal(existsSync(join(restored, 'old.txt')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(restored, { recursive: true, force: true });
  }
});

test('workspace capture rejects symlinks and special files', () => {
  const root = mkdtempSync(join(tmpdir(), 'cka-workspace-link-'));
  try {
    symlinkSync('/tmp', join(root, 'escape'));
    assert.throws(() => captureWorkspaceDirectory(root, 1), WorkspaceValidationError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
