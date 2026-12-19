import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const SANDBOX_WORKSPACE_ROOT = '/workspace';
export const VALID_WORKSPACE_SEGMENT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const VALID_WORKSPACE_SUBPATH_RE =
  /^([a-z0-9][a-z0-9-]{0,63}|mock-exam\/[a-z0-9][a-z0-9-]{0,63})$/;

export function resolveWorkspaceRoot(baseDir: string = process.cwd()): string {
  return join(baseDir, 'lab-workspace');
}

export function slugifyTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'lab'
  );
}

function clampWorkspaceSegment(raw: string, fallback = 'lab'): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  if (cleaned && VALID_WORKSPACE_SEGMENT_RE.test(cleaned)) {
    return cleaned;
  }
  return fallback;
}

/**
 * Strictly validate a relative sandbox workspace subpath.
 * Allows either `<segment>` (e.g. `lab-08-node-drain-and-cordon`, `blank-12345678`)
 * or `mock-exam/<segment>`, with zero traversal, control chars, quotes, or whitespace.
 */
export function assertValidWorkspaceSubpath(subpath: string): string {
  if (typeof subpath !== 'string' || !VALID_WORKSPACE_SUBPATH_RE.test(subpath)) {
    throw new Error(`Invalid workspace subpath: ${String(subpath)}`);
  }
  return subpath;
}

export function labWorkspaceSubpath(exerciseNumber: number, title: string): string {
  const num = String(exerciseNumber).padStart(2, '0');
  const slug = slugifyTitle(title);
  return assertValidWorkspaceSubpath(clampWorkspaceSegment(`lab-${num}-${slug}`, `lab-${num}`));
}

export function mockWorkspaceSubpath(examId: string, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const examSlug = slugifyTitle(examId).slice(0, 48).replace(/-+$/g, '') || 'mock';
  const segment = clampWorkspaceSegment(`${examSlug}-${stamp}`, `mock-${stamp}`);
  return assertValidWorkspaceSubpath(`mock-exam/${segment}`);
}

export function blankWorkspaceSubpath(sessionId: string): string {
  const suffix = sessionId.slice(0, 8);
  return assertValidWorkspaceSubpath(clampWorkspaceSegment(`blank-${suffix}`, 'blank-session'));
}

export function sandboxWorkspacePath(subpath: string): string {
  return `${SANDBOX_WORKSPACE_ROOT}/${assertValidWorkspaceSubpath(subpath)}`;
}

/**
 * Derive a strictly validated `workspaceSubpath` from session fields, including
 * SQLite/Neon hydrated sessions that predate explicit `workspaceSubpath` storage.
 */
export function deriveWorkspaceSubpath(params: {
  workspaceSubpath?: string | null;
  workspaceDir?: string | null;
  exerciseNumber?: number | null;
  exerciseTitle?: string | null;
  examId?: string | null;
  createdAt?: string | Date | null;
  sessionId?: string | null;
}): string | undefined {
  if (
    typeof params.workspaceSubpath === 'string' &&
    VALID_WORKSPACE_SUBPATH_RE.test(params.workspaceSubpath)
  ) {
    return params.workspaceSubpath;
  }

  if (typeof params.workspaceDir === 'string' && params.workspaceDir.length > 0) {
    const normalized = params.workspaceDir.replace(/\\/g, '/').replace(/\/+$/, '');
    for (const marker of ['/lab-workspace/', '/preview-workspace/', '/workspace/']) {
      const idx = normalized.lastIndexOf(marker);
      if (idx >= 0) {
        const candidate = normalized.slice(idx + marker.length);
        if (VALID_WORKSPACE_SUBPATH_RE.test(candidate)) {
          return candidate;
        }
      }
    }
  }

  if (
    typeof params.exerciseNumber === 'number' &&
    Number.isInteger(params.exerciseNumber) &&
    params.exerciseNumber > 0
  ) {
    return labWorkspaceSubpath(
      params.exerciseNumber,
      params.exerciseTitle ?? `lab-${params.exerciseNumber}`,
    );
  }

  if (typeof params.examId === 'string' && params.examId.trim().length > 0) {
    const parsedDate =
      params.createdAt instanceof Date
        ? params.createdAt
        : typeof params.createdAt === 'string' && !Number.isNaN(Date.parse(params.createdAt))
          ? new Date(params.createdAt)
          : new Date(0);
    return mockWorkspaceSubpath(params.examId, parsedDate);
  }

  if (typeof params.sessionId === 'string' && params.sessionId.trim().length > 0) {
    return blankWorkspaceSubpath(params.sessionId);
  }

  return undefined;
}

/**
 * Reusable per-exercise workspace: `<root>/lab-01-pod-basics`.
 * Creates the directory if missing and reuses it if it already exists.
 */
export function ensureLabWorkspace(root: string, exerciseNumber: number, title: string): string {
  const subpath = labWorkspaceSubpath(exerciseNumber, title);
  const dir = join(root, subpath);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Always-fresh per-mock-exam workspace: `<root>/mock-exam/<exam>-YYYYMMDD-HHmmss`.
 */
export function ensureMockWorkspace(root: string, examId: string, now: Date): string {
  const subpath = mockWorkspaceSubpath(examId, now);
  const dir = join(root, ...subpath.split('/'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function ensureBlankWorkspace(root: string, sessionId: string): string {
  const subpath = blankWorkspaceSubpath(sessionId);
  const dir = join(root, subpath);
  mkdirSync(dir, { recursive: true });
  return dir;
}
