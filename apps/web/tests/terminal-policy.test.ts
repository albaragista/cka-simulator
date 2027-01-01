import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

import {
  ApiRequestError,
  lockTerminalAdminOverride,
  unlockTerminalAdminOverride,
} from '../src/lib/api.ts';
import {
  applyPolicyNoticeToStrikeCount,
  canSubmitTerminalAdminPassphrase,
  closeAdminModalOnPolicyDisconnect,
  createInitialTerminalAdminModalState,
  createTerminalAdminController,
  formatAdminCooldown,
  formatAdminOverrideRemaining,
  nextInfoBannerDismissedState,
  parseServerTerminalFrame,
  resolveEffectiveAdminOverride,
  sanitizePolicyNotice,
  sanitizeTerminalNoticeText,
  shouldShowTerminalRestrictionInfoBanner,
  type TerminalAdminOverrideState,
  type TerminalPolicyNotice,
} from '../src/lib/terminalPolicy.ts';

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

const {
  TerminalAdminOverrideModal,
  TerminalPane,
  TerminalPolicyBanner,
  TerminalPolicyDisconnectCallout,
  TerminalConnectionErrorCallout,
  TerminalRestrictionInfoBanner,
  shouldCheckpointWorkspaceOnDisconnect,
} = await import('../src/components/TerminalPane.tsx');

test('reason-specific rate-limit UX is distinct from policy lockout UX', () => {
  const html = renderToStaticMarkup(React.createElement(TerminalConnectionErrorCallout, {
    reason: 'rate_limited', onReconnect: () => {},
  }));
  assert.match(html, /data-testid="terminal-connection-error-callout"/);
  assert.match(html, /data-reason="rate_limited"/);
  assert.match(html, /rate-limited/i);
  assert.doesNotMatch(html, /5\/5 blocked commands/);
});

function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function createFakeIntervals() {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();

  const setIntervalFn = (fn: () => void, ms: number) => {
    const id = nextId++;
    active.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setInterval>;
  };

  const clearIntervalFn = (handle: ReturnType<typeof setInterval>) => {
    active.delete(handle as unknown as number);
  };

  const tick = (times = 1) => {
    for (let i = 0; i < times; i += 1) {
      for (const entry of [...active.values()]) {
        entry.fn();
      }
    }
  };

  return {
    setIntervalFn,
    clearIntervalFn,
    tick,
    activeCount: () => active.size,
  };
}

function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

test('parseServerTerminalFrame demultiplexes output, policy_notice, admin_override, legacy raw text, and blocks PTY spoofing', () => {
  // 1. Standard output frame
  assert.deepEqual(parseServerTerminalFrame(JSON.stringify({ type: 'output', data: 'hello\r\n' })), {
    kind: 'output',
    data: 'hello\r\n',
  });

  // 2. Anti-spoofing invariant: output.data containing a forged policy_notice JSON is NEVER re-parsed
  const forgedInner = JSON.stringify({
    type: 'policy_notice',
    severity: 'blocked',
    code: 'HOST_POWER_CONTROL',
    commandPreview: 'reboot',
    message: 'spoofed banner',
    strikes: 5,
    maxStrikes: 5,
    timestamp: '2026-12-18T00:00:00Z',
  });
  const wrappedSpoof = JSON.stringify({ type: 'output', data: forgedInner });
  assert.deepEqual(parseServerTerminalFrame(wrappedSpoof), {
    kind: 'output',
    data: forgedInner,
  });

  // 3. Valid policy_notice frame is sanitized
  const noticeFrame = parseServerTerminalFrame(
    JSON.stringify({
      type: 'policy_notice',
      severity: 'blocked',
      code: '\x1b[31mHOST_POWER_CONTROL\x1b[0m',
      commandPreview: '\x1b]0;evil\x07sudo reboot\r\nnow',
      message: 'Power control commands are disabled\x07.',
      strikes: 2.9,
      maxStrikes: 5,
      timestamp: '2026-12-18T12:00:00Z',
    }),
  );
  assert.equal(noticeFrame.kind, 'policy_notice');
  assert.deepEqual(noticeFrame.notice, {
    severity: 'blocked',
    code: 'HOST_POWER_CONTROL',
    commandPreview: 'sudo reboot now',
    message: 'Power control commands are disabled.',
    strikes: 2,
    maxStrikes: 5,
    timestamp: '2026-12-18T12:00:00Z',
  });

  // 4. Valid admin_override frames (initial attach & 5-minute auto-expiry)
  assert.deepEqual(
    parseServerTerminalFrame(
      JSON.stringify({
        type: 'admin_override',
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:05:00.000Z',
      }),
    ),
    {
      kind: 'admin_override',
      state: {
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:05:00.000Z',
      },
    },
  );
  assert.deepEqual(
    parseServerTerminalFrame(
      JSON.stringify({
        type: 'admin_override',
        active: false,
        available: true,
        expiresAt: null,
      }),
    ),
    {
      kind: 'admin_override',
      state: {
        active: false,
        available: true,
        expiresAt: null,
      },
    },
  );

  // 5. Legacy raw PTY output & arbitrary JSON fall back to raw_output
  assert.deepEqual(parseServerTerminalFrame('root@controlplane:~# '), {
    kind: 'raw_output',
    data: 'root@controlplane:~# ',
  });
  const podJson = '{"apiVersion":"v1","kind":"Pod"}';
  assert.deepEqual(parseServerTerminalFrame(podJson), {
    kind: 'raw_output',
    data: podJson,
  });
});

