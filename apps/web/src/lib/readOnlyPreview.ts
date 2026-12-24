import type { AuthSessionWire } from './types.ts';

export type AppAccessMode =
  | 'interactive'
  | 'pending_approval'
  | 'readonly_preview'
  | 'auth_gate';

/**
 * Exact allowlist of zero-DB, unauthenticated GET/HEAD curriculum preview API
 * paths approved by the Track B backend contract (when CKA_LOCKSCREEN_ENABLED=false).
 */
export const READ_ONLY_CURRICULUM_PATHS = [
  '/api/exercises',
  '/api/mock-exams',
  '/api/changelog',
  '/api/study/paths',
] as const;

export function isReadOnlyCurriculumApiPath(path: string): boolean {
  const pathOnly = path.split('?')[0]?.split('#')[0] ?? '';
  if (!pathOnly.startsWith('/')) return false;
  if (
    pathOnly === '/api/exercises' ||
    pathOnly === '/api/mock-exams' ||
    pathOnly === '/api/changelog' ||
    pathOnly === '/api/study/paths'
  ) {
    return true;
  }
  if (/^\/api\/mock-exams\/[^/?#]+$/.test(pathOnly)) {
    return true;
  }
  if (pathOnly.startsWith('/api/docs/') && pathOnly.length > '/api/docs/'.length) {
    return true;
  }
  return false;
}

export function isLabAccessPending(session: AuthSessionWire | null | undefined): boolean {
  return Boolean(session?.authenticated && session.labAccessApproved === false);
}

/**
 * Resolve the top-level UI access mode strictly from `authRequired`, the
 * backend `AuthSessionWire`, and whether the unauthenticated user chose
 * read-only curriculum preview.
 */
export function resolveAppAccessMode(params: {
  authRequired: boolean;
  authSession: AuthSessionWire | null;
  previewRequested: boolean;
}): AppAccessMode {
  if (params.authSession?.authenticated) {
    return params.authSession.labAccessApproved === false ? 'pending_approval' : 'interactive';
  }
  if (!params.authRequired) {
    return 'interactive';
  }
  if (params.previewRequested) {
    return 'readonly_preview';
  }
  return 'auth_gate';
}

export function canLaunchLiveLab(mode: AppAccessMode): boolean {
  return mode === 'interactive';
}

export function canFetchPersonalWorkspaceData(mode: AppAccessMode): boolean {
  return mode === 'interactive';
}

export function formatLabAccessBlockedMessage(
  mode: AppAccessMode,
  reason?: string | null,
): string {
  if (mode === 'pending_approval') {
    const trimmed = reason?.trim();
    return trimmed
      ? `Live labs require owner approval before launching (${trimmed}).`
      : 'Your account is pending owner approval. Live labs and terminal sessions are temporarily disabled.';
  }
  return 'Sign in with an approved Google account to launch live labs, mock exams, or terminal sessions.';
}
