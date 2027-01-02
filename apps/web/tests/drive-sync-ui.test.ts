import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { RESET_DRIVE_SAFEGUARD_TEXT } from '../src/lib/driveSync.ts';
import type { AuthSessionWire, DrivePreviewWire, UsageSummary } from '../src/lib/types.ts';

// Enable importing .tsx components directly under node --experimental-strip-types
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.tsx')) {
      const source = readFileSync(fileURLToPath(url), 'utf8');
      const transpiled = ts.transpileModule(source, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          verbatimModuleSyntax: true,
        },
      });
      return {
        format: 'module',
        source: transpiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { GoogleDriveSyncCard } = await import('../src/components/GoogleDriveSyncCard.tsx');
const { DriveSyncPreviewModal } = await import('../src/components/DriveSyncPreviewModal.tsx');
const { UsageSettings } = await import('../src/components/UsageSettings.tsx');

function makeSession(overrides: Partial<AuthSessionWire> = {}, driveOverrides: Partial<AuthSessionWire['drive']> = {}): AuthSessionWire {
  return {
    configured: true,
    authenticated: true,
    user: {
      id: 'u1',
      email: 'learner@example.com',
      name: 'CKA Learner',
      pictureUrl: 'https://example.com/avatar.png',
    },
    drive: {
      scopeGranted: true,
      enabled: true,
      autoSync: true,
      lastSyncedAt: '2026-12-10T12:00:00.000Z',
      lastStatus: 'synced',
      lastError: null,
      syncDebounceMs: 5000,
      ...driveOverrides,
    },
    ...overrides,
  };
}

test('GoogleDriveSyncCard renders loading, unconfigured, signed-out, profile-only, and drive-not-enabled states', () => {
  // 1. Loading session
  const loadingHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, { session: null, loading: true }),
  );
  assert.match(loadingHtml, /data-testid="google-session-loading"/);
  assert.match(loadingHtml, /Checking Google account session/);

  // 2. OAuth unconfigured
  const unconfiguredHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({ configured: false, authenticated: false, user: null }),
      loading: false,
    }),
  );
  assert.match(unconfiguredHtml, /data-testid="google-oauth-unconfigured"/);
  assert.match(unconfiguredHtml, /not configured/i);

  // 3. Signed out
  const signedOutHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({ configured: true, authenticated: false, user: null }),
      loading: false,
    }),
  );
  assert.match(signedOutHtml, /data-testid="google-sign-in-button"/);
  assert.match(signedOutHtml, /Sign in with Google/);

  // 4. Signed in, profile-only (!drive.scopeGranted)
  const profileOnlyHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { scopeGranted: false, enabled: false }),
      loading: false,
    }),
  );
  assert.match(profileOnlyHtml, /CKA Learner/);
  assert.match(profileOnlyHtml, /learner@example\.com/);
  assert.match(profileOnlyHtml, /data-testid="connect-google-drive-button"/);
  assert.match(profileOnlyHtml, /Connect Google Drive/);
  assert.match(profileOnlyHtml, /data-testid="google-sign-out-button"/);

  // 5. Drive scope granted, not enabled (!drive.enabled)
  const notEnabledHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { scopeGranted: true, enabled: false }),
      loading: false,
    }),
  );
  assert.match(notEnabledHtml, /data-testid="setup-drive-sync-button"/);
  assert.match(notEnabledHtml, /Set up Google Drive Sync/);
  assert.match(notEnabledHtml, /Sign out/);
});

test('GoogleDriveSyncCard tolerates null and partial auth/Drive bootstrap state', () => {
  for (const session of [
    null,
    { configured: true, authenticated: false, user: null, drive: undefined },
    { configured: true, authenticated: true, user: null, drive: { lastStatus: undefined } },
  ]) {
    assert.doesNotThrow(() =>
      renderToStaticMarkup(
        React.createElement(GoogleDriveSyncCard, {
          session: session as AuthSessionWire,
          loading: false,
        }),
      ),
    );
  }
});