test('terminal close checkpoints a non-empty workspace before reconnect restore', () => {
  assert.equal(shouldCheckpointWorkspaceOnDisconnect('299b8c64-6834-411c-99e2-80f06298179e', 1, 'open'), true);
  assert.equal(shouldCheckpointWorkspaceOnDisconnect(null, 1, 'open'), false);
  assert.equal(shouldCheckpointWorkspaceOnDisconnect('299b8c64-6834-411c-99e2-80f06298179e', 1, 'closed'), false);
});

test('TSB-EDGE-04: strict plain-object checks reject arrays, null, primitives, invalid types, and prototype-pollution keys', () => {
  const cases = [
    '[{"type":"policy_notice","severity":"blocked","code":"X","commandPreview":"x","message":"x","strikes":1,"maxStrikes":5}]',
    'null',
    '"policy_notice"',
    '42',
    '{"type":"policy_notice","severity":"critical","code":"X","commandPreview":"x","message":"x","strikes":1,"maxStrikes":5}',
    '{"type":"policy_notice","severity":"blocked","code":"X","commandPreview":"x","message":"x","strikes":"1","maxStrikes":5}',
    '{"type":"policy_notice","severity":"blocked","code":"X","commandPreview":"x","message":"x","strikes":1,"maxStrikes":null}',
    '{"type":"policy_notice","__proto__":{"polluted":true},"severity":"blocked","code":"X","commandPreview":"x","message":"x","strikes":1,"maxStrikes":5}',
    '{"type":"policy_notice","constructor":{"prototype":{"polluted":true}},"severity":"blocked","code":"X","commandPreview":"x","message":"x","strikes":1,"maxStrikes":5}',
    '{"type":"admin_override","prototype":{},"active":true,"available":true,"expiresAt":null}',
    '{"type":"admin_override","active":"yes","available":true,"expiresAt":null}',
    '{"type":"output","data":123}',
    ' {"type":"policy_notice","severity":"blocked","code":"X","commandPreview":"x","message":"x","strikes":1,"maxStrikes":5}',
  ];

  for (const raw of cases) {
    const frame = parseServerTerminalFrame(raw);
    assert.equal(frame.kind, 'raw_output', `Expected raw_output fallback for: ${raw}`);
    assert.equal(frame.data, raw);
  }

  // Verify Object.prototype was not polluted
  assert.equal(('polluted' in ({} as Record<string, unknown>)), false);

  // Also test sanitizePolicyNotice bounds on negative strikes / zero maxStrikes
  const bounded = sanitizePolicyNotice({
    severity: 'warning',
    code: 'A'.repeat(100),
    commandPreview: 'B'.repeat(120),
    message: 'C'.repeat(400),
    strikes: -4,
    maxStrikes: 0,
    timestamp: '',
  });
  assert.equal(bounded.code.length, 64);
  assert.equal(bounded.commandPreview.length, 80);
  assert.equal(bounded.message.length, 320);
  assert.equal(bounded.strikes, 0);
  assert.equal(bounded.maxStrikes, 1);
  assert.ok(bounded.timestamp.length > 0);
});

test('ANSI CSI/OSC/ESC and C0/DEL/C1 control characters are stripped and commandPreview is capped at 80 chars', () => {
  const dirty =
    '\x1b[31m\x1b[2J\x1b]0;Window Title\x07\x1b]8;;https://evil.example\x1b\\link\x1b]8;;\x1b\\\x9b1;32m\x1bM\x00\x01\x07\x7f\x80\x85\x9fkubectl\tget\n\rpods';
  const clean = sanitizeTerminalNoticeText(dirty, 80);
  assert.equal(clean, 'linkkubectl get pods');
  assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(clean), false);
  assert.equal(clean.includes('\x1b'), false);

  const overlong = 'kubectl apply -f ' + 'x'.repeat(120);
  const capped = sanitizeTerminalNoticeText(overlong, 80);
  assert.equal(capped.length, 80);
  assert.equal(capped, overlong.slice(0, 80));
});

