import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('Docker web build forwards Vercel preview variables to Vite', () => {
  const dockerfile = readFileSync(resolve(import.meta.dirname, '../../../Dockerfile'), 'utf8');
  const webBuild = dockerfile.slice(dockerfile.indexOf('FROM deps AS web-build'), dockerfile.indexOf('FROM deps AS prod-deps'));
  assert.match(webBuild, /ARG VERCEL_ENV/);
  assert.match(webBuild, /ARG VERCEL_URL/);
  assert.match(webBuild, /ARG VERCEL_BRANCH_URL/);
  assert.match(webBuild, /ENV VERCEL_ENV=\$\{VERCEL_ENV\}/);
  assert.match(webBuild, /ENV[\s\S]*VERCEL_URL=\$\{VERCEL_URL\}/);
  assert.match(webBuild, /npm run build -w @cka\/web/);
});
