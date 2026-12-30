import { expect, test, type Page } from '@playwright/test';

const sessions = [
  {
    id: 'path-paused', clusterName: 'cka-path', kind: 'exercise', exerciseNumber: 1,
    planPath: [1, 2], status: 'paused', createdAt: '2026-12-30T08:00:00.000Z',
    startedAt: '2026-12-30T08:00:00.000Z', finishedAt: null, updatedAt: '2026-12-30T10:15:00.000Z',
  },
  {
    id: 'standalone-paused', clusterName: 'cka-standalone', kind: 'exercise', exerciseNumber: 2,
    planPath: null, status: 'paused', createdAt: '2026-12-30T08:00:00.000Z',
    startedAt: '2026-12-30T08:00:00.000Z', finishedAt: null, updatedAt: '2026-12-30T10:15:00.000Z',
  },
  {
    id: 'running-session', clusterName: 'cka-running', kind: 'exercise', exerciseNumber: 3,
    planPath: null, status: 'running', createdAt: '2026-12-30T08:00:00.000Z',
    startedAt: '2026-12-30T08:00:00.000Z', finishedAt: null, updatedAt: '2026-12-30T10:15:00.000Z',
  },
];

async function mockSessionPage(page: Page, options: { emptyAccount?: boolean; capacityError?: boolean } = {}) {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/lockscreen/status') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: true }) });
    }
    if (url.pathname === '/api/auth/session') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'learner@example.com', role: 'lab_approved', banned: false }, drive: { scopeGranted: false, enabled: false, autoSync: false, lastSyncedAt: null, lastStatus: 'idle', lastError: null } }) });
    }
    if (url.pathname === '/api/exercises') return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ number: 1, id: 'exercise-1', title: 'Pods', domain: 'storage', domainName: 'Storage', domainWeight: 1, difficulty: 'Easy', estimatedMinutes: 15 }]) });
    if (url.pathname === '/api/mock-exams') return route.fulfill({ contentType: 'application/json', body: '[]' });
    if (url.pathname === '/api/study/paths') return route.fulfill({ contentType: 'application/json', body: '[]' });
    if (url.pathname === '/api/history') return route.fulfill({ contentType: 'application/json', body: '[]' });
    if (url.pathname === '/api/attendance') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ days: [] }) });
    if (url.pathname === '/api/study/profile') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ profile: {} }) });
    if (url.pathname === '/api/study/progress') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ progress: { pathId: null, done: [] } }) });
    if (url.pathname === '/api/sessions' && route.request().method() === 'POST' && options.capacityError) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'RESOURCE_CAPACITY_REACHED', code: 'RESOURCE_CAPACITY_REACHED' }) });
    }
    if (url.pathname === '/api/sessions' && route.request().method() === 'GET') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: options.emptyAccount ? [] : sessions }) });
    }
    if (url.pathname === '/api/admin/clusters') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ clusters: [] }) });
    const detail = sessions.find((session) => url.pathname === `/api/sessions/${session.id}`);
    if (detail) {
      const scheduled = detail.status === 'paused';
      const path = detail.planPath && detail.planPath.length > 0;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        id: detail.id, cluster: detail.clusterName, context: `kind-${detail.clusterName}`, createdAt: detail.createdAt,
        exam: null, prep: null, exerciseNumber: detail.exerciseNumber, planPath: detail.planPath, status: detail.status,
        resourceRetention: {
          sessionKind: path ? 'path' : 'standalone', retentionHours: path ? 48 : 24,
          status: scheduled ? 'scheduled' : 'active', lastActivityAt: '2026-12-30T10:15:00.000Z',
          deletesAt: scheduled ? (path ? '2027-01-01T10:15:00.000Z' : '2026-12-31T10:15:00.000Z') : null,
          displayTimeZone: 'Asia/Jakarta',
        },
      }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ days: [], profile: {}, progress: { pathId: null, done: [] }, history: [] }) });
  });
}

test('desktop Session page shows Path/standalone WIB deadlines and no running deletion warning', async ({ page }) => {
  await mockSessionPage(page);
  await page.goto('/#session');
  await expect(page.getByTestId('session-retention-path-paused')).toContainText('Path resources will be deleted after 48 hours');
  await expect(page.getByTestId('session-retention-path-paused')).toContainText('Jan 1, 2027, 5:15 PM GMT+7 (WIB)');
  await expect(page.getByTestId('session-retention-standalone-paused')).toContainText('standalone resources will be deleted after 24 hours');
  await expect(page.getByTestId('session-retention-standalone-paused')).toContainText('Dec 31, 2026, 5:15 PM GMT+7 (WIB)');
  await expect(page.getByTestId('session-retention-running-session')).toContainText('If paused or stopped');
  await expect(page.getByTestId('session-retention-running-session')).not.toContainText('will be deleted');
  await expect(page.getByTestId('resource-capacity-banner')).toHaveCount(0);
  await page.getByRole('button', { name: 'Practice' }).click();
  await page.getByRole('button', { name: 'Start lab' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Resource retention before lab preparation' })).toContainText('Standalone resources are retained for 24 hours');
  await expect(page.getByRole('alertdialog')).toContainText('Maximum active learner container resources: 7');
  await page.getByRole('button', { name: 'Session' }).click();
  await page.getByRole('button', { name: '+ Create Blank Cluster' }).click();
  await expect(page.getByRole('dialog', { name: 'Create blank cluster' })).toContainText('Blank resources are standalone and retained for 24 hours');
});

test('empty account receives a non-sensitive capacity banner after RESOURCE_CAPACITY_REACHED', async ({ page }) => {
  await mockSessionPage(page, { emptyAccount: true, capacityError: true });
  await page.goto('/#practice');
  await page.getByRole('button', { name: 'Start lab' }).click();
  await page.getByRole('button', { name: 'Continue to prepare' }).click();
  await page.getByRole('button', { name: 'Session' }).click();
  const banner = page.getByTestId('resource-capacity-banner');
  await expect(banner).toContainText('Learner resource capacity is currently full');
  await expect(banner).toContainText('global limit is 7');
  await expect(banner).toContainText('This account currently has no visible sessions');
  await expect(banner).toContainText('Refresh the Session page and retry later');
  await expect(banner).not.toContainText('path-paused');
});

test('390x844 Session page keeps the retention panels usable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockSessionPage(page);
  await page.goto('/#session');
  const panel = page.getByTestId('session-retention-path-paused');
  await expect(panel).toBeVisible();
  expect(await panel.evaluate((element) => element.scrollWidth)).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: 'Resume' }).first()).toBeVisible();
});