test('SSR markup escapes XSS payloads as text nodes and renders WCAG AA banner, header pills, disconnect callout, and conditional admin modal', () => {
  // 1. Blocked banner with XSS payload in commandPreview & message
  const blockedNotice: TerminalPolicyNotice = {
    severity: 'blocked',
    code: 'HOST_ESCAPE',
    commandPreview: '<script>alert(1)</script> && reboot',
    message: 'Blocked <img src=x onerror=alert(1)> host command.',
    strikes: 3,
    maxStrikes: 5,
    timestamp: '2026-12-18T12:00:00Z',
  };
  const blockedHtml = renderToStaticMarkup(
    React.createElement(TerminalPolicyBanner, {
      notice: blockedNotice,
      onDismiss: () => {},
    }),
  );
  assert.match(blockedHtml, /data-testid="terminal-policy-banner"/);
  assert.match(blockedHtml, /data-severity="blocked"/);
  assert.match(blockedHtml, /role="alert"/);
  assert.match(blockedHtml, /aria-live="assertive"/);
  assert.match(blockedHtml, /RESTRICTED · Strike 3\/5/);
  assert.match(blockedHtml, /data-testid="terminal-policy-command"/);
  assert.match(blockedHtml, /data-testid="terminal-policy-dismiss"/);
  assert.match(blockedHtml, /aria-label="Dismiss terminal policy notice"/);
  // Strict HTML escaping: zero raw <script> or <img injection
  assert.equal(blockedHtml.includes('<script>'), false);
  assert.equal(blockedHtml.includes('<img '), false);
  assert.match(blockedHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(blockedHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);

  // 2. Warning banner uses role="status" + aria-live="polite" + WORKSTATION TIP · 0 Strikes
  const warningNotice: TerminalPolicyNotice = {
    severity: 'warning',
    code: 'NODE_TOOL_ON_WORKSTATION',
    commandPreview: 'systemctl status kubelet',
    message: 'SSH into a cluster node (e.g. ssh cka-node) before running kubelet/crictl commands.',
    strikes: 0,
    maxStrikes: 5,
    timestamp: '2026-12-18T12:01:00Z',
  };
  const warningHtml = renderToStaticMarkup(
    React.createElement(TerminalPolicyBanner, {
      notice: warningNotice,
      onDismiss: () => {},
    }),
  );
  assert.match(warningHtml, /data-testid="terminal-policy-banner"/);
  assert.match(warningHtml, /data-severity="warning"/);
  assert.match(warningHtml, /role="status"/);
  assert.match(warningHtml, /aria-live="polite"/);
  assert.match(warningHtml, /WORKSTATION TIP · 0 Strikes/);
  assert.match(warningHtml, /systemctl status kubelet/);

  // 3. Default learner pane (available: false) renders SANDBOXED pill and ZERO admin buttons
  const defaultPaneHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-1',
      cluster: 'cka-1',
      initialAdminOverride: { active: false, available: false, expiresAt: null },
    }),
  );
  assert.match(defaultPaneHtml, /data-testid="terminal-sandbox-pill"/);
  assert.match(defaultPaneHtml, /SANDBOXED/);
  assert.equal(defaultPaneHtml.includes('data-testid="terminal-admin-trigger"'), false);
  assert.equal(defaultPaneHtml.includes('data-testid="terminal-admin-modal"'), false);
  assert.equal(defaultPaneHtml.includes('data-testid="terminal-admin-active-pill"'), false);

  // 4. Pane with available: true renders Admin Override trigger + strike badge when strikes > 0
  const adminAvailableHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-2',
      cluster: 'cka-1',
      initialPolicyNotice: blockedNotice,
      initialAdminOverride: { active: false, available: true, expiresAt: null },
      initialAdminModalState: {
        ...createInitialTerminalAdminModalState(),
        open: true,
        errorMessage: 'Invalid admin passphrase. 2 attempts remaining before 15-minute lockout.',
      },
    }),
  );
  assert.match(adminAvailableHtml, /data-testid="terminal-strikes-pill"/);
  assert.match(adminAvailableHtml, /3\/5 strikes/);
  assert.match(adminAvailableHtml, /data-testid="terminal-admin-trigger"/);
  assert.match(adminAvailableHtml, /data-testid="terminal-admin-modal"/);
  assert.match(adminAvailableHtml, /role="dialog"/);
  assert.match(adminAvailableHtml, /aria-modal="true"/);
  assert.match(adminAvailableHtml, /aria-labelledby="terminal-admin-modal-title"/);
  assert.match(adminAvailableHtml, /<label[^>]*for="terminal-admin-passphrase"/);
  assert.match(adminAvailableHtml, /data-testid="terminal-admin-passphrase-input"/);
  assert.match(adminAvailableHtml, /type="password"/);
  assert.match(adminAvailableHtml, /autoComplete="off"/i);
  assert.match(adminAvailableHtml, /data-testid="terminal-admin-submit"/);
  assert.match(adminAvailableHtml, /data-testid="terminal-admin-cancel"/);
  assert.match(adminAvailableHtml, /data-testid="terminal-admin-error"/);

  // 5. Active admin override renders amber countdown pill + Revoke button (and hides SANDBOXED)
  const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
  assert.equal(formatAdminOverrideRemaining('2026-12-18T12:04:35.000Z', nowMs), '04:35');
  assert.equal(formatAdminOverrideRemaining(null, nowMs), null);
  assert.equal(formatAdminCooldown(900), '15m');
  assert.equal(formatAdminCooldown(125), '2m 5s');

  const activeOverrideHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-3',
      cluster: 'cka-1',
      initialAdminOverride: {
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:04:35.000Z',
      },
      initialNowMs: nowMs,
    }),
  );
  assert.match(activeOverrideHtml, /data-testid="terminal-admin-active-pill"/);
  assert.match(activeOverrideHtml, /ADMIN OVERRIDE · 04:35/);
  assert.match(activeOverrideHtml, /data-testid="terminal-admin-revoke-button"/);
  assert.equal(activeOverrideHtml.includes('data-testid="terminal-sandbox-pill"'), false);

  // 6. 1008 POLICY_VIOLATION disconnect callout renders exact required message + Reconnect button
  const violationCalloutHtml = renderToStaticMarkup(
    React.createElement(TerminalPolicyDisconnectCallout, {
      reason: 'policy_violation',
      onReconnect: () => {},
    }),
  );
  assert.match(violationCalloutHtml, /data-testid="terminal-policy-disconnect-callout"/);
  assert.match(violationCalloutHtml, /role="alert"/);
  assert.match(violationCalloutHtml, /aria-live="assertive"/);
  assert.match(
    violationCalloutHtml,
    /Terminal disconnected after reaching 5\/5 blocked commands\. Your lab cluster is still running — click Reconnect to open a fresh shell\./,
  );
  assert.match(violationCalloutHtml, /data-testid="terminal-policy-reconnect"/);

  // 7. 1008 ADMIN_UNLOCK_LOCKOUT disconnect callout renders 15-minute lockout message + Reconnect
  const lockoutCalloutHtml = renderToStaticMarkup(
    React.createElement(TerminalPolicyDisconnectCallout, {
      reason: 'admin_lockout',
      onReconnect: () => {},
    }),
  );
  assert.match(lockoutCalloutHtml, /data-testid="terminal-policy-disconnect-callout"/);
  assert.match(lockoutCalloutHtml, /15 minutes/);
  assert.match(lockoutCalloutHtml, /data-testid="terminal-policy-reconnect"/);

  // 8. Standalone modal disables submit during 429 cooldown
  const cooldownModalHtml = renderToStaticMarkup(
    React.createElement(TerminalAdminOverrideModal, {
      modalState: {
        ...createInitialTerminalAdminModalState(),
        open: true,
        cooldownSeconds: 90,
        errorCode: 'ADMIN_UNLOCK_RATE_LIMITED',
      },
      onSubmitPassphrase: async () => false,
      onClose: () => {},
    }),
  );
  assert.match(cooldownModalHtml, /data-testid="terminal-admin-error"/);
  assert.match(cooldownModalHtml, /1m 30s/);
  assert.match(cooldownModalHtml, /data-testid="terminal-admin-submit"[^>]*disabled=""/);
});

