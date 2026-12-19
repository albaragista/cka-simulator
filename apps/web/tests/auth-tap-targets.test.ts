import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

import { createInitialTerminalAdminModalState } from '../src/lib/terminalPolicy.ts';
import type { AuthSessionWire, DrivePreviewWire } from '../src/lib/types.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@xterm/xterm' || specifier === '@xterm/addon-fit') {
      return {
        url: `virtual:${specifier}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:@xterm/xterm') {
      return {
        format: 'module',
        source: 'export class Terminal {}',
        shortCircuit: true,
      };
    }
    if (url === 'virtual:@xterm/addon-fit') {
      return {
        format: 'module',
        source: 'export class FitAddon {}',
        shortCircuit: true,
      };
    }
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

const { AuthGate } = await import('../src/components/AuthGate.tsx');
const { DriveSyncPreviewModal } = await import('../src/components/DriveSyncPreviewModal.tsx');
const { GoogleDriveSyncCard } = await import('../src/components/GoogleDriveSyncCard.tsx');
const { LockButton, LockScreenGate } = await import('../src/components/LockScreenGate.tsx');
const { TerminalPane } = await import('../src/components/TerminalPane.tsx');

function makeSession(
  overrides: Partial<AuthSessionWire> = {},
  driveOverrides: Partial<AuthSessionWire['drive']> = {},
): AuthSessionWire {
  return {
    configured: true,
    authenticated: true,
    user: {
      id: 'u1',
      email: 'learner@example.com',
      name: 'CKA Learner',
      pictureUrl: null,
    },
    drive: {
      scopeGranted: true,
      enabled: true,
      autoSync: true,
      lastSyncedAt: '2026-12-18T12:00:00.000Z',
      lastStatus: 'synced',
      lastError: null,
      syncDebounceMs: 5000,
      ...driveOverrides,
    },
    ...overrides,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractTagByTestId(html: string, testId: string): string {
  const re = new RegExp(`<[^>]*data-testid="${escapeRegExp(testId)}"[^>]*>`);
  const match = html.match(re);
  assert.ok(match, `Expected element with data-testid="${testId}" in rendered HTML`);
  return match[0];
}

function extractClassTokens(tag: string, label: string): Set<string> {
  const match = tag.match(/\bclass="([^"]*)"/);
  assert.ok(match, `Expected class attribute on ${label}`);
  return new Set(match[1]!.split(/\s+/).filter(Boolean));
}

function assertMinTapTarget(
  html: string,
  testId: string,
  options: { requireMinWidth?: boolean } = { requireMinWidth: true },
): Set<string> {
  const tag = extractTagByTestId(html, testId);
  const tokens = extractClassTokens(tag, `data-testid="${testId}"`);
  assert.equal(
    tokens.has('min-h-[44px]'),
    true,
    `${testId} must include min-h-[44px], got: ${[...tokens].join(' ')}`,
  );
  if (options.requireMinWidth !== false) {
    assert.equal(
      tokens.has('min-w-[44px]') || tokens.has('w-full'),
      true,
      `${testId} must include min-w-[44px] or w-full, got: ${[...tokens].join(' ')}`,
    );
  }
  return tokens;
}

function relativeLuminance(hex: string): number {
  const value = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseThemeTokens(css: string, blockPattern: RegExp): Record<string, string> {
  const tokens: Record<string, string> = {};
  let matchedBlocks = 0;
  for (const match of css.matchAll(blockPattern)) {
    matchedBlocks += 1;
    for (const [, name, hex] of match[0].matchAll(/--color-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
      tokens[name!] = hex!.toLowerCase();
    }
  }
  assert.ok(matchedBlocks > 0, `Could not find CSS block matching ${blockPattern}`);
  return tokens;
}

test('GoogleDriveSyncCard enforces >= 44px tap targets across Preview Bypass, unauthenticated, authenticated, delete, error, and overwrite states', () => {
  // 1. Preview Bypass state
  const previewBypassHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({
        configured: false,
        authenticated: true,
        isPreviewBypass: true,
        user: {
          id: 'preview-bypass',
          email: 'preview@cka-simulator.local',
          name: 'Preview Learner',
          pictureUrl: null,
        },
      }),
      loading: false,
      authNotice: { tone: 'info', message: 'Preview session started.' },
      onDismissAuthNotice: () => {},
    }),
  );
  const logoutTokens = assertMinTapTarget(previewBypassHtml, 'preview-bypass-logout-button');
  assert.equal(logoutTokens.has('min-w-[44px]'), true);
  assertMinTapTarget(previewBypassHtml, 'google-auth-notice-dismiss');

  // 2. Session fetch error state
  const sessionErrorHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: null,
      loading: false,
      sessionError: 'Network error',
    }),
  );
  assertMinTapTarget(sessionErrorHtml, 'google-session-retry-button');

  // 3. Unauthenticated (signed out) state
  const signedOutHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({ authenticated: false, user: null }),
      loading: false,
    }),
  );
  assertMinTapTarget(signedOutHtml, 'google-sign-in-button');

  // 4. Signed in, profile-only (Drive scope not granted)
  const profileOnlyHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { scopeGranted: false, enabled: false }),
      loading: false,
    }),
  );
  assertMinTapTarget(profileOnlyHtml, 'google-sign-out-button');
  assertMinTapTarget(profileOnlyHtml, 'connect-google-drive-button');

  // 5. Drive scope granted, not yet enabled
  const driveNotEnabledHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { scopeGranted: true, enabled: false }),
      loading: false,
    }),
  );
  assertMinTapTarget(driveNotEnabledHtml, 'setup-drive-sync-button');

  // 6. Drive enabled + delete confirmation open
  const driveEnabledHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { scopeGranted: true, enabled: true, autoSync: true }),
      loading: false,
      initialConfirmDelete: true,
    }),
  );
  assertMinTapTarget(driveEnabledHtml, 'drive-sync-now-button');
  assertMinTapTarget(driveEnabledHtml, 'drive-auto-sync-toggle');
  assertMinTapTarget(driveEnabledHtml, 'drive-disable-button');
  assertMinTapTarget(driveEnabledHtml, 'drive-delete-backup-button');
  assertMinTapTarget(driveEnabledHtml, 'drive-delete-confirm-button');
  assertMinTapTarget(driveEnabledHtml, 'drive-delete-cancel-button');

  // 7. Corrupt snapshot error + overwrite confirmation open
  const corruptOverwriteHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession(
        {},
        {
          scopeGranted: true,
          enabled: true,
          lastStatus: 'error',
          lastError: 'Remote snapshot failed integrity constraints and was rolled back.',
        },
      ),
      loading: false,
      initialConfirmOverwrite: true,
    }),
  );
  assertMinTapTarget(corruptOverwriteHtml, 'drive-error-retry-button');
  assertMinTapTarget(corruptOverwriteHtml, 'drive-error-overwrite-button');
  assertMinTapTarget(corruptOverwriteHtml, 'drive-error-dismiss-button');
  assertMinTapTarget(corruptOverwriteHtml, 'drive-overwrite-confirm-button');
  assertMinTapTarget(corruptOverwriteHtml, 'drive-overwrite-cancel-button');

  // 8. Revoked OAuth error -> Reconnect button
  const revokedHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession(
        {},
        {
          scopeGranted: true,
          enabled: true,
          lastStatus: 'error',
          lastError: '401 token expired',
        },
      ),
      loading: false,
    }),
  );
  assertMinTapTarget(revokedHtml, 'drive-error-reconnect-button');
  assertMinTapTarget(revokedHtml, 'drive-error-dismiss-button');
});

test('AuthGate enforces >= 44px tap targets on Google sign-in, Preview Bypass, LockButton, and error Dismiss', () => {
  const html = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: makeSession({
        configured: true,
        authenticated: false,
        user: null,
        previewBypassAvailable: true,
      }),
      authLoading: false,
      authNotice: { tone: 'error', message: 'Google sign-in was cancelled.' },
      onDismissAuthNotice: () => {},
      onLock: () => {},
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
  );

  assertMinTapTarget(html, 'auth-gate-google-signin');
  assertMinTapTarget(html, 'auth-gate-preview-bypass');
  assertMinTapTarget(html, 'auth-gate-error-dismiss');
  assertMinTapTarget(html, 'lockscreen-lock-button');
});

test('LockScreenGate and LockButton enforce >= 44px tap targets and >= 16px passphrase font size', () => {
  const gateHtml = renderToStaticMarkup(
    React.createElement(LockScreenGate, {
      statusError: 'Could not reach lockscreen service.',
      onUnlock: () => false,
      onRetryStatus: () => {},
    }),
  );

  assertMinTapTarget(gateHtml, 'lockscreen-retry-status-button');
  assertMinTapTarget(gateHtml, 'lockscreen-submit-button');
  assertMinTapTarget(gateHtml, 'lockscreen-passphrase-toggle');

  const inputTag = extractTagByTestId(gateHtml, 'lockscreen-passphrase-input');
  const inputTokens = extractClassTokens(inputTag, 'lockscreen-passphrase-input');
  assert.equal(inputTokens.has('min-h-[52px]'), true);
  assert.equal(inputTokens.has('text-base'), true);
  assert.equal(inputTokens.has('sm:text-base'), true);

  const lockButtonHtml = renderToStaticMarkup(
    React.createElement(LockButton, { onLock: () => {} }),
  );
  const lockTokens = assertMinTapTarget(lockButtonHtml, 'lockscreen-lock-button');
  assert.equal(lockTokens.has('min-w-[44px]'), true);
  assert.equal(lockTokens.has('h-8'), false);
});

test('DriveSyncPreviewModal and TerminalPane admin override controls enforce >= 44px tap targets and 16px passphrase input', () => {
  const noop = () => {};

  // 1. DriveSyncPreviewModal error state (Retry preview, Upload local fallback, Reconnect, Close, Cancel)
  const previewErrorHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: null,
      previewError: {
        message: 'Corrupt remote snapshot detected.',
        canRetry: true,
        needsReconnect: true,
        isSnapshotCorrupt: true,
        canOverwriteRemote: true,
      },
      submitting: false,
      submitError: {
        message: 'Reconnect required.',
        canRetry: false,
        needsReconnect: true,
      },
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assertMinTapTarget(previewErrorHtml, 'drive-preview-close-button');
  assertMinTapTarget(previewErrorHtml, 'drive-preview-retry-button');
  assertMinTapTarget(previewErrorHtml, 'drive-preview-upload-local-fallback');
  assertMinTapTarget(previewErrorHtml, 'drive-preview-reconnect-button');
  assertMinTapTarget(previewErrorHtml, 'drive-preview-cancel-button');

  // 2. DriveSyncPreviewModal ready/conflict state (Cancel, Confirm/Apply, Close)
  const conflictPreview: DrivePreviewWire = {
    hasLocalData: true,
    hasRemoteData: true,
    conflict: true,
    recommendedStrategy: 'merge',
    localSummary: {
      attempts: 3,
      completedExercises: 2,
      knowledgeRead: 4,
      hasProfile: true,
      lastUpdatedAt: '2026-12-18T10:00:00.000Z',
    },
    remoteSummary: {
      driveFileId: 'drive-1',
      attempts: 5,
      completedExercises: 4,
      knowledgeRead: 6,
      hasProfile: true,
      exportedAt: '2026-12-18T09:00:00.000Z',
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
  assertMinTapTarget(conflictHtml, 'drive-preview-close-button');
  assertMinTapTarget(conflictHtml, 'drive-preview-cancel-button');
  assertMinTapTarget(conflictHtml, 'drive-preview-confirm-button');

  // 3. TerminalPane admin override modal + Admin Override header trigger
  const adminModalHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-tap-1',
      cluster: 'cka-1',
      initialAdminOverride: { active: false, available: true, expiresAt: null },
      initialAdminModalState: {
        ...createInitialTerminalAdminModalState(),
        open: true,
      },
    }),
  );
  assertMinTapTarget(adminModalHtml, 'terminal-admin-trigger');
  assertMinTapTarget(adminModalHtml, 'terminal-admin-cancel');
  assertMinTapTarget(adminModalHtml, 'terminal-admin-submit');

  const adminInputTag = extractTagByTestId(adminModalHtml, 'terminal-admin-passphrase-input');
  const adminInputTokens = extractClassTokens(adminInputTag, 'terminal-admin-passphrase-input');
  assert.equal(adminInputTokens.has('min-h-[44px]'), true);
  assert.equal(adminInputTokens.has('text-base'), true);
  assert.equal(adminInputTokens.has('sm:text-base'), true);

  // 4. TerminalPane active admin override header Revoke button
  const activeOverrideHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-tap-2',
      cluster: 'cka-1',
      initialAdminOverride: {
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:05:00.000Z',
      },
      initialNowMs: Date.parse('2026-12-18T12:00:00.000Z'),
    }),
  );
  assertMinTapTarget(activeOverrideHtml, 'terminal-admin-revoke-button');
});

test('WCAG AA contrast (>= 4.5:1 in both dark & light themes) and zero dangerouslySetInnerHTML across touched auth/lockscreen/sync components', () => {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(path.join(webRoot, 'src/styles.css'), 'utf8');
  const darkTokens: Record<string, string> = {
    ...parseThemeTokens(css, /@theme\s*\{[\s\S]*?\n\}/g),
    white: '#ffffff',
    'red-700': '#b91c1c',
  };
  const lightTokens: Record<string, string> = {
    ...darkTokens,
    ...parseThemeTokens(css, /:root\[data-theme="light"\]\s*\{[\s\S]*?\n\}/g),
  };

  const checkedPairs: Array<[string, string, string]> = [
    ['Primary green CTA (text-ink on bg-green)', 'ink', 'green'],
    ['Secondary inv CTA (text-inv on bg-ink-3)', 'inv', 'ink-3'],
    ['Secondary inv CTA hover (text-inv on bg-surface-hover)', 'inv', 'surface-hover'],
    ['Dismiss / Cancel button (text-inv on bg-ink-2)', 'inv', 'ink-2'],
    ['LockScreen retry button (text-inv on bg-ink)', 'inv', 'ink'],
    ['Muted button on ink-2 (text-inv-muted on bg-ink-2)', 'inv-muted', 'ink-2'],
    ['LockButton on ink (text-inv-muted on bg-ink)', 'inv-muted', 'ink'],
    ['Delete backup trigger (text-critical on bg-ink)', 'critical', 'ink'],
    ['Destructive confirm / Retry (text-white on bg-red-700)', 'white', 'red-700'],
  ];

  for (const [themeName, tokens] of [
    ['dark', darkTokens],
    ['light', lightTokens],
  ] as const) {
    for (const [label, fgKey, bgKey] of checkedPairs) {
      const fg = tokens[fgKey];
      const bg = tokens[bgKey];
      assert.ok(fg && bg, `Missing CSS token ${fgKey} or ${bgKey} in ${themeName} theme`);
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `${themeName} theme ${label} (${fg} on ${bg}) contrast ${ratio.toFixed(2)} must be >= 4.5:1`,
      );
    }
  }

  for (const rel of [
    'src/components/GoogleDriveSyncCard.tsx',
    'src/components/AuthGate.tsx',
    'src/components/LockScreenGate.tsx',
    'src/components/DriveSyncPreviewModal.tsx',
    'src/components/TerminalPane.tsx',
  ]) {
    const source = readFileSync(path.join(webRoot, rel), 'utf8');
    assert.equal(
      source.includes('dangerouslySetInnerHTML'),
      false,
      `${rel} must not contain dangerouslySetInnerHTML`,
    );
  }
});
