import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('Vercel build config forwards secure preview endpoints into Docker builds', () => {
  const config = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../vercel.json'), 'utf8')) as {
    build?: { env?: Record<string, string> };
  };
  assert.equal(config.build?.env?.VITE_API_BASE_URL, 'https://$VERCEL_URL');
  assert.equal(config.build?.env?.VITE_WS_BASE_URL, 'wss://$VERCEL_URL');
});
