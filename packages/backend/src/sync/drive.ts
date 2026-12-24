/**
 * Minimal Google Drive REST v3 client targeting `appDataFolder` exclusively.
 * Zero external SDKs — uses `fetch` + `node:crypto` only.
 */

import { randomBytes } from 'node:crypto';

import type { FetchLike } from '../auth/google.ts';
import {
  DRIVE_SNAPSHOT_FILENAME,
  LEGACY_DRIVE_SNAPSHOT_FILENAME,
  MAX_SNAPSHOT_BYTES,
  parseAndVerifySnapshot,
  SnapshotTooLargeError,
  type SyncSnapshotV1,
} from './snapshot.ts';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

/** Default upstream timeout (10s) for every Google Drive REST API request (Offline Resilience NFR). */
export const DRIVE_FETCH_TIMEOUT_MS = 10_000;

function createDriveRequestSignal(timeoutMs?: number, externalSignal?: AbortSignal): AbortSignal {
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DRIVE_FETCH_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  return externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
}

export class DriveApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'DriveApiError';
    this.status = status;
  }
}

export interface DriveFileMeta {
  id: string;
  name: string;
  modifiedTime: string | null;
  size: number | null;
}

function authHeaders(accessToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
  };
}

/**
 * List ALL non-trashed v1/v2 snapshot files in
 * `appDataFolder` (`orderBy=modifiedTime desc`, `pageSize=20`), also checking
 * `preferredFileId` if non-empty and not already in the list (handling
 * `404`/`trashed` cleanly while rethrowing `401` and non-404 errors),
 * deduplicated by file `id`.
 */
