import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAdminLabPayload, validateAdminLab, canonicalFormFromLab, buildCanonicalLabPayload, validateCanonicalLab, type LabAuthoringForm } from '../src/lib/adminLabAuthoring.ts';

const form: LabAuthoringForm = { title: ' RBAC ', description: ' desc ', domain: 'storage', notes: ' note ', taskSteps: [{ text: ' first ' }, { text: 'second' }], commandChecks: [{ command: 'kubectl get pods', expected: 'Running' }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }] };
test('builds ordered draft payload without published state', () => { const payload = buildAdminLabPayload(form); assert.deepEqual(payload, { title: 'RBAC', description: 'desc', domain: 'storage', metadata: { notes: 'note', taskSteps: ['first', 'second'], commandChecks: [{ command: 'kubectl get pods', expected: 'Running' }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }] } }); assert.equal('published' in payload, false); });
test('reports domain and row validation errors while accepting arbitrary references', () => { const errors = validateAdminLab({ ...form, title: '', domain: '', commandChecks: [{ command: '', expected: '' }], references: [{ label: 'Docs', url: 'ftp://bad' }] }); assert.ok(errors.some((error) => error.includes('title'))); assert.ok(errors.some((error) => error.includes('canonical'))); assert.ok(errors.some((error) => error.includes('command'))); assert.equal(errors.some((error) => error.includes('http')), false); });

test('canonical lab mapping round-trips all editable field groups', () => {
  const input = { effective: { title: 'Effective', summary: 'Description', domain: 'storage', taskText: ['one', 'two'], resources: ['kubectl'], hints: [{ level: 1, title: 'Hint', items: ['nudge'], prose: [] }], solution: { summary: 'solve', prose: ['do it'], blocks: [] }, setupProse: ['prepare'], setupBlocks: [{ lang: 'sh', content: 'kubectl apply -f x' }], cleanupBlocks: [{ lang: 'sh', content: 'kubectl delete -f x' }] }, override: { title: 'Override', description: 'Edited', domain: 'storage', published: true, metadata: { content: { materials: ['material'], taskText: ['edited task'], hints: [{ level: 1, title: 'Hint', items: ['nudge'], prose: [] }], solution: { summary: 'solution', prose: [], blocks: [] }, commandValidations: [{ command: 'kubectl get pods', expectedOutput: 'Running', pattern: '^Running$' }], actionableChecks: [{ title: 'Check', command: 'kubectl get pods' }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }], setupProse: ['setup'], setupBlocks: [], cleanupBlocks: [] } } } };
  const form = canonicalFormFromLab(input);
  assert.equal(form.title, 'Override'); assert.deepEqual(form.taskSteps, ['edited task']); assert.equal(form.verificationCommands[0]?.pattern, '^Running$'); assert.equal(form.references[0]?.url, 'https://kubernetes.io/docs/');
  const payload = buildCanonicalLabPayload(form);
  assert.deepEqual((payload.content as Record<string, unknown>).materials, ['material']);
  assert.deepEqual((payload.content as Record<string, unknown>).actionableChecks, [{ title: 'Check', command: 'kubectl get pods', expectedOutput: '', pattern: '', exitStatus: 0 }]);
});

test('canonical mapping reads normalized verification and actionable rows from effective API payloads', () => {
  const form = canonicalFormFromLab({
    effective: {
      title: 'Lab 10', summary: 'effective', domain: 'storage',
      commandValidations: [{ command: 'kubectl get pods', expect: { kind: 'matches', pattern: 'Running' }, gradeable: false }, { command: 'kubectl get nodes', exitStatus: 0 }],
      actionableChecks: [{ title: 'Pods are running', command: 'kubectl get pods' }],
    },
    override: { title: 'Lab 10 override', metadata: { content: { taskText: ['custom task'] } } },
  });
  assert.deepEqual(form.verificationCommands, [
    { command: 'kubectl get pods', pattern: 'Running', exitStatus: 0, gradeable: false, expect: { kind: 'matches', pattern: 'Running' } },
    { command: 'kubectl get nodes', exitStatus: 0 },
  ]);
  assert.deepEqual(form.actionableChecks, [{ title: 'Pods are running', command: 'kubectl get pods', expectedOutput: '', pattern: '', exitStatus: 0 }]);
});

test('canonical payload preserves lossless expectation and execution schema fields', () => {
  const form = canonicalFormFromLab({ effective: {
    title: 'Lab 10', domain: 'storage', commandValidations: [{
      command: 'kubectl get pod web -o jsonpath={.status.phase}',
      expectationKind: 'matches', expectedValue: '', pattern: '^Running$', flags: 'i', executionMode: 'script',
    }],
  }});
  const row = (buildCanonicalLabPayload(form).content as Record<string, unknown>).commandValidations as Array<Record<string, unknown>>;
  assert.deepEqual(row[0], {
    command: 'kubectl get pod web -o jsonpath={.status.phase}', gradeable: true,
    pattern: '^Running$', flags: 'i', expectationKind: 'matches', executionMode: 'script', exitStatus: 0,
  });
});

