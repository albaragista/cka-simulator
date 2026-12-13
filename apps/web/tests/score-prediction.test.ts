import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  clampTargetScore,
  formatOfficialWeightPercent,
  formatScoreGap,
  previewTargetScore,
  rankTopActions,
} from '../src/lib/scorePrediction.ts';
import type { ScorePredictionReport } from '../src/lib/types.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
        for (const ext of ['.ts', '.tsx']) {
          try {
            return nextResolve(`${specifier}${ext}`, context);
          } catch {
            // Try next extension
          }
        }
      }
      throw err;
    }
  },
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

const { ScorePredictionView } = await import('../src/components/ScorePredictionView.tsx');
const { Sidebar } = await import('../src/components/Sidebar.tsx');
const { CommandPalette } = await import('../src/components/CommandPalette.tsx');

function makePredictionReport(
  overrides: Partial<ScorePredictionReport> = {},
): ScorePredictionReport {
  return {
    generatedAt: '2026-12-12T10:00:00.000Z',
    passingScore: 66,
    targetScore: 80,
    confidence: 'low',
    confidenceNote: 'Only 2 graded labs recorded so far — complete a mock exam to raise confidence.',
    overall: {
      currentExamScore: 61,
      projectedExamScore: 78,
      currentExerciseAvg: 64,
      projectedExerciseAvg: 83,
      passVerdict: 'borderline',
      gapToPass: 5,
      gapToTarget: 19,
    },
    milestones: [
      { label: 'Today', date: '2026-12-12', predictedScore: 61, deltaFromToday: 0 },
      { label: 'Killer.sh Simulation', date: '2027-01-03', predictedScore: 72, deltaFromToday: 11 },
      { label: 'CKA Exam 1', date: '2027-01-10', predictedScore: 78, deltaFromToday: 17 },
    ],
    domains: [
      {
        domain: 'troubleshooting',
        domainName: 'Troubleshooting',
        officialWeight: 30,
        currentScore: 54,
        projectedScore: 76,
        attempts: 1,
        mockQuestionsGraded: 0,
        selfScore: 5,
        status: 'weak',
      },
      {
        domain: 'cluster-architecture',
        domainName: 'Cluster Architecture, Installation & Configuration',
        officialWeight: 25,
        currentScore: 62,
        projectedScore: 80,
        attempts: 2,
        mockQuestionsGraded: 1,
        selfScore: 6,
        status: 'borderline',
      },
      {
        domain: 'services-networking',
        domainName: 'Services & Networking',
        officialWeight: 20,
        currentScore: 65,
        projectedScore: 80,
        attempts: 1,
        mockQuestionsGraded: 1,
        selfScore: 7,
        status: 'borderline',
      },
      {
        domain: 'workloads-scheduling',
        domainName: 'Workloads & Scheduling',
        officialWeight: 15,
        currentScore: 70,
        projectedScore: 84,
        attempts: 2,
        mockQuestionsGraded: 0,
        selfScore: 7,
        status: 'strong',
      },
      {
        domain: 'storage',
        domainName: 'Storage',
        officialWeight: 10,
        currentScore: 72,
        projectedScore: 85,
        attempts: 1,
        mockQuestionsGraded: 0,
        selfScore: 8,
        status: 'strong',
      },
    ],
    mockExams: [
      {
        examId: 'mock-1',
        title: 'Mock Exam 1',
        passingScore: 66,
        latestActualScore: 58,
        predictedCurrentScore: 61,
        predictedGoalScore: 78,
        passVerdict: 'borderline',
      },
      {
        examId: 'mock-2',
        title: 'Mock Exam 2',
        passingScore: 66,
        latestActualScore: null,
        predictedCurrentScore: 60,
        predictedGoalScore: 77,
        passVerdict: 'at_risk',
      },
    ],
    exercises: [
      {
        exerciseNumber: 12,
        title: 'ETCD Snapshot Backup & Restore',
        domain: 'cluster-architecture',
        status: 'need_to_improve',
        latestActualScore: 55,
        predictedCurrentScore: 58,
        predictedGoalScore: 85,
        estimatedImpactPoints: 4.5,
      },
      {
        exerciseNumber: 24,
        title: 'Fix Broken Worker Node Kubelet',
        domain: 'troubleshooting',
        status: 'backlog',
        latestActualScore: null,
        predictedCurrentScore: 50,
        predictedGoalScore: 82,
        estimatedImpactPoints: 6.2,
      },
    ],
    // Intentionally unsorted to verify UI ranks strictly by estimatedGainPoints desc
    topActions: [
      {
        kind: 'exercise',
        id: 'ex-12',
        exerciseNumber: 12,
        title: 'ETCD Snapshot Backup & Restore',
        domain: 'Cluster Architecture',
        reason: 'High-weight architecture task with 55% latest score.',
        estimatedGainPoints: 4.5,
      },
      {
        kind: 'mock',
        id: 'mock-1',
        examId: 'mock-1',
        title: 'Mock Exam 1',
        domain: 'Full Exam',
        reason: 'Timed full-exam run calibrates weak domains under clock pressure.',
        estimatedGainPoints: 7.0,
      },
      {
        kind: 'exercise',
        id: 'ex-24',
        exerciseNumber: 24,
        title: 'Fix Broken Worker Node Kubelet',
        domain: 'Troubleshooting',
        reason: 'Troubleshooting is 30% of the CKA exam.',
        estimatedGainPoints: 6.2,
      },
    ],
    ...overrides,
  };
}

