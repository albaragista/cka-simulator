import test from 'node:test';
import assert from 'node:assert/strict';

import { isVercelPreviewBuild, resolveBuildEndpoints, validateBuildEndpointConfig } from '../vite.config.ts';

test('production builds require secure endpoint values that Vite injects', () => {
  assert.doesNotThrow(() => validateBuildEndpointConfig({
    VITE_API_BASE_URL: 'https://api.example.test',
    VITE_WS_BASE_URL: 'wss://api.example.test',
  }, true));
  assert.throws(() => validateBuildEndpointConfig({}, true), /VITE_API_BASE_URL/);
  assert.throws(() => validateBuildEndpointConfig({
    VITE_API_BASE_URL: 'http://api.example.test',
    VITE_WS_BASE_URL: 'wss://api.example.test',
  }, true), /https/);
  assert.throws(() => validateBuildEndpointConfig({
    VITE_API_BASE_URL: 'https://api.example.test?token=secret',
    VITE_WS_BASE_URL: 'wss://api.example.test',
  }, true), /credentials, query/);
});

test('development config retains same-origin defaults', () => {
  assert.doesNotThrow(() => validateBuildEndpointConfig({}, false));
});

test('Vercel preview builds remain same-origin when wrapper drops preview URL', () => {
  assert.equal(isVercelPreviewBuild({ VERCEL: '1' }), false);
  assert.equal(isVercelPreviewBuild({ VERCEL_ENV: 'preview' }), true);
  assert.equal(isVercelPreviewBuild({ VERCEL: '1', VERCEL_ENV: 'production' }), false);
  assert.throws(() => validateBuildEndpointConfig({ VERCEL: '1' }, true), /VITE_API_BASE_URL/);
});

test('Vercel preview URL variables inject secure endpoints or preserve same-origin fallback', () => {
  assert.deepEqual(resolveBuildEndpoints({ VERCEL_ENV: 'preview', VERCEL_URL: 'feature.example.vercel.app' }), {
    api: 'https://feature.example.vercel.app', ws: 'wss://feature.example.vercel.app', preview: true,
  });
  assert.deepEqual(resolveBuildEndpoints({ VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'branch.example.vercel.app' }), {
    api: 'https://branch.example.vercel.app', ws: 'wss://branch.example.vercel.app', preview: true,
  });
  assert.deepEqual(resolveBuildEndpoints({ VERCEL_ENV: 'preview' }), { api: undefined, ws: undefined, preview: true });
});
