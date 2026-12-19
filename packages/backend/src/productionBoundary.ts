import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.ts';
export {
  assertValidPreviewAuthBypassConfig,
  parsePreviewAuthBypassFlag,
} from './auth/previewBypass.ts';

export type Environment = 'production' | 'preview';
export type NeonSchema = 'cka_production' | 'cka_preview';

export function environmentAudience(audience: string, environment: Environment): string {
  return `${audience}:${environment}`;
}
export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface NeonNamespace {
  environment: Environment;
  databaseUrlEnv: string;
  schema: NeonSchema;
}
export const neonNamespaces: Record<Environment, NeonNamespace> = {
  production: { environment: 'production', databaseUrlEnv: 'NEON_DATABASE_URL_PRODUCTION', schema: 'cka_production' },
  preview: { environment: 'preview', databaseUrlEnv: 'NEON_DATABASE_URL_PREVIEW', schema: 'cka_preview' },
};

const VALID_TLS_SSLMODES = new Set(['require', 'verify-ca', 'verify-full']);
const VALID_SSL_TRUE = new Set(['true', '1']);
const TRUTHY_LIBPQ_COMPAT = new Set(['', 'true', '1', 'yes', 'on']);

export interface ParsedNeonDatabaseUrl {
  connectionString: string;
  hostname: string;
  normalizedHost: string;
  database: string;
  normalizedTarget: string;
}

/**
 * Strictly validate a Neon PostgreSQL connection string:
 * - Must use `postgres://` or `postgresql://` (rejects SQLite paths, `file:`, `:memory:`).
 * - Must include a non-empty hostname and non-empty database name.
 * - Must enforce TLS (`sslmode=require|verify-ca|verify-full`, `ssl=true|1`, or `.neon.tech` host without downgrade params).
 * - Explicitly rejects `sslmode=no-verify|disable|allow|prefer`, `ssl=false|0`, and `uselibpqcompat=true` unless `sslmode=verify-full`.
 */
export function parseNeonDatabaseUrl(envVarName: string, raw: string | undefined): ParsedNeonDatabaseUrl {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    throw new Error(`${envVarName} must be set to a valid PostgreSQL connection URL`);
  }
  if (trimmed === ':memory:' || /^file:/i.test(trimmed) || /\.db(\?|$)/i.test(trimmed) || trimmed.startsWith('/')) {
    throw new Error(`${envVarName} must be a PostgreSQL URL, not a local SQLite path`);
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${envVarName} must be a valid postgres:// or postgresql:// URL`);
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${envVarName} must use the postgres:// or postgresql:// protocol`);
  }

  const hostname = url.hostname.trim().toLowerCase();
  if (!hostname) {
    throw new Error(`${envVarName} must include a non-empty hostname`);
  }

  const database = url.pathname.replace(/^\/+|\/+$/g, '').trim();
  if (!database) {
    throw new Error(`${envVarName} must include a non-empty database name`);
  }

  let sslmode = '';
  let hasValidSslMode = false;
  let hasValidSslTrue = false;
  let hasTruthyLibpqCompat = false;

  for (const [rawKey, rawValue] of url.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase();
    const value = rawValue.trim().toLowerCase();
    if (key === 'sslmode') {
      if (!VALID_TLS_SSLMODES.has(value)) {
        throw new Error(
          `${envVarName} must enforce TLS (sslmode=${value || '<empty>'} is forbidden; use require, verify-ca, or verify-full)`,
        );
      }
      sslmode = value;
      hasValidSslMode = true;
    } else if (key === 'ssl') {
      if (!VALID_SSL_TRUE.has(value)) {
        throw new Error(
          `${envVarName} must enforce TLS (ssl=${value || '<empty>'} is forbidden; use true or 1)`,
        );
      }
      hasValidSslTrue = true;
    } else if (key === 'uselibpqcompat') {
      if (TRUTHY_LIBPQ_COMPAT.has(value)) {
        hasTruthyLibpqCompat = true;
      }
    }
  }

  if (hasTruthyLibpqCompat && sslmode !== 'verify-full') {
    throw new Error(
      `${envVarName} must enforce TLS (uselibpqcompat=true is forbidden unless sslmode=verify-full)`,
    );
  }

  const isNeonHost = hostname.endsWith('.neon.tech');
  const tlsEnforced = hasValidSslMode || hasValidSslTrue || isNeonHost;

  if (!tlsEnforced) {
    throw new Error(`${envVarName} must enforce TLS (set sslmode=require|verify-full or ssl=true)`);
  }

  // Normalize Neon pooler vs direct endpoint hostnames so sharing one Neon compute/project
  // across NEON_DATABASE_URL_PRODUCTION and NEON_DATABASE_URL_PREVIEW is always caught,
  // even if different database names are used on the same compute host.
  const normalizedHost = hostname.replace(/-pooler(?=\.)/, '');
  const normalizedTarget = normalizedHost;

  return {
    connectionString: trimmed,
    hostname,
    normalizedHost,
    database,
    normalizedTarget,
  };
}

