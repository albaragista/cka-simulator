import assert from 'node:assert/strict';
import test from 'node:test';
import { buildJobConfigXml, validateBranch, validateJobName } from './setup-jenkins-neon-migration-job.mjs';
import { execFileSync } from 'node:child_process';

test('migration job config is explicit and isolated from sample', () => {
  assert.throws(() => validateJobName('sample'));
  assert.equal(validateBranch('development'), 'development');
  const xml = buildJobConfigXml();
  assert.match(xml, /cka-neon-migration|Jenkins|workflow/);
  assert.match(xml, /Jenkinsfile\.neon-migration/);
});

test('migration validator checks both target baselines without connecting to Neon', () => {
  for (const target of ['preview', 'production']) {
    const output = execFileSync(process.execPath, ['./ci/validate-neon-migration.mjs', target], { encoding: 'utf8' });
    assert.match(output, /Validated Neon/);
  }
});
