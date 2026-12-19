/**
 * Pure, deterministic O(1) per-connection dual token-bucket rate limiter
 * (`WSRATE-01`) for `/ws/terminal` WebSocket frames and inbound bytes.
 *
 * Replaces the former lifetime 64-frame cap (`TERMINAL_MAX_MESSAGES_PER_CONNECTION`)
 * with lazy monotonic-clock (`performance.now()`) refill on each incoming frame:
 * - Zero timestamp arrays
 * - Zero `setInterval` timers
 * - Zero DB queries
 * - Unlimited sustained interactive exam typing
 * - Immediate fail-closed protection against both small-frame floods and
 *   multi-frame large-payload byte floods
 */

export const TERMINAL_WS_MESSAGE_BURST = 240;
export const TERMINAL_WS_MESSAGES_PER_SEC = 60;
export const TERMINAL_WS_BYTE_BURST = 262_144; // 256 KiB
export const TERMINAL_WS_BYTES_PER_SEC = 65_536; // 64 KiB/s

export const MIN_TERMINAL_WS_MESSAGE_BURST = 1;
export const MAX_TERMINAL_WS_MESSAGE_BURST = 2_000;
export const MIN_TERMINAL_WS_MESSAGES_PER_SEC = 1;
export const MAX_TERMINAL_WS_MESSAGES_PER_SEC = 500;
export const MIN_TERMINAL_WS_BYTE_BURST = 1_024;
export const MAX_TERMINAL_WS_BYTE_BURST = 16 * 1024 * 1024;
export const MIN_TERMINAL_WS_BYTES_PER_SEC = 1_024;
export const MAX_TERMINAL_WS_BYTES_PER_SEC = 4 * 1024 * 1024;

export interface TerminalWsRateLimitConfig {
  /** Maximum frame burst capacity per WebSocket connection. */
  messageBurst: number;
  /** Sustained frame refill rate (frames/sec) per WebSocket connection. */
  messagesPerSec: number;
  /** Maximum inbound byte burst capacity per WebSocket connection. */
  byteBurst: number;
  /** Sustained inbound byte refill rate (bytes/sec) per WebSocket connection. */
  bytesPerSec: number;
}

export type TerminalWsRateLimitKind = 'frames' | 'bytes';

export type TerminalWsRateLimitDecision =
  | { allowed: true }
  | { allowed: false; limitKind: TerminalWsRateLimitKind };

