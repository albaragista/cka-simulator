import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ApiRequestError } from '../src/lib/api.ts';
import {
  draftFromConfig,
  executeCalendarSave,
  filterCalendarExercises,
  formatCountdownDays,
  formatRequiredDailyMinutes,
  formatTotalMinutes,
  getMilestoneKind,
  validateCalendarDraft,
} from '../src/lib/calendarPlanner.ts';
import type { CalendarPlannerReport, OnTrackStatus } from '../src/lib/types.ts';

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

const { CalendarPlannerView } = await import('../src/components/CalendarPlannerView.tsx');

function makeReport(overrides: Partial<CalendarPlannerReport> = {}): CalendarPlannerReport {
  return {
    today: '2026-12-12',
    config: {
      exam1Date: '2027-01-10',
      killerShDate: '2027-01-03',
      coverageMode: 'selected_path',
      dailyMinutes: 90,
      includeWeekends: true,
      targetScore: 80,
      updatedAt: '2026-12-12T09:00:00.000Z',
    },
    selectedPath: {
      id: 'balanced-path',
      title: 'Balanced 4-Week CKA Path',
      totalExercises: 16,
      completedCount: 4,
      coveragePercent: 25,
    },
    allCoverage: {
      totalExercises: 34,
      completedCount: 6,
      coveragePercent: 18,
    },
    statusCounts: {
      completed: 1,
      inProgress: 1,
      needToImprove: 1,
      backlog: 1,
    },
    projection: {
      totalRemainingMinutes: 270,
      projectedCompletionDate: '2026-12-15',
      daysUntilKillerSh: 22,
      daysUntilExam1: 29,
      requiredDailyMinutesForKillerSh: 15,
      requiredDailyMinutesForExam1: 12,
      onTrackStatus: 'on_track',
    },
    exercises: [
      {
        number: 1,
        title: 'RBAC & ServiceAccounts',
        domain: 'cluster-architecture',
        domainName: 'Cluster Architecture',
        difficulty: 'Easy',
        inSelectedPath: true,
        status: 'completed',
        latestScore: 100,
        estimatedMinutes: 20,
        scheduledDate: null,
      },
      {
        number: 5,
        title: 'NetworkPolicy Egress Rules',
        domain: 'services-networking',
        domainName: 'Services & Networking',
        difficulty: 'Medium',
        inSelectedPath: true,
        status: 'in_progress',
        latestScore: null,
        estimatedMinutes: 30,
        scheduledDate: '2026-12-12',
      },
      {
        number: 12,
        title: 'ETCD Snapshot Backup & Restore',
        domain: 'cluster-architecture',
        domainName: 'Cluster Architecture',
        difficulty: 'Hard',
        inSelectedPath: true,
        status: 'need_to_improve',
        latestScore: 55,
        estimatedMinutes: 35,
        scheduledDate: '2026-12-13',
      },
      {
        number: 24,
        title: 'Fix Broken Worker Node Kubelet',
        domain: 'troubleshooting',
        domainName: 'Troubleshooting',
        difficulty: 'Hard',
        inSelectedPath: false,
        status: 'backlog',
        latestScore: null,
        estimatedMinutes: 40,
        scheduledDate: '2026-12-14',
      },
    ],
    schedule: [
      {
        date: '2026-12-12',
        label: 'Today',
        milestone: null,
        allocatedMinutes: 30,
        budgetMinutes: 90,
        exercises: [
          {
            number: 5,
            title: 'NetworkPolicy Egress Rules',
            domain: 'services-networking',
            status: 'in_progress',
            estimatedMinutes: 30,
          },
        ],
      },
      {
        date: '2026-12-13',
        label: 'Tomorrow',
        milestone: null,
        allocatedMinutes: 35,
        budgetMinutes: 90,
        exercises: [
          {
            number: 12,
            title: 'ETCD Snapshot Backup & Restore',
            domain: 'cluster-architecture',
            status: 'need_to_improve',
            estimatedMinutes: 35,
          },
        ],
      },
      {
        date: '2027-01-03',
        label: 'Sun, Jan 3',
        milestone: 'Killer.sh Simulation',
        allocatedMinutes: 0,
        budgetMinutes: 90,
        exercises: [],
      },
      {
        date: '2027-01-10',
        label: 'Sun, Jan 10',
        milestone: 'CKA Exam 1',
        allocatedMinutes: 0,
        budgetMinutes: 90,
        exercises: [],
      },
    ],
    ...overrides,
  };
}