export async function listDriveSnapshotFiles(params: {
  accessToken: string;
  preferredFileId?: string | null;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<DriveFileMeta[]> {
  const fetchFn = params.fetchFn ?? fetch;

  const listUrl = new URL(`${DRIVE_API_BASE}/files`);
  listUrl.searchParams.set('spaces', 'appDataFolder');
  listUrl.searchParams.set(
    'q',
    `(name='${DRIVE_SNAPSHOT_FILENAME}' or name='${LEGACY_DRIVE_SNAPSHOT_FILENAME}') and trashed=false`,
  );
  listUrl.searchParams.set('fields', 'files(id,name,modifiedTime,size)');
  listUrl.searchParams.set('orderBy', 'modifiedTime desc');
  listUrl.searchParams.set('pageSize', '20');

  const res = await fetchFn(listUrl.toString(), {
    method: 'GET',
    headers: authHeaders(params.accessToken),
    signal: createDriveRequestSignal(params.timeoutMs, params.signal),
  });
  if (!res.ok) {
    throw new DriveApiError(res.status, `Google Drive list failed (${res.status})`);
  }

  const json = (await res.json()) as { files?: unknown };
  const files = Array.isArray(json.files) ? json.files : [];
  const byId = new Map<string, DriveFileMeta>();
  for (const item of files) {
    if (
      typeof item === 'object' &&
      item !== null &&
      typeof (item as Record<string, unknown>).id === 'string'
    ) {
      const f = item as Record<string, unknown>;
      const id = (f.id as string).trim();
      if (!id || byId.has(id)) continue;
      byId.set(id, {
        id,
        name: typeof f.name === 'string' ? f.name : DRIVE_SNAPSHOT_FILENAME,
        modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : null,
        size: f.size !== undefined && f.size !== null ? Number(f.size) : null,
      });
    }
  }

  const preferredId = typeof params.preferredFileId === 'string' ? params.preferredFileId.trim() : '';
  if (preferredId && !byId.has(preferredId)) {
    const metaUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(preferredId)}?fields=id,name,modifiedTime,size,trashed`;
    const metaRes = await fetchFn(metaUrl, {
      method: 'GET',
      headers: authHeaders(params.accessToken),
      signal: createDriveRequestSignal(params.timeoutMs, params.signal),
    });
    if (metaRes.status === 401) {
      throw new DriveApiError(401, 'Google Drive access token rejected');
    }
    if (metaRes.ok) {
      const metaJson = (await metaRes.json()) as Record<string, unknown>;
      if (typeof metaJson.id === 'string' && metaJson.id.trim() && metaJson.trashed !== true) {
        const id = metaJson.id.trim();
        if (!byId.has(id)) {
          byId.set(id, {
            id,
            name: typeof metaJson.name === 'string' ? metaJson.name : DRIVE_SNAPSHOT_FILENAME,
            modifiedTime: typeof metaJson.modifiedTime === 'string' ? metaJson.modifiedTime : null,
            size: metaJson.size !== undefined && metaJson.size !== null ? Number(metaJson.size) : null,
          });
        }
      }
    } else if (metaRes.status !== 404) {
      throw new DriveApiError(metaRes.status, `Google Drive file lookup failed (${metaRes.status})`);
    }
  }

  return [...byId.values()];
}

/**
 * Locate `cka-simulator-progress.v2.json` in `appDataFolder`.
 * Checks `preferredFileId` first if provided, falling back to `files.list`.
 */
export async function findDriveSnapshotFile(params: {
  accessToken: string;
  preferredFileId?: string | null;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<DriveFileMeta | null> {
  const fetchFn = params.fetchFn ?? fetch;

  if (params.preferredFileId) {
    const metaUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.preferredFileId)}?fields=id,name,modifiedTime,size,trashed`;
    const res = await fetchFn(metaUrl, {
      method: 'GET',
      headers: authHeaders(params.accessToken),
      signal: createDriveRequestSignal(params.timeoutMs, params.signal),
    });
    if (res.status === 401) {
      throw new DriveApiError(401, 'Google Drive access token rejected');
    }
    if (res.ok) {
      const json = (await res.json()) as Record<string, unknown>;
      if (typeof json.id === 'string' && json.trashed !== true) {
        return {
          id: json.id,
          name: typeof json.name === 'string' ? json.name : DRIVE_SNAPSHOT_FILENAME,
          modifiedTime: typeof json.modifiedTime === 'string' ? json.modifiedTime : null,
          size: json.size !== undefined && json.size !== null ? Number(json.size) : null,
        };
      }
    } else if (res.status !== 404) {
      throw new DriveApiError(res.status, `Google Drive file lookup failed (${res.status})`);
    }
  }

  const listUrl = new URL(`${DRIVE_API_BASE}/files`);
  listUrl.searchParams.set('spaces', 'appDataFolder');
  listUrl.searchParams.set(
    'q',
    `(name='${DRIVE_SNAPSHOT_FILENAME}' or name='${LEGACY_DRIVE_SNAPSHOT_FILENAME}') and trashed=false`,
  );
  listUrl.searchParams.set('fields', 'files(id,name,modifiedTime,size)');
  listUrl.searchParams.set('orderBy', 'modifiedTime desc');
  listUrl.searchParams.set('pageSize', '10');

  const res = await fetchFn(listUrl.toString(), {
    method: 'GET',
    headers: authHeaders(params.accessToken),
    signal: createDriveRequestSignal(params.timeoutMs, params.signal),
  });
  if (!res.ok) {
    throw new DriveApiError(res.status, `Google Drive list failed (${res.status})`);
  }

  const json = (await res.json()) as { files?: unknown };
  const files = Array.isArray(json.files) ? json.files : [];
  for (const item of files) {
    if (typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).id === 'string') {
      const f = item as Record<string, unknown>;
      return {
        id: f.id as string,
        name: typeof f.name === 'string' ? f.name : DRIVE_SNAPSHOT_FILENAME,
        modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : null,
        size: f.size !== undefined && f.size !== null ? Number(f.size) : null,
      };
    }
  }
  return null;
}

/** Read a fetch Response body up to `maxBytes` BEFORE decoding/deserializing. */
async function readBoundedResponseBytes(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = res.headers?.get?.('content-length');
  if (contentLength !== null && contentLength !== undefined && contentLength.trim() !== '') {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore stream cancel error.
      }
      throw new SnapshotTooLargeError();
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new SnapshotTooLargeError();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new SnapshotTooLargeError();
  }
  return buf;
}

