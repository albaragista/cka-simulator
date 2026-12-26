/**
 * Layer 3: Fail-Closed Break-Glass Terminal Admin Override (`CWE-798` / `TSB-EDGE-05`).
 *
 * Security invariants:
 * - Zero hardcoded passphrases, hashes, or defaults anywhere.
 * - `CKA_TERMINAL_ADMIN_PASSPHRASE_HASH` is strictly validated via scrypt parser
 *   at startup (`createMainServer` / `cli.ts serve`) and MUST be distinct from
 *   `CKA_LOCKSCREEN_PASSPHRASE_HASH` (both raw string and decoded derived-key
 *   bytes).
 * - Dual-gated eligibility: valid passphrase hash AND non-empty `CKA_ADMIN_EMAILS`
 *   AND authenticated caller whose email is in `CKA_ADMIN_EMAILS` AND session
 *   ownership.
 * - Async `node:crypto.scrypt` ONLY (never `scryptSync`), bounded by the shared
 *   process-wide KDF concurrency semaphore (`max = 2`).
 * - `15m` (`900s`) lockout buckets are keyed by BOTH `accountId` AND proxy-safe
 *   `hashedClientIp` — never scoped to `sessionId`, so creating a fresh session
 *   cannot bypass failed-attempt tracking or lockout (`TSB-EDGE-05`).
 * - Override only bypasses Layer 2 pre-execution command policy for `5m` (`300s`);
 *   Layer 1 env scrubbing, ephemeral container isolation, cgroups, `--internal`
 *   network, zero Docker socket, and `ssh` target pinning stay 100% enforced.
 * - All auto-expiry timers are `.unref()`'d (0 DB queries, 0 Neon wakeups).
 */

import { timingSafeEqual } from 'node:crypto';

import {
  LOCKSCREEN_MAX_PASSPHRASE_BYTES,
  LOCKSCREEN_MIN_PASSPHRASE_CHARS,
  parsePassphraseHash,
  processKdfSemaphore,
  verifyPassphrase,
  type ParsedScryptHash,
  type ScryptDeriveFn,
} from './lockscreen.ts';

export const TERMINAL_ADMIN_OVERRIDE_TTL_MS = 5 * 60 * 1000; // 5 minutes (300s)
export const TERMINAL_ADMIN_MAX_FAILED_ATTEMPTS = 3;
export const TERMINAL_ADMIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes (900s)
export const TERMINAL_ADMIN_LOCKOUT_SECONDS = 900;
export const TERMINAL_ADMIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const TERMINAL_ADMIN_MAX_LOCKOUT_BUCKETS = 4096;

export interface DisabledTerminalAdminConfig {
  configured: false;
  misconfigured?: boolean;
  reason?: string;
  adminEmails: ReadonlySet<string>;
}

export interface EnabledTerminalAdminConfig {
  configured: true;
  passphraseHash: ParsedScryptHash;
  adminEmails: ReadonlySet<string>;
}

export type TerminalAdminConfig =
  | DisabledTerminalAdminConfig
  | EnabledTerminalAdminConfig;

export interface TerminalAdminOverrideState {
  active: boolean;
  available: boolean;
  expiresAt: string | null;
}

export type TerminalAdminUnlockResult =
  | { status: 'unlocked'; expiresAt: string }
  | { status: 'invalid'; remainingAttempts: number }
  | { status: 'locked_out'; retryAfterSeconds: number; triggeredLockout: boolean }
  | { status: 'kdf_busy'; retryAfterSeconds: number };

interface LockoutBucket {
  failedCount: number;
  firstFailedAtMs: number;
  lockedUntilMs: number | null;
}

interface ActiveOverrideRecord {
  expiresAtMs: number;
  expiresAtIso: string;
  timer: ReturnType<typeof setTimeout> | null;
  onExpire?: () => void;
}

function parseAdminEmails(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (typeof raw !== 'string') return out;
  for (const part of raw.split(',')) {
    const email = part.trim().toLowerCase();
    if (email.length > 0 && email.includes('@') && !/\s/.test(email)) {
      out.add(email);
    }
  }
  return out;
}

