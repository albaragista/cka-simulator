/**
 * Knowledge Reading Running Timer state model, validation, accumulation, and
 * deterministic merge helpers.
 *
 * Persisted as JSON in `learner_state` under `study:knowledge_reading_time`
 * (no SQLite schema migration required).
 */

import type { Store } from './store.ts';

export const KNOWLEDGE_READING_TIME_KEY = 'study:knowledge_reading_time';
export const DEFAULT_KNOWLEDGE_IDLE_TIMEOUT_MS = 300_000 as const;
export const MIN_KNOWLEDGE_TICK_MS = 1;
export const MAX_KNOWLEDGE_TICK_MS = 60_000;
export const MAX_KNOWLEDGE_ENTRIES = 500;
export const MAX_KNOWLEDGE_DAYS = 3650;

export const KNOWLEDGE_ENTRY_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
export const KNOWLEDGE_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const POSITIVE_INT_RE = /^\d+$/;

export type KnowledgeIdleTimeoutMs = 300000 | 600000;

export interface KnowledgeReadingTime {
  totalMs: number;
  byEntryMs: Record<string, number>;
  byDayMs: Record<string, number>;
  idleTimeoutMs: KnowledgeIdleTimeoutMs;
  updatedAt: string | null;
}

export interface KnowledgeReadingTimeResponse extends KnowledgeReadingTime {
  effectiveIdleTimeoutMs: number;
}

export class KnowledgeTimeCapError extends Error {
  readonly code: 'ENTRY_CAP_EXCEEDED' | 'DAY_CAP_EXCEEDED';
  readonly statusCode = 400;

  constructor(code: 'ENTRY_CAP_EXCEEDED' | 'DAY_CAP_EXCEEDED', message: string) {
    super(message);
    this.name = 'KnowledgeTimeCapError';
    this.code = code;
  }
}

