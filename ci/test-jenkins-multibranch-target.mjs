import assert from 'node:assert/strict';
import { resolveMultibranchTarget } from './jenkins-multibranch-target.mjs';

assert.deepEqual(
  resolveMultibranchTarget({ CHANGE_ID: '42', CHANGE_BRANCH: 'feature/ci', CHANGE_TARGET: 'development' }),
  { prNumber: 42, headBranch: 'feature/ci', targetBranch: 'development' }
);
assert.equal(
  resolveMultibranchTarget({ CHANGE_ID: '7', CHANGE_BRANCH: 'development', CHANGE_TARGET: 'main' }).targetBranch,
  'main'
);
for (const env of [
  { CHANGE_ID: '', CHANGE_BRANCH: 'feature/ci', CHANGE_TARGET: 'main' },
  { CHANGE_ID: '0', CHANGE_BRANCH: 'feature/ci', CHANGE_TARGET: 'main' },
  { CHANGE_ID: '42', CHANGE_BRANCH: 'feature/ci', CHANGE_TARGET: 'staging' },
  { CHANGE_ID: '42', CHANGE_BRANCH: 'feature/../main', CHANGE_TARGET: 'development' },
]) {
  assert.throws(() => resolveMultibranchTarget(env));
}
console.log('Jenkins Multibranch target tests passed.');
