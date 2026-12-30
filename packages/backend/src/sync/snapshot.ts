/**
 * Progress snapshot serialization, validation, integrity verification,
 * summary generation, and deterministic smart merge for Google Drive sync.
 */

import { sha256Hex, timingSafeEqualStrings } from '../crypto.ts';
import { validateWorkspaceFiles, type WorkspaceFileRecord } from './workspace.ts';
import {
  KNOWLEDGE_READING_TIME_KEY,
  mergeKnowledgeReadingTime,
  normalizeStoredKnowledgeReadingTime,
  validateKnowledgeReadingTime,
  type KnowledgeReadingTime,
} from '../knowledgeTime.ts';
import {
  EXAM_CALENDAR_KEY,
  mergeExamCalendarConfig,
  normalizeStoredExamCalendarConfig,
  validateExamCalendarConfig,
  type ExamCalendarConfig,
} from '../calendarPlanner.ts';
import type {
  AttemptRow,
  LearnerStateRow,
  QuestionResultRow,
  SessionRow,
  SessionStatus,
  Store,
} from '../store.ts';

export const DRIVE_SNAPSHOT_FILENAME = 'cka-simulator-progress.v2.json';
export const LEGACY_DRIVE_SNAPSHOT_FILENAME = 'cka-simulator-progress.v1.json';
/** v1 is accepted for ownerless legacy imports; all new snapshots are v2. */
export const SNAPSHOT_SCHEMA_VERSION = 2;
export const LEGACY_SNAPSHOT_SCHEMA_VERSION = 1;
export const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024; // 10 MB

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ALLOWED_LEARNER_STATE_PREFIXES = ['study:', 'lab:', 'lab-note:', 'session:title:'] as const;

const VALID_SESSION_STATUSES = new Set<SessionStatus>([
  'preparing',
  'running',
  'paused',
  'grading',
  'completed',
  'failed',
  'interrupted',
]);

export class SnapshotTooLargeError extends Error {
  readonly code = 'SNAPSHOT_TOO_LARGE';
  readonly statusCode = 413;
  constructor(message = 'Remote snapshot exceeds maximum allowed size of 10 MB') {
    super(message);
    this.name = 'SnapshotTooLargeError';
  }
}

export type SnapshotCorruptReason =
  | 'SNAPSHOT_INTEGRITY_CONFLICT'
  | 'FOREIGN_ACCOUNT_CONFLICT'
  | 'CHECKSUM_OR_SCHEMA_INVALID';

export class SnapshotCorruptError extends Error {
  readonly code = 'SNAPSHOT_CORRUPT';
  readonly statusCode = 409;
  readonly reason: SnapshotCorruptReason;
  constructor(
    message = 'Remote snapshot is corrupt or failed validation',
    reason: SnapshotCorruptReason = 'CHECKSUM_OR_SCHEMA_INVALID',
  ) {
    super(message);
    this.name = 'SnapshotCorruptError';
    this.reason = reason;
  }
}

/** Portable session record: omits local-only machine fields (clusterName, workDir). */
export interface SyncSessionRecord {
  /** Owner binding introduced after v1; absent means legacy/unowned. */
  accountId?: string;
  id: string;
  kind: 'exam' | 'exercise';
  examId: string | null;
  exerciseNumber: number | null;
  status: SessionStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface ClientLocalStoragePayload {
  theme: 'dark' | 'light';
  updatedAt?: string;
}

export interface SnapshotThemePreference {
  value: 'dark' | 'light';
  updatedAt?: string;
}

export interface SyncClientPreferences {
  theme?: SnapshotThemePreference;
}

export interface SyncSnapshotData {
  sessions: SyncSessionRecord[];
  attempts: AttemptRow[];
  questionResults: QuestionResultRow[];
  learnerState: LearnerStateRow[];
  clientPreferences?: SyncClientPreferences;
  /** Optional account/lab-scoped terminal files; absent in legacy snapshots. */
  workspaceFiles?: WorkspaceFileRecord[];
}

export type SyncOwnedAttempt = AttemptRow & { accountId?: string };
export type SyncOwnedLearnerState = LearnerStateRow & { accountId?: string };

export interface SyncSnapshotV1 {
  schemaVersion: 1 | 2;
  exportedAt: string;
  checksumSha256: string;
  data: SyncSnapshotData;
}

export interface SnapshotSummary {
  sessions: number;
  attempts: number;
  questionResults: number;
  learnerStateKeys: number;
  completedExercises: number;
  knowledgeRead: number;
  hasProfile: boolean;
  lastUpdatedAt: string | null;
  updatedAt: string | null;
}

/** Allowlist check for `learner_state` keys imported/exported in snapshots. */
export function isAllowedLearnerStateKey(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0 || key.length > 256) return false;
  if (/[\x00-\x1f\x7f]/.test(key)) return false;
  return ALLOWED_LEARNER_STATE_PREFIXES.some(
    (prefix) => key.startsWith(prefix) && key.length > prefix.length,
  );
}

