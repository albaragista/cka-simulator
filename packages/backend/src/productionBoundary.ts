import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.ts';

export type Environment = 'production' | 'preview';
export function environmentAudience(audience: string, environment: Environment): string {
  return `${audience}:${environment}`;
}
export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface NeonNamespace { environment: Environment; databaseUrlEnv: string; schema: string; }
export const neonNamespaces: Record<Environment, NeonNamespace> = {
  production: { environment: 'production', databaseUrlEnv: 'NEON_DATABASE_URL_PRODUCTION', schema: 'cka_production' },
  preview: { environment: 'preview', databaseUrlEnv: 'NEON_DATABASE_URL_PREVIEW', schema: 'cka_preview' },
};

export interface Job { id: string; accountId: string; sessionId: string; environment: Environment; state: JobState; createdAt: number; updatedAt: number; }
export interface JobStore { create(accountId: string, sessionId: string, environment: Environment, idempotencyKey: string, now?: number, fingerprint?: string): { job: Job; created: boolean }; get(id: string, accountId: string): Job | undefined; transition(id: string, accountId: string, next: JobState, now?: number): Job; }

const transitions: Record<JobState, readonly JobState[]> = { queued: ['running', 'cancelled'], running: ['succeeded', 'failed', 'cancelled'], succeeded: [], failed: [], cancelled: [] };
export class InMemoryJobStore implements JobStore {
  private jobs = new Map<string, Job & { fingerprint?: string }>(); private keys = new Map<string, string>();
  create(accountId: string, sessionId: string, environment: Environment, key: string, now = Date.now(), fingerprint = `${sessionId}:${environment}`) {
    const identity = `${accountId}:${key}`; const old = this.keys.get(identity);
    if (old) { const existing = this.jobs.get(old)!; if (existing.fingerprint !== fingerprint) throw new Error('idempotency_conflict'); return { job: existing, created: false }; }
    const job = { id: randomUUID(), accountId, sessionId, environment, state: 'queued' as const, createdAt: now, updatedAt: now, fingerprint };
    this.jobs.set(job.id, job); this.keys.set(identity, job.id); return { job, created: true };
  }
  get(id: string, accountId: string) { const job = this.jobs.get(id); return job?.accountId === accountId ? job : undefined; }
  transition(id: string, accountId: string, next: JobState, now = Date.now()) {
    const job = this.get(id, accountId); if (!job) throw new Error('job_not_found');
    if (!transitions[job.state].includes(next)) throw new Error(`invalid_transition:${job.state}->${next}`);
    job.state = next; job.updatedAt = now; return job;
  }
}

/** SQLite-backed production lifecycle; learner_state is the existing atomic persistence boundary. */
export class DurableJobStore implements JobStore {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }
  private read(): Array<Job & { idempotencyKey: string; fingerprint: string }> { return this.store.getLearnerState('production:jobs') ?? []; }
  create(accountId: string, sessionId: string, environment: Environment, idempotencyKey: string, now = Date.now(), fingerprint = `${sessionId}:${environment}`) {
    let result!: { job: Job; created: boolean };
    this.store.updateLearnerState('production:jobs', (current: Array<Job & { idempotencyKey: string; fingerprint: string }> | null) => {
      const rows = current ?? []; const old = rows.find((j) => j.accountId === accountId && j.idempotencyKey === idempotencyKey);
      if (old) { if (old.fingerprint !== fingerprint) throw new Error('idempotency_conflict'); result = { job: old, created: false }; return rows; }
      const job = { id: randomUUID(), accountId, sessionId, environment, state: 'queued' as const, createdAt: now, updatedAt: now };
      result = { job, created: true }; return [...rows, { ...job, idempotencyKey, fingerprint }];
    }); return result;
  }
  get(id: string, accountId: string) { return this.read().find((j) => j.id === id && j.accountId === accountId) as Job | undefined; }
  transition(id: string, accountId: string, next: JobState, now = Date.now()) {
    let result!: Job; this.store.updateLearnerState('production:jobs', (current: Array<Job & { idempotencyKey: string; fingerprint: string }> | null) => { const rows = current ?? []; const i = rows.findIndex((j) => j.id === id && j.accountId === accountId); if (i < 0) throw new Error('job_not_found'); const job = rows[i] as Job & { idempotencyKey: string; fingerprint: string }; if (!transitions[job.state].includes(next)) throw new Error(`invalid_transition:${job.state}->${next}`); result = { id: job.id, accountId: job.accountId, sessionId: job.sessionId, environment: job.environment, state: next, createdAt: job.createdAt, updatedAt: now }; const copy = [...rows]; copy[i] = { ...job, ...result }; return copy; }); return result;
  }
}

