import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { registerHooks } from 'node:module';
import type { MainStats } from '../src/lib/stats.ts';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.tsx')) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url), 'utf8');
    return {
      format: 'module',
      source: ts.transpileModule(source, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          verbatimModuleSyntax: true,
        },
      }).outputText,
      shortCircuit: true,
    };
  },
});

const { StatsStrip } = await import('../src/components/StatsStrip.tsx');

const stats: MainStats = {
  labsAttempted: 16,
  labsPassed: 6,
  completedExercises: 6,
  totalExercises: 34,
  attemptsPassed: 6,
  passRate: 38,
  examAttempted: 0,
  examScores: [],
  examScoresLast5: [],
  activePath: { id: 'storage', title: 'Storage path', done: 6, total: 13, percent: 46 },
};

test('Dashboard labels coverage and attempt rate with exact distinct units', () => {
  const html = renderToStaticMarkup(
    React.createElement(StatsStrip, {
      stats,
      attendance: { current: 0, longest: 0, totalMinutes: 0 },
    }),
  );
  assert.match(html, />6\/34</);
  assert.match(html, /exercise coverage/);
  assert.match(html, /6\/16 passed attempts \(38%\)/);
  assert.match(html, /6\/13 required exercises · 46% coverage/);
});
