import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

import {
  ApiRequestError,
  apiUrl,
  buildGoogleAuthStartUrl,
  runtimeEnvironment,
  runtimeOrigin,
  terminalUrl,
} from '../src/lib/api.ts';
import { formatAuthErrorReason } from '../src/lib/driveSync.ts';
import { canFetchPersonalWorkspaceData, canLaunchLiveLab, resolveAppAccessMode } from '../src/lib/readOnlyPreview.ts';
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

const { AuthGate, formatBootstrapError, isUnauthorizedApiError, shouldRequireInitialAuthGate, shouldShowAuthGate } = await import(
  '../src/components/AuthGate.tsx'
);

function withPreviewMetaDocument<T>(content: string | null, fn: () => T): T {
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector(selector: string) {
        if (selector === 'meta[name="cka-preview-origins"]' && content !== null) {
          return {
            getAttribute(name: string) {
              return name === 'content' ? content : null;
            },
          };
        }
        return null;
      },
    },
  });
  try {
    return fn();
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument });
  }
}

function makeUnauthSession(configured = true): AuthSessionWire {
  return {
    configured,
    authenticated: false,
    user: null,
    drive: {
      scopeGranted: false,
      enabled: false,
      autoSync: true,
      lastSyncedAt: null,
      lastStatus: 'idle',
      lastError: null,
      syncDebounceMs: 5000,
    },
  };
}

test('Fix 3: frontend resolveRuntime reads <meta name="cka-preview-origins"> without weakening Production or accepting arbitrary *.vercel.app', () => {
  const dynamicPreviewOrigin = 'https://cka-git-development-arubaru007-7388.vercel.app';
  const prodOrigin = 'https://cka-simulator.just-abay.com';

  withPreviewMetaDocument(`${dynamicPreviewOrigin},https://cka-sigma.vercel.app`, () => {
    // Dynamic Preview origin injected by backend is accepted in Preview mode
    assert.equal(runtimeEnvironment(dynamicPreviewOrigin, { PROD: true }), 'preview');
    assert.equal(runtimeOrigin(dynamicPreviewOrigin, { PROD: true }), dynamicPreviewOrigin);
    assert.equal(
      apiUrl('/api/sessions', dynamicPreviewOrigin, { PROD: true }),
      `${dynamicPreviewOrigin}/api/sessions`,
    );
    assert.equal(
      terminalUrl('s1', dynamicPreviewOrigin, { PROD: true }),
      'wss://cka-git-development-arubaru007-7388.vercel.app/ws/terminal?session=s1',
    );
    assert.equal(
      buildGoogleAuthStartUrl('profile', '/', dynamicPreviewOrigin, { PROD: true }),
      `${dynamicPreviewOrigin}/api/auth/google/start?scope=profile&returnTo=%2F`,
    );

    // Arbitrary *.vercel.app origins NOT in the meta tag are still rejected fail-closed
    assert.throws(
      () => runtimeOrigin('https://unlisted-attacker.vercel.app', { PROD: true }),
      /Unsupported frontend origin/,
    );
    assert.throws(
      () => apiUrl('/api/sessions', 'https://evil.example', { PROD: true }),
      /Unsupported frontend origin/,
    );

    // Production origin pinning is NEVER weakened (still requires VITE_API_BASE_URL / VITE_WS_BASE_URL)
    assert.equal(runtimeEnvironment(prodOrigin, { PROD: true }), 'production');
    assert.throws(
      () => apiUrl('/api/sessions', prodOrigin, { PROD: true }),
      /Missing production API base URL/,
    );
    assert.equal(
      apiUrl('/api/sessions', prodOrigin, {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
      }),
      'https://api.cka-simulator.just-abay.com/api/sessions',
    );
  });

  // Malicious or invalid values in <meta name="cka-preview-origins"> fail closed
  for (const badMeta of [
    'https://*.vercel.app',
    'https://cka-simulator.just-abay.com',
    'https://cka-simulator.duckdns.org',
    'http://localhost:5173',
    'http://cka-preview.vercel.app',
    'https://cka-preview.vercel.app/path',
  ]) {
    withPreviewMetaDocument(badMeta, () => {
      assert.throws(
        () => runtimeOrigin('https://cka-preview.vercel.app', { PROD: true }),
        /Invalid preview origin|cannot be a production or local origin/i,
        `bad meta must fail closed: ${badMeta}`,
      );
    });
  }
});

