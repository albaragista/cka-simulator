import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalEmailIdempotencyKey, createResendApprovalEmailSender } from '../src/approvalEmail.ts';

test('Resend approval sender posts a redacted, idempotent approval notification', async () => {
  const captured: { request: { url: string; init?: RequestInit } | null } = { request: null };
  const sender = createResendApprovalEmailSender(
    { RESEND_API_KEY: 're_test_key', RESEND_FROM_EMAIL: 'CKA Simulator <auth@example.com>' },
    async (url, init) => {
      captured.request = { url: String(url), init };
      return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
    },
  );
  assert.ok(sender);
  const idempotencyKey = approvalEmailIdempotencyKey('account-1', '2026-12-30T10:00:00.000Z');
  const result = await sender.sendApprovalEmail({ accountId: 'account-1', email: 'Learner@Example.com', idempotencyKey });
  assert.deepEqual(result, { id: 'email-1' });
  assert.ok(captured.request);
  assert.equal(captured.request.url, 'https://api.resend.com/emails');
  assert.equal(captured.request.init?.headers && new Headers(captured.request.init.headers).get('authorization'), 'Bearer re_test_key');
  assert.equal(captured.request.init?.headers && new Headers(captured.request.init.headers).get('idempotency-key'), idempotencyKey);
  const body = JSON.parse(String(captured.request.init?.body));
  assert.deepEqual(body.to, ['learner@example.com']);
  assert.equal(body.html.includes('account-1'), true);
});

test('Resend approval sender is absent when required configuration is missing', () => {
  assert.equal(createResendApprovalEmailSender({ RESEND_API_KEY: 're_test_key' }), undefined);
  assert.equal(createResendApprovalEmailSender({ RESEND_FROM_EMAIL: 'auth@example.com' }), undefined);
});