test('GoogleDriveSyncCard renders enabled sync controls, all status badges, and actionable error banners', () => {
  // Enabled & Synced with Auto-sync on
  const syncedHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { lastStatus: 'synced', autoSync: true, syncDebounceMs: 3000 }),
      loading: false,
    }),
  );
  assert.match(syncedHtml, /data-testid="drive-sync-status"[^>]*>Synced</);
  assert.match(syncedHtml, /data-testid="drive-last-synced"/);
  assert.match(syncedHtml, /data-testid="drive-sync-now-button"[^>]*>Sync now</);
  assert.match(syncedHtml, /role="switch"[^>]*aria-checked="true"/);
  assert.match(syncedHtml, /3s debounce/);
  assert.match(syncedHtml, /Disable Drive Sync/);
  assert.match(syncedHtml, /Delete Drive Backup/);
  assert.match(syncedHtml, /Sign out/);

  // Syncing & Idle badges
  const syncingHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { lastStatus: 'syncing', autoSync: false }),
      loading: false,
    }),
  );
  assert.match(syncingHtml, /data-testid="drive-sync-status"[^>]*>Syncing…/);
  assert.match(syncingHtml, /role="switch"[^>]*aria-checked="false"/);

  const idleHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { lastStatus: 'idle', lastSyncedAt: null }),
      loading: false,
    }),
  );
  assert.match(idleHtml, /data-testid="drive-sync-status"[^>]*>Idle</);
  assert.match(idleHtml, /Never/);

  // 401/revoked error banner shows Reconnect Google Drive and reassures local data is intact
  const revokedHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { lastStatus: 'error', lastError: '401 token revoked' }),
      loading: false,
    }),
  );
  assert.match(revokedHtml, /data-testid="drive-sync-status"[^>]*>Sync failed</);
  assert.match(revokedHtml, /role="alert"[^>]*data-testid="drive-sync-error-banner"/);
  assert.match(revokedHtml, /Reconnect Google Drive/);
  assert.match(revokedHtml, /Local data is intact/);

  // Transient 502 error banner shows Retry
  const transientHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { lastStatus: 'error', lastError: '502 upstream timeout' }),
      loading: false,
    }),
  );
  assert.match(transientHtml, /data-testid="drive-error-retry-button"/);
  assert.match(transientHtml, /Retry/);

  // 403 DRIVE_SCOPE_REQUIRED persisted error shows Reconnect Google Drive (not Retry)
  const scopeRequiredHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession(
        {},
        {
          lastStatus: 'error',
          lastError: 'Google Drive appDataFolder permission is required.',
        },
      ),
      loading: false,
    }),
  );
  assert.match(scopeRequiredHtml, /data-testid="drive-error-reconnect-button"/);
  assert.match(scopeRequiredHtml, /Reconnect Google Drive/);
  assert.doesNotMatch(scopeRequiredHtml, /data-testid="drive-error-retry-button"/);

  // Auth callback notice banner
  const noticeHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession(),
      loading: false,
      authNotice: { tone: 'success', message: 'Signed in with Google.' },
    }),
  );
  assert.match(noticeHtml, /data-testid="google-auth-notice"/);
  assert.match(noticeHtml, /Signed in with Google\./);
});

test('DriveSyncPreviewModal renders accessible conflict comparison with all 3 strategies and single-direction previews', () => {
  const noop = () => {};

  // Closed renders nothing
  assert.equal(
    renderToStaticMarkup(
      React.createElement(DriveSyncPreviewModal, {
        open: false,
        loading: false,
        preview: null,
        previewError: null,
        submitting: false,
        submitError: null,
        onConfirm: noop,
        onRetryPreview: noop,
        onReconnectDrive: noop,
        onClose: noop,
      }),
    ),
    '',
  );

  // Conflict state: side-by-side counts + 3 strategy options
  const conflictPreview: DrivePreviewWire = {
    hasLocalData: true,
    hasRemoteData: true,
    conflict: true,
    recommendedStrategy: 'merge',
    localSummary: {
      attempts: 7,
      completedExercises: 5,
      knowledgeRead: 11,
      hasProfile: true,
      lastUpdatedAt: '2026-12-10T09:00:00.000Z',
    },
    remoteSummary: {
      driveFileId: 'drive-file-1',
      attempts: 12,
      completedExercises: 9,
      knowledgeRead: 14,
      hasProfile: true,
      exportedAt: '2026-12-09T18:00:00.000Z',
    },
  };

  const conflictHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: conflictPreview,
      previewError: null,
      submitting: false,
      submitError: null,
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assert.match(conflictHtml, /role="dialog"/);
  assert.match(conflictHtml, /aria-modal="true"/);
  assert.match(conflictHtml, /aria-labelledby="drive-preview-modal-title"/);
  assert.match(conflictHtml, /data-testid="drive-conflict-comparison"/);
  assert.match(conflictHtml, /data-testid="drive-local-summary"/);
  assert.match(conflictHtml, /data-testid="drive-remote-summary"/);
  // Counts rendered side-by-side
  assert.match(conflictHtml, />7</);
  assert.match(conflictHtml, />12</);
  assert.match(conflictHtml, />5</);
  assert.match(conflictHtml, />9</);
  assert.match(conflictHtml, />11</);
  assert.match(conflictHtml, />14</);
  // Strategy choices
  assert.match(conflictHtml, /Smart Merge \(Recommended\)/);
  assert.match(conflictHtml, /Keep Local \(Overwrite Drive\)/);
  assert.match(conflictHtml, /Restore from Drive \(Overwrite Local\)/);
  assert.match(conflictHtml, /data-testid="drive-strategy-radio-merge"[^>]*checked=""/);

  // Single-direction restore (no conflict, remote only)
  const restorePreview: DrivePreviewWire = {
    hasLocalData: false,
    hasRemoteData: true,
    conflict: false,
    recommendedStrategy: 'restore_drive',
    localSummary: { attempts: 0, completedExercises: 0, knowledgeRead: 0, hasProfile: false, lastUpdatedAt: null },
    remoteSummary: {
      driveFileId: 'drive-file-2',
      attempts: 4,
      completedExercises: 3,
      knowledgeRead: 6,
      hasProfile: true,
      exportedAt: '2026-12-10T08:00:00.000Z',
    },
  };
  const restoreHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: restorePreview,
      previewError: null,
      submitting: false,
      submitError: null,
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assert.match(restoreHtml, /data-testid="drive-single-restore-preview"/);
  assert.match(restoreHtml, /Restore from Google Drive/);
  assert.doesNotMatch(restoreHtml, /data-testid="drive-conflict-comparison"/);

  // Single-direction upload (no conflict, local only)
  const uploadPreview: DrivePreviewWire = {
    hasLocalData: true,
    hasRemoteData: false,
    conflict: false,
    recommendedStrategy: 'upload_local',
    localSummary: { attempts: 2, completedExercises: 1, knowledgeRead: 3, hasProfile: false, lastUpdatedAt: '2026-12-10T09:00:00.000Z' },
    remoteSummary: null,
  };
  const uploadHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: uploadPreview,
      previewError: null,
      submitting: false,
      submitError: null,
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assert.match(uploadHtml, /data-testid="drive-single-upload-preview"/);
  assert.match(uploadHtml, /Upload Local Progress to Google Drive/);
});

