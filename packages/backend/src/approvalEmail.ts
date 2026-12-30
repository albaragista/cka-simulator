import { createHash } from 'node:crypto';

export interface ApprovalEmailSender {
  sendApprovalEmail(input: {
    accountId: string;
    email: string;
    idempotencyKey: string;
  }): Promise<{ id: string }>;
}

export interface ApprovalEmailEnv {
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;',
  })[character] ?? character);
}

export function approvalEmailIdempotencyKey(accountId: string, updatedAt: string): string {
  return createHash('sha256').update(`lab-approved:${accountId}:${updatedAt}`).digest('hex');
}

export function createResendApprovalEmailSender(
  env: ApprovalEmailEnv,
  fetchFn: FetchLike = globalThis.fetch,
): ApprovalEmailSender | undefined {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.RESEND_FROM_EMAIL?.trim();
  if (!apiKey || !from) return undefined;

  return {
    async sendApprovalEmail({ accountId, email, idempotencyKey }) {
      const safeEmail = email.trim().toLowerCase();
      const response = await fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({
          from,
          to: [safeEmail],
          subject: 'Your CKA Simulator lab access is approved',
          text: [
            'Your CKA Simulator account has been approved for live lab access.',
            '',
            'Sign in again to launch labs and terminals.',
            '',
            `Account reference: ${accountId}`,
          ].join('\n'),
          html: `<p>Your CKA Simulator account has been approved for live lab access.</p><p>Sign in again to launch labs and terminals.</p><p><small>Account reference: ${escapeHtml(accountId)}</small></p>`,
        }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`RESEND_APPROVAL_EMAIL_FAILED:${response.status}:${detail.slice(0, 200)}`);
      }
      const payload = await response.json().catch(() => null) as { id?: unknown } | null;
      if (!payload || typeof payload.id !== 'string' || payload.id.length === 0) {
        throw new Error('RESEND_APPROVAL_EMAIL_INVALID_RESPONSE');
      }
      return { id: payload.id };
    },
  };
}
