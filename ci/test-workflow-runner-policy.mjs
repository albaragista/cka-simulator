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

test('workflow YAML parses and all jobs use the AWS self-hosted runner', () => {
  for (const relativePath of workflowPaths) {
    const workflow = loadWorkflow(relativePath);
    assert.ok(workflow.on, `${relativePath} must declare triggers`);
    assert.ok(Object.hasOwn(workflow.on, 'pull_request'), `${relativePath} must run pull_request checks`);
    assert.ok(Object.hasOwn(workflow.on, 'push'), `${relativePath} must declare push behavior`);

    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      assert.deepEqual(
        job['runs-on'],
        ['self-hosted', 'self-hosted-aws'],
        `${relativePath}:${jobId} must use the AWS self-hosted runner`,
      );
    }
  }
});

test('all workflow event classes retain the same self-hosted policy', () => {
  for (const relativePath of workflowPaths) {
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    for (const eventName of ['pull_request', 'push', 'workflow_dispatch']) {
      assert.match(source, new RegExp(`\\b${eventName}\\b`), `${relativePath} must retain ${eventName}`);
    }
    if (relativePath.endsWith('security-review.yml')) {
      assert.match(source, /schedule:/, `${relativePath} must retain schedule scans`);
    }
    assert.doesNotMatch(source, /ubuntu-24\.04/, `${relativePath} must not route any event to ubuntu-24.04`);
  }
});

test('Gitleaks uses a per-job temporary directory on the persistent runner', () => {
  const source = fs.readFileSync(path.join(root, '.github/workflows/security-review.yml'), 'utf8');
  assert.match(source, /Prepare isolated Gitleaks temporary directory/);
  assert.match(source, /mkdir -p "\$RUNNER_TEMP\/gitleaks"/);
  assert.match(source, /chmod 700 "\$RUNNER_TEMP\/gitleaks"/);
  assert.match(source, /TMPDIR: \$\{\{ runner\.temp \}\}\/gitleaks/);
  assert.match(source, /gitleaks-action uses os\.tmpdir\(\)/);
});
