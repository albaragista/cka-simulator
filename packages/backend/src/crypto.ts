/**
 * Cryptographic primitives for OAuth state, session tokens, and at-rest token
 * encryption. Uses Node's built-in `node:crypto` only (zero external deps).
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
// 32 bytes encoded in standard base64 is 43 chars (unpadded) or 44 chars ending with `=`.
const BASE64_32_RE = /^[A-Za-z0-9+/]{43}=?$/;
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

/**
 * Parse `CKA_TOKEN_ENCRYPTION_KEY` into a 32-byte key buffer.
 * Supports 64-character hex or 32-byte standard base64; fails closed (`null`)
 * if missing, malformed, or wrong length.
 */
export function parseEncryptionKey(raw: string | undefined): Buffer | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (HEX_64_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'hex');
    return buf.length === AES_KEY_BYTES ? buf : null;
  }

  if (BASE64_32_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length !== AES_KEY_BYTES) return null;
    // Verify strict round-trip so trailing non-canonical bits are rejected.
    const canonical = buf.toString('base64');
    const normalizedInput = trimmed.endsWith('=') ? trimmed : `${trimmed}=`;
    if (canonical !== normalizedInput) return null;
    return buf;
  }

  return null;
}

/**
 * Encrypt a secret string at rest with AES-256-GCM using a fresh 12-byte
 * CSPRNG IV per call. Output format: `iv:tag:ciphertext` (base64 segments).
 */
export function encryptToken(plaintext: string, key: Buffer): string {
  if (key.length !== AES_KEY_BYTES) {
    throw new Error('Invalid AES-256-GCM key length');
  }
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypt a token encrypted by `encryptToken`. Fails closed on any tampering,
 * wrong key, or malformed format.
 */
export function decryptToken(encoded: string, key: Buffer): string {
  if (key.length !== AES_KEY_BYTES) {
    throw new Error('Invalid AES-256-GCM key length');
  }
  const parts = encoded.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted token');
  }
  const [ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || ctB64 === undefined) {
    throw new Error('Malformed encrypted token');
  }

  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(ctB64, 'base64');

  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) {
    throw new Error('Malformed encrypted token parameters');
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new Error('Token decryption failed');
  }
}

/** Generate a URL-safe CSPRNG token with at least 32 bytes of entropy. */
export function randomToken(bytes = 32): string {
  if (bytes < 32) {
    throw new Error('CSPRNG token must have at least 32 bytes of entropy');
  }
  return randomBytes(bytes).toString('base64url');
}

/** SHA-256 hex digest. */
export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** SHA-256 base64url digest (used for PKCE S256 code_challenge). */
export function sha256Base64Url(input: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(input).digest('base64url');
}

/** Constant-time string comparison. */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