/**
 * Strictly parse and validate `CKA_TERMINAL_ADMIN_PASSPHRASE_HASH` +
 * `CKA_ADMIN_EMAILS` at server startup.
 *
 * Fail-closed invariants (`TSB-EDGE-05`):
 * - If `CKA_TERMINAL_ADMIN_PASSPHRASE_HASH` is unset or empty, admin override
 *   is disabled (`configured: false`).
 * - If `CKA_TERMINAL_ADMIN_PASSPHRASE_HASH` is set (non-empty) and malformed or
 *   non-scrypt, throws fail-closed!
 * - If `CKA_TERMINAL_ADMIN_PASSPHRASE_HASH` matches
 *   `CKA_LOCKSCREEN_PASSPHRASE_HASH` (either raw trimmed string OR decoded
 *   derived-key hash bytes), throws fail-closed!
 * - Even with a valid passphrase hash, `configured` is `true` only when
 *   `CKA_ADMIN_EMAILS` contains at least one valid admin email.
 */
export function resolveTerminalAdminConfig(
  env: NodeJS.ProcessEnv = process.env,
): TerminalAdminConfig {
  const rawAdminHash = env.CKA_TERMINAL_ADMIN_PASSPHRASE_HASH;
  const adminEmails = parseAdminEmails(env.CKA_ADMIN_EMAILS);

  if (rawAdminHash === undefined || rawAdminHash.trim().length === 0) {
    return { configured: false, adminEmails };
  }

  let parsedAdminHash: ParsedScryptHash;
  try {
    parsedAdminHash = parsePassphraseHash(rawAdminHash);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'invalid scrypt format';
    throw new Error(
      `CKA_TERMINAL_ADMIN_PASSPHRASE_HASH is invalid: ${detail.replace(/CKA_LOCKSCREEN_PASSPHRASE_HASH/g, 'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH')}`,
    );
  }

  // TSB-EDGE-05: Refuse identical hash reuse with CKA_LOCKSCREEN_PASSPHRASE_HASH
  const rawLockscreenHash = env.CKA_LOCKSCREEN_PASSPHRASE_HASH;
  if (typeof rawLockscreenHash === 'string' && rawLockscreenHash.trim().length > 0) {
    if (rawAdminHash.trim() === rawLockscreenHash.trim()) {
      throw new Error(
        'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH must be distinct from CKA_LOCKSCREEN_PASSPHRASE_HASH',
      );
    }
    try {
      const parsedLockscreenHash = parsePassphraseHash(rawLockscreenHash);
      if (
        parsedLockscreenHash.hash.length === parsedAdminHash.hash.length &&
        timingSafeEqual(parsedLockscreenHash.hash, parsedAdminHash.hash)
      ) {
        throw new Error(
          'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH must be distinct from CKA_LOCKSCREEN_PASSPHRASE_HASH',
        );
      }
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.includes('CKA_TERMINAL_ADMIN_PASSPHRASE_HASH must be distinct')
      ) {
        throw err;
      }
      // Malformed lockscreen hash is validated separately by lockscreen config;
      // raw string equality check above still guarded direct duplication.
    }
  }

  if (adminEmails.size === 0) {
    return { configured: false, adminEmails };
  }

  return {
    configured: true,
    passphraseHash: parsedAdminHash,
    adminEmails,
  };
}

/**
 * Non-throwing resolver for direct `buildServer()` fixtures: fails closed to
 * `configured: false` on any malformed or reused hash.
 */
export function resolveTerminalAdminConfigSafe(
  env: NodeJS.ProcessEnv = process.env,
): TerminalAdminConfig {
  try {
    return resolveTerminalAdminConfig(env);
  } catch (err) {
    return {
      configured: false,
      misconfigured: true,
      reason: err instanceof Error ? err.message : 'invalid_terminal_admin_config',
      adminEmails: new Set<string>(),
    };
  }
}

export class TerminalAdminController {
  readonly config: TerminalAdminConfig;
  private readonly overrideTtlMs: number;
  private readonly nowMs: () => number;
  private readonly deriveFn?: ScryptDeriveFn;
  private readonly activeOverrides = new Map<string, ActiveOverrideRecord>();
  private readonly lockoutBuckets = new Map<string, LockoutBucket>();

  constructor(options: {
    config: TerminalAdminConfig;
    overrideTtlMs?: number;
    nowMs?: () => number;
    deriveFn?: ScryptDeriveFn;
  }) {
    this.config = options.config;
    this.overrideTtlMs = options.overrideTtlMs ?? TERMINAL_ADMIN_OVERRIDE_TTL_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.deriveFn = options.deriveFn;
  }

  isConfigured(): boolean {
    return this.config.configured;
  }

  isAdminEmail(email: string | null | undefined): boolean {
    if (!this.config.configured || typeof email !== 'string') return false;
    return this.config.adminEmails.has(email.trim().toLowerCase());
  }