test('canonical mapping reads backend provenance projection rows when effective grading fields are absent', () => {
  const form = canonicalFormFromLab({
    title: 'Lab 10', domain: 'storage',
    verificationRows: [{ command: 'kubectl get pods', condition: 'pods are Running', evidenceOnly: false }],
    actionableChecks: [{ id: '10-derived-1', title: 'Verify pods', command: 'kubectl get pods', expected: 'exit status 0' }],
    override: { title: 'Lab 10 override', metadata: { content: {} } },
  });
  assert.deepEqual(form.verificationCommands, [{ command: 'kubectl get pods', expectedOutput: 'pods are Running', exitStatus: 0 }]);
  assert.deepEqual(form.actionableChecks, [{ id: '10-derived-1', title: 'Verify pods', command: 'kubectl get pods', expected: 'exit status 0', expectedOutput: '', pattern: '', exitStatus: 0 }]);
});

test('canonical mapping derives actionable rows from Verify provenance and excludes evidence-only rows', () => {
  const form = canonicalFormFromLab({
    effective: {
      title: 'Lab 1', domain: 'storage',
      verificationRows: [
        { id: 'verify-1', title: 'Pods are running', command: 'kubectl get pods', condition: 'Running', actionable: true, evidenceOnly: false },
        { id: 'verify-2', title: 'Diagnostic output', command: 'kubectl get events', actionable: false, evidenceOnly: true },
      ],
    },
    override: { title: 'Lab 1 override', metadata: { content: {} } },
  });
  assert.deepEqual(form.actionableChecks, [{ id: 'verify-1', title: 'Pods are running', command: 'kubectl get pods', expectedOutput: 'Running', exitStatus: 0 }]);
});

test('canonical mapping preserves structured actionable regex patterns and keeps equals as output', () => {
  const form = canonicalFormFromLab({ effective: { title: 'Lab 10', domain: 'storage', actionableChecks: [
    { id: 'match', title: 'Pod has an IP', command: 'kubectl get pod web -o jsonpath={.status.podIP}', expected: 'output matches /^\\d+\\.\\d+\\.\\d+\\.\\d+/', expectation: { kind: 'matches', pattern: '^\\d+\\.\\d+\\.\\d+\\.\\d+' } },
    { id: 'equals', title: 'Pod is Running', command: 'kubectl get pod web -o jsonpath={.status.phase}', expected: 'output equals "Running"', expectation: { kind: 'equals', value: 'Running' } },
  ] } });
  assert.equal((form.actionableChecks[0] as Record<string, unknown>).pattern, '^\\d+\\.\\d+\\.\\d+\\.\\d+');
  assert.equal((form.actionableChecks[0] as Record<string, unknown>).expectedOutput, '');
  assert.equal((form.actionableChecks[1] as Record<string, unknown>).pattern, '');
  assert.equal((form.actionableChecks[1] as Record<string, unknown>).expectedOutput, 'Running');
});

test('canonical validation accepts arbitrary reference text while retaining verification gating', () => {
  const errors = validateCanonicalLab({ ...canonicalFormFromLab({}), title: '', domain: '', taskSteps: [''], verificationCommands: [{ command: 'kubectl get pods' }], references: [{ label: 'Docs', url: 'not-a-url' }] });
  assert.ok(errors.some((error) => error.includes('title'))); assert.ok(errors.some((error) => error.includes('verification'))); assert.equal(errors.some((error) => error.includes('http')), false);
});

test('canonical payload drops persisted blank actionable rows but preserves valid checks and reference text', () => {
  const form = canonicalFormFromLab({
    effective: { title: 'Effective', summary: 'Description', domain: 'storage' },
    override: { title: 'Override', metadata: { content: { actionableChecks: [{ title: '', command: '', expectedOutput: '', pattern: '' }, { title: 'Keep', command: 'kubectl get pods' }], references: [{ label: 'Internal', url: 'not-a-url' }] } } },
  });
  assert.deepEqual(form.actionableChecks, [{ title: 'Keep', command: 'kubectl get pods', expectedOutput: '', pattern: '', exitStatus: 0 }]);
  const payload = buildCanonicalLabPayload(form);
  assert.deepEqual((payload.content as Record<string, unknown>).actionableChecks, [{ title: 'Keep', command: 'kubectl get pods', expectedOutput: '', pattern: '', exitStatus: 0 }]);
  assert.deepEqual((payload.content as Record<string, unknown>).references, [{ label: 'Internal', url: 'not-a-url' }]);
});

test('canonical open materializes Verify blocks with exit status zero and complete actionable fields', () => {
  const form = canonicalFormFromLab({
    effective: {
      title: 'Lab 1', summary: 'Pods', domain: 'storage',
      verifyBlocks: [{ lang: 'bash', content: '# inspect pods\nkubectl get pods' }],
      actionableChecks: [{ title: 'Pods run', command: 'kubectl get pods', expected: 'Running', expectation: { kind: 'contains', value: 'Running' } }],
    },
    override: { title: 'Lab 1 override', metadata: { content: {} } },
  });
  assert.deepEqual(form.verificationCommands, [{ id: 'verify-block-1-1', title: 'Verify command', command: 'kubectl get pods', exitStatus: 0 }]);
  assert.deepEqual(form.actionableChecks, [{ title: 'Pods run', command: 'kubectl get pods', expected: 'Running', expectation: { kind: 'contains', value: 'Running' }, expectedOutput: 'Running', pattern: '', exitStatus: 0 }]);
});