/**
 * Fail closed if Production and Preview point to the same Neon compute host/project.
 */
export function assertSeparateNeonProjects(env: NodeJS.ProcessEnv = process.env): void {
  const prodRaw = env.NEON_DATABASE_URL_PRODUCTION?.trim();
  const previewRaw = env.NEON_DATABASE_URL_PREVIEW?.trim();
  if (!prodRaw || !previewRaw) return;

  const prod = parseNeonDatabaseUrl('NEON_DATABASE_URL_PRODUCTION', prodRaw);
  const preview = parseNeonDatabaseUrl('NEON_DATABASE_URL_PREVIEW', previewRaw);
  if (prod.normalizedHost === preview.normalizedHost) {
    throw new Error(
      'NEON_DATABASE_URL_PRODUCTION and NEON_DATABASE_URL_PREVIEW must reference two separate Neon projects/databases',
    );
  }
}

export interface ResolvedNeonConfig {
  connectionString: string;
  schema: NeonSchema;
  namespace: NeonNamespace;
  parsed: ParsedNeonDatabaseUrl;
}

export function requireNeonAdapter(
  environment: Environment,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedNeonConfig {
  const namespace = neonNamespaces[environment];
  if (env.CKA_STORAGE_ADAPTER !== 'neon') {
    throw new Error(
      `${environment === 'production' ? 'Production' : 'Preview'} requires CKA_STORAGE_ADAPTER=neon and ${namespace.databaseUrlEnv}`,
    );
  }
  assertSeparateNeonProjects(env);
  const parsed = parseNeonDatabaseUrl(namespace.databaseUrlEnv, env[namespace.databaseUrlEnv]);
  return {
    connectionString: parsed.connectionString,
    schema: namespace.schema,
    namespace,
    parsed,
  };
}

export interface Job {
  id: string;
  accountId: string;
  sessionId: string;
  environment: Environment;
  state: JobState;
  createdAt: number;
  updatedAt: number;
}

export interface JobStore {
  create(
    accountId: string,
    sessionId: string,
    environment: Environment,
    idempotencyKey: string,
    now?: number,
    fingerprint?: string,
  ): { job: Job; created: boolean } | Promise<{ job: Job; created: boolean }>;
  get(id: string, accountId: string): Job | undefined | Promise<Job | undefined>;
  transition(id: string, accountId: string, next: JobState, now?: number): Job | Promise<Job>;
}

export const JOB_STATE_TRANSITIONS: Record<JobState, readonly JobState[]> = {
  queued: ['running', 'cancelled'],
  running: ['succeeded', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export class InMemoryJobStore implements JobStore {
  private jobs = new Map<string, Job & { fingerprint?: string }>();
  private keys = new Map<string, string>();
  create(
    accountId: string,
    sessionId: string,
    environment: Environment,
    key: string,
    now = Date.now(),
    fingerprint = `${sessionId}:${environment}`,
  ) {
    const identity = `${environment}:${accountId}:${key}`;
    const old = this.keys.get(identity);
    if (old) {
      const existing = this.jobs.get(old)!;
      if (existing.fingerprint !== fingerprint) throw new Error('idempotency_conflict');
      return { job: existing, created: false };
    }
    const job = { id: randomUUID(), accountId, sessionId, environment, state: 'queued' as const, createdAt: now, updatedAt: now, fingerprint };
    this.jobs.set(job.id, job);
    this.keys.set(identity, job.id);
    return { job, created: true };
  }
  get(id: string, accountId: string) {
    const job = this.jobs.get(id);
    return job?.accountId === accountId ? job : undefined;
  }
  transition(id: string, accountId: string, next: JobState, now = Date.now()) {
    const job = this.get(id, accountId);
    if (!job) throw new Error('job_not_found');
    if (!JOB_STATE_TRANSITIONS[job.state].includes(next)) throw new Error(`invalid_transition:${job.state}->${next}`);
    job.state = next;
    job.updatedAt = now;
    return job;
  }
}

/** SQLite-backed job lifecycle for local/unit test fixtures. */
export class DurableJobStore implements JobStore {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }
  private read(): Array<Job & { idempotencyKey: string; fingerprint: string }> {
    return this.store.getLearnerState('production:jobs') ?? [];
  }
  create(
    accountId: string,
    sessionId: string,
    environment: Environment,
    idempotencyKey: string,
    now = Date.now(),
    fingerprint = `${sessionId}:${environment}`,
  ) {
    let result!: { job: Job; created: boolean };
    this.store.updateLearnerState('production:jobs', (current: Array<Job & { idempotencyKey: string; fingerprint: string }> | null) => {
      const rows = current ?? [];
      const old = rows.find((j) => j.environment === environment && j.accountId === accountId && j.idempotencyKey === idempotencyKey);
      if (old) {
        if (old.fingerprint !== fingerprint) throw new Error('idempotency_conflict');
        result = { job: old, created: false };
        return rows;
      }
      const job = { id: randomUUID(), accountId, sessionId, environment, state: 'queued' as const, createdAt: now, updatedAt: now };
      result = { job, created: true };
      return [...rows, { ...job, idempotencyKey, fingerprint }];
    });
    return result;
  }
  get(id: string, accountId: string) {
    return this.read().find((j) => j.id === id && j.accountId === accountId) as Job | undefined;
  }
  transition(id: string, accountId: string, next: JobState, now = Date.now()) {
    let result!: Job;
    this.store.updateLearnerState('production:jobs', (current: Array<Job & { idempotencyKey: string; fingerprint: string }> | null) => {
      const rows = current ?? [];
      const i = rows.findIndex((j) => j.id === id && j.accountId === accountId);
      if (i < 0) throw new Error('job_not_found');
      const job = rows[i] as Job & { idempotencyKey: string; fingerprint: string };
      if (!JOB_STATE_TRANSITIONS[job.state].includes(next)) throw new Error(`invalid_transition:${job.state}->${next}`);
      result = { id: job.id, accountId: job.accountId, sessionId: job.sessionId, environment: job.environment, state: next, createdAt: job.createdAt, updatedAt: now };
      const copy = [...rows];
      copy[i] = { ...job, ...result };
      return copy;
    });
    return result;
  }
}

export interface SignedEnvelope<T> {
  payload: T;
  timestamp: number;
  nonce: string;
  audience: string;
  keyId: string;
  signature: string;
}

export function signEnvelope<T>(
  payload: T,
  secret: string,
  now = Date.now(),
  nonce = randomBytes(16).toString('hex'),
  audience = 'cka-runner',
  keyId = 'current',
): SignedEnvelope<T> {
  const body = `${now}.${nonce}.${audience}.${keyId}.${JSON.stringify(payload)}`;
  return { payload, timestamp: now, nonce, audience, keyId, signature: createHmac('sha256', secret).update(body).digest('hex') };
}

export interface NonceStore {
  consume(namespace: string, nonce: string, expiresAtMs: number, nowMs: number): void | Promise<void>;
}

function isNonceStore(value: Store | NonceStore | undefined): value is NonceStore {
  return value !== undefined && typeof (value as NonceStore).consume === 'function';
}

export interface EnvelopeVerifierLike {
  verify<T>(envelope: SignedEnvelope<T>, now?: number): T | Promise<T>;
}

export class EnvelopeVerifier implements EnvelopeVerifierLike {
  private seen = new Set<string>();
  private readonly secrets: Map<string, string>;
  private readonly ttlMs: number;
  private readonly store?: Store;
  private readonly nonceStore?: NonceStore;
  private readonly key: string;
  private readonly audience: string;

  constructor(
    secret: string,
    ttlMs = 60_000,
    store?: Store | NonceStore,
    key = 'production:envelope-nonces',
    audience = 'cka-runner',
    keyId = 'current',
    previousSecrets: Record<string, string> = {},
    requireDurable = false,
    environment?: Environment,
  ) {
    if (requireDurable && !store) throw new Error('durable_nonce_store_required');
    this.secrets = new Map(Object.entries({ ...previousSecrets, [keyId]: secret }));
    this.ttlMs = ttlMs;
    if (isNonceStore(store)) {
      this.nonceStore = store;
    } else {
      this.store = store;
    }
    this.key = key;
    this.audience = environment ? environmentAudience(audience, environment) : audience;
  }

  verify<T>(envelope: SignedEnvelope<T>, now = Date.now()): T | Promise<T> {
    if (
      envelope === null ||
      typeof envelope !== 'object' ||
      typeof envelope.timestamp !== 'number' ||
      !Number.isFinite(envelope.timestamp) ||
      typeof now !== 'number' ||
      !Number.isFinite(now) ||
      typeof envelope.nonce !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(envelope.nonce) ||
      typeof envelope.audience !== 'string' ||
      !/^[A-Za-z0-9:_-]{1,64}$/.test(envelope.audience) ||
      typeof envelope.keyId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(envelope.keyId) ||
      typeof envelope.signature !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(envelope.signature) ||
      !('payload' in envelope) ||
      envelope.payload === undefined
    ) {
      throw new Error('invalid_envelope');
    }
    const serializedPayload = JSON.stringify(envelope.payload);
    if (serializedPayload === undefined) {
      throw new Error('invalid_envelope');
    }
    if (Math.abs(now - envelope.timestamp) > this.ttlMs) throw new Error('replayed_or_expired');
    if (envelope.audience !== this.audience) throw new Error('invalid_audience');
    const secret = this.secrets.get(envelope.keyId);
    if (!secret) throw new Error('invalid_key_id');
    const body = `${envelope.timestamp}.${envelope.nonce}.${envelope.audience}.${envelope.keyId}.${serializedPayload}`;
    const expected = createHmac('sha256', secret).update(body).digest();
    const supplied = Buffer.from(envelope.signature, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('invalid_signature');
    if (this.nonceStore) {
      const consumed = this.nonceStore.consume(this.key, envelope.nonce, envelope.timestamp + this.ttlMs, now);
      if (consumed && typeof (consumed as Promise<void>).then === 'function') {
        return (consumed as Promise<void>).then(() => envelope.payload);
      }
      return envelope.payload;
    }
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

const WEAK_SECRET_WORDS = [
  'administrator',
  'cka-simulator',
  'lockscreen',
  'passphrase',
  'placeholder',
  'password',
  'callback',
  'changeme',
  'default',
  'runner',
  'secret',
  'admin',
];

function isWeakPlaceholderSecret(value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (WEAK_SECRET_WORDS.includes(lower)) return true;
  let stripped = lower;
  for (const word of WEAK_SECRET_WORDS) {
    stripped = stripped.split(word).join('');
  }
  stripped = stripped.replace(/[\d\s\-_.!@#$%^&*+=]+/g, '');
  return stripped.length === 0;
}

export function requireStrongSecret(name: string, value: string | undefined): string {
  if (!value || value.trim().length < 32 || isWeakPlaceholderSecret(value)) {
    throw new Error(`${name} must be configured with a strong secret (at least 32 characters)`);
  }
  return value;
}

/**
 * Fail closed if runner, callback, lockscreen, auth, or metrics secrets are identical
 * within an environment or across Production and Preview.
 */
export function assertDistinctSigningSecrets(env: NodeJS.ProcessEnv = process.env): void {
  const prodRunner = env.CKA_RUNNER_SIGNING_SECRET?.trim() ?? '';
  const prodCallback = env.CKA_CALLBACK_SIGNING_SECRET?.trim() ?? '';
  const previewRunner = env.CKA_PREVIEW_RUNNER_SIGNING_SECRET?.trim() ?? '';
  const previewCallback = env.CKA_PREVIEW_CALLBACK_SIGNING_SECRET?.trim() ?? '';
  const lockscreen = env.CKA_LOCKSCREEN_SIGNING_SECRET?.trim() ?? '';
  const prodLockscreen = env.CKA_PRODUCTION_LOCKSCREEN_SIGNING_SECRET?.trim() ?? '';
  const previewLockscreen = env.CKA_PREVIEW_LOCKSCREEN_SIGNING_SECRET?.trim() ?? '';
  const authSigning = env.CKA_AUTH_SIGNING_SECRET?.trim() ?? '';
  const tokenEncryption = env.CKA_TOKEN_ENCRYPTION_KEY?.trim() ?? '';
  const metricsBearer = env.CKA_METRICS_BEARER_TOKEN?.trim() ?? '';
  const prodMetricsBearer = env.CKA_PRODUCTION_METRICS_BEARER_TOKEN?.trim() ?? '';
  const previewMetricsBearer = env.CKA_PREVIEW_METRICS_BEARER_TOKEN?.trim() ?? '';
  const grafanaApiKey = env.GRAFANA_API_KEY?.trim() ?? '';

  if (prodRunner && prodCallback && prodRunner === prodCallback) {
    throw new Error('CKA_RUNNER_SIGNING_SECRET and CKA_CALLBACK_SIGNING_SECRET must be distinct');
  }
  if (previewRunner && previewCallback && previewRunner === previewCallback) {
    throw new Error('CKA_PREVIEW_RUNNER_SIGNING_SECRET and CKA_PREVIEW_CALLBACK_SIGNING_SECRET must be distinct');
  }
  if (prodMetricsBearer && previewMetricsBearer && prodMetricsBearer === previewMetricsBearer) {
    throw new Error(
      'CKA_PRODUCTION_METRICS_BEARER_TOKEN and CKA_PREVIEW_METRICS_BEARER_TOKEN must be distinct',
    );
  }

  const prodSecrets = [prodRunner, prodCallback, prodLockscreen, prodMetricsBearer].filter(Boolean);
  const previewSecrets = [previewRunner, previewCallback, previewLockscreen, previewMetricsBearer].filter(Boolean);
  for (const prodSecret of prodSecrets) {
    for (const previewSecret of previewSecrets) {
      if (prodSecret === previewSecret) {
        throw new Error('Production and Preview signing secrets must be distinct');
      }
    }
  }

  const namedSecrets: Array<[string, string]> = [
    ['CKA_RUNNER_SIGNING_SECRET', prodRunner],
    ['CKA_CALLBACK_SIGNING_SECRET', prodCallback],
    ['CKA_PREVIEW_RUNNER_SIGNING_SECRET', previewRunner],
    ['CKA_PREVIEW_CALLBACK_SIGNING_SECRET', previewCallback],
    ['CKA_LOCKSCREEN_SIGNING_SECRET', lockscreen],
    ['CKA_PRODUCTION_LOCKSCREEN_SIGNING_SECRET', prodLockscreen],
    ['CKA_PREVIEW_LOCKSCREEN_SIGNING_SECRET', previewLockscreen],
    ['CKA_AUTH_SIGNING_SECRET', authSigning],
    ['CKA_TOKEN_ENCRYPTION_KEY', tokenEncryption],
    ['CKA_METRICS_BEARER_TOKEN', metricsBearer],
    ['CKA_PRODUCTION_METRICS_BEARER_TOKEN', prodMetricsBearer],
    ['CKA_PREVIEW_METRICS_BEARER_TOKEN', previewMetricsBearer],
    ['GRAFANA_API_KEY', grafanaApiKey],
  ];
  for (let i = 0; i < namedSecrets.length; i += 1) {
    const [nameA, valA] = namedSecrets[i]!;
    if (!valA) continue;
    for (let j = i + 1; j < namedSecrets.length; j += 1) {
      const [nameB, valB] = namedSecrets[j]!;
      if (!valB) continue;
      if (valA === valB) {
        throw new Error(`${nameA} and ${nameB} must be distinct`);
      }
    }
  }
}

export function requireProductionAdapter(env: NodeJS.ProcessEnv = process.env): void {
  requireNeonAdapter('production', env);
}

export interface RunnerJobPayload {
  jobId: string;
  accountId: string;
  sessionId: string;
  environment: Environment;
}
export interface RunnerCallbackPayload extends RunnerJobPayload {
  state: Exclude<JobState, 'queued'>;
}
export function assertJobOwner(job: Job, accountId: string, sessionId: string) {
  if (job.accountId !== accountId || job.sessionId !== sessionId) throw new Error('ownership_mismatch');
}

/** Legacy rows without an owner are not eligible for production terminal access. */
export function isOwnedSession(row: { accountId?: string | null } | null | undefined, accountId: string): boolean {
  return row?.accountId === accountId;
}

export const MAX_TERMINAL_TICKET_TTL_MS = 30_000;

export interface TerminalTicketAdapter {
  issue(accountId: string, sessionId: string, ttlMs?: number, now?: number): string | Promise<string>;
  redeem(
    ticket: string,
    accountId: string,
    sessionId: string,
    now?: number,
  ): { accountId: string; sessionId: string } | Promise<{ accountId: string; sessionId: string }>;
}

export class TerminalTicketStore implements TerminalTicketAdapter {
  private tickets = new Map<string, { accountId: string; sessionId: string; expiresAt: number }>();
  issue(accountId: string, sessionId: string, ttlMs = MAX_TERMINAL_TICKET_TTL_MS, now = Date.now()) {
    const ticket = randomBytes(32).toString('base64url');
    this.tickets.set(ticket, { accountId, sessionId, expiresAt: now + ttlMs });
    return ticket;
  }
  redeem(ticket: string, accountId: string, sessionId: string, now = Date.now()) {
    const record = this.tickets.get(ticket);
    if (!record || record.expiresAt < now || record.accountId !== accountId || record.sessionId !== sessionId) {
      throw new Error('invalid_terminal_ticket');
    }
    this.tickets.delete(ticket);
    return { accountId, sessionId };
  }
}

export class DurableTerminalTicketStore extends TerminalTicketStore {
  private readonly durable?: Store;
  constructor(durable?: Store, requireDurable = false) {
    super();
    if (requireDurable && !durable) throw new Error('durable_ticket_store_required');
    this.durable = durable;
  }
  issue(accountId: string, sessionId: string, ttlMs = MAX_TERMINAL_TICKET_TTL_MS, now = Date.now()) {
    if (!this.durable) return super.issue(accountId, sessionId, ttlMs, now);
    const ticket = randomBytes(32).toString('base64url');
    this.durable.updateLearnerState('production:tickets', (rows: Array<{ ticket: string; accountId: string; sessionId: string; expiresAt: number }> | null) => [
      ...(rows ?? []),
      { ticket, accountId, sessionId, expiresAt: now + ttlMs },
    ]);
    return ticket;
  }
  redeem(ticket: string, accountId: string, sessionId: string, now = Date.now()) {
    if (!this.durable) return super.redeem(ticket, accountId, sessionId, now);
    let result: { accountId: string; sessionId: string } | undefined;
    this.durable.updateLearnerState('production:tickets', (rows: Array<{ ticket: string; accountId: string; sessionId: string; expiresAt: number }> | null) => {
      const all = rows ?? [];
      const i = all.findIndex((r) => r.ticket === ticket);
      const record = i < 0 ? undefined : all[i];
      if (!record || record.expiresAt < now || record.accountId !== accountId || record.sessionId !== sessionId) {
        throw new Error('invalid_terminal_ticket');
      }
      all.splice(i, 1);
      result = { accountId, sessionId };
      return all;
    });
    return result!;
  }
}
