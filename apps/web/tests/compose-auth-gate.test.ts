import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const compose = readFileSync(new URL('../../../compose.yaml', import.meta.url), 'utf8');

test('Compose requires explicit public mode and a non-empty auth allowlist', () => {
  assert.match(compose, /CKA_PUBLIC_MODE:\s*\$\{CKA_PUBLIC_MODE:\?[^}]+\}/);
  assert.match(compose, /CKA_AUTH_ALLOWED_EMAILS:\s*\$\{CKA_AUTH_ALLOWED_EMAILS:\?[^}]+\}/);
  assert.match(compose, /ports:\s*\n\s+- "127\.0\.0\.1:\$\{BACKEND_PORT/);
  assert.match(compose, /ports:\s*\n\s+- "127\.0\.0\.1:\$\{WEB_PORT/);
});

test('Compose gate does not embed credentials or public bind addresses', () => {
  assert.doesNotMatch(compose, /- "(?:0\.0\.0\.0|\[::\]):/);
});