test('scorePrediction pure helpers clamp targets, format gaps for both sign conventions, normalize weights, and rank top actions descending', async () => {
  assert.equal(clampTargetScore(50), 66);
  assert.equal(clampTargetScore(120), 100);
  assert.equal(clampTargetScore(82.4), 82);

  assert.equal(formatOfficialWeightPercent(0.25), 25);
  assert.equal(formatOfficialWeightPercent(30), 30);

  // Positive gap = points needed when current < threshold
  const belowPos = formatScoreGap({
    gap: 5,
    currentScore: 61,
    projectedScore: 78,
    threshold: 66,
    thresholdLabel: '66% pass',
  });
  assert.equal(belowPos.text, '5 pts below 66% pass');
  assert.equal(belowPos.met, false);

  // Negative gap = points below when current < threshold
  const belowNeg = formatScoreGap({
    gap: -5,
    currentScore: 61,
    projectedScore: 78,
    threshold: 66,
    thresholdLabel: '66% pass',
  });
  assert.equal(belowNeg.text, '5 pts below 66% pass');

  // Above pass
  const above = formatScoreGap({
    gap: 8,
    currentScore: 74,
    projectedScore: 86,
    threshold: 66,
    thresholdLabel: '66% pass',
  });
  assert.equal(above.text, '+8 pts above 66% pass');
  assert.equal(above.met, true);

  // Ranking strictly by estimatedGainPoints desc
  const ranked = rankTopActions(makePredictionReport().topActions);
  assert.deepEqual(
    ranked.map((a) => a.id),
    ['mock-1', 'ex-24', 'ex-12'],
  );

  // previewTargetScore clamps and delegates
  let fetchedTarget: number | null = null;
  const preview = await previewTargetScore({
    targetScore: 105,
    fetchFn: async (t) => {
      fetchedTarget = t;
      return makePredictionReport({ targetScore: t });
    },
  });
  assert.equal(fetchedTarget, 100);
  assert.equal(preview.error, null);
  assert.equal(preview.report?.targetScore, 100);
});