export interface SignedEnvelope<T> { payload: T; timestamp: number; nonce: string; audience: string; keyId: string; signature: string; }
export function signEnvelope<T>(payload: T, secret: string, now = Date.now(), nonce = randomBytes(16).toString('hex'), audience = 'cka-runner', keyId = 'current'): SignedEnvelope<T> {
  const body = `${now}.${nonce}.${audience}.${keyId}.${JSON.stringify(payload)}`;
  return { payload, timestamp: now, nonce, audience, keyId, signature: createHmac('sha256', secret).update(body).digest('hex') };
}
export class EnvelopeVerifier {
  private seen = new Set<string>();
  private readonly secrets: Map<string, string>; private readonly ttlMs: number; private readonly store?: Store; private readonly key: string; private readonly audience: string;
  constructor(secret: string, ttlMs = 60_000, store?: Store, key = 'production:envelope-nonces', audience = 'cka-runner', keyId = 'current', previousSecrets: Record<string, string> = {}, requireDurable = false, environment?: Environment) {
    if (requireDurable && !store) throw new Error('durable_nonce_store_required');
    this.secrets = new Map(Object.entries({ ...previousSecrets, [keyId]: secret })); this.ttlMs = ttlMs; this.store = store; this.key = key; this.audience = environment ? environmentAudience(audience, environment) : audience;
  }
  verify<T>(envelope: SignedEnvelope<T>, now = Date.now()): T {
    if (Math.abs(now - envelope.timestamp) > this.ttlMs) throw new Error('replayed_or_expired');
    if (envelope.audience !== this.audience) throw new Error('invalid_audience');
    const secret = this.secrets.get(envelope.keyId); if (!secret) throw new Error('invalid_key_id');
    const body = `${envelope.timestamp}.${envelope.nonce}.${envelope.audience}.${envelope.keyId}.${JSON.stringify(envelope.payload)}`;
    const expected = createHmac('sha256', secret).update(body).digest(); const supplied = Buffer.from(envelope.signature, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('invalid_signature');
    if (this.store) {
      this.store.updateLearnerState(this.key, (current: Record<string, number> | null) => {
        const active = Object.fromEntries(Object.entries(current ?? {}).filter(([, expires]) => expires > now));
        if (active[envelope.nonce]) throw new Error('replayed_or_expired');
        active[envelope.nonce] = envelope.timestamp + this.ttlMs;
        return active;
      });
    } else {
      if (this.seen.has(envelope.nonce)) throw new Error('replayed_or_expired');
      this.seen.add(envelope.nonce);
    }
    return envelope.payload;
  }
}

export function requireStrongSecret(name: string, value: string | undefined): string {
  if (!value || value.length < 32 || /^(runner|callback|changeme|secret|default)$/i.test(value)) {
    throw new Error(`${name} must be configured with a strong secret (at least 32 characters)`);
  }
  return value;
}

export function requireProductionAdapter(env: NodeJS.ProcessEnv = process.env): void {
  if (env.CKA_STORAGE_ADAPTER !== 'neon' || !env.NEON_DATABASE_URL_PRODUCTION) {
    throw new Error('Production requires CKA_STORAGE_ADAPTER=neon and NEON_DATABASE_URL_PRODUCTION');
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
    const record = this.tickets.get(ticket);
    if (!record || record.expiresAt < now || record.accountId !== accountId || record.sessionId !== sessionId) throw new Error('invalid_terminal_ticket');
    this.tickets.delete(ticket);
    return { accountId, sessionId };
  }
}

export class DurableTerminalTicketStore extends TerminalTicketStore {
  private readonly durable?: Store;
  constructor(durable?: Store, requireDurable = false) { super(); if (requireDurable && !durable) throw new Error('durable_ticket_store_required'); this.durable = durable; }
  issue(accountId: string, sessionId: string, ttlMs = 30_000, now = Date.now()) { if (!this.durable) return super.issue(accountId, sessionId, ttlMs, now); const ticket = randomBytes(32).toString('base64url'); this.durable.updateLearnerState('production:tickets', (rows: Array<{ ticket: string; accountId: string; sessionId: string; expiresAt: number }> | null) => [...(rows ?? []), { ticket, accountId, sessionId, expiresAt: now + ttlMs }]); return ticket; }
  redeem(ticket: string, accountId: string, sessionId: string, now = Date.now()) { if (!this.durable) return super.redeem(ticket, accountId, sessionId, now); let result: { accountId: string; sessionId: string } | undefined; this.durable.updateLearnerState('production:tickets', (rows: Array<{ ticket: string; accountId: string; sessionId: string; expiresAt: number }> | null) => { const all = rows ?? []; const i = all.findIndex((r) => r.ticket === ticket); const record = i < 0 ? undefined : all[i]; if (!record || record.expiresAt < now || record.accountId !== accountId || record.sessionId !== sessionId) throw new Error('invalid_terminal_ticket'); all.splice(i, 1); result = { accountId, sessionId }; return all; }); return result!; }
}
