import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'ci/grafana-production-annotation.mjs');
const sha = '0123456789abcdef0123456789abcdef01234567';
const digest = `sha256:${'a'.repeat(64)}`;

function run(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('posts a production nominal annotation without exposing the token', async () => {
  let request;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      request = { headers: req.headers, body: JSON.parse(body) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id":42}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const token = 'test-token-that-must-not-be-printed';
  const result = await run({
    GRAFANA_ANNOTATION_URL: `http://127.0.0.1:${port}/api/annotations`,
    GRAFANA_ANNOTATION_TOKEN: token,
    DEPLOY_ENV: 'production',
    HEALTH_NOMINAL: 'true',
    GIT_COMMIT: sha,
    APPROVED_ARTIFACT_DIGEST: digest,
    BUILD_URL: 'https://jenkins.example/job/sample/9/',
  });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(request.headers.authorization, `Bearer ${token}`);
  assert.equal(request.body.data.environment, 'production');
  assert.equal(request.body.data.commitSha, sha);
  assert.equal(request.body.data.artifactDigest, digest);
  assert.equal(request.body.data.jenkinsJobUrl, 'https://jenkins.example/job/sample/9/');
  assert.ok(request.body.tags.includes('health:nominal'));
  assert.doesNotMatch(result.stdout, new RegExp(token));
});

test('fails closed unless health is nominal and environment is production', async () => {
  const base = {
    GRAFANA_ANNOTATION_URL: 'https://grafana.example/api/annotations',
    GRAFANA_ANNOTATION_TOKEN: 'not-printed',
    GIT_COMMIT: sha,
    APPROVED_ARTIFACT_DIGEST: digest,
    BUILD_URL: 'https://jenkins.example/job/sample/9/',
  };
  const nonprod = await run({ ...base, DEPLOY_ENV: 'staging', HEALTH_NOMINAL: 'true' });
  assert.notEqual(nonprod.status, 0);
  const unhealthy = await run({ ...base, DEPLOY_ENV: 'production', HEALTH_NOMINAL: 'false' });
  assert.notEqual(unhealthy.status, 0);
});
