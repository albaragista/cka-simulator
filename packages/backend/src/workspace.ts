import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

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

/**
 * Reusable per-exercise workspace: `<root>/lab-01-pod-basics`.
 * Creates the directory if missing and reuses it if it already exists.
 */
export function ensureLabWorkspace(root: string, exerciseNumber: number, title: string): string {
  const num = String(exerciseNumber).padStart(2, '0');
  const slug = slugifyTitle(title);
  const dir = join(root, `lab-${num}-${slug}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Always-fresh per-mock-exam workspace: `<root>/mock-exam/<exam>-YYYYMMDD-HHmmss`.
 */
export function ensureMockWorkspace(root: string, examId: string, now: Date): string {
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
  const examSlug = slugifyTitle(examId);
  const dir = join(root, 'mock-exam', `${examSlug}-${stamp}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function ensureBlankWorkspace(root: string, sessionId: string): string {
  const dir = join(root, `blank-${sessionId.slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