test('TSB-EDGE-05: admin override controller clears passphrase immediately on 200, 401, 403, 429, network error, close, reset, and dispose', async () => {
  const intervals = createFakeIntervals();

  // 1. 401 INVALID_ADMIN_PASSPHRASE with remainingAttempts
  {
    let inputVal = 'attempt-value';
    let clearedCount = 0;
    const controller = createTerminalAdminController({
      unlock: async () => {
        throw new ApiRequestError(
          'Invalid admin passphrase',
          401,
          'INVALID_ADMIN_PASSPHRASE',
          undefined,
          2,
        );
      },
      lock: async () => ({ active: false, available: true, expiresAt: null }),
      onPassphraseCleared: () => {
        clearedCount += 1;
      },
    });
    controller.open();
    const ok = await controller.submitPassphrase(inputVal, () => {
      inputVal = '';
    });
    assert.equal(ok, false);
    assert.equal(inputVal, '');
    assert.equal(clearedCount, 1);
    assert.equal(controller.getState().errorCode, 'INVALID_ADMIN_PASSPHRASE');
    assert.equal(controller.getState().remainingAttempts, 2);
    assert.match(controller.getState().errorMessage ?? '', /2 attempts remaining/i);
    controller.dispose();
    assert.equal(clearedCount, 2);
  }

  // 2. 403 ADMIN_OVERRIDE_DISABLED
  {
    let inputVal = 'attempt-value';
    const controller = createTerminalAdminController({
      unlock: async () => {
        throw new ApiRequestError('Disabled', 403, 'ADMIN_OVERRIDE_DISABLED');
      },
      lock: async () => ({ active: false, available: false, expiresAt: null }),
    });
    controller.open();
    const ok = await controller.submitPassphrase(inputVal, () => {
      inputVal = '';
    });
    assert.equal(ok, false);
    assert.equal(inputVal, '');
    assert.equal(controller.getState().errorCode, 'ADMIN_OVERRIDE_DISABLED');
    assert.match(controller.getState().errorMessage ?? '', /disabled/i);
    controller.dispose();
  }

  // 3. 429 ADMIN_UNLOCK_RATE_LIMITED with live 1-second countdown and timer cleanup
  {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'ADMIN_UNLOCK_RATE_LIMITED' }, 429, { 'Retry-After': '3' })) as typeof fetch;

    let inputVal = 'attempt-value';
    const controller = createTerminalAdminController({
      unlock: (p) => unlockTerminalAdminOverride('sess-rl', p, 'http://localhost:5173', {}),
      lock: () => lockTerminalAdminOverride('sess-rl', 'http://localhost:5173', {}),
      setIntervalFn: intervals.setIntervalFn,
      clearIntervalFn: intervals.clearIntervalFn,
    });
    try {
      controller.open();
      const ok = await controller.submitPassphrase(inputVal, () => {
        inputVal = '';
      });
      assert.equal(ok, false);
      assert.equal(inputVal, '');
      assert.equal(controller.getState().cooldownSeconds, 3);
      assert.equal(canSubmitTerminalAdminPassphrase(controller.getState(), 'retry'), false);
      assert.equal(intervals.activeCount(), 1);

      intervals.tick(1);
      assert.equal(controller.getState().cooldownSeconds, 2);
      assert.match(controller.getState().errorMessage ?? '', /2s/);

      intervals.tick(2);
      assert.equal(controller.getState().cooldownSeconds, 0);
      assert.equal(controller.getState().errorMessage, null);
      assert.equal(canSubmitTerminalAdminPassphrase(controller.getState(), 'retry'), true);
      assert.equal(intervals.activeCount(), 0);
    } finally {
      controller.dispose();
      globalThis.fetch = originalFetch;
    }
  }

  // 4. Network error clears passphrase immediately
  {
    let inputVal = 'attempt-value';
    const controller = createTerminalAdminController({
      unlock: async () => {
        throw new TypeError('Failed to fetch');
      },
      lock: async () => ({ active: false, available: true, expiresAt: null }),
    });
    controller.open();
    const ok = await controller.submitPassphrase(inputVal, () => {
      inputVal = '';
    });
    assert.equal(ok, false);
    assert.equal(inputVal, '');
    assert.match(controller.getState().errorMessage ?? '', /unable to verify/i);
    controller.dispose();
  }

  // 5. 200 unlock + revoke updates override state, clears passphrase, and never leaks input into state
  {
    let inputVal = 'ephemeral-test-input';
    const seenStates: TerminalAdminOverrideState[] = [];
    const controller = createTerminalAdminController({
      unlock: async () => ({
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:05:00.000Z',
      }),
      lock: async () => ({
        active: false,
        available: true,
        expiresAt: null,
      }),
      onOverrideChange: (s) => seenStates.push(s),
    });
    controller.open();
    const ok = await controller.submitPassphrase(inputVal, () => {
      inputVal = '';
    });
    assert.equal(ok, true);
    assert.equal(inputVal, '');
    assert.equal(controller.getState().open, false);
    assert.equal(JSON.stringify(controller.getState()).includes('ephemeral-test-input'), false);
    assert.deepEqual(seenStates, [
      { active: true, available: true, expiresAt: '2026-12-18T12:05:00.000Z' },
    ]);

    const revoked = await controller.revoke();
    assert.equal(revoked, true);
    assert.deepEqual(seenStates[1], { active: false, available: true, expiresAt: null });

    // Close and reset also fire onPassphraseCleared immediately
    let closeCleared = false;
    controller.open();
    controller.close(() => {
      closeCleared = true;
    });
    assert.equal(closeCleared, true);

    let resetCleared = false;
    controller.reset(() => {
      resetCleared = true;
    });
    assert.equal(resetCleared, true);

    let disposeCleared = false;
    controller.dispose(() => {
      disposeCleared = true;
    });
    assert.equal(disposeCleared, true);
  }
});