test('ScorePredictionView renders low-confidence banner, target goal controls, gaps, milestone trajectory, 5 domains, mocks, exercises, and ranked actions', () => {
  const report = makePredictionReport();
  const html = renderToStaticMarkup(
    React.createElement(ScorePredictionView, {
      initialReport: report,
      onStartLab: () => {},
      onStartMock: () => {},
    }),
  );

  // Low-confidence banner visible when confidence === 'low'
  assert.match(html, /data-testid="prediction-low-confidence-banner"/);
  assert.match(html, /Only 2 graded labs recorded so far/);

  // Overview & Target Goal
  assert.match(html, /data-testid="prediction-pass-verdict"[^>]*>Borderline</);
  assert.match(html, /data-testid="prediction-target-input"[^>]*value="80"/);
  assert.match(html, /data-testid="prediction-gap-pass"[^>]*>5 pts below 66% pass</);
  assert.match(html, /data-testid="prediction-gap-target"[^>]*>19 pts below 80% target</);
  assert.match(html, /61%/);
  assert.match(html, /78%/);
  assert.match(html, /64%/);
  assert.match(html, /83%/);

  // Milestone trajectory
  assert.match(html, /data-testid="prediction-milestone-0"[^>]*>.*Today.*Baseline/);
  assert.match(html, /data-testid="prediction-milestone-1"[^>]*>.*Killer\.sh Simulation.*\+11 pts/);
  assert.match(html, /data-testid="prediction-milestone-2"[^>]*>.*CKA Exam 1.*\+17 pts/);

  // Weighted 5-Domain Breakdown
  assert.match(html, /data-testid="prediction-domain-troubleshooting"[^>]*>.*30% weight/);
  assert.match(html, /data-testid="prediction-domain-cluster-architecture"[^>]*>.*25% weight/);
  assert.match(html, /data-testid="prediction-domain-services-networking"[^>]*>.*20% weight/);
  assert.match(html, /data-testid="prediction-domain-workloads-scheduling"[^>]*>.*15% weight/);
  assert.match(html, /data-testid="prediction-domain-storage"[^>]*>.*10% weight/);

  // Mock Exams & Exercises Predictions + 1-click launch buttons
  assert.match(html, /data-testid="prediction-mock-start-mock-1"[^>]*>Start Mock</);
  assert.match(html, /data-testid="prediction-mock-start-mock-2"[^>]*>Start Mock</);
  assert.match(html, /data-testid="prediction-exercise-start-12"[^>]*>Start Lab</);
  assert.match(html, /data-testid="prediction-exercise-start-24"[^>]*>Start Lab</);

  // Top High-Impact Actions ordered strictly by estimatedGainPoints desc:
  // #1 mock-1 (+7 pts), #2 ex-24 (+6.2 pts), #3 ex-12 (+4.5 pts)
  const idxMock1 = html.indexOf('data-testid="prediction-action-start-mock-1"');
  const idxEx24 = html.indexOf('data-testid="prediction-action-start-ex-24"');
  const idxEx12 = html.indexOf('data-testid="prediction-action-start-ex-12"');
  assert.ok(idxMock1 > 0 && idxEx24 > idxMock1 && idxEx12 > idxEx24);
});

test('ScorePredictionView hides low-confidence banner for high confidence and escapes untrusted action reasons as plain text', () => {
  const xss = '<script>alert(1)</script>';
  const highReport = makePredictionReport({
    confidence: 'high',
    confidenceNote: 'Calibrated across 25 labs and 3 mocks.',
    overall: {
      currentExamScore: 76,
      projectedExamScore: 86,
      currentExerciseAvg: 80,
      projectedExerciseAvg: 90,
      passVerdict: 'likely_pass',
      gapToPass: 10,
      gapToTarget: 4,
    },
    topActions: [
      {
        kind: 'exercise',
        id: 'ex-1',
        exerciseNumber: 1,
        title: `Hardening ${xss}`,
        domain: 'Cluster Architecture',
        reason: `Reason ${xss}`,
        estimatedGainPoints: 3,
      },
    ],
  });

  const html = renderToStaticMarkup(
    React.createElement(ScorePredictionView, { initialReport: highReport }),
  );
  assert.doesNotMatch(html, /data-testid="prediction-low-confidence-banner"/);
  assert.match(html, /data-testid="prediction-pass-verdict"[^>]*>Likely Pass</);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const source = readFileSync(
    new URL('../src/components/ScorePredictionView.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(source.includes('dangerouslySetInnerHTML'), false);
});

test('Sidebar and CommandPalette wire Calendar Planner Exam (calendar) and Score Prediction (prediction)', () => {
  const sidebarCalendarHtml = renderToStaticMarkup(
    React.createElement(Sidebar, {
      active: 'calendar',
      onSelect: () => {},
      mobileOpen: false,
      onCloseMobile: () => {},
    }),
  );
  assert.match(sidebarCalendarHtml, /aria-current="page"[^>]*>.*Calendar Planner Exam/);
  assert.match(sidebarCalendarHtml, /Score Prediction/);

  const sidebarPredictionHtml = renderToStaticMarkup(
    React.createElement(Sidebar, {
      active: 'prediction',
      onSelect: () => {},
      mobileOpen: false,
      onCloseMobile: () => {},
    }),
  );
  assert.match(sidebarPredictionHtml, /aria-current="page"[^>]*>.*Score Prediction/);

  const paletteHtml = renderToStaticMarkup(
    React.createElement(CommandPalette, {
      open: true,
      onClose: () => {},
      onSelectView: () => {},
    }),
  );
  assert.match(paletteHtml, /Calendar Planner Exam/);
  assert.match(paletteHtml, /Score Prediction/);
});
