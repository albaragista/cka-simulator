import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

import {
  ApiRequestError,
  TRYCLOUDFLARE_PREVIEW_ORIGIN_RE,
  apiUrl,
  bypassPreviewGoogleAuth,
  isDirectTryCloudflarePreviewTerminal,
  isTryCloudflarePreviewOrigin,
  runtimeEnvironment,
  runtimeOrigin,
  terminalUrl,
} from '../src/lib/api.ts';
import { canAutoSync, resolvePersistedDriveError } from '../src/lib/driveSync.ts';
import {
  connectTerminalSession,
  type TerminalLike,
  type TerminalSocketLike,
  type TerminalStatus,
} from '../src/lib/terminalConnection.ts';
import type { AuthSessionWire } from '../src/lib/types.ts';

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

const {
  AuthGate,
  canShowPreviewAuthBypass,
  shouldRequireInitialAuthGate,
} = await import('../src/components/AuthGate.tsx');
const { GoogleDriveSyncCard } = await import('../src/components/GoogleDriveSyncCard.tsx');

const WS_OPEN = 1;
const WS_CLOSED = 3;

class FakeSocket implements TerminalSocketLike {
  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = WS_CLOSED;
  }

  triggerOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }

  triggerMessage(data: string): void {
    this.onmessage?.({ data });
  }
}

class FakeTerminal implements TerminalLike {
  cols = 120;
  rows = 36;
  output: string[] = [];