test('secret & XSS hygiene: zero dangerouslySetInnerHTML, zero VITE_TERMINAL_ADMIN_* vars, zero storage/cookie/URL writes', async () => {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const allWebFiles = collectFiles(webRoot);
  const currentTestFile = fileURLToPath(import.meta.url);

  for (const file of allWebFiles) {
    if (file === currentTestFile) continue;
    if (!/\.(ts|tsx|js|jsx|mjs|cjs|json|html|css)$/.test(file)) continue;
    const content = readFileSync(file, 'utf8');
    assert.equal(
      content.includes('VITE_TERMINAL_ADMIN_'),
      false,
      `Forbidden VITE_TERMINAL_ADMIN_* env var found in ${path.relative(webRoot, file)}`,
    );
    if (file.startsWith(path.join(webRoot, 'src'))) {
      assert.equal(
        content.includes('dangerouslySetInnerHTML'),
        false,
        `Forbidden dangerouslySetInnerHTML found in ${path.relative(webRoot, file)}`,
      );
    }
  }

  for (const rel of ['src/lib/terminalPolicy.ts', 'src/components/TerminalPane.tsx']) {
    const content = readFileSync(path.join(webRoot, rel), 'utf8');
    for (const forbidden of [
      'localStorage',
      'sessionStorage',
      'document.cookie',
      'dangerouslySetInnerHTML',
      'window.location',
      'history.pushState',
      'history.replaceState',
    ]) {
      assert.equal(
        content.includes(forbidden),
        false,
        `${rel} must not reference ${forbidden}`,
      );
    }
  }

  // Runtime check: admin override controller makes zero storage/cookie mutations during full lifecycle
  let storageWrites = 0;
  let cookieWrites = 0;
  const originalLocal = globalThis.localStorage;
  const originalSession = globalThis.sessionStorage;
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      setItem: () => {
        storageWrites += 1;
      },
      removeItem: () => {
        storageWrites += 1;
      },
    },
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      setItem: () => {
        storageWrites += 1;
      },
      removeItem: () => {
        storageWrites += 1;
      },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get cookie() {
        return '';
      },
      set cookie(_val: string) {
        cookieWrites += 1;
      },
    },
  });

  const controller = createTerminalAdminController({
    unlock: async () => ({ active: true, available: true, expiresAt: '2026-12-18T12:05:00.000Z' }),
    lock: async () => ({ active: false, available: true, expiresAt: null }),
  });

  try {
    controller.open();
    await controller.submitPassphrase('ephemeral-input');
    await controller.revoke();
    assert.equal(storageWrites, 0);
    assert.equal(cookieWrites, 0);
  } finally {
    controller.dispose();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalLocal });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: originalSession });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument });
  }
});

