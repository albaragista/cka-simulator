import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { registerHooks } from 'node:module';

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

const { QuestionPanel, TaskChecklist } = await import('../src/components/QuestionPanel.tsx');

test('actionable checks label their independent semantics and retain evidence controls', () => {
  const html = renderToStaticMarkup(
    React.createElement(TaskChecklist, {
      titles: ['Create the deployment'],
      states: ['idle'],
      system: {},
      results: {},
      selfChecked: new Set<number>(),
      onPrecheck: () => {},
      onVerify: () => {},
      onSelfCheck: () => {},
    }),
  );
  assert.match(html, /Actionable checks/);
  assert.match(html, /Authored checks; not one checkbox per instruction/);
  assert.match(html, /data-testid="task-checklist-count"/);
  assert.match(html, /data-testid="task-row-0"/);
  assert.match(html, /data-testid="task-system-0"/);
  assert.match(html, /Precheck/);
  assert.match(html, /Check task/);
  assert.match(html, /My note/);
  assert.doesNotMatch(html, />Task checklist</);
  assert.doesNotMatch(html, /Checked by the cluster, not by you/);
});

test('mock exam QuestionPanel aligns prose instructions heading and helper subtitle with Actionable checks', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuestionPanel, {
      question: {
        number: 1,
        id: 'q1',
        title: 'Scale deployment',
        domain: 'workloads-scheduling',
        points: 7,
        timeBudgetMinutes: 8,
        prompt: ['Inspect and scale the deployment in namespace `web`.'],
        contextCommands: ['kubectl config use-context k8s'],
        taskSteps: [
          {
            marker: '1.',
            indent: 0,
            text: 'Scale deployment `frontend` to `3` replicas.',
            continuation: [],
            children: [],
          },
        ],
        taskChecks: ['Deployment frontend has 3 ready replicas'],
        solution: null,
      },
      index: 0,
      total: 1,
      answered: false,
      flagged: false,
      revealed: false,
      revealedSolution: null,
      revealPhase: 'idle',
      submitted: false,
      onRevealPress: () => {},
      onRevealConfirm: () => {},
      onRevealCancel: () => {},
      canGoPrev: false,
      canGoNext: false,
      onPrev: () => {},
      onNext: () => {},
      onToggleAnswered: () => {},
      onToggleFlag: () => {},
      taskStates: ['idle'],
      taskSystem: {},
      taskResults: {},
      taskSelfChecked: new Set<number>(),
      onPrecheck: () => {},
      onVerify: () => {},
      onSelfCheck: () => {},
    }),
  );

  assert.match(html, />Task instructions</);
  assert.match(html, /Follow the authored question instructions below\. These prose steps are not individual checkboxes\./);
  assert.match(html, />Actionable checks</);
  assert.match(html, /Authored checks; not one checkbox per instruction/);
  assert.doesNotMatch(html, />Tasks</);
});

test('exercise sections name prose instructions and verification evidence distinctly', () => {
  const source = readFileSync(new URL('../src/components/ExercisePanel.tsx', import.meta.url), 'utf8');
  assert.match(source, />Task instructions</);
  assert.match(source, /prose steps are not individual checkboxes/);
  assert.match(source, />Verification evidence</);
  assert.match(source, /separate from the actionable checks above/);
});