/** Normalize transient active statuses to `interrupted` for portable persistence. */
export function normalizeSessionStatus(status: SessionStatus): SessionStatus {
  if (status === 'running' || status === 'preparing') return 'interrupted';
  return status;
}

/** Strip machine-local fields and normalize active statuses for a session row. */
export function toSyncSessionRecord(
  row: Omit<SessionRow, 'clusterName'> & { clusterName?: string | null },
): SyncSessionRecord {
  return {
    ...(row.accountId ? { accountId: row.accountId } : {}),
    id: row.id,
    kind: row.kind,
    examId: row.examId ?? null,
    exerciseNumber: row.exerciseNumber ?? null,
    status: normalizeSessionStatus(row.status),
    createdAt: row.createdAt,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    updatedAt: row.updatedAt,
  };
}

/** Deterministic JSON serialization with lexicographically sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const v = record[key];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${pairs.join(',')}}`;
}

/** Compute SHA-256 hex checksum of snapshot data payload. */
export function computeSnapshotChecksum(data: SyncSnapshotData): string {
  return sha256Hex(canonicalJson(data));
}

function parseJsonRejectingDangerousKeys(text: string): unknown {
  try {
    return JSON.parse(text, (key, value) => {
      if (DANGEROUS_KEYS.has(key)) {
        throw new SnapshotCorruptError(`Disallowed key "${key}" in snapshot payload`);
      }
      return value;
    });
  } catch (err) {
    if (err instanceof SnapshotCorruptError) throw err;
    throw new SnapshotCorruptError('Snapshot JSON is malformed');
  }
}

function assertNoDangerousKeys(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoDangerousKeys(item);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new SnapshotCorruptError(`Disallowed key "${key}" in snapshot payload`);
    }
    assertNoDangerousKeys((value as Record<string, unknown>)[key]);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asRequiredString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) {
    throw new SnapshotCorruptError(`Invalid or missing string field "${field}"`);
  }
  return v;
}

function asNullableString(v: unknown, field: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') {
    throw new SnapshotCorruptError(`Invalid nullable string field "${field}"`);
  }
  return v;
}

function asNullableNumber(v: unknown, field: string): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new SnapshotCorruptError(`Invalid nullable number field "${field}"`);
  }
  return v;
}

function asRequiredNumber(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new SnapshotCorruptError(`Invalid number field "${field}"`);
  }
  return v;
}

function validateOptionalAccountId(raw: unknown, _schemaVersion: 1 | 2): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw !== raw.trim()) {
    throw new SnapshotCorruptError('Invalid accountId field');
  }
  return raw;
}

function validateSessionRecord(raw: unknown, schemaVersion: 1 | 2): SyncSessionRecord {
  if (!isPlainObject(raw)) {
    throw new SnapshotCorruptError('Invalid session entry');
  }
  const accountId = validateOptionalAccountId(raw.accountId, schemaVersion);
  const kind = raw.kind;
  if (kind !== 'exam' && kind !== 'exercise') {
    throw new SnapshotCorruptError('Invalid session kind');
  }
  const status = raw.status;
  if (typeof status !== 'string' || !VALID_SESSION_STATUSES.has(status as SessionStatus)) {
    throw new SnapshotCorruptError('Invalid session status');
  }
  return {
    ...(accountId !== undefined ? { accountId } : {}),
    id: asRequiredString(raw.id, 'sessions[].id'),
    kind,
    examId: asNullableString(raw.examId, 'sessions[].examId'),
    exerciseNumber: asNullableNumber(raw.exerciseNumber, 'sessions[].exerciseNumber'),
    status: normalizeSessionStatus(status as SessionStatus),
    createdAt: asRequiredString(raw.createdAt, 'sessions[].createdAt'),
    startedAt: asNullableString(raw.startedAt, 'sessions[].startedAt'),
    finishedAt: asNullableString(raw.finishedAt, 'sessions[].finishedAt'),
    updatedAt: asRequiredString(raw.updatedAt, 'sessions[].updatedAt'),
  };
}

