import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export const MAX_WORKSPACE_SNAPSHOT_BYTES = 10 * 1024 * 1024;

export interface WorkspaceFileRecord {
  labNumber: number;
  path: string;
  contentBase64: string;
  sha256: string;
  mode: number;
  modifiedAt: string;
}

export interface WorkspaceSnapshot {
  revision: string;
  updatedAt: string;
  files: WorkspaceFileRecord[];
}

export class WorkspaceValidationError extends Error {
  readonly code = 'WORKSPACE_INVALID';
}

export class WorkspaceTooLargeError extends Error {
  readonly code = 'WORKSPACE_TOO_LARGE';
}

export function normalizeWorkspacePath(input: unknown): string {
  if (typeof input !== 'string' || !input || input.length > 512 || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new WorkspaceValidationError('Workspace path is invalid');
  }
  const path = input.replaceAll('\\', '/');
  if (path.startsWith('/') || /^[a-zA-Z]:\//.test(path)) {
    throw new WorkspaceValidationError('Workspace paths must be relative');
  }
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new WorkspaceValidationError('Workspace path escapes /workspace');
  }
  return parts.join('/');
}

export function sha256Content(contentBase64: string): string {
  return createHash('sha256').update(Buffer.from(contentBase64, 'base64')).digest('hex');
}

export function validateWorkspaceFileRecord(raw: unknown, labNumber?: number): WorkspaceFileRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkspaceValidationError('Workspace file is invalid');
  const row = raw as Record<string, unknown>;
  const path = normalizeWorkspacePath(row.path);
  const rowLab = Number(row.labNumber ?? labNumber);
  if (!Number.isInteger(rowLab) || rowLab <= 0 || (labNumber !== undefined && rowLab !== labNumber)) throw new WorkspaceValidationError('Workspace lab mismatch');
  if (typeof row.contentBase64 !== 'string' || row.contentBase64.length > MAX_WORKSPACE_SNAPSHOT_BYTES * 2 || !/^[A-Za-z0-9+/]*={0,2}$/.test(row.contentBase64)) {
    throw new WorkspaceValidationError('Workspace content is invalid');
  }
  const sha256 = typeof row.sha256 === 'string' ? row.sha256.toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(sha256) || sha256 !== sha256Content(row.contentBase64)) throw new WorkspaceValidationError('Workspace checksum mismatch');
  const mode = Number(row.mode);
  if (!Number.isInteger(mode) || mode < 0o600 || mode > 0o777 || (mode & 0o111) !== 0) throw new WorkspaceValidationError('Workspace mode is invalid');
  const modifiedAt = typeof row.modifiedAt === 'string' && Number.isFinite(Date.parse(row.modifiedAt)) ? new Date(row.modifiedAt).toISOString() : null;
  if (!modifiedAt) throw new WorkspaceValidationError('Workspace modifiedAt is invalid');
  return { labNumber: rowLab, path, contentBase64: row.contentBase64, sha256, mode, modifiedAt };
}

export function validateWorkspaceFiles(raw: unknown, labNumber?: number): WorkspaceFileRecord[] {
  if (!Array.isArray(raw)) throw new WorkspaceValidationError('Workspace files must be an array');
  const files = raw.map((row) => validateWorkspaceFileRecord(row, labNumber));
  const seen = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    if (seen.has(file.path)) throw new WorkspaceValidationError('Workspace contains duplicate paths');
    seen.add(file.path);
    bytes += Buffer.byteLength(file.contentBase64, 'base64');
  }
  if (bytes > MAX_WORKSPACE_SNAPSHOT_BYTES) throw new WorkspaceTooLargeError('Workspace snapshot exceeds 10 MB');
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function workspaceRevision(files: readonly WorkspaceFileRecord[]): string {
  const payload = files.map(({ path, sha256, mode, modifiedAt }) => ({ path, sha256, mode, modifiedAt }));
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function captureWorkspaceDirectory(root: string, labNumber: number, now = new Date()): WorkspaceSnapshot {
  const base = resolve(root);
  const files: WorkspaceFileRecord[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, name.name);
      const stat = lstatSync(full);
      if (stat.isDirectory()) { walk(full); continue; }
      if (!stat.isFile()) throw new WorkspaceValidationError('Workspace contains a special file');
      const path = normalizeWorkspacePath(relative(base, full).split(sep).join('/'));
      const content = readFileSync(full);
      const mode = stat.mode & 0o777;
      if ((mode & 0o111) !== 0) throw new WorkspaceValidationError('Executable workspace files are not allowed');
      files.push({ labNumber, path, contentBase64: content.toString('base64'), sha256: createHash('sha256').update(content).digest('hex'), mode: mode || 0o600, modifiedAt: stat.mtime.toISOString() });
    }
  };
  mkdirSync(base, { recursive: true });
  walk(base);
  const valid = validateWorkspaceFiles(files, labNumber);
  return { revision: workspaceRevision(valid), updatedAt: now.toISOString(), files: valid };
}

export function restoreWorkspaceDirectory(root: string, files: readonly WorkspaceFileRecord[]): void {
  const base = resolve(root);
  const valid = validateWorkspaceFiles(files);
  const staging = `${base}.restore-${process.pid}-${Date.now()}`;
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    for (const file of valid) {
      const target = resolve(staging, file.path);
      if (!(target === staging || target.startsWith(`${staging}${sep}`))) throw new WorkspaceValidationError('Workspace path escapes staging');
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, Buffer.from(file.contentBase64, 'base64'), { mode: file.mode });
      chmodSync(target, file.mode);
    }
    rmSync(base, { recursive: true, force: true });
    renameSync(staging, base);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