  isOverrideActive(sessionId: string, nowMs = this.nowMs()): boolean {
    const rec = this.activeOverrides.get(sessionId);
    if (!rec) return false;
    if (rec.expiresAtMs <= nowMs) {
      this.expireSession(sessionId);
      return false;
    }
    return true;
  }

  /** Activate a review-approved, server-issued one-time token. */
  activateSession(sessionId: string, onExpire?: () => void, nowMs = this.nowMs()): TerminalAdminOverrideState {
    this.clearSessionTimer(sessionId);
    const expiresAtMs = nowMs + this.overrideTtlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const timer = setTimeout(() => this.expireSession(sessionId), this.overrideTtlMs);
    timer.unref?.();
    this.activeOverrides.set(sessionId, { expiresAtMs, expiresAtIso, timer, onExpire });
    return { active: true, available: true, expiresAt: expiresAtIso };
  }

  getOverrideState(
    sessionId: string,
    available: boolean,
    nowMs = this.nowMs(),
  ): TerminalAdminOverrideState {
    if (!this.config.configured || !available) {
      return { active: false, available: false, expiresAt: null };
    }
    const rec = this.activeOverrides.get(sessionId);
    if (!rec || rec.expiresAtMs <= nowMs) {
      if (rec) this.expireSession(sessionId);
      return { active: false, available: true, expiresAt: null };
    }
    return { active: true, available: true, expiresAt: rec.expiresAtIso };
  }

  private pruneExpiredBuckets(nowMs: number): void {
    const cutoff = nowMs - TERMINAL_ADMIN_WINDOW_MS;
    for (const [key, bucket] of this.lockoutBuckets.entries()) {
      const expired =
        (bucket.lockedUntilMs !== null && bucket.lockedUntilMs <= nowMs) ||
        (bucket.lockedUntilMs === null && bucket.firstFailedAtMs <= cutoff);
      if (expired) {
        this.lockoutBuckets.delete(key);
      }
    }
  }

  private bucketKeys(accountId: string, ipHash: string): [string, string] {
    return [`acct:${accountId}`, `ip:${ipHash}`];
  }