function validateAttemptRecord(raw: unknown, schemaVersion: 1 | 2): AttemptRow {
  if (!isPlainObject(raw)) {
    throw new SnapshotCorruptError('Invalid attempt entry');
  }
  const accountId = validateOptionalAccountId(raw.accountId, schemaVersion);
  const kind = raw.kind;
  if (kind !== 'exam' && kind !== 'exercise') {
    throw new SnapshotCorruptError('Invalid attempt kind');
  }
  let passed: 0 | 1 | null = null;
  if (raw.passed === 0 || raw.passed === 1) {
    passed = raw.passed;
  } else if (raw.passed === null || raw.passed === undefined) {
    passed = null;
  } else {
    throw new SnapshotCorruptError('Invalid attempt passed flag');
  }

  return {
    ...(accountId !== undefined ? { accountId } : {}),
    id: asRequiredString(raw.id, 'attempts[].id'),
    sessionId: asNullableString(raw.sessionId, 'attempts[].sessionId'),
    kind,
    examId: asNullableString(raw.examId, 'attempts[].examId'),
    exerciseNumber: asNullableNumber(raw.exerciseNumber, 'attempts[].exerciseNumber'),
    title: asRequiredString(raw.title, 'attempts[].title'),
    domain: asNullableString(raw.domain, 'attempts[].domain'),
    score: asNullableNumber(raw.score, 'attempts[].score'),
    passed,
    durationMs: asNullableNumber(raw.durationMs, 'attempts[].durationMs'),
    startedAt: asNullableString(raw.startedAt, 'attempts[].startedAt'),
    submittedAt: asRequiredString(raw.submittedAt, 'attempts[].submittedAt'),
    detail: raw.detail ?? {},
  };
}

function validateQuestionResultRecord(raw: unknown): QuestionResultRow {
  if (!isPlainObject(raw)) {
    throw new SnapshotCorruptError('Invalid questionResult entry');
  }
  const passed = raw.passed;
  if (passed !== 0 && passed !== 1) {
    throw new SnapshotCorruptError('Invalid questionResult passed flag');
  }
  if (!isPlainObject(raw.report)) {
    throw new SnapshotCorruptError('Invalid questionResult report');
  }
  return {
    attemptId: asRequiredString(raw.attemptId, 'questionResults[].attemptId'),
    questionNumber: asRequiredNumber(raw.questionNumber, 'questionResults[].questionNumber'),
    awarded: asRequiredNumber(raw.awarded, 'questionResults[].awarded'),
    points: asRequiredNumber(raw.points, 'questionResults[].points'),
    score: asRequiredNumber(raw.score, 'questionResults[].score'),
    passed,
    report: raw.report as unknown as QuestionResultRow['report'],
    suggestion: asNullableString(raw.suggestion, 'questionResults[].suggestion'),
  };
}

function validateLearnerStateRecord(raw: unknown, schemaVersion: 1 | 2): LearnerStateRow {
  if (!isPlainObject(raw)) {
    throw new SnapshotCorruptError('Invalid learnerState entry');
  }
  const accountId = validateOptionalAccountId(raw.accountId, schemaVersion);
  const key = asRequiredString(raw.key, 'learnerState[].key');
  if (!isAllowedLearnerStateKey(key)) {
    throw new SnapshotCorruptError(`Disallowed learnerState key "${key}"`);
  }
  const value = asRequiredString(raw.value, 'learnerState[].value');
  // Ensure the stored JSON value itself is valid JSON and contains no dangerous keys.
  const parsedValue = parseJsonRejectingDangerousKeys(value);
  if (key === KNOWLEDGE_READING_TIME_KEY) {
    try {
      validateKnowledgeReadingTime(parsedValue);
    } catch (err) {
      throw new SnapshotCorruptError(
        err instanceof Error ? err.message : 'Invalid study:knowledge_reading_time payload',
      );
    }
  } else if (key === EXAM_CALENDAR_KEY) {
    try {
      validateExamCalendarConfig(parsedValue);
    } catch (err) {
      throw new SnapshotCorruptError(
        err instanceof Error ? err.message : 'Invalid study:exam_calendar payload',
      );
    }
  }
  const updatedAt = asRequiredString(raw.updatedAt, 'learnerState[].updatedAt');
  return { key, value, updatedAt, ...(accountId !== undefined ? { accountId } : {}) };
}

function validateClientPreferences(raw: unknown): SyncClientPreferences | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new SnapshotCorruptError('Invalid clientPreferences');
  }
  const out: SyncClientPreferences = {};
  if (raw.theme !== undefined && raw.theme !== null) {
    if (!isPlainObject(raw.theme)) {
      throw new SnapshotCorruptError('Invalid clientPreferences.theme');
    }
    const themeVal = raw.theme.value ?? raw.theme.theme;
    if (themeVal !== 'dark' && themeVal !== 'light') {
      throw new SnapshotCorruptError('Invalid clientPreferences.theme value');
    }
    const pref: SnapshotThemePreference = { value: themeVal };
    if (raw.theme.updatedAt !== undefined && raw.theme.updatedAt !== null) {
      if (typeof raw.theme.updatedAt !== 'string') {
        throw new SnapshotCorruptError('Invalid clientPreferences.theme.updatedAt');
      }
      pref.updatedAt = raw.theme.updatedAt;
    }
    out.theme = pref;
  }
  return out.theme ? out : undefined;
}

