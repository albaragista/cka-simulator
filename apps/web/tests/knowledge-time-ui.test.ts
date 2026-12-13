import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { UsageSummary } from '../src/lib/types.ts';

// Enable importing .tsx components and bare .json assets directly under node --experimental-strip-types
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

const { KnowledgeReadingTimer } = await import('../src/components/KnowledgeReadingTimer.tsx');
const { KnowledgeView } = await import('../src/components/KnowledgeView.tsx');
const { UsageSettings } = await import('../src/components/UsageSettings.tsx');

test('KnowledgeReadingTimer renders expanded WCAG AA region positioned above Back to top with 5m/10m controls and transition-only aria-live', () => {
  const expandedHtml = renderToStaticMarkup(
    React.createElement(KnowledgeReadingTimer, {
      activeId: 'f-architecture',
      activeTitle: 'Cluster Architecture',
      initialSnapshot: {
        loading: false,
        status: 'counting',
        totalMs: 125_000,
        currentEntryMs: 45_000,
        idleTimeoutMs: 300_000,
        effectiveIdleTimeoutMs: 300_000,
        announcement: '',
      },
    }),
  );

  // Positioned above Back to top (bottom-6 right-6 z-50)
  assert.match(expandedHtml, /fixed bottom-20 right-6 z-40/);
  assert.match(expandedHtml, /role="region"/);
  assert.match(expandedHtml, /aria-label="Knowledge reading timer"/);
  assert.match(expandedHtml, /data-testid="knowledge-timer-expanded"/);
  assert.match(expandedHtml, /data-testid="knowledge-timer-status"[^>]*>Counting</);
  assert.match(expandedHtml, /data-testid="knowledge-timer-total"[^>]*>02:05</);
  assert.match(expandedHtml, /data-testid="knowledge-timer-current"[^>]*>00:45</);
  assert.match(expandedHtml, /Cluster Architecture/);
  assert.match(expandedHtml, /aria-expanded="true"/);

  // 5m selected, 10m unselected
  assert.match(expandedHtml, /aria-pressed="true"[^>]*data-testid="knowledge-timer-idle-5m"/);
  assert.match(expandedHtml, /aria-pressed="false"[^>]*data-testid="knowledge-timer-idle-10m"/);

  // aria-live="polite" stays empty during normal counting ticks
  assert.match(
    expandedHtml,
    /aria-live="polite"[^>]*data-testid="knowledge-timer-live"[^>]*><\/span>/,
  );
});

test('KnowledgeReadingTimer renders minimized pill and announces Paused (Idle), Paused (Away), and Resumed in aria-live="polite"', () => {
  const minimizedHtml = renderToStaticMarkup(
    React.createElement(KnowledgeReadingTimer, {
      activeId: 'lab-1',
      initialMinimized: true,
      initialSnapshot: {
        loading: false,
        status: 'counting',
        totalMs: 3_665_000,
        announcement: 'Resumed',
      },
    }),
  );

  assert.match(minimizedHtml, /data-testid="knowledge-timer-minimized"/);
  assert.doesNotMatch(minimizedHtml, /data-testid="knowledge-timer-expanded"/);
  assert.match(minimizedHtml, /data-testid="knowledge-timer-total"[^>]*>01:01:05</);
  assert.match(minimizedHtml, /aria-expanded="false"/);
  assert.match(
    minimizedHtml,
    /aria-live="polite"[^>]*data-testid="knowledge-timer-live"[^>]*>Resumed<\/span>/,
  );

  const idleHtml = renderToStaticMarkup(
    React.createElement(KnowledgeReadingTimer, {
      activeId: 'lab-1',
      initialSnapshot: {
        loading: false,
        status: 'paused_idle',
        totalMs: 90_000,
        idleTimeoutMs: 600_000,
        effectiveIdleTimeoutMs: 600_000,
        announcement: 'Paused (Idle)',
      },
    }),
  );
  assert.match(idleHtml, /data-testid="knowledge-timer-status"[^>]*>Paused \(Idle\)</);
  assert.match(idleHtml, /Scroll, click, or press a key to resume/);
  assert.match(idleHtml, /aria-pressed="true"[^>]*data-testid="knowledge-timer-idle-10m"/);
  assert.match(
    idleHtml,
    /aria-live="polite"[^>]*data-testid="knowledge-timer-live"[^>]*>Paused \(Idle\)<\/span>/,
  );

  const awayHtml = renderToStaticMarkup(
    React.createElement(KnowledgeReadingTimer, {
      activeId: 'lab-1',
      initialSnapshot: {
        loading: false,
        status: 'paused_away',
        totalMs: 90_000,
        announcement: 'Paused (Away)',
      },
    }),
  );
  assert.match(awayHtml, /data-testid="knowledge-timer-status"[^>]*>Paused \(Away\)</);
  assert.match(
    awayHtml,
    /aria-live="polite"[^>]*data-testid="knowledge-timer-live"[^>]*>Paused \(Away\)<\/span>/,
  );
});

test('KnowledgeView header summary displays total Knowledge reading time and mounts KnowledgeReadingTimer', () => {
  const html = renderToStaticMarkup(
    React.createElement(KnowledgeView, {
      initialReadingTotalMs: 540_000,
    }),
  );

  assert.match(html, /data-testid="knowledge-header-reading-time"/);
  assert.match(html, /Reading time:/);
  assert.match(html, /09:00/);
  assert.match(html, /data-testid="knowledge-reading-timer"/);
});

test('UsageSettings Activity summary KPI strip renders Knowledge hours using knowledgeHours and knowledgeMinutes', () => {
  const usageWithKnowledge: UsageSummary = {
    sessions: [],
    totals: {
      sessions: 4,
      activeMinutes: 120,
      attempts: 5,
      examHours: 1.0,
      practiceHours: 1.0,
      knowledgeHours: 1.5,
      knowledgeMinutes: 90,
    },
    activities: [],
  };

  const html = renderToStaticMarkup(
    React.createElement(UsageSettings, {
      initialUsage: usageWithKnowledge,
    }),
  );

  assert.match(html, /lg:grid-cols-5/);
  assert.match(html, /data-testid="usage-knowledge-hours"/);
  assert.match(html, /Knowledge hours/);
  assert.match(html, /1\.5h/);
  assert.match(html, /90m/);

  // Graceful fallback when knowledgeHours / knowledgeMinutes are absent
  const legacyUsage: UsageSummary = {
    sessions: [],
    totals: {
      sessions: 1,
      activeMinutes: 15,
      attempts: 1,
      examHours: 0,
      practiceHours: 0.25,
    },
    activities: [],
  };
  const legacyHtml = renderToStaticMarkup(
    React.createElement(UsageSettings, {
      initialUsage: legacyUsage,
    }),
  );
  assert.match(legacyHtml, /data-testid="usage-knowledge-hours"/);
  assert.match(legacyHtml, /0\.0h/);
});