export function defaultKnowledgeReadingTime(): KnowledgeReadingTime {
  return {
    totalMs: 0,
    byEntryMs: {},
    byDayMs: {},
    idleTimeoutMs: DEFAULT_KNOWLEDGE_IDLE_TIMEOUT_MS,
    updatedAt: null,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isSafeInteger(v) && v >= 0;
}

function hasOwn(obj: Record<string, number>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function isValidTickDeltaMs(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    Number.isInteger(v) &&
    v >= MIN_KNOWLEDGE_TICK_MS &&
    v <= MAX_KNOWLEDGE_TICK_MS
  );
}

export function isValidKnowledgeEntryId(v: unknown): v is string {
  return typeof v === 'string' && KNOWLEDGE_ENTRY_ID_RE.test(v) && !DANGEROUS_KEYS.has(v);
}

export function isValidKnowledgeDay(v: unknown): v is string {
  return typeof v === 'string' && KNOWLEDGE_DAY_RE.test(v) && !DANGEROUS_KEYS.has(v);
}

export function isValidKnowledgeIdleTimeoutMs(v: unknown): v is KnowledgeIdleTimeoutMs {
  return v === 300_000 || v === 600_000;
}

/** Asia/Shanghai calendar day (`YYYY-MM-DD`) matching `summary.ts` (UTC+8, no DST). */
export function shanghaiDayOf(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

/** Parse `CKA_KNOWLEDGE_IDLE_MS` override; returns null unless it is a positive integer. */
export function parseKnowledgeIdleOverrideMs(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

export function resolveEffectiveIdleTimeoutMs(
  idleTimeoutMs: KnowledgeIdleTimeoutMs,
  envVal: string | undefined = process.env.CKA_KNOWLEDGE_IDLE_MS,
): number {
  return parseKnowledgeIdleOverrideMs(envVal) ?? idleTimeoutMs;
}

export function toKnowledgeReadingTimeResponse(
  state: KnowledgeReadingTime,
  envVal: string | undefined = process.env.CKA_KNOWLEDGE_IDLE_MS,
): KnowledgeReadingTimeResponse {
  return {
    ...state,
    effectiveIdleTimeoutMs: resolveEffectiveIdleTimeoutMs(state.idleTimeoutMs, envVal),
  };
}

function validateDurationMap(
  raw: unknown,
  field: 'byEntryMs' | 'byDayMs',
  keyRe: RegExp,
  maxKeys: number,
): Record<string, number> {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid knowledge reading time "${field}": must be a plain object`);
  }
  const keys = Object.getOwnPropertyNames(raw);
  if (keys.length > maxKeys) {
    throw new Error(`Invalid knowledge reading time "${field}": exceeds maximum capacity of ${maxKeys}`);
  }
  const out: Record<string, number> = {};
  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new Error(`Disallowed key "${key}" in knowledge reading time "${field}"`);
    }
    if (!keyRe.test(key)) {
      throw new Error(`Invalid key "${key}" in knowledge reading time "${field}"`);
    }
    const val = raw[key];
    if (!isNonNegativeSafeInt(val)) {
      throw new Error(`Invalid value for "${field}.${key}": must be a finite non-negative integer`);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Strictly validate an untrusted `study:knowledge_reading_time` payload.
 * Throws an Error on any schema, type, prototype-key, regex, or cardinality violation.
 */
export function validateKnowledgeReadingTime(raw: unknown): KnowledgeReadingTime {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid knowledge reading time: must be a plain object');
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new Error(`Disallowed key "${key}" in knowledge reading time`);
    }
  }
  if (!isNonNegativeSafeInt(raw.totalMs)) {
    throw new Error('Invalid knowledge reading time "totalMs": must be a finite non-negative integer');
  }
  if (!isValidKnowledgeIdleTimeoutMs(raw.idleTimeoutMs)) {
    throw new Error('Invalid knowledge reading time "idleTimeoutMs": must be 300000 or 600000');
  }
  const byEntryMs = validateDurationMap(
    raw.byEntryMs,
    'byEntryMs',
    KNOWLEDGE_ENTRY_ID_RE,
    MAX_KNOWLEDGE_ENTRIES,
  );
  const byDayMs = validateDurationMap(
    raw.byDayMs,
    'byDayMs',
    KNOWLEDGE_DAY_RE,
    MAX_KNOWLEDGE_DAYS,
  );

  const updatedAt = raw.updatedAt;
  if (updatedAt !== null && (typeof updatedAt !== 'string' || updatedAt.length === 0)) {
    throw new Error('Invalid knowledge reading time "updatedAt": must be null or a non-empty string');
  }

  return {
    totalMs: raw.totalMs,
    byEntryMs,
    byDayMs,
    idleTimeoutMs: raw.idleTimeoutMs,
    updatedAt,
  };
}

/** Safely normalize a persisted `learner_state` record, falling back to defaults when absent/corrupt. */
export function normalizeStoredKnowledgeReadingTime(raw: unknown): KnowledgeReadingTime {
  if (raw === null || raw === undefined) return defaultKnowledgeReadingTime();
  try {
    return validateKnowledgeReadingTime(raw);
  } catch {
    return defaultKnowledgeReadingTime();
  }
}

export function readKnowledgeReadingTime(store?: Store): KnowledgeReadingTime {
  if (!store) return defaultKnowledgeReadingTime();
  return normalizeStoredKnowledgeReadingTime(
    store.getLearnerState<unknown>(KNOWLEDGE_READING_TIME_KEY),
  );
}

/** Apply a validated reading tick to the current state, enforcing entry and day map caps. */
export function applyKnowledgeReadingTick(
  current: KnowledgeReadingTime,
  tick: { deltaMs: number; entryId?: string; day: string; nowIso: string },
): KnowledgeReadingTime {
  const byEntryMs: Record<string, number> = { ...current.byEntryMs };
  const byDayMs: Record<string, number> = { ...current.byDayMs };

  if (tick.entryId !== undefined) {
    const exists = hasOwn(byEntryMs, tick.entryId);
    if (!exists && Object.keys(byEntryMs).length >= MAX_KNOWLEDGE_ENTRIES) {
      throw new KnowledgeTimeCapError(
        'ENTRY_CAP_EXCEEDED',
        `byEntryMs exceeds maximum capacity of ${MAX_KNOWLEDGE_ENTRIES} entries.`,
      );
    }
    byEntryMs[tick.entryId] = (exists ? byEntryMs[tick.entryId]! : 0) + tick.deltaMs;
  }

  const dayExists = hasOwn(byDayMs, tick.day);
  if (!dayExists && Object.keys(byDayMs).length >= MAX_KNOWLEDGE_DAYS) {
    throw new KnowledgeTimeCapError(
      'DAY_CAP_EXCEEDED',
      `byDayMs exceeds maximum capacity of ${MAX_KNOWLEDGE_DAYS} days.`,
    );
  }
  byDayMs[tick.day] = (dayExists ? byDayMs[tick.day]! : 0) + tick.deltaMs;

  return {
    totalMs: current.totalMs + tick.deltaMs,
    byEntryMs,
    byDayMs,
    idleTimeoutMs: current.idleTimeoutMs,
    updatedAt: tick.nowIso,
  };
}

function isStrictlyNewer(
  candidate: string | null | undefined,
  baseline: string | null | undefined,
): boolean {
  const cMs = candidate ? Date.parse(candidate) : Number.NaN;
  const bMs = baseline ? Date.parse(baseline) : Number.NaN;
  if (Number.isFinite(cMs) && Number.isFinite(bMs)) {
    return cMs > bMs;
  }
  if (Number.isFinite(cMs) && !Number.isFinite(bMs)) return true;
  return false;
}

/**
 * Deterministic Smart Merge for `study:knowledge_reading_time`:
 * - `byEntryMs`: union of keys, `Math.max(local, remote)` per entryId (capped at 500).
 * - `byDayMs`: union of keys, `Math.max(local, remote)` per day (capped at 3650).
 * - `totalMs`: `Math.max(local.totalMs, remote.totalMs, sum(mergedByEntryMs), sum(mergedByDayMs))`.
 * - `idleTimeoutMs`: newer `updatedAt` wins (tie -> local).
 */
export function mergeKnowledgeReadingTime(
  local: KnowledgeReadingTime,
  remote: KnowledgeReadingTime,
  localRowUpdatedAt?: string,
  remoteRowUpdatedAt?: string,
): KnowledgeReadingTime {
  const entryKeys = new Set<string>([
    ...Object.keys(local.byEntryMs),
    ...Object.keys(remote.byEntryMs),
  ]);
  const mergedEntries: Array<[string, number]> = [];
  let sumEntries = 0;
  for (const key of [...entryKeys].sort()) {
    const lv = hasOwn(local.byEntryMs, key) ? local.byEntryMs[key]! : 0;
    const rv = hasOwn(remote.byEntryMs, key) ? remote.byEntryMs[key]! : 0;
    const val = Math.max(lv, rv);
    mergedEntries.push([key, val]);
    sumEntries += val;
  }
  const keptEntries =
    mergedEntries.length > MAX_KNOWLEDGE_ENTRIES
      ? [...mergedEntries]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, MAX_KNOWLEDGE_ENTRIES)
          .sort((a, b) => a[0].localeCompare(b[0]))
      : mergedEntries;
  const byEntryMs: Record<string, number> = {};
  for (const [key, val] of keptEntries) {
    byEntryMs[key] = val;
  }

  const dayKeys = new Set<string>([
    ...Object.keys(local.byDayMs),
    ...Object.keys(remote.byDayMs),
  ]);
  const mergedDays: Array<[string, number]> = [];
  let sumDays = 0;
  for (const key of [...dayKeys].sort()) {
    const lv = hasOwn(local.byDayMs, key) ? local.byDayMs[key]! : 0;
    const rv = hasOwn(remote.byDayMs, key) ? remote.byDayMs[key]! : 0;
    const val = Math.max(lv, rv);
    mergedDays.push([key, val]);
    sumDays += val;
  }
  const keptDays =
    mergedDays.length > MAX_KNOWLEDGE_DAYS
      ? mergedDays.slice(mergedDays.length - MAX_KNOWLEDGE_DAYS)
      : mergedDays;
  const byDayMs: Record<string, number> = {};
  for (const [key, val] of keptDays) {
    byDayMs[key] = val;
  }

  const totalMs = Math.max(local.totalMs, remote.totalMs, sumEntries, sumDays);

  const remoteWinsSettings =
    local.updatedAt !== null || remote.updatedAt !== null
      ? isStrictlyNewer(remote.updatedAt, local.updatedAt)
      : isStrictlyNewer(remoteRowUpdatedAt, localRowUpdatedAt);
  const idleTimeoutMs = remoteWinsSettings ? remote.idleTimeoutMs : local.idleTimeoutMs;

  let updatedAt: string | null;
  if (local.updatedAt !== null && remote.updatedAt !== null) {
    updatedAt = isStrictlyNewer(remote.updatedAt, local.updatedAt)
      ? remote.updatedAt
      : local.updatedAt;
  } else {
    updatedAt = local.updatedAt ?? remote.updatedAt;
  }

  return {
    totalMs,
    byEntryMs,
    byDayMs,
    idleTimeoutMs,
    updatedAt,
  };
}