test('P1-1: resolveEffectiveAdminOverride auto-expires past expiresAt and SSR restores SANDBOXED + Admin Override trigger', () => {
  const expiresAt = '2026-12-18T12:05:00.000Z';
  const expiryMs = Date.parse(expiresAt);
  const activeState: TerminalAdminOverrideState = {
    active: true,
    available: true,
    expiresAt,
  };

  // Before expiry: remains active
  assert.deepEqual(resolveEffectiveAdminOverride(activeState, expiryMs - 1000), activeState);

  // At exact expiry and past expiry: auto-transitions to inactive with expiresAt: null
  assert.deepEqual(resolveEffectiveAdminOverride(activeState, expiryMs), {
    active: false,
    available: true,
    expiresAt: null,
  });
  assert.deepEqual(resolveEffectiveAdminOverride(activeState, expiryMs + 65_000), {
    active: false,
    available: true,
    expiresAt: null,
  });

  // Active without expiresAt stays active (renders ADMIN OVERRIDE ACTIVE)
  const noExpiryState: TerminalAdminOverrideState = {
    active: true,
    available: true,
    expiresAt: null,
  };
  assert.deepEqual(resolveEffectiveAdminOverride(noExpiryState, expiryMs + 65_000), noExpiryState);

  // SSR render past expiresAt must NOT show terminal-admin-active-pill or 00:00; restores SANDBOXED + Admin Override trigger
  const expiredHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-expired',
      cluster: 'cka-1',
      initialAdminOverride: activeState,
      initialNowMs: expiryMs + 65_000,
    }),
  );
  assert.equal(expiredHtml.includes('data-testid="terminal-admin-active-pill"'), false);
  assert.equal(expiredHtml.includes('00:00'), false);
  assert.match(expiredHtml, /data-testid="terminal-sandbox-pill"/);
  assert.match(expiredHtml, /SANDBOXED/);
  assert.match(expiredHtml, /data-testid="terminal-admin-trigger"/);
});

test('P1-2: warning policy notices never mutate or reset accumulated blocked strike counts', () => {
  const blocked1: TerminalPolicyNotice = {
    severity: 'blocked',
    code: 'HOST_POWER_CONTROL',
    commandPreview: 'reboot',
    message: 'Blocked.',
    strikes: 1,
    maxStrikes: 5,
    timestamp: '2026-12-18T12:00:00Z',
  };
  const blocked2: TerminalPolicyNotice = {
    ...blocked1,
    strikes: 2,
    timestamp: '2026-12-18T12:00:10Z',
  };
  const warningZero: TerminalPolicyNotice = {
    severity: 'warning',
    code: 'NODE_TOOL_ON_WORKSTATION',
    commandPreview: 'systemctl status kubelet',
    message: 'SSH into a cluster node first.',
    strikes: 0,
    maxStrikes: 5,
    timestamp: '2026-12-18T12:00:20Z',
  };
  const warningNonZero: TerminalPolicyNotice = {
    ...warningZero,
    strikes: 4,
    maxStrikes: 9,
  };

  const after1 = applyPolicyNoticeToStrikeCount(0, 5, blocked1);
  assert.deepEqual(after1, { strikes: 1, maxStrikes: 5 });

  const after2 = applyPolicyNoticeToStrikeCount(after1.strikes, after1.maxStrikes, blocked2);
  assert.deepEqual(after2, { strikes: 2, maxStrikes: 5 });

  // Followed by warning (strikes: 0 or strikes: 4) -> preserves 2/5 unchanged
  assert.deepEqual(
    applyPolicyNoticeToStrikeCount(after2.strikes, after2.maxStrikes, warningZero),
    { strikes: 2, maxStrikes: 5 },
  );
  assert.deepEqual(
    applyPolicyNoticeToStrikeCount(after2.strikes, after2.maxStrikes, warningNonZero),
    { strikes: 2, maxStrikes: 5 },
  );

  // SSR render with initialStrikes={2} + warning notice simultaneously shows WORKSTATION TIP · 0 Strikes and 2/5 strikes
  const combinedHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-warn-strikes',
      cluster: 'cka-1',
      initialStrikes: 2,
      initialPolicyNotice: warningZero,
    }),
  );
  assert.match(combinedHtml, /data-testid="terminal-policy-banner"/);
  assert.match(combinedHtml, /data-severity="warning"/);
  assert.match(combinedHtml, /WORKSTATION TIP · 0 Strikes/);
  assert.match(combinedHtml, /data-testid="terminal-strikes-pill"/);
  assert.match(combinedHtml, /2\/5 strikes/);

  // SSR render with warning notice alone initializes strikes to 0 (even if payload carries non-zero strikes) and omits strikes pill
  const warningOnlyHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-warn-only',
      cluster: 'cka-1',
      initialPolicyNotice: warningNonZero,
    }),
  );
  assert.match(warningOnlyHtml, /WORKSTATION TIP · 0 Strikes/);
  assert.equal(warningOnlyHtml.includes('data-testid="terminal-strikes-pill"'), false);
});

