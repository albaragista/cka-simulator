import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../src/components/AdminConsoleView.tsx', import.meta.url), 'utf8');

test('canonical editor is a focused modal with collapsible sections', () => {
  assert.match(source, /role="dialog" aria-modal="true"/);
  for (const label of ['Overview', 'Tasks', 'Hints &amp; full solution', 'Verification commands', 'Actionable checks', 'Setup &amp; cleanup', 'References']) {
    assert.ok(source.includes(label), `missing editor section: ${label}`);
  }
  assert.doesNotMatch(source, /canonicalJson|JSON\.parse\(canonical/);
});

test('canonical editor keeps solution-facing content separate from evidence and checks', () => {
  const hints = source.indexOf('Hints &amp; full solution');
  const evidence = source.indexOf('Verification commands');
  const checks = source.indexOf('Actionable checks');
  assert.ok(hints >= 0 && evidence > hints && checks > evidence);
  assert.match(source, /Add verification command/);
  assert.match(source, /Add actionable check/);
  assert.match(source, /Add solution block/);
});

test('canonical task rows expose numbered reorder and remove controls', () => {
  assert.match(source, /Canonical task \$\{i \+ 1\}/);
  assert.match(source, /Move task \$\{i \+ 1\} up/);
  assert.match(source, /Move task \$\{i \+ 1\} down/);
  assert.match(source, /Remove task \$\{i \+ 1\}/);
});

test('verify blocks require explicit promotion and remain independent from actionable rows', () => {
  assert.match(source, /promoteVerifyBlock/);
  assert.match(source, /Copy to actionable/);
  assert.match(source, /form\.verifyBlocks\.map/);
  assert.match(source, /form\.actionableChecks\.map/);
  assert.match(source, /structured Markdown-oriented rows; gradeable by default, or evidence-only explicitly/);
});

test('verification authoring imports Markdown blocks into structured gradeable rows without URL fields', () => {
  assert.match(source, /importVerifyBlock/);
  assert.match(source, /Import as verification/);
  assert.match(source, /Verification command .* gradeable/);
  assert.match(source, /gradeable: true/);
  assert.doesNotMatch(source, /Verification reference URL/);
});