test('validateCalendarDraft detects INVALID_DATE, INVALID_DATE_ORDER, INVALID_DAILY_MINUTES, and INVALID_TARGET_SCORE', () => {
  const base = draftFromConfig(makeReport().config);
  assert.equal(validateCalendarDraft(base), null);

  const badOrder = validateCalendarDraft({
    ...base,
    killerShDate: '2027-01-15',
    exam1Date: '2027-01-10',
  });
  assert.equal(badOrder?.code, 'INVALID_DATE_ORDER');

  const badDate = validateCalendarDraft({
    ...base,
    exam1Date: '2027-02-30',
  });
  assert.equal(badDate?.code, 'INVALID_DATE');

  const tooLowBudget = validateCalendarDraft({ ...base, dailyMinutes: 10 });
  assert.equal(tooLowBudget?.code, 'INVALID_DAILY_MINUTES');

  const tooHighBudget = validateCalendarDraft({ ...base, dailyMinutes: 500 });
  assert.equal(tooHighBudget?.code, 'INVALID_DAILY_MINUTES');

  const badTarget = validateCalendarDraft({ ...base, targetScore: 65 });
  assert.equal(badTarget?.code, 'INVALID_TARGET_SCORE');
});

test('executeCalendarSave calls onProgressChanged on 200 OK and preserves saved state on validation/server error', async () => {
  const savedReport = makeReport();
  const updatedReport = makeReport({
    config: { ...savedReport.config, dailyMinutes: 120 },
  });

  // 1. Success calls onProgressChanged and updates savedReport
  let progressChangedCount = 0;
  const okOutcome = await executeCalendarSave({
    currentReport: savedReport,
    draft: { ...draftFromConfig(savedReport.config), dailyMinutes: 120 },
    saveFn: async () => updatedReport,
    onProgressChanged: () => {
      progressChangedCount += 1;
    },
  });
  assert.equal(okOutcome.saved, true);
  assert.equal(okOutcome.validationError, null);
  assert.equal(okOutcome.savedReport?.config.dailyMinutes, 120);
  assert.equal(progressChangedCount, 1);

  // 2. Client validation error preserves savedReport and does NOT call saveFn or onProgressChanged
  let saveCalled = false;
  const localErrOutcome = await executeCalendarSave({
    currentReport: savedReport,
    draft: {
      ...draftFromConfig(savedReport.config),
      killerShDate: '2027-02-01',
      exam1Date: '2027-01-10',
    },
    saveFn: async () => {
      saveCalled = true;
      return updatedReport;
    },
    onProgressChanged: () => {
      progressChangedCount += 1;
    },
  });
  assert.equal(saveCalled, false);
  assert.equal(localErrOutcome.saved, false);
  assert.equal(localErrOutcome.savedReport, savedReport);
  assert.match(localErrOutcome.validationError ?? '', /INVALID_DATE_ORDER/);
  assert.equal(progressChangedCount, 1);

  // 3. Server 400 / 403 preserves savedReport and surfaces formatted error without calling onProgressChanged
  const serverErrOutcome = await executeCalendarSave({
    currentReport: savedReport,
    draft: draftFromConfig(savedReport.config),
    saveFn: async () => {
      throw new ApiRequestError('Origin rejected', 403, 'CSRF_FORBIDDEN');
    },
    onProgressChanged: () => {
      progressChangedCount += 1;
    },
  });
  assert.equal(serverErrOutcome.saved, false);
  assert.equal(serverErrOutcome.savedReport, savedReport);
  assert.match(serverErrOutcome.validationError ?? '', /CSRF_FORBIDDEN/);
  assert.equal(progressChangedCount, 1);
});

test('calendarPlanner pure helpers filter all 4 MECE buckets and format countdowns, minutes, and milestones', () => {
  const report = makeReport();
  assert.equal(filterCalendarExercises(report.exercises, 'all').length, 4);
  assert.deepEqual(
    filterCalendarExercises(report.exercises, 'completed').map((e) => e.number),
    [1],
  );
  assert.deepEqual(
    filterCalendarExercises(report.exercises, 'in_progress').map((e) => e.number),
    [5],
  );
  assert.deepEqual(
    filterCalendarExercises(report.exercises, 'need_to_improve').map((e) => e.number),
    [12],
  );
  assert.deepEqual(
    filterCalendarExercises(report.exercises, 'backlog').map((e) => e.number),
    [24],
  );

  assert.equal(formatCountdownDays(null), 'Not set');
  assert.equal(formatCountdownDays(0), 'Today');
  assert.equal(formatCountdownDays(1), '1 day');
  assert.equal(formatCountdownDays(14), '14 days');
  assert.equal(formatCountdownDays(-3), '3d ago');
  assert.equal(formatTotalMinutes(45), '45m');
  assert.equal(formatTotalMinutes(150), '2h 30m');
  assert.equal(formatRequiredDailyMinutes(null), '—');
  assert.equal(formatRequiredDailyMinutes(42), '42m/day');
  assert.equal(getMilestoneKind('Killer.sh Simulation'), 'killer_sh');
  assert.equal(getMilestoneKind('CKA Exam 1'), 'exam_1');
  assert.equal(getMilestoneKind(null), null);
});

