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
const runnerExpression =
  "${{ fromJSON((github.event_name == 'push' || github.event_name == 'workflow_dispatch') && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/development') && '[\"self-hosted\", \"self-hosted-aws\"]' || '[\"ubuntu-24.04\"]') }}";

function loadWorkflow(relativePath) {
  const absolutePath = path.join(root, relativePath);
  return parse(fs.readFileSync(absolutePath, 'utf8'));
}

function expectedRunner(eventName, ref) {
  const trusted =
    (eventName === 'push' || eventName === 'workflow_dispatch') &&
    (ref === 'refs/heads/main' || ref === 'refs/heads/development');
  return trusted ? ['self-hosted', 'self-hosted-aws'] : ['ubuntu-24.04'];
}

test('workflow YAML parses and declares the expected trust boundaries', () => {
  for (const relativePath of workflowPaths) {
    const workflow = loadWorkflow(relativePath);
    assert.ok(workflow.on, `${relativePath} must declare triggers`);
    assert.ok(Object.hasOwn(workflow.on, 'pull_request'), `${relativePath} must run pull_request checks`);
    assert.ok(Object.hasOwn(workflow.on, 'push'), `${relativePath} must declare protected push behavior`);

    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      assert.equal(
        job['runs-on'],
        runnerExpression,
        `${relativePath}:${jobId} must use the guarded runner expression`,
      );
    }
  }
});

test('pull_request and scheduled jobs resolve to GitHub-hosted runners', () => {
  assert.deepEqual(expectedRunner('pull_request', 'refs/pull/118/merge'), ['ubuntu-24.04']);
  assert.deepEqual(expectedRunner('schedule', 'refs/heads/development'), ['ubuntu-24.04']);
  assert.deepEqual(expectedRunner('workflow_dispatch', 'refs/heads/feature/untrusted'), ['ubuntu-24.04']);
});

test('protected push and manual promotion resolve to the AWS labels', () => {
  for (const eventName of ['push', 'workflow_dispatch']) {
    for (const ref of ['refs/heads/main', 'refs/heads/development']) {
      assert.deepEqual(expectedRunner(eventName, ref), ['self-hosted', 'self-hosted-aws']);
    }
  }
});