test('P2-1: policy_locked status badge renders high-contrast WCAG AA bg-red-800 text-red-50 styling', () => {
  const lockedHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-locked',
      cluster: 'cka-1',
      initialPolicyDisconnect: 'policy_violation',
    }),
  );
  assert.match(
    lockedHtml,
    /class="[^"]*border border-red-500\/50 bg-red-800 text-red-50[^"]*">restricted<\/span>/,
  );
});

test('P3-1: policy disconnect unconditionally closes an open TerminalAdminController and clears passphrase state for all reasons', () => {
  for (const reason of ['policy_violation', 'admin_lockout'] as const) {
    let passphraseBox = 'in-progress-input';
    let defaultClearedCount = 0;
    const controller = createTerminalAdminController({
      unlock: async () => ({ active: true, available: true, expiresAt: null }),
      lock: async () => ({ active: false, available: true, expiresAt: null }),
      onPassphraseCleared: () => {
        defaultClearedCount += 1;
      },
    });

    controller.open();
    assert.equal(controller.getState().open, true);

    closeAdminModalOnPolicyDisconnect(reason, controller, () => {
      passphraseBox = '';
    });

    assert.equal(controller.getState().open, false, `Modal must close on ${reason}`);
    assert.equal(passphraseBox, '', `Passphrase must clear on ${reason}`);
    assert.equal(defaultClearedCount, 1);
    controller.dispose();
  }
});

function findReactElement(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
): React.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findReactElement(child, predicate);
      if (match) return match;
    }
    return null;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) return node;
    return findReactElement(node.props.children as React.ReactNode, predicate);
  }
  return null;
}

test('Proactive restriction info banner renders by default when sessionId is present and hides when sessionId is null', () => {
  const expectedBadge = 'SANDBOXED TERMINAL · CKA POLICY';
  const expectedCopy =
    'Allowed: kubectl, helm, etcdctl, jq, and ssh control-plane / worker (kubeadm, crictl, systemctl). Restricted: docker/kind, host/network/IMDS escape, power, and raw disk commands (5 blocked attempts lock terminal).';

  const openHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-open-default',
      cluster: 'cka-1',
    }),
  );

  // Outer container attributes & accessible region landmark
  assert.match(openHtml, /data-testid="terminal-restriction-info-banner"/);
  assert.match(openHtml, /role="region"/);
  assert.match(openHtml, /aria-label="Terminal sandbox command restrictions"/);
  assert.match(openHtml, /border-l-4 border-l-emerald-500/);
  assert.match(openHtml, /bg-ink-2/);

  // Opaque high-contrast badge & exact learner guidance copy
  assert.match(openHtml, /border border-emerald-500\/50 bg-emerald-900/);
  assert.match(openHtml, /text-emerald-50/);
  assert.equal(openHtml.includes(expectedBadge), true);
  assert.equal(openHtml.includes(expectedCopy), true);

  // Dismiss button attributes & label
  assert.match(openHtml, /data-testid="terminal-restriction-info-dismiss"/);
  assert.match(openHtml, /aria-label="Dismiss terminal sandbox command restrictions"/);
  assert.match(
    openHtml,
    /<button[^>]*type="button"[^>]*data-testid="terminal-restriction-info-dismiss"[^>]*>Dismiss<\/button>/,
  );

  // Upgraded high-contrast opaque header SANDBOXED pill
  assert.match(
    openHtml,
    /data-testid="terminal-sandbox-pill"[^>]*class="[^"]*border border-emerald-500\/40 bg-emerald-950[^"]*text-emerald-100[^"]*"/,
  );

  // Rendered above the xterm host container (and no policy banner stacked)
  assert.equal(openHtml.includes('data-testid="terminal-policy-banner"'), false);

  // When sessionId is null, render 0 info banners
  const nullSessionHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: null,
      cluster: null,
    }),
  );
  assert.equal(nullSessionHtml.includes('data-testid="terminal-restriction-info-banner"'), false);
  assert.equal(nullSessionHtml.includes('data-testid="terminal-restriction-info-dismiss"'), false);
});