/**
 * Download and verify the remote snapshot file from `appDataFolder`.
 * Enforces the 10 MB size limit before JSON deserialization and validates
 * schema version, SHA-256 checksum, key safety, and learnerState allowlist.
 */
export async function downloadDriveSnapshot(params: {
  accessToken: string;
  fileId: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SyncSnapshotV1 | null> {
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}?alt=media`;
  const res = await fetchFn(url, {
    method: 'GET',
    headers: authHeaders(params.accessToken),
    signal: createDriveRequestSignal(params.timeoutMs, params.signal),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new DriveApiError(res.status, `Google Drive download failed (${res.status})`);
  }

  const rawBytes = await readBoundedResponseBytes(res, MAX_SNAPSHOT_BYTES);
  return parseAndVerifySnapshot(rawBytes);
}

/** Upload (update existing or multipart-create new) snapshot file in `appDataFolder`. */
export async function uploadDriveSnapshot(params: {
  accessToken: string;
  fileId?: string | null;
  snapshot: SyncSnapshotV1;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ id: string; modifiedTime: string | null }> {
  const fetchFn = params.fetchFn ?? fetch;
  const serialized = JSON.stringify(params.snapshot);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SNAPSHOT_BYTES) {
    throw new SnapshotTooLargeError('Local snapshot exceeds maximum allowed size of 10 MB');
  }

  if (params.fileId) {
    const patchUrl = `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(params.fileId)}?uploadType=media&fields=id,name,modifiedTime`;
    const res = await fetchFn(patchUrl, {
      method: 'PATCH',
      headers: {
        ...authHeaders(params.accessToken),
        'content-type': 'application/json; charset=UTF-8',
      },
      body: serialized,
      signal: createDriveRequestSignal(params.timeoutMs, params.signal),
    });
    if (res.ok) {
      const json = (await res.json()) as Record<string, unknown>;
      return {
        id: typeof json.id === 'string' ? json.id : params.fileId,
        modifiedTime: typeof json.modifiedTime === 'string' ? json.modifiedTime : null,
      };
    }
    if (res.status !== 404) {
      throw new DriveApiError(res.status, `Google Drive upload update failed (${res.status})`);
    }
    // 404 means the cached file ID was deleted remotely — fall through to create.
  }

  const boundary = `cka_sync_${randomBytes(16).toString('hex')}`;
  const metadata = JSON.stringify({
    name: DRIVE_SNAPSHOT_FILENAME,
    parents: ['appDataFolder'],
  });

  const multipartBody = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metadata,
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    serialized,
    `--${boundary}--`,
    '',
  ].join('\r\n');

  const createUrl = `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime`;
  const res = await fetchFn(createUrl, {
    method: 'POST',
    headers: {
      ...authHeaders(params.accessToken),
      'content-type': `multipart/related; boundary=${boundary}`,
    },
    body: multipartBody,
    signal: createDriveRequestSignal(params.timeoutMs, params.signal),
  });

  if (!res.ok) {
    throw new DriveApiError(res.status, `Google Drive upload create failed (${res.status})`);
  }

  const json = (await res.json()) as Record<string, unknown>;
  if (typeof json.id !== 'string' || !json.id) {
    throw new DriveApiError(502, 'Google Drive upload response missing file id');
  }
  return {
    id: json.id,
    modifiedTime: typeof json.modifiedTime === 'string' ? json.modifiedTime : null,
  };
}

/** Delete a remote snapshot file in `appDataFolder`. Returns `false` if already absent (404). */
export async function deleteDriveFile(params: {
  accessToken: string;
  fileId: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<boolean> {
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}`;
  const res = await fetchFn(url, {
    method: 'DELETE',
    headers: authHeaders(params.accessToken),
    signal: createDriveRequestSignal(params.timeoutMs, params.signal),
  });
  if (res.status === 404) return false;
  if (!res.ok) {
    throw new DriveApiError(res.status, `Google Drive delete failed (${res.status})`);
  }
  return true;
}