function parseBoundedPositiveInt(
  raw: string | undefined,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function assertBoundedPositiveInt(
  value: number,
  name: string,
  min: number,
  max: number,
): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * Resolve `/ws/terminal` dual token-bucket rate limit configuration from env
 * (`CKA_WS_MAX_FRAME_BURST`, `CKA_WS_FRAME_REFILL_PER_SEC`,
 * `CKA_WS_MAX_BYTE_BURST`, `CKA_WS_BYTE_REFILL_PER_SEC`) and optional
 * programmatic overrides. Rejects non-integer or out-of-bounds values.
 */
export function resolveTerminalWsRateLimitConfig(
  env: NodeJS.ProcessEnv = process.env,
  override?: Partial<TerminalWsRateLimitConfig>,
): TerminalWsRateLimitConfig {
  const envMessageBurst = parseBoundedPositiveInt(
    env.CKA_WS_MAX_FRAME_BURST,
    'CKA_WS_MAX_FRAME_BURST',
    TERMINAL_WS_MESSAGE_BURST,
    MIN_TERMINAL_WS_MESSAGE_BURST,
    MAX_TERMINAL_WS_MESSAGE_BURST,
  );
  const envMessagesPerSec = parseBoundedPositiveInt(
    env.CKA_WS_FRAME_REFILL_PER_SEC,
    'CKA_WS_FRAME_REFILL_PER_SEC',
    TERMINAL_WS_MESSAGES_PER_SEC,
    MIN_TERMINAL_WS_MESSAGES_PER_SEC,
    MAX_TERMINAL_WS_MESSAGES_PER_SEC,
  );
  const envByteBurst = parseBoundedPositiveInt(
    env.CKA_WS_MAX_BYTE_BURST,
    'CKA_WS_MAX_BYTE_BURST',
    TERMINAL_WS_BYTE_BURST,
    MIN_TERMINAL_WS_BYTE_BURST,
    MAX_TERMINAL_WS_BYTE_BURST,
  );
  const envBytesPerSec = parseBoundedPositiveInt(
    env.CKA_WS_BYTE_REFILL_PER_SEC,
    'CKA_WS_BYTE_REFILL_PER_SEC',
    TERMINAL_WS_BYTES_PER_SEC,
    MIN_TERMINAL_WS_BYTES_PER_SEC,
    MAX_TERMINAL_WS_BYTES_PER_SEC,
  );

  return {
    messageBurst:
      override?.messageBurst !== undefined
        ? assertBoundedPositiveInt(
            override.messageBurst,
            'wsRateLimit.messageBurst',
            MIN_TERMINAL_WS_MESSAGE_BURST,
            MAX_TERMINAL_WS_MESSAGE_BURST,
          )
        : envMessageBurst,
    messagesPerSec:
      override?.messagesPerSec !== undefined
        ? assertBoundedPositiveInt(
            override.messagesPerSec,
            'wsRateLimit.messagesPerSec',
            MIN_TERMINAL_WS_MESSAGES_PER_SEC,
            MAX_TERMINAL_WS_MESSAGES_PER_SEC,
          )
        : envMessagesPerSec,
    byteBurst:
      override?.byteBurst !== undefined
        ? assertBoundedPositiveInt(
            override.byteBurst,
            'wsRateLimit.byteBurst',
            MIN_TERMINAL_WS_BYTE_BURST,
            MAX_TERMINAL_WS_BYTE_BURST,
          )
        : envByteBurst,
    bytesPerSec:
      override?.bytesPerSec !== undefined
        ? assertBoundedPositiveInt(
            override.bytesPerSec,
            'wsRateLimit.bytesPerSec',
            MIN_TERMINAL_WS_BYTES_PER_SEC,
            MAX_TERMINAL_WS_BYTES_PER_SEC,
          )
        : envBytesPerSec,
  };
}

/**
 * O(1), timer-free per-connection dual token bucket (frames + inbound bytes)
 * backed by a monotonic clock (`performance.now()` by default).
 */
export class TerminalWsRateLimiter {
  readonly messageBurst: number;
  readonly messagesPerSec: number;
  readonly byteBurst: number;
  readonly bytesPerSec: number;
  private readonly nowMs: () => number;
  private frameTokens: number;
  private byteTokens: number;
  private lastRefillMs: number;

  constructor(
    config: TerminalWsRateLimitConfig = {
      messageBurst: TERMINAL_WS_MESSAGE_BURST,
      messagesPerSec: TERMINAL_WS_MESSAGES_PER_SEC,
      byteBurst: TERMINAL_WS_BYTE_BURST,
      bytesPerSec: TERMINAL_WS_BYTES_PER_SEC,
    },
    nowMs: () => number = () => performance.now(),
  ) {
    if (!Number.isFinite(config.messageBurst) || config.messageBurst < 1) {
      throw new RangeError('TerminalWsRateLimiter messageBurst must be >= 1');
    }
    if (!Number.isFinite(config.messagesPerSec) || config.messagesPerSec < 1) {
      throw new RangeError('TerminalWsRateLimiter messagesPerSec must be >= 1');
    }
    if (!Number.isFinite(config.byteBurst) || config.byteBurst < 1) {
      throw new RangeError('TerminalWsRateLimiter byteBurst must be >= 1');
    }
    if (!Number.isFinite(config.bytesPerSec) || config.bytesPerSec < 1) {
      throw new RangeError('TerminalWsRateLimiter bytesPerSec must be >= 1');
    }
    this.messageBurst = config.messageBurst;
    this.messagesPerSec = config.messagesPerSec;
    this.byteBurst = config.byteBurst;
    this.bytesPerSec = config.bytesPerSec;
    this.nowMs = nowMs;
    this.frameTokens = config.messageBurst;
    this.byteTokens = config.byteBurst;
    this.lastRefillMs = this.nowMs();
  }

  private refill(): void {
    const now = this.nowMs();
    const elapsedMs = Math.max(0, now - this.lastRefillMs);
    if (elapsedMs > 0) {
      const elapsedSec = elapsedMs / 1000;
      this.frameTokens = Math.min(
        this.messageBurst,
        this.frameTokens + elapsedSec * this.messagesPerSec,
      );
      this.byteTokens = Math.min(
        this.byteBurst,
        this.byteTokens + elapsedSec * this.bytesPerSec,
      );
      this.lastRefillMs = now;
    }
  }

  /**
   * Attempt to consume 1 frame token and `payloadByteLength` byte tokens.
   * Refills both buckets atomically at the same monotonic timestamp.
   * Reports the exhausted bucket (`'frames'` or `'bytes'`) without mutating
   * either balance on rejection.
   */
  consume(payloadByteLength: number): TerminalWsRateLimitDecision {
    if (!Number.isFinite(payloadByteLength) || payloadByteLength < 0) {
      throw new RangeError('TerminalWsRateLimiter payloadByteLength must be >= 0');
    }
    this.refill();
    if (this.frameTokens < 1) {
      return { allowed: false, limitKind: 'frames' };
    }
    if (this.byteTokens < payloadByteLength) {
      return { allowed: false, limitKind: 'bytes' };
    }
    this.frameTokens -= 1;
    this.byteTokens -= payloadByteLength;
    return { allowed: true };
  }

  /** Current frame token balance after lazy refill. */
  get availableFrameTokens(): number {
    this.refill();
    return this.frameTokens;
  }

  /** Current byte token balance after lazy refill. */
  get availableByteTokens(): number {
    this.refill();
    return this.byteTokens;
  }
}
