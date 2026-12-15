import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export type Environment = 'production' | 'preview';
export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface NeonNamespace { environment: Environment; databaseUrlEnv: string; schema: string; }
export const neonNamespaces: Record<Environment, NeonNamespace> = {
  production: { environment: 'production', databaseUrlEnv: 'NEON_DATABASE_URL_PRODUCTION', schema: 'cka_production' },
  preview: { environment: 'preview', databaseUrlEnv: 'NEON_DATABASE_URL_PREVIEW', schema: 'cka_preview' },
};

export interface Job { id: string; accountId: string; sessionId: string; environment: Environment; state: JobState; createdAt: number; updatedAt: number; }
export interface JobStore { create(accountId: string, sessionId: string, environment: Environment, idempotencyKey: string, now?: number): { job: Job; created: boolean }; get(id: string, accountId: string): Job | undefined; transition(id: string, accountId: string, next: JobState, now?: number): Job; }

const transitions: Record<JobState, readonly JobState[]> = { queued: ['running', 'cancelled'], running: ['succeeded', 'failed', 'cancelled'], succeeded: [], failed: [], cancelled: [] };
export class InMemoryJobStore implements JobStore {
  private jobs = new Map<string, Job>(); private keys = new Map<string, string>();
  create(accountId: string, sessionId: string, environment: Environment, key: string, now = Date.now()) {
    const identity = `${accountId}:${key}`; const old = this.keys.get(identity);
    if (old) return { job: this.jobs.get(old)!, created: false };
    const job = { id: randomUUID(), accountId, sessionId, environment, state: 'queued' as const, createdAt: now, updatedAt: now };
    this.jobs.set(job.id, job); this.keys.set(identity, job.id); return { job, created: true };
  }
  get(id: string, accountId: string) { const job = this.jobs.get(id); return job?.accountId === accountId ? job : undefined; }
  transition(id: string, accountId: string, next: JobState, now = Date.now()) {
    const job = this.get(id, accountId); if (!job) throw new Error('job_not_found');
    if (!transitions[job.state].includes(next)) throw new Error(`invalid_transition:${job.state}->${next}`);
    job.state = next; job.updatedAt = now; return job;
  }
}

export interface SignedEnvelope<T> { payload: T; timestamp: number; nonce: string; signature: string; }
export function signEnvelope<T>(payload: T, secret: string, now = Date.now(), nonce = randomBytes(16).toString('hex')): SignedEnvelope<T> {
  const body = `${now}.${nonce}.${JSON.stringify(payload)}`;
  return { payload, timestamp: now, nonce, signature: createHmac('sha256', secret).update(body).digest('hex') };
}
export class EnvelopeVerifier {
  private seen = new Set<string>();
  private readonly secret: string; private readonly ttlMs: number;
  constructor(secret: string, ttlMs = 60_000) { this.secret = secret; this.ttlMs = ttlMs; }
  verify<T>(envelope: SignedEnvelope<T>, now = Date.now()): T {
    if (Math.abs(now - envelope.timestamp) > this.ttlMs || this.seen.has(envelope.nonce)) throw new Error('replayed_or_expired');
    const body = `${envelope.timestamp}.${envelope.nonce}.${JSON.stringify(envelope.payload)}`;
    const expected = createHmac('sha256', this.secret).update(body).digest(); const supplied = Buffer.from(envelope.signature, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('invalid_signature');
    this.seen.add(envelope.nonce); return envelope.payload;
  }
}

export interface RunnerJobPayload { jobId: string; accountId: string; sessionId: string; environment: Environment; }
export interface RunnerCallbackPayload extends RunnerJobPayload { state: Exclude<JobState, 'queued'>; }
export function assertJobOwner(job: Job, accountId: string, sessionId: string) { if (job.accountId !== accountId || job.sessionId !== sessionId) throw new Error('ownership_mismatch'); }

/** Legacy rows without an owner are not eligible for production terminal access. */
export function isOwnedSession(row: { accountId?: string | null } | null | undefined, accountId: string): boolean {
  return row?.accountId === accountId;
}

export class TerminalTicketStore {
  private tickets = new Map<string, { accountId: string; sessionId: string; expiresAt: number }>();
  issue(accountId: string, sessionId: string, ttlMs = 30_000, now = Date.now()) { const ticket = randomBytes(32).toString('base64url'); this.tickets.set(ticket, { accountId, sessionId, expiresAt: now + ttlMs }); return ticket; }
  redeem(ticket: string, accountId: string, sessionId: string, now = Date.now()) {
    const record = this.tickets.get(ticket); this.tickets.delete(ticket);
    if (!record || record.expiresAt < now || record.accountId !== accountId || record.sessionId !== sessionId) throw new Error('invalid_terminal_ticket');
    return { accountId, sessionId };
  }
}
