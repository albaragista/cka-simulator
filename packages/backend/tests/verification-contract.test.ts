import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeActionableRows, normalizeVerificationCommand } from '../src/verification.ts';

test('imported command-only verification defaults expectedExitCode to zero', () => {
  assert.deepEqual(normalizeVerificationCommand({ command: 'kubectl get pods' }), {
    command: 'kubectl get pods', expectedExitCode: 0,
  });
});

test('explicit nonzero verification exit code is preserved', () => {
  assert.deepEqual(normalizeVerificationCommand({ command: 'kubectl auth can-i delete pods', expectedExitCode: 1 }), {
    command: 'kubectl auth can-i delete pods', expectedExitCode: 1,
  });
  assert.deepEqual(normalizeVerificationCommand({ command: 'kubectl get pods', pattern: 'Running', expectedExitCode: 7 }), {
    command: 'kubectl get pods', pattern: 'Running', expectedExitCode: 7,
  });
});

test('empty actionable rows are filtered before persistence/rendering', () => {
  assert.deepEqual(normalizeActionableRows([
    { title: '', command: '' },
    { title: '  ', command: 'kubectl get pods' },
    { title: 'Pods exist', command: 'kubectl get pods' },
  ]), [{ title: 'Pods exist', command: 'kubectl get pods' }]);
});
