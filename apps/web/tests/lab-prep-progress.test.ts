import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  advanceLabPrepSnapshot,
  computeLabPrepSnapshot,
  computeWeightedOverallPercent,
  formatElapsedSeconds,
  IN_FLIGHT_ITEM_CAP_PERCENT,
  IN_FLIGHT_OVERALL_CAP_PERCENT,
  LAB_PREP_WEIGHTS,
  type LabPrepSnapshot,
} from '../src/lib/labPrepProgress.ts';
import { scaledPrepPercent, scaledStepPercent } from '../src/lib/prepProgress.ts';
import type { ExamPrepWire, SessionView } from '../src/lib/types.ts';

// Enable importing .tsx components directly under node --experimental-strip-types
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      return {
        format: 'json',
        source: readFileSync(fileURLToPath(url), 'utf8'),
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

const { LabPrepDialog } = await import('../src/components/LabPrepDialog.tsx');
const { PrepScreen } = await import('../src/screens/PrepScreen.tsx');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, '..', 'src');

function parseHexColor(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  assert.match(clean, /^[0-9a-fA-F]{6}$/, `Expected 6-digit hex color, got: ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexColor(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssTokens(cssBlock: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  const re = /(--color-[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cssBlock)) !== null) {
    tokens[match[1]] = match[2];
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// 1. Per-item percentage scaling across provisioning -> hydrating -> ready
// ---------------------------------------------------------------------------

test('LAB_PREP_WEIGHTS sums to exactly 100', () => {
  const sum = Object.values(LAB_PREP_WEIGHTS).reduce((acc, w) => acc + w, 0);
  assert.equal(sum, 100);
});

test('per-item percentages scale 0% -> 100% in order across provisioning, hydrating, and ready phases', () => {
  const target = { kind: 'lab' as const, labNumber: 10 };

  // Early stage 1: cluster active, others pending at 0%
  const t0 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 0 });
  assert.equal(t0.title, 'Preparing Lab 10');
  assert.equal(t0.activeItemId, 'cluster');
  assert.deepEqual(
    t0.items.map((i) => [i.id, i.status, i.percent > 0]),
    [
      ['cluster', 'active', true],
      ['sandbox', 'pending', false],
      ['manifests', 'pending', false],
      ['session', 'pending', false],
    ],
  );
  assert.ok(t0.items[0].percent >= 1 && t0.items[0].percent <= 99);
  assert.equal(t0.overallPercent, computeWeightedOverallPercent(t0.items, 'provisioning'));

  // Mid stage 1: cluster progresses further
  const t900 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 900 });
  assert.equal(t900.activeItemId, 'cluster');
  assert.ok(t900.items[0].percent > t0.items[0].percent);
  assert.equal(t900.overallPercent, computeWeightedOverallPercent(t900.items, 'provisioning'));

  // Stage 2: cluster 100% done, sandbox active, manifests & session 0%
  const t2400 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 2400 });
  assert.equal(t2400.activeItemId, 'sandbox');
  assert.equal(t2400.items[0].status, 'done');
  assert.equal(t2400.items[0].percent, 100);
  assert.equal(t2400.items[1].status, 'active');
  assert.ok(t2400.items[1].percent >= 1 && t2400.items[1].percent <= 99);
  assert.equal(t2400.items[2].status, 'pending');
  assert.equal(t2400.items[2].percent, 0);
  assert.equal(t2400.items[3].status, 'pending');
  assert.equal(t2400.items[3].percent, 0);
  assert.equal(t2400.overallPercent, computeWeightedOverallPercent(t2400.items, 'provisioning'));

  // Stage 3: cluster & sandbox 100% done, manifests active, session 0%
  const t6000 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 6000 });
  assert.equal(t6000.activeItemId, 'manifests');
  assert.equal(t6000.items[0].percent, 100);
  assert.equal(t6000.items[1].percent, 100);
  assert.equal(t6000.items[2].status, 'active');
  assert.ok(t6000.items[2].percent > 4 && t6000.items[2].percent <= IN_FLIGHT_ITEM_CAP_PERCENT);
  assert.equal(t6000.items[3].status, 'pending');
  assert.equal(t6000.items[3].percent, 0);
  assert.equal(t6000.overallPercent, computeWeightedOverallPercent(t6000.items, 'provisioning'));

  // Hydrating phase: items 1-3 snap to 100% done, session item scales active
  const hyd = computeLabPrepSnapshot({
    target,
    phase: 'hydrating',
    elapsedMs: 6500,
    hydratingElapsedMs: 300,
  });
  assert.equal(hyd.activeItemId, 'session');
  assert.equal(hyd.items[0].percent, 100);
  assert.equal(hyd.items[1].percent, 100);
  assert.equal(hyd.items[2].percent, 100);
  assert.equal(hyd.items[3].status, 'active');
  assert.ok(hyd.items[3].percent >= 35 && hyd.items[3].percent <= 95);
  assert.ok(hyd.overallPercent >= 90 && hyd.overallPercent <= 99);

  // Ready phase: every item and overall snap to 100%
  const ready = computeLabPrepSnapshot({ target, phase: 'ready', elapsedMs: 7000 });
  assert.equal(ready.activeItemId, null);
  assert.equal(ready.overallPercent, 100);
  for (const item of ready.items) {
    assert.equal(item.status, 'done');
    assert.equal(item.percent, 100);
  }
});

test('incorporates server-side SessionView.prep step progress cleanly when provided', () => {
  const serverPrep: ExamPrepWire = {
    status: 'running',
    startedAt: '2026-12-19T12:00:00.000Z',
    finishedAt: null,
    ok: null,
    steps: [
      { questionNumber: 1, title: 'Create RBAC clusterrole', status: 'ok' },
      { questionNumber: 2, title: 'Repair kube-apiserver manifest', status: 'running' },
      { questionNumber: 3, title: 'Expose ingress service', status: 'pending' },
      { questionNumber: 4, title: 'Configure PV claim', status: 'pending' },
    ],
  };

  const snap = computeLabPrepSnapshot({
    target: { kind: 'lab', labNumber: 7 },
    phase: 'provisioning',
    elapsedMs: 2000,
    serverPrep,
  });

  assert.equal(snap.items[0].percent, 100);
  assert.equal(snap.items[1].percent, 100);
  assert.equal(snap.items[2].status, 'active');
  assert.ok(snap.items[2].percent >= 25 && snap.items[2].percent <= IN_FLIGHT_ITEM_CAP_PERCENT);
  assert.match(snap.activeDetail, /Q2: Repair kube-apiserver manifest/);
  assert.equal(snap.items[3].percent, 0);
  assert.ok(snap.overallPercent < 95);
});

// ---------------------------------------------------------------------------
// 2. Asymptotic in-flight cap on long cold kind boots
// ---------------------------------------------------------------------------

test('asymptotic in-flight cap keeps advancing smoothly on cold boots without hitting 100% prematurely', () => {
  const target = { kind: 'lab' as const, labNumber: 10 };
  const s5 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 5_000 });
  const s15 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 15_000 });
  const s30 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 30_000 });
  const s120 = computeLabPrepSnapshot({ target, phase: 'provisioning', elapsedMs: 120_000 });

  assert.ok(s15.items[2].percent > s5.items[2].percent);
  assert.ok(s30.items[2].percent > s15.items[2].percent);
  assert.ok(s120.items[2].percent >= s30.items[2].percent);
  assert.ok(s120.items[2].percent <= IN_FLIGHT_ITEM_CAP_PERCENT);
  assert.ok(s30.overallPercent < 95);
  assert.ok(s120.overallPercent <= IN_FLIGHT_OVERALL_CAP_PERCENT);
  assert.ok(s120.overallPercent < 95);
});

// ---------------------------------------------------------------------------
// 3. Monotonicity & malformed input resilience
// ---------------------------------------------------------------------------

test('advanceLabPrepSnapshot enforces strict monotonicity and resists NaN, negative, or regressive inputs', () => {
  const target = { kind: 'plan-path' as const };
  let snap: LabPrepSnapshot | null = null;

  const sequence: Array<{ phase: 'provisioning' | 'hydrating' | 'ready'; elapsedMs: number }> = [
    { phase: 'provisioning', elapsedMs: -500 },
    { phase: 'provisioning', elapsedMs: Number.NaN },
    { phase: 'provisioning', elapsedMs: 1200 },
    { phase: 'provisioning', elapsedMs: 400 }, // regressive elapsedMs
    { phase: 'provisioning', elapsedMs: 4500 },
    { phase: 'provisioning', elapsedMs: -100 }, // regressive negative
    { phase: 'provisioning', elapsedMs: Number.POSITIVE_INFINITY },
    { phase: 'hydrating', elapsedMs: 5000 },
    { phase: 'provisioning', elapsedMs: 100 }, // regressive phase
    { phase: 'ready', elapsedMs: 5500 },
  ];

  for (const step of sequence) {
    const next = advanceLabPrepSnapshot(snap, {
      target,
      phase: step.phase,
      elapsedMs: step.elapsedMs,
    });

    assert.ok(Number.isFinite(next.overallPercent), 'overallPercent must be finite');
    assert.ok(next.overallPercent >= 0 && next.overallPercent <= 100);
    assert.ok(Number.isFinite(next.elapsedMs) && next.elapsedMs >= 0);

    if (snap) {
      assert.ok(
        next.overallPercent >= snap.overallPercent,
        `overallPercent regressed from ${snap.overallPercent} to ${next.overallPercent}`,
      );
      assert.ok(next.elapsedMs >= snap.elapsedMs, 'elapsedMs must not regress');
      for (let i = 0; i < next.items.length; i += 1) {
        assert.ok(Number.isFinite(next.items[i].percent));
        assert.ok(
          next.items[i].percent >= snap.items[i].percent,
          `item ${next.items[i].id} regressed from ${snap.items[i].percent} to ${next.items[i].percent}`,
        );
      }
    }
    snap = next;
  }

  assert.equal(snap?.overallPercent, 100);
});

test('formatElapsedSeconds handles normal, malformed, and minute-scale durations', () => {
  assert.equal(formatElapsedSeconds(0), '0.0s');
  assert.equal(formatElapsedSeconds(1400), '1.4s');
  assert.equal(formatElapsedSeconds(-250), '0.0s');
  assert.equal(formatElapsedSeconds(Number.NaN), '0.0s');
  assert.equal(formatElapsedSeconds(64_000), '1m 04s');
});

test('scaledStepPercent and scaledPrepPercent scale mock-exam running steps smoothly', () => {
  assert.equal(scaledStepPercent('pending', 5000), 0);
  assert.equal(scaledStepPercent('ok', 0), 100);
  assert.equal(scaledStepPercent('failed', 0), 100);
  const r0 = scaledStepPercent('running', 0);
  const r4 = scaledStepPercent('running', 4500);
  const r60 = scaledStepPercent('running', 60_000);
  assert.ok(r0 >= 1 && r0 < r4);
  assert.ok(r4 < r60 && r60 <= IN_FLIGHT_ITEM_CAP_PERCENT);

  const overall = scaledPrepPercent(
    [
      { questionNumber: 1, title: 'Q1', status: 'ok' },
      { questionNumber: 2, title: 'Q2', status: 'running' },
      { questionNumber: 3, title: 'Q3', status: 'pending' },
      { questionNumber: 4, title: 'Q4', status: 'pending' },
    ],
    4500,
  );
  assert.ok(overall > 25 && overall < 50);
});

// ---------------------------------------------------------------------------
// 4. SSR markup regression tests for LabPrepDialog & PrepScreen
// ---------------------------------------------------------------------------

test('LabPrepDialog SSR renders compact itemized progress markup for Lab 10', () => {
  const snapshot = computeLabPrepSnapshot({
    target: { kind: 'lab', labNumber: 10 },
    phase: 'provisioning',
    elapsedMs: 6000,
  });

  const html = renderToStaticMarkup(
    React.createElement(LabPrepDialog, {
      target: { kind: 'lab', labNumber: 10 },
      phase: 'provisioning',
      initialSnapshot: snapshot,
    }),
  );

  // Core dialog semantics, testid & compact width
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /aria-labelledby="lab-prep-dialog-title"/);
  assert.match(html, /data-testid="lab-prep-dialog"/);
  assert.match(html, /max-w-sm/);
  assert.match(html, /id="lab-prep-dialog-title"[^>]*>Preparing Lab 10</);

  // Elapsed & overall percentage
  assert.match(html, /data-testid="lab-prep-elapsed"[^>]*>6\.0s</);
  assert.match(
    html,
    new RegExp(`data-testid="lab-prep-overall-percent"[^>]*>${snapshot.overallPercent}%<`),
  );

  // Overall progressbar ARIA
  assert.match(html, /role="progressbar"/);
  assert.match(html, /aria-label="Overall lab preparation progress"/);
  assert.match(html, /aria-valuemin="0"/);
  assert.match(html, /aria-valuemax="100"/);
  assert.match(html, new RegExp(`aria-valuenow="${snapshot.overallPercent}"`));
  assert.match(html, /data-testid="lab-prep-overall-bar"/);

  // Live active step subtitle
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /data-testid="lab-prep-active-step"[^>]*>Applying Lab 10 resources &amp; task fixtures…</);

  // Itemized per-item rows, statuses, scaled bars & percentages
  assert.match(html, /role="list"/);
  assert.match(html, /data-testid="lab-prep-items"/);
  for (const item of snapshot.items) {
    assert.match(html, new RegExp(`data-testid="lab-prep-item-${item.id}"`));
    assert.match(html, new RegExp(`data-testid="lab-prep-item-${item.id}"[^>]*data-status="${item.status}"`));
    assert.match(
      html,
      new RegExp(`data-testid="lab-prep-item-bar-${item.id}"[^>]*style="width:${item.percent}%"`),
    );
    assert.match(
      html,
      new RegExp(`data-testid="lab-prep-item-percent-${item.id}"[^>]*>${item.percent}%<`),
    );
  }
});

test('LabPrepDialog SSR renders compact itemized progress markup for Learning Path', () => {
  const snapshot = computeLabPrepSnapshot({
    target: { kind: 'plan-path' },
    phase: 'hydrating',
    elapsedMs: 4200,
    hydratingElapsedMs: 250,
  });

  const html = renderToStaticMarkup(
    React.createElement(LabPrepDialog, {
      target: { kind: 'plan-path' },
      phase: 'hydrating',
      initialSnapshot: snapshot,
    }),
  );

  assert.match(html, /id="lab-prep-dialog-title"[^>]*>Preparing Learning Path</);
  assert.match(html, /Learning Path manifests &amp; fixtures/);
  assert.match(html, /data-testid="lab-prep-item-manifests"[^>]*data-status="done"/);
  assert.match(html, /data-testid="lab-prep-item-session"[^>]*data-status="active"/);
  assert.match(html, /data-testid="lab-prep-elapsed"[^>]*>4\.2s</);
});

test('PrepScreen SSR preserves all existing testids while rendering compact per-item scaled bars', () => {
  const session: SessionView = {
    id: 'sess-prep-1',
    cluster: 'cka-sess-prep-1',
    context: 'kind-cka-sess-prep-1',
    createdAt: '2026-12-19T12:00:00.000Z',
    exam: null,
    prep: {
      status: 'running',
      startedAt: '2026-12-19T12:00:00.000Z',
      finishedAt: null,
      ok: null,
      steps: [
        { questionNumber: 1, title: 'RBAC setup', status: 'ok' },
        { questionNumber: 2, title: 'ETCD snapshot', status: 'running' },
        { questionNumber: 3, title: 'NetworkPolicy', status: 'pending' },
      ],
    },
    exerciseNumber: null,
  };

  const html = renderToStaticMarkup(
    React.createElement(PrepScreen, {
      session,
      exam: null,
      prep: session.prep,
      onRefresh: () => undefined,
      onEnter: () => undefined,
      onBack: () => undefined,
    }),
  );

  assert.match(html, /data-testid="prep-percent"/);
  assert.match(html, /data-testid="prep-progress"[^>]*>1 \/ 3 prepared</);
  assert.match(html, /data-testid="prep-current"/);
  assert.match(html, /data-testid="prep-details-toggle"/);
  assert.match(html, /data-testid="prep-step"/);
  assert.match(html, /data-testid="prep-step-bar-1"[^>]*style="width:100%"/);
  assert.match(html, /data-testid="prep-step-bar-2"[^>]*style="width:[1-9][0-9]?%"/);
  assert.match(html, /data-testid="prep-step-bar-3"[^>]*style="width:0%"/);
  assert.match(html, /data-testid="enter-exam"/);
  assert.match(html, /data-testid="prep-back-home"/);
});

test('LabPrepDialog and labPrepProgress source files contain zero dangerouslySetInnerHTML or innerHTML', () => {
  for (const rel of ['components/LabPrepDialog.tsx', 'lib/labPrepProgress.ts', 'screens/PrepScreen.tsx']) {
    const src = readFileSync(join(WEB_SRC, rel), 'utf8');
    assert.doesNotMatch(src, /dangerouslySetInnerHTML/, `${rel} must not use dangerouslySetInnerHTML`);
    assert.doesNotMatch(src, /\.innerHTML\b/, `${rel} must not use innerHTML`);
  }
});

// ---------------------------------------------------------------------------
// 5. WCAG AA (>= 4.5:1) contrast verification for dark and light themes
// ---------------------------------------------------------------------------

test('LabPrepDialog theme token pairs satisfy WCAG AA (>= 4.5:1) in both dark and light modes', () => {
  const css = readFileSync(join(WEB_SRC, 'styles.css'), 'utf8');
  const darkBlockMatch = css.match(/@theme\s*\{([\s\S]*?)\n\}/);
  const lightBlockMatch = css.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
  assert.ok(darkBlockMatch, 'Expected @theme dark token block in styles.css');
  assert.ok(lightBlockMatch, 'Expected :root[data-theme="light"] token block in styles.css');

  const darkTokens = extractCssTokens(darkBlockMatch[1]);
  const lightTokens = { ...darkTokens, ...extractCssTokens(lightBlockMatch[1]) };

  const requiredPairs: Array<{ label: string; fg: string; bg: string }> = [
    { label: 'primary title & active item label on card (inv/ink-2)', fg: '--color-inv', bg: '--color-ink-2' },
    { label: 'active item label & percent on active row (inv/ink-3)', fg: '--color-inv', bg: '--color-ink-3' },
    { label: 'subtitle, elapsed & pending labels on card (inv-muted/ink-2)', fg: '--color-inv-muted', bg: '--color-ink-2' },
    { label: 'muted text on active row surface (inv-muted/ink-3)', fg: '--color-inv-muted', bg: '--color-ink-3' },
    { label: 'K8s badge label on green badge (ink/green)', fg: '--color-ink', bg: '--color-green' },
    { label: 'status accent green on card (green/ink-2)', fg: '--color-green', bg: '--color-ink-2' },
  ];

  for (const [themeName, tokens] of [
    ['dark', darkTokens],
    ['light', lightTokens],
  ] as const) {
    for (const pair of requiredPairs) {
      const fg = tokens[pair.fg];
      const bg = tokens[pair.bg];
      assert.ok(fg && bg, `Missing token ${pair.fg} or ${pair.bg} in ${themeName} theme`);
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `WCAG AA failed in ${themeName} mode for ${pair.label} (${fg} on ${bg}): ${ratio.toFixed(2)}:1 < 4.5:1`,
      );
    }
  }
});

test('PrepScreen step rows lock solid bg-ink across all statuses and satisfy WCAG AA (>= 4.5:1) for caution & critical badges', () => {
  const session: SessionView = {
    id: 'sess-prep-wcag',
    cluster: 'cka-sess-prep-wcag',
    context: 'kind-cka-sess-prep-wcag',
    createdAt: '2026-12-19T12:00:00.000Z',
    exam: null,
    prep: {
      status: 'running',
      startedAt: '2026-12-19T12:00:00.000Z',
      finishedAt: null,
      ok: null,
      steps: [
        { questionNumber: 1, title: 'RBAC setup', status: 'ok' },
        { questionNumber: 2, title: 'ETCD snapshot', status: 'running' },
        { questionNumber: 3, title: 'Broken manifest', status: 'failed', error: 'kubectl apply exited 1' },
        { questionNumber: 4, title: 'NetworkPolicy', status: 'pending' },
      ],
    },
    exerciseNumber: null,
  };

  const html = renderToStaticMarkup(
    React.createElement(PrepScreen, {
      session,
      exam: null,
      prep: session.prep,
      onRefresh: () => undefined,
      onEnter: () => undefined,
      onBack: () => undefined,
    }),
  );

  // Every [data-testid="prep-step"] row across ok, running, failed (with error), and pending uses solid bg-ink
  const stepTags = [...html.matchAll(/<li[^>]*data-testid="prep-step"[^>]*>/g)].map((m) => m[0]);
  assert.equal(stepTags.length, 4);
  for (const status of ['ok', 'running', 'failed', 'pending']) {
    const tag = stepTags.find((t) => t.includes(`data-status="${status}"`));
    assert.ok(tag, `Expected prep-step row with data-status="${status}"`);
    assert.match(tag, /\bbg-ink(?=["\s])/, `prep-step (${status}) must use solid bg-ink`);
    assert.doesNotMatch(tag, /bg-ink-3\/70/, `prep-step (${status}) must not use translucent bg-ink-3/70`);
    assert.doesNotMatch(tag, /bg-ink\/50/, `prep-step (${status}) must not use translucent bg-ink/50`);
  }
  assert.match(html, /kubectl apply exited 1/);
  assert.doesNotMatch(html, /bg-ink-3\/70/);
  assert.doesNotMatch(html, /bg-ink\/50/);

  // Verify >= 4.5:1 WCAG AA contrast for text-caution, text-critical, text-green, and text-inv-muted on solid --color-ink
  const css = readFileSync(join(WEB_SRC, 'styles.css'), 'utf8');
  const darkBlockMatch = css.match(/@theme\s*\{([\s\S]*?)\n\}/);
  const lightBlockMatch = css.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
  assert.ok(darkBlockMatch && lightBlockMatch);

  const darkTokens = extractCssTokens(darkBlockMatch[1]);
  const lightTokens = { ...darkTokens, ...extractCssTokens(lightBlockMatch[1]) };

  const prepStepPairs: Array<{ label: string; fg: string; bg: string }> = [
    { label: 'running badge caution on solid ink (caution/ink)', fg: '--color-caution', bg: '--color-ink' },
    { label: 'failed badge & step.error critical on solid ink (critical/ink)', fg: '--color-critical', bg: '--color-ink' },
    { label: 'ok badge green on solid ink (green/ink)', fg: '--color-green', bg: '--color-ink' },
    { label: 'pending & Q-number muted on solid ink (inv-muted/ink)', fg: '--color-inv-muted', bg: '--color-ink' },
    { label: 'step title inv on solid ink (inv/ink)', fg: '--color-inv', bg: '--color-ink' },
  ];

  for (const [themeName, tokens] of [
    ['dark', darkTokens],
    ['light', lightTokens],
  ] as const) {
    for (const pair of prepStepPairs) {
      const fg = tokens[pair.fg];
      const bg = tokens[pair.bg];
      assert.ok(fg && bg, `Missing token ${pair.fg} or ${pair.bg} in ${themeName} theme`);
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `WCAG AA failed in ${themeName} mode for ${pair.label} (${fg} on ${bg}): ${ratio.toFixed(2)}:1 < 4.5:1`,
      );
    }
  }
});
