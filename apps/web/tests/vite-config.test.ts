import test from 'node:test';
import assert from 'node:assert/strict';

import { isVercelPreviewBuild, validateBuildEndpointConfig } from '../vite.config.ts';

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
  assert.equal(isVercelPreviewBuild({ VERCEL: '1' }), true);
  assert.equal(isVercelPreviewBuild({ VERCEL_ENV: 'preview' }), true);
  assert.equal(isVercelPreviewBuild({ VERCEL: '1', VERCEL_ENV: 'production' }), false);
  assert.doesNotThrow(() => validateBuildEndpointConfig({}, false));
});
