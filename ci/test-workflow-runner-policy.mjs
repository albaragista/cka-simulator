import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const root = process.cwd();
const workflowPaths = [
  '.github/workflows/ci.yml',
  '.github/workflows/security-review.yml',
];
function loadWorkflow(relativePath) {
  const absolutePath = path.join(root, relativePath);
  return parse(fs.readFileSync(absolutePath, 'utf8'));
}

const runnerExpression =
  "${{ fromJSON((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/development') && '[\"self-hosted\", \"self-hosted-aws\"]' || '[\"ubuntu-24.04\"]') }}";

function expectedRunner(eventName, ref) {
  const trusted =
    (eventName === 'push' || eventName === 'workflow_dispatch') &&
    (ref === 'refs/heads/main' || ref === 'refs/heads/development');
  return trusted ? ['self-hosted', 'self-hosted-aws'] : ['ubuntu-24.04'];
}

test('workflow YAML parses and declares the guarded runner policy', () => {
  for (const relativePath of workflowPaths) {
    const workflow = loadWorkflow(relativePath);
    assert.ok(workflow.on, `${relativePath} must declare triggers`);
    assert.ok(Object.hasOwn(workflow.on, 'pull_request'), `${relativePath} must run pull_request checks`);
    assert.ok(Object.hasOwn(workflow.on, 'push'), `${relativePath} must declare push behavior`);

    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      assert.equal(
        job['runs-on'],
        runnerExpression,
        `${relativePath}:${jobId} must use the guarded runner expression`,
      );
    }
  }
});

test('untrusted events resolve to GitHub-hosted runners', () => {
  assert.deepEqual(expectedRunner('pull_request', 'refs/pull/124/merge'), ['ubuntu-24.04']);
  assert.deepEqual(expectedRunner('schedule', 'refs/heads/development'), ['ubuntu-24.04']);
  assert.deepEqual(expectedRunner('workflow_dispatch', 'refs/heads/feature/untrusted'), ['ubuntu-24.04']);
});

test('protected pushes and manual promotion resolve to AWS labels', () => {
  for (const eventName of ['push', 'workflow_dispatch']) {
    for (const ref of ['refs/heads/main', 'refs/heads/development']) {
      assert.deepEqual(expectedRunner(eventName, ref), ['self-hosted', 'self-hosted-aws']);
    }
  }
});

test('workflow event classes and credential isolation are explicit', () => {
  for (const relativePath of workflowPaths) {
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    for (const eventName of ['pull_request', 'push', 'workflow_dispatch']) {
      assert.match(source, new RegExp(`\\b${eventName}\\b`), `${relativePath} must retain ${eventName}`);
    }
    if (relativePath.endsWith('security-review.yml')) {
      assert.match(source, /schedule:/, `${relativePath} must retain schedule scans`);
    }
    assert.match(source, /ubuntu-24\.04/, `${relativePath} must define the hosted PR runner`);
    assert.match(source, /fromJSON\(/, `${relativePath} must guard runner selection by event and ref`);
  }
  const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.doesNotMatch(ci, /environment:\s*DOCKERHUB/);
  assert.doesNotMatch(ci, /DOCKERHUB_(?:USERNAME|TOKEN)/);
});

test('Gitleaks uses the pinned hosted action without comment writes', () => {
  const source = fs.readFileSync(path.join(root, '.github/workflows/security-review.yml'), 'utf8');
  assert.match(source, /gitleaks\/gitleaks-action@e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e/);
  assert.match(source, /GITLEAKS_ENABLE_COMMENTS: "false"/);
  assert.match(source, /fetch-depth: 0/);
  assert.match(source, /pull-requests: read/);
});