test('Fix 6: AuthGate renders clean Google Sign-In gate on 401 and keeps local anonymous mode untouched', () => {
  // 1. 401 detection and gate predicate
  assert.equal(isUnauthorizedApiError(new ApiRequestError('Authentication required.', 401, 'UNAUTHORIZED')), true);
  assert.equal(isUnauthorizedApiError(new ApiRequestError('Server error', 500)), false);
  assert.equal(isUnauthorizedApiError(new Error('Failed to fetch')), false);

  // Production and Preview initially activate AuthGate so PrerequisiteChecklist never mounts/polls
  // unauthenticated; local anonymous mode remains non-blocking until a 401 occurs.
  assert.equal(shouldRequireInitialAuthGate('https://cka-simulator.just-abay.com', { PROD: true }), true);
  assert.equal(shouldRequireInitialAuthGate('https://cka-simulator.duckdns.org', { PROD: true }), false);
  assert.equal(shouldRequireInitialAuthGate('https://cka-sigma.vercel.app', { PROD: true }), true);
  assert.equal(shouldRequireInitialAuthGate('https://demo-preview.trycloudflare.com', { PROD: true }), true);
  assert.equal(shouldRequireInitialAuthGate('http://localhost:5173', {}), false);
  assert.equal(shouldRequireInitialAuthGate('http://127.0.0.1:5173', {}), false);

  // Local-first anonymous mode (authRequired=false) never shows gate, even when unauthenticated
  assert.equal(shouldShowAuthGate({ authRequired: false, authSession: makeUnauthSession(true) }), false);
  assert.equal(shouldShowAuthGate({ authRequired: false, authSession: makeUnauthSession(false) }), false);

  // Public mode 401 (authRequired=true) shows gate until authenticated
  assert.equal(shouldShowAuthGate({ authRequired: true, authSession: makeUnauthSession(true) }), true);
  assert.equal(shouldShowAuthGate({ authRequired: true, authSession: null }), true);
  assert.equal(
    shouldShowAuthGate({
      authRequired: true,
      authSession: { ...makeUnauthSession(true), authenticated: true, user: { id: 'u1', email: 'a@b.c', name: 'A', pictureUrl: null } },
    }),
    false,
  );

  // Bootstrap error formatting never mentions 127.0.0.1:5174 on Preview/Production
  assert.match(formatBootstrapError(new Error('network down'), 'local'), /127\.0\.0\.1:5174/);
  const previewErr = formatBootstrapError(new Error('network down'), 'preview');
  assert.equal(previewErr.includes('127.0.0.1:5174'), false);
  assert.match(previewErr, /Could not reach the backend/);

  // 2. AuthGate renders Sign in with Google button using buildGoogleAuthStartUrl (no 127.0.0.1:5174 text)
  const previewOrigin = 'https://cka-sigma.vercel.app';
  const gateHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: makeUnauthSession(true),
      authLoading: false,
      currentOrigin: previewOrigin,
      env: { PROD: true },
    }),
  );
  assert.match(gateHtml, /data-testid="auth-sign-in-gate"/);
  assert.match(gateHtml, /Hands-on CKA practice, in your browser/);
  assert.match(gateHtml, /Certified Kubernetes Administrator preparation/);
  assert.match(gateHtml, /data-testid="auth-gate-google-signin"/);
  assert.match(gateHtml, /data-testid="auth-gate-google-signup"/);
  assert.match(gateHtml, /data-testid="legal-link-privacy"/);
  assert.match(gateHtml, /href="\/ref\/policy"/);
  assert.match(gateHtml, /data-testid="legal-link-terms"/);
  assert.match(gateHtml, /href="\/ref\/terms"/);
  assert.match(gateHtml, /Sign in with Google/);
  assert.match(
    gateHtml,
    /href="https:\/\/cka-sigma\.vercel\.app\/api\/auth\/google\/start\?scope=profile&amp;returnTo=%2F"/,
  );
  assert.equal(gateHtml.includes('127.0.0.1:5174'), false);

  // The public landing surface is still the protected access mode: no personal
  // workspace fetches or live lab launches are enabled until authentication.
  const loggedOutMode = resolveAppAccessMode({
    authRequired: true,
    authSession: makeUnauthSession(true),
    previewRequested: false,
  });
  assert.equal(loggedOutMode, 'auth_gate');
  assert.equal(canFetchPersonalWorkspaceData(loggedOutMode), false);
  assert.equal(canLaunchLiveLab(loggedOutMode), false);

  // 3. AuthGate renders OAuth errors cleanly (including not_allowed & rate_limited)
  const notAllowedMsg = formatAuthErrorReason('not_allowed');
  assert.match(notAllowedMsg, /not authorized/i);
  assert.match(formatAuthErrorReason('rate_limited'), /too many/i);

  const errorGateHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: makeUnauthSession(true),
      authLoading: false,
      authNotice: { tone: 'error', message: notAllowedMsg },
      currentOrigin: previewOrigin,
      env: { PROD: true },
    }),
  );
  assert.match(errorGateHtml, /data-testid="auth-gate-error"/);
  assert.match(errorGateHtml, /not authorized/i);

  // 4. Unconfigured OAuth renders clean unconfigured notice instead of broken link
  const unconfiguredHtml = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: makeUnauthSession(false),
      authLoading: false,
      currentOrigin: previewOrigin,
      env: { PROD: true },
    }),
  );
  assert.match(unconfiguredHtml, /data-testid="auth-gate-unconfigured"/);
  assert.equal(unconfiguredHtml.includes('data-testid="auth-gate-google-signin"'), false);
});
