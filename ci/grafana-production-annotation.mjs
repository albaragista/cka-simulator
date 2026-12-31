#!/usr/bin/env node
import assert from 'node:assert/strict';

const required = ['GRAFANA_ANNOTATION_URL', 'GRAFANA_ANNOTATION_TOKEN', 'DEPLOY_ENV', 'GIT_COMMIT', 'APPROVED_ARTIFACT_DIGEST', 'BUILD_URL'];
for (const name of required) {
  if (!process.env[name]) throw new Error(`${name} is required`);
}

if (process.env.DEPLOY_ENV !== 'production') throw new Error('Grafana deployment annotations are production-only');
if (process.env.HEALTH_NOMINAL !== 'true') throw new Error('Grafana deployment annotation requires HEALTH_NOMINAL=true');
assert.match(process.env.GIT_COMMIT, /^[0-9a-f]{40}$/i, 'GIT_COMMIT must be an exact 40-character SHA');
assert.match(process.env.APPROVED_ARTIFACT_DIGEST, /^sha256:[0-9a-f]{64}$/, 'APPROVED_ARTIFACT_DIGEST must be a sha256 digest');

const endpoint = new URL(process.env.GRAFANA_ANNOTATION_URL);
if (endpoint.protocol !== 'https:' && endpoint.hostname !== 'localhost' && endpoint.hostname !== '127.0.0.1') {
  throw new Error('GRAFANA_ANNOTATION_URL must use HTTPS');
}
if (!endpoint.pathname.endsWith('/api/annotations')) {
  throw new Error('GRAFANA_ANNOTATION_URL must end with /api/annotations');
}
const sha = process.env.GIT_COMMIT.toLowerCase();
const digest = process.env.APPROVED_ARTIFACT_DIGEST.toLowerCase();
const jobUrl = process.env.BUILD_URL;
const payload = {
  time: Date.now(),
  text: `Production deployment nominal: ${sha} (${digest})`,
  tags: ['deployment', 'production', 'cka-simulator', 'health:nominal', `commit:${sha}`, `artifact:${digest}`],
  data: {
    environment: 'production',
    commitSha: sha,
    artifactDigest: digest,
    jenkinsJobUrl: jobUrl,
    health: 'nominal',
  },
};

const response = await fetch(endpoint, {
  method: 'POST',
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${process.env.GRAFANA_ANNOTATION_TOKEN}`,
  },
  body: JSON.stringify(payload),
});
if (!response.ok) throw new Error(`Grafana annotation API returned HTTP ${response.status}`);
let result;
try { result = await response.json(); } catch { result = {}; }
if (result?.id !== undefined && !Number.isInteger(result.id)) throw new Error('Grafana annotation API returned an invalid id');
console.log(`Grafana production annotation created (status=${response.status}, sha=${sha}, digest=${digest}, build=${jobUrl})`);