/**
 * Parse and strictly verify an untrusted remote snapshot buffer or string:
 * - Enforces 10 MB max byte size before JSON parsing (`413 SNAPSHOT_TOO_LARGE`).
 * - Rejects `__proto__`, `constructor`, and `prototype` keys (`409 SNAPSHOT_CORRUPT`).
 * - Verifies `schemaVersion === 1` and `checksumSha256` (`409 SNAPSHOT_CORRUPT`).
 * - Enforces `learnerState[].key` allowlist (`study:*`, `lab:*`, `session:title:*`).
 */
export function parseAndVerifySnapshot(raw: Buffer | Uint8Array | string): SyncSnapshotV1 {
  const byteLength =
    typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
  if (byteLength > MAX_SNAPSHOT_BYTES) {
    throw new SnapshotTooLargeError();
  }

  const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
  const parsed = parseJsonRejectingDangerousKeys(text);
  assertNoDangerousKeys(parsed);

  if (!isPlainObject(parsed)) {
    throw new SnapshotCorruptError('Snapshot root must be a JSON object');
  }
  if (parsed.schemaVersion !== LEGACY_SNAPSHOT_SCHEMA_VERSION && parsed.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new SnapshotCorruptError(`Unsupported snapshot schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  const exportedAt = asRequiredString(parsed.exportedAt, 'exportedAt');
  const checksumSha256 = asRequiredString(parsed.checksumSha256, 'checksumSha256');
  if (!SHA256_HEX_RE.test(checksumSha256)) {
    throw new SnapshotCorruptError('Invalid checksumSha256 format');
  }
  if (!isPlainObject(parsed.data)) {
    throw new SnapshotCorruptError('Snapshot missing data object');
  }

  // Verify checksum against the exact incoming `data` payload before any normalization.
  const expectedChecksum = computeSnapshotChecksum(parsed.data as unknown as SyncSnapshotData);
  if (!timingSafeEqualStrings(checksumSha256.toLowerCase(), expectedChecksum)) {
    throw new SnapshotCorruptError('Snapshot checksumSha256 mismatch');
  }

  const rawData = parsed.data;
  if (
    !Array.isArray(rawData.sessions) ||
    !Array.isArray(rawData.attempts) ||
    !Array.isArray(rawData.questionResults) ||
    !Array.isArray(rawData.learnerState)
  ) {
    throw new SnapshotCorruptError('Snapshot data arrays are missing or invalid');
  }

  const schemaVersion = parsed.schemaVersion as 1 | 2;
  const sessions = rawData.sessions.map((row) => validateSessionRecord(row, schemaVersion));
  const attempts = rawData.attempts.map((row) => validateAttemptRecord(row, schemaVersion));
  const questionResults = rawData.questionResults.map(validateQuestionResultRecord);
  const learnerState = rawData.learnerState.map((row) => validateLearnerStateRecord(row, schemaVersion));
  const clientPreferences = validateClientPreferences(rawData.clientPreferences);
  const workspaceFiles = rawData.workspaceFiles === undefined ? undefined : validateWorkspaceFiles(rawData.workspaceFiles);

  const data: SyncSnapshotData = {
    sessions,
    attempts,
    questionResults,
    learnerState,
    ...(clientPreferences ? { clientPreferences } : {}),
    ...(workspaceFiles ? { workspaceFiles } : {}),
  };

  return {
    schemaVersion,
    exportedAt,
    checksumSha256: checksumSha256.toLowerCase(),
    data,
  };
}

/** Validate optional clientLocalStorage body from API requests. */
export function validateClientLocalStorage(
  raw: unknown,
): ClientLocalStoragePayload | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error('clientLocalStorage must be an object');
  }
  if (raw.theme !== 'dark' && raw.theme !== 'light') {
    throw new Error('clientLocalStorage.theme must be "dark" or "light"');
  }
  const out: ClientLocalStoragePayload = { theme: raw.theme };
  if (raw.updatedAt !== undefined && raw.updatedAt !== null) {
    if (typeof raw.updatedAt !== 'string' || !raw.updatedAt.trim()) {
      throw new Error('clientLocalStorage.updatedAt must be a non-empty string');
    }
    out.updatedAt = raw.updatedAt;
  }
  return out;
}

export function clientPreferencesFromLocalStorage(
  cls: ClientLocalStoragePayload | undefined,
): SyncClientPreferences | undefined {
  if (!cls) return undefined;
  return {
    theme: {
      value: cls.theme,
      ...(cls.updatedAt ? { updatedAt: cls.updatedAt } : {}),
    },
  };
}

export function clientLocalStorageFromPreferences(
  prefs: SyncClientPreferences | undefined,
): ClientLocalStoragePayload | null {
  if (!prefs?.theme) return null;
  return {
    theme: prefs.theme.value,
    ...(prefs.theme.updatedAt ? { updatedAt: prefs.theme.updatedAt } : {}),
  };
}

export interface ExtractLocalSnapshotOptions {
  /**
   * When true (single-user local SQLite only), also include pre-login ownerless
   * rows (`account_id IS NULL`, attempts without `detail.accountId`, and
   * unprefixed allowlisted `learner_state` keys) without mutating the store.
   */
  includeUnownedLocal?: boolean;
  /**
   * Optional portable owner identifier (e.g. `google:<providerSub>`) to stamp
   * on exported snapshot rows instead of a DB-local random `accountId` UUID.
   */
  snapshotAccountId?: string;
}

function getAttemptOwnerId(row: AttemptRow): string | null {
  if (typeof row.accountId === 'string' && row.accountId.length > 0) {
    return row.accountId;
  }
  if (row.detail !== null && typeof row.detail === 'object' && !Array.isArray(row.detail)) {
    const detAcc = (row.detail as { accountId?: unknown }).accountId;
    if (typeof detAcc === 'string' && detAcc.length > 0) {
      return detAcc;
    }
  }
  return null;
}

/** Extract portable local snapshot data from SQLite + optional client theme preference. */
export function extractLocalSnapshotData(
  store: Store,
  clientLocalStorage?: ClientLocalStoragePayload,
  accountId?: string,
  options: ExtractLocalSnapshotOptions = {},
): SyncSnapshotData {
  const includeUnowned = Boolean(accountId && options.includeUnownedLocal);
  const outputAccountId = options.snapshotAccountId ?? accountId;

  const rawSessions = store.getUsageRows();
  const ownedSessions = accountId
    ? rawSessions.filter(
        (row) =>
          row.accountId === accountId ||
          (includeUnowned && (row.accountId === null || row.accountId === undefined)),
      )
    : rawSessions;
  const sessions = ownedSessions
    .map((row) => ({ ...toSyncSessionRecord(row), ...(outputAccountId ? { accountId: outputAccountId } : {}) }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));

  const exportedSessionIds = new Set(sessions.map((row) => row.id));
  const rawAttempts = store.getAttemptRows();
  const attempts = (accountId
    ? rawAttempts.filter((row) => {
        const owner = getAttemptOwnerId(row);
        return owner === accountId || (includeUnowned && owner === null);
      })
    : rawAttempts)
    .map((row) => ({
      ...row,
      // Detach any local attempt whose session row is absent from the exported session set
      // (attempts.session_id is nullable by design) so local extraction never emits broken FKs.
      sessionId: row.sessionId !== null && exportedSessionIds.has(row.sessionId) ? row.sessionId : null,
      ...(outputAccountId ? { accountId: outputAccountId } : {}),
    }))
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id));

  const ownedAttemptIds = new Set(attempts.map((row) => row.id));
  const questionResults = store
    .getAllQuestionResults()
    .filter((row) => ownedAttemptIds.has(row.attemptId))
    .sort((a, b) => a.attemptId.localeCompare(b.attemptId) || a.questionNumber - b.questionNumber);

  let learnerState: LearnerStateRow[];
  if (!accountId) {
    learnerState = store
      .labKeyRows()
      .filter((row) => isAllowedLearnerStateKey(row.key))
      .sort((a, b) => a.key.localeCompare(b.key));
  } else {
    const prefix = `account:${accountId}:`;
    const allRows = store.labKeyRows();
    const stateMap = new Map<string, LearnerStateRow>();
    for (const row of allRows) {
      if (!row.key.startsWith(prefix)) continue;
      const logicalKey = row.key.slice(prefix.length);
      if (!isAllowedLearnerStateKey(logicalKey)) continue;
      stateMap.set(logicalKey, {
        key: logicalKey,
        value: row.value,
        updatedAt: row.updatedAt,
        ...(outputAccountId ? { accountId: outputAccountId } : {}),
      });
    }
    if (includeUnowned) {
      for (const row of allRows) {
        if (!isAllowedLearnerStateKey(row.key)) continue;
        const existing = stateMap.get(row.key);
        if (!existing) {
          stateMap.set(row.key, {
            key: row.key,
            value: row.value,
            updatedAt: row.updatedAt,
            ...(outputAccountId ? { accountId: outputAccountId } : {}),
          });
        } else {
          const merged = mergeLearnerStateRow(existing, row);
          stateMap.set(row.key, {
            ...merged,
            ...(outputAccountId ? { accountId: outputAccountId } : {}),
          });
        }
      }
    }
    learnerState = [...stateMap.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  const clientPreferences = clientPreferencesFromLocalStorage(clientLocalStorage);

  return {
    sessions,
    attempts,
    questionResults,
    learnerState,
    ...(clientPreferences ? { clientPreferences } : {}),
  };
}

/** Build a complete V1 snapshot envelope with deterministic SHA-256 checksum. */
export function buildSnapshot(data: SyncSnapshotData, exportedAt: string): SyncSnapshotV1 {
  const normalizedData: SyncSnapshotData = {
    sessions: data.sessions
      .map((row) => ({ ...toSyncSessionRecord(row), ...(row.accountId ? { accountId: row.accountId } : {}) }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
    attempts: [...data.attempts].sort(
      (a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id),
    ),
    questionResults: [...data.questionResults].sort(
      (a, b) => a.attemptId.localeCompare(b.attemptId) || a.questionNumber - b.questionNumber,
    ),
    learnerState: data.learnerState
      .filter((row) => isAllowedLearnerStateKey(row.key))
      .sort((a, b) => a.key.localeCompare(b.key)),
    ...(data.clientPreferences?.theme
      ? { clientPreferences: { theme: { ...data.clientPreferences.theme } } }
      : {}),
    ...(data.workspaceFiles ? { workspaceFiles: [...data.workspaceFiles].sort((a, b) => a.path.localeCompare(b.path)) } : {}),
  };

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    exportedAt,
    checksumSha256: computeSnapshotChecksum(normalizedData),
    data: normalizedData,
  };
}

/** True iff `candidate` represents a strictly newer timestamp than `baseline`. */
function isStrictlyNewer(candidate: string | undefined, baseline: string | undefined): boolean {
  const cMs = candidate ? Date.parse(candidate) : Number.NaN;
  const bMs = baseline ? Date.parse(baseline) : Number.NaN;
  if (Number.isFinite(cMs) && Number.isFinite(bMs)) {
    return cMs > bMs;
  }
  if (Number.isFinite(cMs) && !Number.isFinite(bMs)) return true;
  return false;
}

function newerTimestamp(localTs: string, remoteTs: string): string {
  return isStrictlyNewer(remoteTs, localTs) ? remoteTs : localTs;
}

function parseStudyProgress(rawValue: string): { pathId: string | null; done: number[] } {
  try {
    const parsed = JSON.parse(rawValue) as unknown;
    if (!isPlainObject(parsed)) return { pathId: null, done: [] };
    const pathId = typeof parsed.pathId === 'string' && parsed.pathId.length > 0 ? parsed.pathId : null;
    const done = Array.isArray(parsed.done)
      ? parsed.done.map(Number).filter((n) => Number.isFinite(n))
      : [];
    return { pathId, done };
  } catch {
    return { pathId: null, done: [] };
  }
}

function parseKnowledgeRead(rawValue: string): string[] {
  try {
    const parsed = JSON.parse(rawValue) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
  } catch {
    return [];
  }
}

function parseKnowledgeReadingTimeRow(rawValue: string): KnowledgeReadingTime {
  try {
    return normalizeStoredKnowledgeReadingTime(JSON.parse(rawValue));
  } catch {
    return normalizeStoredKnowledgeReadingTime(null);
  }
}

function parseExamCalendarRow(rawValue: string): ExamCalendarConfig {
  try {
    return normalizeStoredExamCalendarConfig(JSON.parse(rawValue));
  } catch {
    return normalizeStoredExamCalendarConfig(null);
  }
}

function mergeThemePreference(
  localTheme: SnapshotThemePreference | undefined,
  remoteTheme: SnapshotThemePreference | undefined,
): SnapshotThemePreference | undefined {
  if (!localTheme && !remoteTheme) return undefined;
  if (!localTheme) return { ...remoteTheme! };
  if (!remoteTheme) return { ...localTheme };

  // Legacy local preference with no timestamp loses to remote.
  if (!localTheme.updatedAt) {
    return { ...remoteTheme };
  }
  if (!remoteTheme.updatedAt) {
    return { ...localTheme };
  }
  return isStrictlyNewer(remoteTheme.updatedAt, localTheme.updatedAt)
    ? { ...remoteTheme }
    : { ...localTheme };
}

/** Deterministically merge two `learner_state` rows sharing the same logical key. */
export function mergeLearnerStateRow(
  l: LearnerStateRow,
  r: LearnerStateRow,
): LearnerStateRow {
  const key = l.key;
  if (key === 'study:progress') {
    const lp = parseStudyProgress(l.value);
    const rp = parseStudyProgress(r.value);
    const done = [...new Set([...lp.done, ...rp.done])].sort((a, b) => a - b);
    const remoteWins = isStrictlyNewer(r.updatedAt, l.updatedAt);
    const pathId = remoteWins
      ? (rp.pathId ?? lp.pathId ?? null)
      : (lp.pathId ?? rp.pathId ?? null);
    return {
      key,
      value: JSON.stringify({ pathId, done }),
      updatedAt: newerTimestamp(l.updatedAt, r.updatedAt),
    };
  }
  if (key === 'study:knowledge_read') {
    const lRead = parseKnowledgeRead(l.value);
    const rRead = parseKnowledgeRead(r.value);
    const mergedRead = [...new Set([...lRead, ...rRead])].sort();
    return {
      key,
      value: JSON.stringify(mergedRead),
      updatedAt: newerTimestamp(l.updatedAt, r.updatedAt),
    };
  }
  if (key === KNOWLEDGE_READING_TIME_KEY) {
    const localKt = parseKnowledgeReadingTimeRow(l.value);
    const remoteKt = parseKnowledgeReadingTimeRow(r.value);
    const mergedKt = mergeKnowledgeReadingTime(localKt, remoteKt, l.updatedAt, r.updatedAt);
    const baseUpdatedAt = newerTimestamp(l.updatedAt, r.updatedAt);
    const mergedUpdatedAt = mergedKt.updatedAt
      ? newerTimestamp(baseUpdatedAt, mergedKt.updatedAt)
      : baseUpdatedAt;
    return {
      key,
      value: JSON.stringify(mergedKt),
      updatedAt: mergedUpdatedAt,
    };
  }
  if (key === EXAM_CALENDAR_KEY) {
    const localCal = parseExamCalendarRow(l.value);
    const remoteCal = parseExamCalendarRow(r.value);
    const { config: mergedCal, winner } = mergeExamCalendarConfig(
      localCal,
      remoteCal,
      l.updatedAt,
      r.updatedAt,
    );
    const winningRowUpdatedAt = winner === 'remote' ? r.updatedAt : l.updatedAt;
    const mergedUpdatedAt = mergedCal.updatedAt
      ? newerTimestamp(winningRowUpdatedAt, mergedCal.updatedAt)
      : winningRowUpdatedAt;
    return {
      key,
      value: JSON.stringify(mergedCal),
      updatedAt: mergedUpdatedAt,
    };
  }
  return isStrictlyNewer(r.updatedAt, l.updatedAt) ? r : l;
}

/**
 * Deterministic smart merge of local and remote snapshot data:
 * - `attempts` (by `id`) & `questionResults` (by `(attemptId, questionNumber)`):
 *   union by ID; on collision, newer `submittedAt` wins (tie -> local wins).
 * - `sessions` (by `id`): union by ID; on collision, newer `updatedAt` wins
 *   (tie -> local wins); normalize `running`/`preparing` -> `interrupted`;
 *   omit local-only machine fields.
 * - `learnerState`:
 *   - `study:progress`: `done` deduplicated union; `pathId` from newer `updatedAt` (fallback non-null).
 *   - `study:knowledge_read`: deduplicated array union.
 *   - `study:knowledge_reading_time`: union maps with `Math.max`, monotonic `totalMs`, newer `updatedAt` wins for `idleTimeoutMs` (tie -> local).
 *   - `study:exam_calendar`: latest `updatedAt` wins (tie -> local wins).
 *   - `study:profile`, `lab:*`, `session:title:*`: latest `updatedAt` wins (tie -> local wins).
 * - `clientPreferences.theme`: latest `updatedAt` wins (remote wins if legacy local has no timestamp).
 */
export function mergeSnapshotData(
  local: SyncSnapshotData,
  remote: SyncSnapshotData,
): SyncSnapshotData {
  // 1. Sessions
  const sessionMap = new Map<string, SyncSessionRecord>();
  for (const s of local.sessions) {
    sessionMap.set(s.id, toSyncSessionRecord(s));
  }
  for (const rawRemote of remote.sessions) {
    const r = toSyncSessionRecord(rawRemote);
    const existing = sessionMap.get(r.id);
    if (!existing || isStrictlyNewer(r.updatedAt, existing.updatedAt)) {
      sessionMap.set(r.id, r);
    }
  }
  const sessions = [...sessionMap.values()].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
  );

  // 2. Attempts
  const localAttemptSubmittedAt = new Map<string, string>();
  const remoteAttemptSubmittedAt = new Map<string, string>();
  const attemptMap = new Map<string, AttemptRow>();

  for (const a of local.attempts) {
    localAttemptSubmittedAt.set(a.id, a.submittedAt);
    attemptMap.set(a.id, a);
  }
  for (const a of remote.attempts) {
    remoteAttemptSubmittedAt.set(a.id, a.submittedAt);
    const existing = attemptMap.get(a.id);
    if (!existing || isStrictlyNewer(a.submittedAt, existing.submittedAt)) {
      attemptMap.set(a.id, a);
    }
  }
  const attempts = [...attemptMap.values()].sort(
    (a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id),
  );

  // 3. Question results (by (attemptId, questionNumber); collision uses parent attempt submittedAt)
  const qrMap = new Map<string, QuestionResultRow>();
  for (const qr of local.questionResults) {
    qrMap.set(`${qr.attemptId}:${qr.questionNumber}`, qr);
  }
  for (const qr of remote.questionResults) {
    const key = `${qr.attemptId}:${qr.questionNumber}`;
    if (!qrMap.has(key)) {
      qrMap.set(key, qr);
    } else {
      const localSub = localAttemptSubmittedAt.get(qr.attemptId);
      const remoteSub = remoteAttemptSubmittedAt.get(qr.attemptId);
      if (isStrictlyNewer(remoteSub, localSub)) {
        qrMap.set(key, qr);
      }
    }
  }
  const questionResults = [...qrMap.values()].sort(
    (a, b) => a.attemptId.localeCompare(b.attemptId) || a.questionNumber - b.questionNumber,
  );

  // 4. Learner state
  const localStateMap = new Map<string, LearnerStateRow>();
  for (const row of local.learnerState) {
    if (isAllowedLearnerStateKey(row.key)) localStateMap.set(row.key, row);
  }
  const remoteStateMap = new Map<string, LearnerStateRow>();
  for (const row of remote.learnerState) {
    if (isAllowedLearnerStateKey(row.key)) remoteStateMap.set(row.key, row);
  }

  const allKeys = new Set<string>([...localStateMap.keys(), ...remoteStateMap.keys()]);
  const learnerState: LearnerStateRow[] = [];

  for (const key of [...allKeys].sort()) {
    const l = localStateMap.get(key);
    const r = remoteStateMap.get(key);
    if (l && !r) {
      learnerState.push(l);
      continue;
    }
    if (!l && r) {
      learnerState.push(r);
      continue;
    }
    if (!l || !r) continue;

    learnerState.push(mergeLearnerStateRow(l, r));
  }

  // 5. Client preferences (theme)
  const mergedTheme = mergeThemePreference(
    local.clientPreferences?.theme,
    remote.clientPreferences?.theme,
  );

  const workspaceFiles = remote.workspaceFiles ?? local.workspaceFiles;

  return {
    sessions,
    attempts,
    questionResults,
    learnerState,
    ...(mergedTheme ? { clientPreferences: { theme: mergedTheme } } : {}),
    ...(workspaceFiles ? { workspaceFiles: [...workspaceFiles].sort((a, b) => a.path.localeCompare(b.path)) } : {}),
  };
}

/** Whether a snapshot data object contains any persisted learner progress. */
export function hasMeaningfulData(data: SyncSnapshotData): boolean {
  return (
    data.sessions.length > 0 ||
    data.attempts.length > 0 ||
    data.questionResults.length > 0 ||
    data.learnerState.length > 0
  );
}

/** Compact human-readable summary of a snapshot payload. */
export function summarizeSnapshotData(
  data: SyncSnapshotData,
  fallbackUpdatedAt: string | null = null,
): SnapshotSummary {
  let completedExercises = 0;
  let knowledgeRead = 0;
  let hasProfile = false;
  let latestTs: string | null = null;

  const considerTs = (ts: string | null | undefined) => {
    if (!ts) return;
    if (!latestTs || isStrictlyNewer(ts, latestTs)) {
      latestTs = ts;
    }
  };

  for (const s of data.sessions) considerTs(s.updatedAt);
  for (const a of data.attempts) considerTs(a.submittedAt);
  for (const row of data.learnerState) {
    considerTs(row.updatedAt);
    if (row.key === 'study:progress') {
      completedExercises = parseStudyProgress(row.value).done.length;
    } else if (row.key === 'study:knowledge_read') {
      knowledgeRead = parseKnowledgeRead(row.value).length;
    } else if (row.key === 'study:profile') {
      try {
        const parsed = JSON.parse(row.value) as unknown;
        hasProfile = isPlainObject(parsed) && Object.keys(parsed).length > 0;
      } catch {
        hasProfile = false;
      }
    }
  }

  const lastUpdatedAt = latestTs ?? fallbackUpdatedAt;
  return {
    sessions: data.sessions.length,
    attempts: data.attempts.length,
    questionResults: data.questionResults.length,
    learnerStateKeys: data.learnerState.length,
    completedExercises,
    knowledgeRead,
    hasProfile,
    lastUpdatedAt,
    updatedAt: lastUpdatedAt,
  };
}