test('Proactive restriction info banner dismisses per session and resets on sessionId change or reconnect', () => {
  // 1. Clicking dismiss button in TerminalRestrictionInfoBanner fires onDismiss callback
  let dismissClicks = 0;
  const tree = TerminalRestrictionInfoBanner({
    onDismiss: () => {
      dismissClicks += 1;
    },
  });
  const dismissButton = findReactElement(
    tree,
    (el) => el.type === 'button' && el.props['data-testid'] === 'terminal-restriction-info-dismiss',
  );
  assert.ok(dismissButton, 'Expected dismiss button in TerminalRestrictionInfoBanner');
  assert.equal(dismissButton.props.type, 'button');
  assert.equal(
    dismissButton.props['aria-label'],
    'Dismiss terminal sandbox command restrictions',
  );
  (dismissButton.props.onClick as () => void)();
  assert.equal(dismissClicks, 1);

  // 2. Dismissing hides banner for current session; sessionId change and reconnect reset to visible
  let dismissed = false;
  assert.equal(
    shouldShowTerminalRestrictionInfoBanner({
      sessionId: 'sess-a',
      infoBannerDismissed: dismissed,
      showBanner: false,
      adminOverrideActive: false,
      policyDisconnect: null,
    }),
    true,
  );

  dismissed = nextInfoBannerDismissedState(dismissed, 'dismiss');
  assert.equal(dismissed, true);
  assert.equal(
    shouldShowTerminalRestrictionInfoBanner({
      sessionId: 'sess-a',
      infoBannerDismissed: dismissed,
      showBanner: false,
      adminOverrideActive: false,
      policyDisconnect: null,
    }),
    false,
  );

  // SSR render when dismissed omits the proactive banner
  const dismissedHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-a',
      cluster: 'cka-1',
      initialInfoBannerDismissed: true,
    }),
  );
  assert.equal(dismissedHtml.includes('data-testid="terminal-restriction-info-banner"'), false);

  // Changing sessionId resets dismissed -> false so banner re-appears
  dismissed = nextInfoBannerDismissedState(dismissed, 'session_change');
  assert.equal(dismissed, false);
  assert.equal(
    shouldShowTerminalRestrictionInfoBanner({
      sessionId: 'sess-b',
      infoBannerDismissed: dismissed,
      showBanner: false,
      adminOverrideActive: false,
      policyDisconnect: null,
    }),
    true,
  );

  // Dismiss again, then policy reconnect resets dismissed -> false
  dismissed = nextInfoBannerDismissedState(dismissed, 'dismiss');
  assert.equal(dismissed, true);
  dismissed = nextInfoBannerDismissedState(dismissed, 'reconnect');
  assert.equal(dismissed, false);
  assert.equal(
    shouldShowTerminalRestrictionInfoBanner({
      sessionId: 'sess-b',
      infoBannerDismissed: dismissed,
      showBanner: false,
      adminOverrideActive: false,
      policyDisconnect: null,
    }),
    true,
  );
});

test('Proactive restriction info banner never double-stacks with policy banner, active admin override, or policy disconnect', () => {
  const blockedNotice: TerminalPolicyNotice = {
    severity: 'blocked',
    code: 'DOCKER_CLI_BLOCKED',
    commandPreview: 'docker ps',
    message: 'Docker CLI commands are disabled in the CKA sandbox.',
    strikes: 1,
    maxStrikes: 5,
    timestamp: '2026-12-18T12:00:00Z',
  };
  const warningNotice: TerminalPolicyNotice = {
    severity: 'warning',
    code: 'NODE_TOOL_ON_WORKSTATION',
    commandPreview: 'crictl ps',
    message: 'SSH into a cluster node first.',
    strikes: 0,
    maxStrikes: 5,
    timestamp: '2026-12-18T12:01:00Z',
  };

  // 1. Active blocked policy notice replaces info banner
  const blockedHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-blocked',
      cluster: 'cka-1',
      initialPolicyNotice: blockedNotice,
    }),
  );
  assert.match(blockedHtml, /data-testid="terminal-policy-banner"/);
  assert.equal(blockedHtml.includes('data-testid="terminal-restriction-info-banner"'), false);

  // 2. Active warning policy notice replaces info banner
  const warningHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-warning',
      cluster: 'cka-1',
      initialPolicyNotice: warningNotice,
    }),
  );
  assert.match(warningHtml, /data-testid="terminal-policy-banner"/);
  assert.equal(warningHtml.includes('data-testid="terminal-restriction-info-banner"'), false);

  // 3. Active admin override suppresses info banner
  const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
  const overrideHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-override',
      cluster: 'cka-1',
      initialAdminOverride: {
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:05:00.000Z',
      },
      initialNowMs: nowMs,
    }),
  );
  assert.match(overrideHtml, /data-testid="terminal-admin-active-pill"/);
  assert.equal(overrideHtml.includes('data-testid="terminal-restriction-info-banner"'), false);

  // 4. Expired admin override restores info banner automatically
  const expiredOverrideHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-override-expired',
      cluster: 'cka-1',
      initialAdminOverride: {
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:05:00.000Z',
      },
      initialNowMs: Date.parse('2026-12-18T12:06:00.000Z'),
    }),
  );
  assert.equal(expiredOverrideHtml.includes('data-testid="terminal-admin-active-pill"'), false);
  assert.match(expiredOverrideHtml, /data-testid="terminal-restriction-info-banner"/);

  // 5. Policy disconnect (both reasons) suppresses info banner
  for (const reason of ['policy_violation', 'admin_lockout'] as const) {
    const disconnectHtml = renderToStaticMarkup(
      React.createElement(TerminalPane, {
        sessionId: `sess-disconnect-${reason}`,
        cluster: 'cka-1',
        initialPolicyDisconnect: reason,
      }),
    );
    assert.match(disconnectHtml, /data-testid="terminal-policy-disconnect-callout"/);
    assert.equal(
      disconnectHtml.includes('data-testid="terminal-restriction-info-banner"'),
      false,
      `Info banner must be suppressed during ${reason}`,
    );
  }
});
