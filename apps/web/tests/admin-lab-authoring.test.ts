import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAdminLabPayload, validateAdminLab, canonicalFormFromLab, buildCanonicalLabPayload, validateCanonicalLab, type LabAuthoringForm } from '../src/lib/adminLabAuthoring.ts';

const form: LabAuthoringForm = { title: ' RBAC ', description: ' desc ', domain: 'storage', notes: ' note ', taskSteps: [{ text: ' first ' }, { text: 'second' }], commandChecks: [{ command: 'kubectl get pods', expected: 'Running' }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }] };
test('builds ordered draft payload without published state', () => { const payload = buildAdminLabPayload(form); assert.deepEqual(payload, { title: 'RBAC', description: 'desc', domain: 'storage', metadata: { notes: 'note', taskSteps: ['first', 'second'], commandChecks: [{ command: 'kubectl get pods', expected: 'Running' }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }] } }); assert.equal('published' in payload, false); });
test('reports domain, row, and URL validation errors', () => { const errors = validateAdminLab({ ...form, title: '', domain: '', commandChecks: [{ command: '', expected: '' }], references: [{ label: 'Docs', url: 'ftp://bad' }] }); assert.ok(errors.some((error) => error.includes('title'))); assert.ok(errors.some((error) => error.includes('canonical'))); assert.ok(errors.some((error) => error.includes('command'))); assert.ok(errors.some((error) => error.includes('http'))); });

test('canonical lab mapping round-trips all editable field groups', () => {
  const input = { effective: { title: 'Effective', summary: 'Description', domain: 'storage', taskText: ['one', 'two'], resources: ['kubectl'], hints: [{ level: 1, title: 'Hint', items: ['nudge'], prose: [] }], solution: { summary: 'solve', prose: ['do it'], blocks: [] }, setupProse: ['prepare'], setupBlocks: [{ lang: 'sh', content: 'kubectl apply -f x' }], cleanupBlocks: [{ lang: 'sh', content: 'kubectl delete -f x' }] }, override: { title: 'Override', description: 'Edited', domain: 'storage', published: true, metadata: { content: { materials: ['material'], taskText: ['edited task'], hints: [{ level: 1, title: 'Hint', items: ['nudge'], prose: [] }], solution: { summary: 'solution', prose: [], blocks: [] }, commandValidations: [{ command: 'kubectl get pods', expectedOutput: 'Running', pattern: '^Running$' }], actionableChecks: [{ title: 'Check', command: 'kubectl get pods' }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }], setupProse: ['setup'], setupBlocks: [], cleanupBlocks: [] } } } };
  const form = canonicalFormFromLab(input);
  assert.equal(form.title, 'Override'); assert.deepEqual(form.taskSteps, ['edited task']); assert.equal(form.verificationCommands[0]?.pattern, '^Running$'); assert.equal(form.references[0]?.url, 'https://kubernetes.io/docs/');
  const payload = buildCanonicalLabPayload(form);
  assert.deepEqual((payload.content as Record<string, unknown>).materials, ['material']);
  assert.deepEqual((payload.content as Record<string, unknown>).actionableChecks, [{ title: 'Check', command: 'kubectl get pods' }]);
});

test('canonical validation requires safe verification expectations and references', () => {
  const errors = validateCanonicalLab({ ...canonicalFormFromLab({}), title: '', domain: '', taskSteps: [''], verificationCommands: [{ command: 'kubectl get pods' }], references: [{ label: 'Docs', url: 'ftp://bad' }] });
  assert.ok(errors.some((error) => error.includes('title'))); assert.ok(errors.some((error) => error.includes('verification'))); assert.ok(errors.some((error) => error.includes('http')));
});