test('CalendarPlannerView renders controls, KPI strip, dual coverage, MECE filters, timeline milestones, and 1-click Start Lab', () => {
  const report = makeReport();
  const html = renderToStaticMarkup(
    React.createElement(CalendarPlannerView, {
      initialReport: report,
      onStartLab: () => {},
    }),
  );

  // Plan Controls
  assert.match(html, /data-testid="calendar-plan-controls"/);
  assert.match(html, /data-testid="calendar-exam1-date"[^>]*value="2027-01-10"/);
  assert.match(html, /data-testid="calendar-killersh-date"[^>]*value="2027-01-03"/);
  assert.match(html, /data-testid="calendar-daily-minutes"[^>]*value="90"/);
  assert.match(html, /role="switch"[^>]*aria-checked="true"[^>]*data-testid="calendar-include-weekends"/);
  assert.match(html, /aria-pressed="true"[^>]*data-testid="coverage-mode-selected"/);
  assert.match(html, /aria-pressed="false"[^>]*data-testid="coverage-mode-all"/);
  assert.match(html, /data-testid="calendar-save-plan"[^>]*>Save Plan</);

  // KPI strip & Dual Coverage
  assert.match(html, /data-testid="calendar-on-track-badge"[^>]*>On Track</);
  assert.match(html, /22 days/);
  assert.match(html, /29 days/);
  assert.match(html, /15m\/day/);
  assert.match(html, /12m\/day/);
  assert.match(html, /Balanced 4-Week CKA Path/);
  assert.match(html, /4\/16 \(25%\)/);
  assert.match(html, /6\/34 \(18%\)/);

  // 4-Bucket MECE Filter pills
  assert.match(html, /data-testid="mece-filter-completed"[^>]*>Completed \(1\)</);
  assert.match(html, /data-testid="mece-filter-in_progress"[^>]*>In Progress \(1\)</);
  assert.match(html, /data-testid="mece-filter-need_to_improve"[^>]*>Need to Improve \(1\)</);
  assert.match(html, /data-testid="mece-filter-backlog"[^>]*>Backlog \(1\)</);
  assert.match(html, /data-testid="calendar-exercise-start-12"[^>]*>Start Lab</);

  // Daily Projection Timeline
  assert.match(html, /Today/);
  assert.match(html, /Tomorrow/);
  assert.match(html, /30 \/ 90 min/);
  assert.match(html, /35 \/ 90 min/);
  assert.match(html, /data-testid="calendar-milestone-badge"[^>]*>Killer\.sh Simulation</);
  assert.match(html, /data-testid="calendar-milestone-badge"[^>]*>CKA Exam 1</);
  assert.match(html, /data-testid="calendar-timeline-start-2026-12-12-5"[^>]*>Start Lab</);
});

test('CalendarPlannerView filters MECE bucket cleanly, shows validation errors without losing saved state, and renders all pace statuses', () => {
  const report = makeReport();
  const filteredHtml = renderToStaticMarkup(
    React.createElement(CalendarPlannerView, {
      initialReport: report,
      initialStatusFilter: 'need_to_improve',
      initialValidationError: 'Killer.sh date must be on or before Exam 1 (INVALID_DATE_ORDER)',
      onStartLab: () => {},
    }),
  );

  // Inline validation error shown while saved report remains intact
  assert.match(filteredHtml, /data-testid="calendar-validation-error"[^>]*>.*INVALID_DATE_ORDER/);
  assert.match(filteredHtml, /4\/16 \(25%\)/);

  // Only the Need to Improve exercise (Lab 12) is in the exercise list
  assert.match(filteredHtml, /data-testid="calendar-exercise-row-12"/);
  assert.doesNotMatch(filteredHtml, /data-testid="calendar-exercise-row-1"/);
  assert.doesNotMatch(filteredHtml, /data-testid="calendar-exercise-row-24"/);

  // Pace status badges for tight, at_risk, unscheduled
  const statuses: Array<[OnTrackStatus, string]> = [
    ['tight', 'Tight Pace'],
    ['at_risk', 'At Risk'],
    ['unscheduled', 'Unscheduled'],
  ];
  for (const [status, expectedLabel] of statuses) {
    const statusHtml = renderToStaticMarkup(
      React.createElement(CalendarPlannerView, {
        initialReport: makeReport({
          projection: { ...report.projection, onTrackStatus: status },
        }),
      }),
    );
    assert.match(
      statusHtml,
      new RegExp(`data-testid="calendar-on-track-badge"[^>]*>${expectedLabel}<`),
    );
  }
});

test('CalendarPlannerView escapes untrusted titles and milestones as plain React text with zero dangerouslySetInnerHTML', () => {
  const xssPayload = '<img src=x onerror=alert(1)>';
  const report = makeReport({
    selectedPath: { ...makeReport().selectedPath, title: `Path ${xssPayload}` },
    exercises: [
      {
        ...makeReport().exercises[0]!,
        title: `Lab ${xssPayload}`,
      },
    ],
    schedule: [
      {
        date: '2027-01-03',
        label: 'Milestone',
        milestone: `Killer.sh ${xssPayload}`,
        allocatedMinutes: 0,
        budgetMinutes: 60,
        exercises: [],
      },
    ],
  });

  const html = renderToStaticMarkup(
    React.createElement(CalendarPlannerView, { initialReport: report }),
  );
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const source = readFileSync(
    new URL('../src/components/CalendarPlannerView.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(source.includes('dangerouslySetInnerHTML'), false);
});
