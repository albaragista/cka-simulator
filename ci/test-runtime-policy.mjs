import assert from 'node:assert/strict';
import { validateRuntimePolicy } from './runtime-policy.mjs';

const base = {
  APP_BASE_URL: 'https://cka.example.test', WSS_TICKET_URL: 'https://cka.example.test/api/wss-ticket',
  WSS_ORIGIN: 'https://cka.example.test', WSS_REFERER: 'https://cka.example.test/lab',
  RELEASE_IDENTITY_URL: 'https://cka.example.test/api/release-identity', WSS_SMOKE_URL: 'wss://cka.example.test/socket',
  DEPLOY_ENV: 'production',
};
validateRuntimePolicy(base);
for (const [key, value] of Object.entries({ WSS_SMOKE_URL: 'ws://cka.example.test/socket', WSS_TICKET_URL: 'http://cka.example.test/ticket', WSS_ORIGIN: 'https://evil.test' })) {
  assert.throws(() => validateRuntimePolicy({ ...base, [key]: value }), key);
}
console.log('Runtime URL and origin negative tests passed.');