test('UsageSettings renders GoogleDriveSyncCard and US-6 reset safeguard notice', () => {
  const usage: UsageSummary = {
    sessions: [],
    totals: { sessions: 2, activeMinutes: 45, attempts: 3, examHours: 0.5, practiceHours: 0.25 },
    activities: [],
  };

  const html = renderToStaticMarkup(
    React.createElement(UsageSettings, {
      initialUsage: usage,
      authSession: makeSession(),
      authLoading: false,
    }),
  );

  assert.match(html, /data-testid="google-drive-sync-card"/);
  assert.match(html, /data-testid="reset-drive-safeguard"/);
  assert.ok(
    html.includes(RESET_DRIVE_SAFEGUARD_TEXT),
    `Expected UsageSettings HTML to include exact safeguard message: ${RESET_DRIVE_SAFEGUARD_TEXT}`,
  );
});

test('UsageSettings keeps GoogleDriveSyncCard and DriveSyncPreviewModal mounted in the same tree slot while usage is loading', () => {
  const driveConnectedSession = makeSession({}, { scopeGranted: true, enabled: false });

  // While usage is still loading (initialUsage: null), GoogleDriveSyncCard and its
  // DriveSyncPreviewModal must stay mounted AFTER the usage loading slot (slot index 1),
  // matching the exact slot position once usage finishes loading so React never unmounts them.
  const loadingHtml = renderToStaticMarkup(
    React.createElement(UsageSettings, {
      initialUsage: null,
      authSession: driveConnectedSession,
      authLoading: false,
      autoOpenDrivePreview: true,
      initialDrivePreviewOpen: true,
    }),
  );

  assert.match(loadingHtml, /Loading usage…/);
  assert.match(loadingHtml, /data-testid="google-drive-sync-card"/);
  assert.match(loadingHtml, /data-testid="drive-sync-preview-modal"/);
  assert.ok(
    loadingHtml.indexOf('Loading usage…') < loadingHtml.indexOf('data-testid="google-drive-sync-card"'),
    'Usage loading placeholder must occupy slot 0 before GoogleDriveSyncCard (slot 1)',
  );
  assert.doesNotMatch(loadingHtml, /aria-label="Activity summary"/);

  const loadedUsage: UsageSummary = {
    sessions: [],
    totals: { sessions: 1, activeMinutes: 15, attempts: 1, examHours: 0, practiceHours: 0.25 },
    activities: [],
  };
  const loadedHtml = renderToStaticMarkup(
    React.createElement(UsageSettings, {
      initialUsage: loadedUsage,
      authSession: driveConnectedSession,
      authLoading: false,
      autoOpenDrivePreview: false,
      initialDrivePreviewOpen: true,
    }),
  );

  assert.match(loadedHtml, /aria-label="Activity summary"/);
  assert.match(loadedHtml, /data-testid="google-drive-sync-card"/);
  assert.match(loadedHtml, /data-testid="drive-sync-preview-modal"/);
  assert.ok(
    loadedHtml.indexOf('aria-label="Activity summary"') < loadedHtml.indexOf('data-testid="google-drive-sync-card"'),
    'Activity summary must occupy slot 0 before GoogleDriveSyncCard (slot 1) to prevent unmounting on load',
  );
});