  checkLockout(
    accountId: string,
    ipHash: string,
    nowMs = this.nowMs(),
  ): { locked: false } | { locked: true; retryAfterSeconds: number } {
    this.pruneExpiredBuckets(nowMs);
    let maxLockedUntil = 0;
    for (const key of this.bucketKeys(accountId, ipHash)) {
      const bucket = this.lockoutBuckets.get(key);
      if (bucket && bucket.lockedUntilMs !== null && bucket.lockedUntilMs > nowMs) {
        if (bucket.lockedUntilMs > maxLockedUntil) {
          maxLockedUntil = bucket.lockedUntilMs;
        }
      }
    }
    if (maxLockedUntil > nowMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((maxLockedUntil - nowMs) / 1000));
      return { locked: true, retryAfterSeconds };
    }
    return { locked: false };
  }

  private recordFailure(
    accountId: string,
    ipHash: string,
    nowMs: number,
  ): { failedCount: number; lockedOut: boolean } {
    this.pruneExpiredBuckets(nowMs);
    const keys = this.bucketKeys(accountId, ipHash);

    // Compute current max failures across BOTH buckets so switching sessions or
    // IPs under the same admin account (or switching accounts from the same IP)
    // cannot reset the counter!
    let highestPrior = 0;
    let earliestFirstFailed = nowMs;
    for (const key of keys) {
      const existing = this.lockoutBuckets.get(key);
      if (
        existing &&
        (existing.lockedUntilMs === null || existing.lockedUntilMs > nowMs) &&
        nowMs - existing.firstFailedAtMs < TERMINAL_ADMIN_WINDOW_MS
      ) {
        if (existing.failedCount > highestPrior) {
          highestPrior = existing.failedCount;
        }
        if (existing.firstFailedAtMs < earliestFirstFailed) {
          earliestFirstFailed = existing.firstFailedAtMs;
        }
      }
    }

    const nextCount = highestPrior + 1;
    const lockedOut = nextCount >= TERMINAL_ADMIN_MAX_FAILED_ATTEMPTS;
    const lockedUntilMs = lockedOut ? nowMs + TERMINAL_ADMIN_LOCKOUT_MS : null;

    for (const key of keys) {
      while (this.lockoutBuckets.size >= TERMINAL_ADMIN_MAX_LOCKOUT_BUCKETS && !this.lockoutBuckets.has(key)) {
        const oldest = this.lockoutBuckets.keys().next().value;
        if (oldest === undefined) break;
        this.lockoutBuckets.delete(oldest);
      }
      this.lockoutBuckets.set(key, {
        failedCount: nextCount,
        firstFailedAtMs: earliestFirstFailed,
        lockedUntilMs,
      });
    }

    return { failedCount: nextCount, lockedOut };
  }

  private clearFailures(accountId: string, ipHash: string): void {
    for (const key of this.bucketKeys(accountId, ipHash)) {
      this.lockoutBuckets.delete(key);
    }
  }

  async attemptUnlock(params: {
    sessionId: string;
    accountId: string;
    ipHash: string;
    passphrase: unknown;
    onExpire?: () => void;
  }): Promise<TerminalAdminUnlockResult> {
    if (!this.config.configured) {
      throw new Error('ADMIN_OVERRIDE_DISABLED');
    }

    const nowMs = this.nowMs();
    const lockout = this.checkLockout(params.accountId, params.ipHash, nowMs);
    if (lockout.locked) {
      return {
        status: 'locked_out',
        retryAfterSeconds: lockout.retryAfterSeconds,
        triggeredLockout: false,
      };
    }

    const candidate = typeof params.passphrase === 'string' ? params.passphrase : null;
    const byteLen = candidate !== null ? Buffer.byteLength(candidate, 'utf8') : 0;

    // Acquire process-wide KDF concurrency slot (`<= 2` concurrent scrypt ops)
    // and run async scrypt BEFORE branching on length < 16 so short strings
    // cannot leak timing differences.
    const release = processKdfSemaphore.tryAcquire();
    if (!release) {
      return { status: 'kdf_busy', retryAfterSeconds: 2 };
    }

    let matched = false;
    try {
      const kdfInput =
        candidate !== null && byteLen >= 1 && byteLen <= LOCKSCREEN_MAX_PASSPHRASE_BYTES
          ? candidate
          : 'invalid-placeholder-for-constant-time-kdf';
      const verified = await verifyPassphrase(
        kdfInput,
        this.config.passphraseHash,
        this.deriveFn,
      );
      matched =
        verified &&
        candidate !== null &&
        candidate.length >= LOCKSCREEN_MIN_PASSPHRASE_CHARS &&
        byteLen <= LOCKSCREEN_MAX_PASSPHRASE_BYTES;
    } finally {
      release();
    }

    const afterNowMs = this.nowMs();
    if (!matched) {
      const failure = this.recordFailure(params.accountId, params.ipHash, afterNowMs);
      if (failure.lockedOut) {
        return {
          status: 'locked_out',
          retryAfterSeconds: TERMINAL_ADMIN_LOCKOUT_SECONDS,
          triggeredLockout: true,
        };
      }
      return {
        status: 'invalid',
        remainingAttempts: Math.max(0, TERMINAL_ADMIN_MAX_FAILED_ATTEMPTS - failure.failedCount),
      };
    }

    this.clearFailures(params.accountId, params.ipHash);
    this.clearSessionTimer(params.sessionId);

    const expiresAtMs = afterNowMs + this.overrideTtlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const timer = setTimeout(() => {
      this.expireSession(params.sessionId);
    }, this.overrideTtlMs);
    timer.unref?.();

    this.activeOverrides.set(params.sessionId, {
      expiresAtMs,
      expiresAtIso,
      timer,
      onExpire: params.onExpire,
    });

    return { status: 'unlocked', expiresAt: expiresAtIso };
  }

  private expireSession(sessionId: string): void {
    const rec = this.activeOverrides.get(sessionId);
    if (!rec) return;
    if (rec.timer !== null) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
    this.activeOverrides.delete(sessionId);
    try {
      rec.onExpire?.();
    } catch {
      // Never throw from expiry callback
    }
  }

  private clearSessionTimer(sessionId: string): void {
    const existing = this.activeOverrides.get(sessionId);
    if (existing?.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
  }

  lockSession(sessionId: string): void {
    this.clearSessionTimer(sessionId);
    this.activeOverrides.delete(sessionId);
  }

  clearSession(sessionId: string): void {
    this.lockSession(sessionId);
  }

  close(): void {
    for (const [sessionId, rec] of this.activeOverrides.entries()) {
      if (rec.timer !== null) {
        clearTimeout(rec.timer);
        rec.timer = null;
      }
      this.activeOverrides.delete(sessionId);
    }
  }
}