  write(data: string): void {
    this.output.push(data);
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function makeAuthSession(overrides: Partial<AuthSessionWire> = {}, driveOverrides: Partial<AuthSessionWire['drive']> = {}): AuthSessionWire {
  return {
    configured: true,
    authenticated: false,
    user: null,
    drive: {
      scopeGranted: false,
      enabled: false,
      autoSync: false,
      lastSyncedAt: null,
      lastStatus: 'idle',
      lastError: null,
      syncDebounceMs: 5000,
      ...driveOverrides,
    },
    ...overrides,
  };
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

test('US-1 & PBG-EDGE-05: *.trycloudflare.com single-label preview origin validation and isolation', () => {
  assert.equal(
    TRYCLOUDFLARE_PREVIEW_ORIGIN_RE.source,
    '^https:\\/\\/(?!api\\.trycloudflare\\.com$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.trycloudflare\\.com$',
  );

  // Valid single-label HTTPS origins
  const validOrigins = [
    'https://unknown-bid-applicant-registry.trycloudflare.com',
    'https://a1.trycloudflare.com',
    'https://a.trycloudflare.com',
    `https://${'a'.repeat(63)}.trycloudflare.com`,
  ];

  const prodEnvWithUrls = {
    PROD: true,
    VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
    VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
  };

  for (const origin of validOrigins) {
    assert.equal(isTryCloudflarePreviewOrigin(origin), true, `expected valid: ${origin}`);
    assert.equal(runtimeEnvironment(origin, prodEnvWithUrls), 'preview');
    assert.equal(runtimeOrigin(origin, prodEnvWithUrls), origin);
    assert.equal(
      apiUrl('/api/auth/preview-bypass', origin, prodEnvWithUrls),
      `${origin}/api/auth/preview-bypass`,
    );
    assert.equal(
      terminalUrl('s1', origin, prodEnvWithUrls),
      `${origin.replace('https:', 'wss:')}/ws/terminal?session=s1`,
    );
  }

  // Rejected origins (fail closed)
  const rejectedOrigins = [
    'https://api.trycloudflare.com',
    'http://foo.trycloudflare.com',
    'https://foo.trycloudflare.com:8443',
    'https://foo.trycloudflare.com:443',
    'https://a.b.trycloudflare.com',
    'https://-foo.trycloudflare.com',
    'https://foo-.trycloudflare.com',
    'https://trycloudflare.com',
    'https://evil-trycloudflare.com',
    'https://foo.trycloudflare.com.evil.example',
    'https://FOO.trycloudflare.com',
    ' https://foo.trycloudflare.com ',
    'https://foo.trycloudflare.com/',
    'https://foo.trycloudflare.com?a=1',
    'https://foo.trycloudflare.com#frag',
    'https://user:pass@foo.trycloudflare.com',
    `https://${'a'.repeat(64)}.trycloudflare.com`,
  ];

  for (const bad of rejectedOrigins) {
    assert.equal(isTryCloudflarePreviewOrigin(bad), false, `expected rejected: ${bad}`);
    assert.throws(
      () => runtimeEnvironment(bad, { PROD: true }),
      /Unsupported frontend origin/,
      `runtimeEnvironment must throw for: ${bad}`,
    );
  }

  // Production and Local remain strictly separated; legacy duckdns origin stays rejected
  assert.equal(runtimeEnvironment('https://cka-simulator.just-abay.com', { PROD: true }), 'production');
  assert.throws(() => runtimeEnvironment('https://cka-simulator.duckdns.org', { PROD: true }), /Unsupported frontend origin/);
  assert.equal(runtimeEnvironment('http://localhost:5173', { PROD: true }), 'local');
  assert.equal(runtimeEnvironment('http://127.0.0.1:5173', { PROD: true }), 'local');
  assert.equal(runtimeEnvironment('http://[::1]:5173', { PROD: true }), 'local');

  // Production API/WS base URLs cannot target a *.trycloudflare.com preview origin
  assert.throws(
    () =>
      apiUrl('/api/sessions', 'https://cka-simulator.just-abay.com', {
        PROD: true,
        VITE_API_BASE_URL: 'https://demo-preview.trycloudflare.com',
      }),
    /cannot share or target a preview or local origin/i,
  );
  assert.throws(
    () =>
      terminalUrl('s1', 'https://cka-simulator.just-abay.com', {
        PROD: true,
        VITE_WS_BASE_URL: 'wss://demo-preview.trycloudflare.com',
      }),
    /cannot share or target a preview or local origin/i,
  );
});

test('Stage 4 same-origin *.trycloudflare.com connects WS directly while Vercel/configured Preview and Production require tickets', async () => {
  // 1. Same-origin *.trycloudflare.com without VITE_PREVIEW_*_BASE_URL -> direct WS, 0 ticket calls
  {
    const origin = 'https://demo-preview.trycloudflare.com';
    const env = { PROD: true };
    assert.equal(isDirectTryCloudflarePreviewTerminal(origin, env), true);

    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const sockets: FakeSocket[] = [];
    let ticketCalls = 0;

    const handle = connectTerminalSession({
      sessionId: 'stage4-1',
      term,
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      currentOrigin: origin,
      env,
      requestTicket: async () => {
        ticketCalls += 1;
        throw new Error('must not request ticket on same-origin Stage 4 trycloudflare preview');
      },
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    assert.equal(ticketCalls, 0);
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.url, 'wss://demo-preview.trycloudflare.com/ws/terminal?session=stage4-1');
    sockets[0]!.triggerOpen();
    sockets[0]!.triggerMessage(JSON.stringify({ type: 'admin_override', active: false, available: false, expiresAt: null }));
    assert.deepEqual(statuses, ['connecting', 'open']);
    assert.deepEqual(JSON.parse(sockets[0]!.sent[0]!), { type: 'resize', cols: 120, rows: 36 });
    handle.dispose();
  }

  // 2. Configured trycloudflare preview (with VITE_PREVIEW_API_BASE_URL or VITE_PREVIEW_WS_BASE_URL),
  //    Vercel preview, VITE_VERCEL_URL, VITE_ALLOWED_PREVIEW_ORIGINS, and Production MUST enforce tickets & fail closed.
  const ticketedScenarios = [
    {
      name: 'trycloudflare with configured VITE_PREVIEW_API_BASE_URL',
      origin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true, VITE_PREVIEW_API_BASE_URL: 'https://preview-api.example.com' },
    },
    {
      name: 'trycloudflare with configured VITE_PREVIEW_WS_BASE_URL',
      origin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true, VITE_PREVIEW_WS_BASE_URL: 'wss://preview-ws.example.com' },
    },
    {
      name: 'static Vercel preview',
      origin: 'https://cka-sigma.vercel.app',
      env: { PROD: true },
    },
    {
      name: 'VITE_VERCEL_URL preview',
      origin: 'https://cka-pr-178.vercel.app',
      env: { PROD: true, VITE_VERCEL_URL: 'cka-pr-178.vercel.app' },
    },
    {
      name: 'VITE_ALLOWED_PREVIEW_ORIGINS preview',
      origin: 'https://custom-preview.example.com',
      env: { PROD: true, VITE_ALLOWED_PREVIEW_ORIGINS: 'https://custom-preview.example.com' },
    },
    {
      name: 'Production',
      origin: 'https://cka-simulator.just-abay.com',
      env: {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
        VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
      },
    },
  ];

  for (const scenario of ticketedScenarios) {
    assert.equal(
      isDirectTryCloudflarePreviewTerminal(scenario.origin, scenario.env),
      false,
      `${scenario.name}: must require terminal ticket`,
    );

    const statuses: TerminalStatus[] = [];
    let ticketCalls = 0;
    let wsCreated = 0;

    const handle = connectTerminalSession({
      sessionId: 'ticketed-1',
      term: new FakeTerminal(),
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      currentOrigin: scenario.origin,
      env: scenario.env,
      requestTicket: async () => {
        ticketCalls += 1;
        throw new Error('ticket denied');
      },
      createWebSocket: (url) => {
        wsCreated += 1;
        return new FakeSocket(url);
      },
      openReadyState: WS_OPEN,
    });

    await flushMicrotasks();
    assert.equal(ticketCalls, 1, `${scenario.name}: expected 1 ticket call`);
    assert.equal(wsCreated, 0, `${scenario.name}: must fail closed with 0 WebSockets`);
    assert.deepEqual(statuses, ['connecting', 'error'], `${scenario.name}: expected error status`);
    handle.dispose();
  }
});

test('US-2, US-4 & PBG-EDGE-05: initial AuthGate gating, strict dual-gated bypass rendering, and 0% Production/Local surface', () => {
  // Initial AuthGate required on Production and Preview, never on Local or invalid origins
  assert.equal(shouldRequireInitialAuthGate('https://cka-simulator.just-abay.com', { PROD: true }), true);
  assert.equal(shouldRequireInitialAuthGate('https://cka-sigma.vercel.app', { PROD: true }), true);
  assert.equal(shouldRequireInitialAuthGate('https://demo-preview.trycloudflare.com', { PROD: true }), true);
  assert.equal(shouldRequireInitialAuthGate('http://localhost:5173', {}), false);
  assert.equal(shouldRequireInitialAuthGate('http://127.0.0.1:5173', {}), false);
  assert.equal(shouldRequireInitialAuthGate('http://[::1]:5173', {}), false);
  assert.equal(shouldRequireInitialAuthGate('https://evil.example', { PROD: true }), false);

  const bypassAvailableSession = makeAuthSession({ configured: true, previewBypassAvailable: true });
  const bypassAvailableUnconfigured = makeAuthSession({ configured: false, previewBypassAvailable: true });
  const bypassDisabledSession = makeAuthSession({ configured: true, previewBypassAvailable: false });
  const bypassOmittedSession = makeAuthSession({ configured: true });

  // Strict dual gate helper checks
  assert.equal(
    canShowPreviewAuthBypass({
      authSession: bypassAvailableSession,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
    true,
  );
  assert.equal(
    canShowPreviewAuthBypass({
      authSession: bypassAvailableUnconfigured,
      currentOrigin: 'https://cka-sigma.vercel.app',
      env: { PROD: true },
    }),
    true,
  );
  // Production NEVER shows bypass even if previewBypassAvailable is forcefully mocked true
  assert.equal(
    canShowPreviewAuthBypass({
      authSession: bypassAvailableSession,
      currentOrigin: 'https://cka-simulator.just-abay.com',
      env: {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
      },
    }),
    false,
  );
  // Local NEVER shows bypass even if previewBypassAvailable is forcefully mocked true
  assert.equal(
    canShowPreviewAuthBypass({
      authSession: bypassAvailableSession,
      currentOrigin: 'http://localhost:5173',
      env: {},
    }),
    false,
  );
  // Preview with previewBypassAvailable false / omitted / null session NEVER shows bypass
  assert.equal(
    canShowPreviewAuthBypass({
      authSession: bypassDisabledSession,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
    false,
  );
  assert.equal(
    canShowPreviewAuthBypass({
      authSession: bypassOmittedSession,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
    false,
  );
  assert.equal(
    canShowPreviewAuthBypass({
      authSession: null,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
    false,
  );

  // SSR: Preview + previewBypassAvailable=true + configured=true renders both Google Sign-In and Bypass button
  const previewConfiguredHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: bypassAvailableSession,
      authLoading: false,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
  );
  assert.match(previewConfiguredHtml, /data-testid="auth-gate-google-signin"/);
  assert.match(previewConfiguredHtml, /data-testid="auth-gate-preview-bypass"/);
  assert.match(previewConfiguredHtml, /type="button"[^>]*data-testid="auth-gate-preview-bypass"/);
  assert.match(previewConfiguredHtml, /Bypass Google Sign-In \(Preview Mode\)/);
  assert.match(previewConfiguredHtml, /min-h-\[44px\]/);
  assert.match(previewConfiguredHtml, /Ephemeral preview URLs cannot use Google OAuth redirect URIs/);

  // SSR: Preview + previewBypassAvailable=true + configured=false STILL renders Bypass button alongside unconfigured notice
  const previewUnconfiguredHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: bypassAvailableUnconfigured,
      authLoading: false,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
  );
  assert.match(previewUnconfiguredHtml, /data-testid="auth-gate-unconfigured"/);
  assert.match(previewUnconfiguredHtml, /data-testid="auth-gate-preview-bypass"/);
  assert.match(previewUnconfiguredHtml, /Bypass Google Sign-In \(Preview Mode\)/);

  // SSR: In-flight bypassing state renders disabled, aria-busy, and Entering Preview Mode…
  const bypassingHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: bypassAvailableSession,
      authLoading: false,
      previewBypassing: true,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
  );
  assert.match(bypassingHtml, /data-testid="auth-gate-preview-bypass"[^>]*disabled=""/);
  assert.match(bypassingHtml, /aria-busy="true"/);
  assert.match(bypassingHtml, /Entering Preview Mode…/);

  // SSR: Error from bypass rejection displays inside data-testid="auth-gate-error" role="alert"
  const errorHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: bypassAvailableSession,
      authLoading: false,
      authSessionError: 'Preview bypass rate limit exceeded.',
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
  );
  assert.match(errorHtml, /role="alert"[^>]*data-testid="auth-gate-error"/);
  assert.match(errorHtml, /Preview bypass rate limit exceeded\./);

  // SSR: 0 bypass buttons on Production (even with mocked previewBypassAvailable: true), Local, or Preview without flag
  for (const [label, props] of [
    [
      'Production with mocked previewBypassAvailable=true',
      {
        authSession: bypassAvailableSession,
        authLoading: false,
        currentOrigin: 'https://cka-simulator.just-abay.com',
        env: { PROD: true, VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com' },
      },
    ],
    [
      'Local with mocked previewBypassAvailable=true',
      {
        authSession: bypassAvailableSession,
        authLoading: false,
        currentOrigin: 'http://localhost:5173',
        env: {},
      },
    ],
    [
      'Preview with previewBypassAvailable=false',
      {
        authSession: bypassDisabledSession,
        authLoading: false,
        currentOrigin: 'https://demo-preview.trycloudflare.com',
        env: { PROD: true },
      },
    ],
    [
      'Preview with previewBypassAvailable omitted',
      {
        authSession: bypassOmittedSession,
        authLoading: false,
        currentOrigin: 'https://cka-sigma.vercel.app',
        env: { PROD: true },
      },
    ],
  ] as const) {
    const html = renderToStaticMarkup(React.createElement(AuthGate, props));
    assert.equal(
      html.includes('data-testid="auth-gate-preview-bypass"'),
      false,
      `${label}: must render 0 auth-gate-preview-bypass buttons`,
    );
    assert.equal(
      html.includes('Bypass Google Sign-In'),
      false,
      `${label}: must not leak preview bypass copy`,
    );
  }
});

test('bypassPreviewGoogleAuth sends body-less POST with credentials: include on Preview and blocks Production/Local client-side', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<[string, RequestInit | undefined]> = [];

  const mockSession: AuthSessionWire = makeAuthSession({
    configured: false,
    authenticated: true,
    previewBypassAvailable: true,
    isPreviewBypass: true,
    user: {
      id: 'preview-bypass',
      email: 'preview@cka-simulator.local',
      name: 'Preview Learner',
      pictureUrl: null,
    },
  });

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return new Response(JSON.stringify(mockSession), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    // 1. Production throws client-side with 0 fetch calls
    await assert.rejects(
      bypassPreviewGoogleAuth('https://cka-simulator.just-abay.com', {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
      }),
      /Preview Google sign-in bypass is only available in preview mode\./,
    );
    assert.equal(calls.length, 0);

    // 2. Local throws client-side with 0 fetch calls
    await assert.rejects(
      bypassPreviewGoogleAuth('http://localhost:5173', {}),
      /Preview Google sign-in bypass is only available in preview mode\./,
    );
    assert.equal(calls.length, 0);

    // 3. Invalid origin throws client-side with 0 fetch calls
    await assert.rejects(
      bypassPreviewGoogleAuth('https://api.trycloudflare.com', { PROD: true }),
      /Unsupported frontend origin/,
    );
    assert.equal(calls.length, 0);

    // 4. Valid *.trycloudflare.com preview sends body-less POST with credentials: include and no Content-Type
    const res = await bypassPreviewGoogleAuth('https://demo-preview.trycloudflare.com', { PROD: true });
    assert.equal(res.authenticated, true);
    assert.equal(res.isPreviewBypass, true);
    assert.equal(calls.length, 1);
    const [url, init] = calls[0]!;
    assert.equal(url, 'https://demo-preview.trycloudflare.com/api/auth/preview-bypass');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'include');
    assert.equal(init?.body, undefined);
    assert.equal((init?.headers as Record<string, string> | undefined)?.['content-type'], undefined);

    // 5. Server 403/429 surfaces as ApiRequestError
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'PREVIEW_BYPASS_DISABLED', message: 'Preview bypass is disabled.' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      bypassPreviewGoogleAuth('https://cka-sigma.vercel.app', { PROD: true }),
      (err: unknown) => {
        assert.ok(err instanceof ApiRequestError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'PREVIEW_BYPASS_DISABLED');
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('US-3: driveSync disables autoSync & persisted errors for Preview Bypass, and GoogleDriveSyncCard renders isolated notice + End Preview Bypass', () => {
  const bypassWithDriveFlags = makeAuthSession(
    {
      configured: false,
      authenticated: true,
      previewBypassAvailable: true,
      isPreviewBypass: true,
      user: {
        id: 'preview-bypass',
        email: 'preview-user@cka-simulator.local',
        name: 'Preview Learner',
        pictureUrl: null,
      },
    },
    {
      scopeGranted: true,
      enabled: true,
      autoSync: true,
      lastStatus: 'error',
      lastError: '502 upstream timeout',
    },
  );

  // Background auto-sync and persisted Drive errors are suppressed in Preview Bypass
  assert.equal(canAutoSync(bypassWithDriveFlags), false);
  assert.equal(resolvePersistedDriveError(bypassWithDriveFlags), null);

  // SSR: renders PREVIEW BYPASS SESSION notice + email + End Preview Bypass, 0 Drive buttons, even when configured=false
  const html = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: bypassWithDriveFlags,
      loading: false,
    }),
  );
  assert.match(html, /data-testid="preview-bypass-session-notice"/);
  assert.match(html, /PREVIEW BYPASS SESSION/);
  assert.match(html, /preview-user@cka-simulator\.local/);
  assert.match(html, /Google Drive Sync is disabled in Preview Bypass mode/);
  assert.match(html, /type="button"[^>]*data-testid="preview-bypass-logout-button"/);
  assert.match(html, /min-h-\[44px\]/);
  assert.match(html, /min-w-\[44px\]/);
  assert.match(html, /End Preview Bypass/);
  assert.equal(html.includes('Connect Google Drive'), false);
  assert.equal(html.includes('Set up Google Drive Sync'), false);
  assert.equal(html.includes('Sync now'), false);
  assert.equal(html.includes('data-testid="drive-sync-status"'), false);
  assert.equal(html.includes('data-testid="google-oauth-unconfigured"'), false);

  // SSR: fallback email when user is null on Preview Bypass session
  const fallbackHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeAuthSession({
        configured: false,
        authenticated: true,
        isPreviewBypass: true,
        user: null,
      }),
      loading: false,
    }),
  );
  assert.match(fallbackHtml, /preview@cka-simulator\.local/);
  assert.match(fallbackHtml, /data-testid="preview-bypass-logout-button"/);
});

test('WCAG AA contrast (>= 4.5:1 in dark & light themes from styles.css) and zero dangerouslySetInnerHTML', () => {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(path.join(webRoot, 'src/styles.css'), 'utf8');
  const darkTokens = parseThemeTokens(css, /@theme\s*\{[\s\S]*?\n\}/g);
  const lightTokens = {
    ...darkTokens,
    ...parseThemeTokens(css, /:root\[data-theme="light"\]\s*\{[\s\S]*?\n\}/g),
  };

  // Verify the exact rendered classes use our checked high-contrast token pairs
  const bypassGateHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: makeAuthSession({ configured: true, previewBypassAvailable: true }),
      authLoading: false,
      currentOrigin: 'https://demo-preview.trycloudflare.com',
      env: { PROD: true },
    }),
  );
  assert.match(bypassGateHtml, /data-testid="auth-gate-preview-bypass"[^>]*class="[^"]*bg-ink-3[^"]*text-inv/);

  const cardHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeAuthSession({
        configured: false,
        authenticated: true,
        isPreviewBypass: true,
        user: { id: 'p1', email: 'preview@cka-simulator.local', name: 'Preview', pictureUrl: null },
      }),
      loading: false,
    }),
  );
  assert.match(cardHtml, /data-testid="preview-bypass-session-notice"[^>]*class="[^"]*bg-ink[^"]*text-inv/);
  assert.match(cardHtml, /class="[^"]*bg-ink-2[^"]*text-caution[^"]*">PREVIEW BYPASS SESSION/);
  assert.match(cardHtml, /data-testid="preview-bypass-logout-button"[^>]*class="[^"]*bg-ink-3[^"]*text-inv/);

  const checkedPairs: Array<[string, string, string]> = [
    ['auth-gate-preview-bypass (text-inv on bg-ink-3)', 'inv', 'ink-3'],
    ['auth-gate-preview-bypass hover (text-inv on bg-surface-hover)', 'inv', 'surface-hover'],
    ['preview-bypass-session-notice body (text-inv on bg-ink)', 'inv', 'ink'],
    ['preview-bypass-session-notice secondary (text-inv-muted on bg-ink)', 'inv-muted', 'ink'],
    ['PREVIEW BYPASS SESSION badge (text-caution on bg-ink-2)', 'caution', 'ink-2'],
    ['preview-bypass-logout-button (text-inv on bg-ink-3)', 'inv', 'ink-3'],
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

  // Zero dangerouslySetInnerHTML in touched React components
  for (const rel of ['src/components/AuthGate.tsx', 'src/components/GoogleDriveSyncCard.tsx', 'src/App.tsx']) {
    const source = readFileSync(path.join(webRoot, rel), 'utf8');
    assert.equal(
      source.includes('dangerouslySetInnerHTML'),
      false,
      `${rel} must not contain dangerouslySetInnerHTML`,
    );
  }
});
