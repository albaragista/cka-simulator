import { expect, test, type Page } from '@playwright/test';

const authSession = {
  configured: true,
  authenticated: true,
  user: { email: 'learner@example.com', role: 'lab_approved', banned: false },
  neonAuthConfigured: true,
  drive: {
    scopeGranted: true,
    enabled: true,
    autoSync: true,
    lastSyncedAt: null,
    lastStatus: 'idle',
    lastError: null,
  },
};

const exercise = {
  number: 10,
  id: 'exercise-10',
  title: 'Configure a static pod',
  domain: 'workloads-scheduling',
  domainName: 'Workloads & Scheduling',
  domainWeight: 20,
  difficulty: 'Medium',
  estimatedMinutes: 20,
  runnable: 'direct',
  requirements: [],
  countsTowardWeight: true,
  summary: 'Lab 10 runtime fixture',
  hints: [],
  setupBlocks: [],
  solution: { summary: '', prose: [], blocks: [] },
  tasks: [],
  taskText: ['Create the static pod'],
  gotchas: [],
  keyLearning: [],
  conventions: [],
  context: [],
  setupProse: [],
  verifyBlocks: [],
  cleanupBlocks: [],
  resources: [],
  taskChecks: [],
};

async function mockLearnerRuntime(page: Page, options: { failFirstStart?: boolean; activeSession?: boolean } = {}) {
  let startCalls = 0;
  const seenCookies = new Set<string>();
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const cookie = request.headers().cookie;
    if (cookie) seenCookies.add(cookie);
    const url = new URL(request.url());
    if (url.pathname === '/api/lockscreen/status') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: true }) });
    }
    if (url.pathname === '/api/auth/session') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(authSession) });
    }
    if (url.pathname === '/api/exercises') return route.fulfill({ contentType: 'application/json', body: JSON.stringify([exercise]) });
    if (url.pathname === '/api/mock-exams') return route.fulfill({ contentType: 'application/json', body: '[]' });
    if (url.pathname === '/api/study/paths') return route.fulfill({ contentType: 'application/json', body: '[]' });
    if (url.pathname === '/api/history') return route.fulfill({ contentType: 'application/json', body: '[]' });
    if (url.pathname === '/api/attendance') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ days: [] }) });
    if (url.pathname === '/api/study/profile') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ profile: {} }) });
    if (url.pathname === '/api/study/progress') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ progress: { pathId: null, done: [] } }) });
    if (url.pathname === '/api/usage') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: [], totals: { sessions: 0, activeMinutes: 0, attempts: 0, examHours: 0, practiceHours: 0 }, activities: [] }) });
    if (url.pathname === '/api/sessions' && request.method() === 'GET') {
      const sessions = options.activeSession ? [{ id: 'lab10-session', clusterName: 'cka-lab10', kind: 'exercise', exerciseNumber: 10, planPath: null, status: 'running', createdAt: '2027-01-02T00:00:00.000Z', startedAt: '2027-01-02T00:00:00.000Z', finishedAt: null, updatedAt: '2027-01-02T00:00:00.000Z', resourceRetention: { sessionKind: 'standalone', retentionHours: 24, status: 'active', lastActivityAt: null, deletesAt: null, displayTimeZone: 'Asia/Jakarta' }, resourceCapacity: { limit: 7, used: 1, available: 6 } }] : [];
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions }) });
    }
    if (url.pathname === '/api/sessions/lab10-session') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: 'lab10-session', cluster: 'cka-lab10', context: 'kind-cka-lab10', createdAt: '2027-01-02T00:00:00.000Z', exam: null, prep: null, exerciseNumber: 10, planPath: null, status: 'running', resourceRetention: { sessionKind: 'standalone', retentionHours: 24, status: 'active', lastActivityAt: null, deletesAt: null, displayTimeZone: 'Asia/Jakarta' } }) });
    }
    if (url.pathname === '/api/sessions' && request.method() === 'POST') {
      startCalls += 1;
      if (options.failFirstStart && startCalls === 1) {
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'SERVICE_UNAVAILABLE', message: 'temporary provisioning failure' }) });
      }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        id: 'lab10-session', cluster: 'cka-lab10', context: 'kind-cka-lab10', createdAt: '2027-01-02T00:00:00.000Z',
        exam: null, prep: null, exerciseNumber: 10, planPath: null, status: 'running',
      }) });
    }
    if (url.pathname === '/api/sync/drive/sync' && request.method() === 'POST') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        ok: true, syncedAt: '2027-01-02T00:00:00.000Z', summary: { attempts: 0, completedExercises: 0, knowledgeRead: 0 },
        clientLocalStorage: { theme: 'dark' },
      }) });
    }
    if (url.pathname === '/api/sync/drive/settings') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(authSession) });
    if (url.pathname === '/api/admin/clusters') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ clusters: [] }) });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({}) });
  });
  await page.context().addCookies([{ name: 'cka_session', value: 'opaque-session-cookie', url: 'http://127.0.0.1:4174' }]);
  return { seenCookies, getStartCalls: () => startCalls };
}

test('authenticated learner session cookie propagates through navigation and Drive sync', async ({ page }) => {
  const state = await mockLearnerRuntime(page);
  const driveRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/sync/drive/sync')) driveRequests.push(request.headers().cookie ?? '');
  });
  await page.goto('/#settings');
  await expect(page.getByRole('heading', { name: 'Usage & Settings' })).toBeVisible();
  await expect(page.getByTestId('google-drive-enabled')).toBeVisible();
  await page.getByTestId('drive-sync-now-button').click();
  await expect(page.getByText(/Synced with Google Drive/)).toBeVisible();
  await page.getByRole('button', { name: 'Practice' }).click();
  await expect(page.getByRole('heading', { name: 'Practice', exact: true })).toBeVisible();
  expect(driveRequests[0]).toContain('cka_session=opaque-session-cookie');
  expect([...state.seenCookies].some((value) => value.includes('cka_session=opaque-session-cookie'))).toBe(true);
});

test('Lab 10 preparation exposes retry and retains the selected lab request', async ({ page }) => {
  const state = await mockLearnerRuntime(page, { failFirstStart: true });
  await page.goto('/#practice');
  await page.getByRole('button', { name: 'Start lab' }).click();
  await page.getByRole('button', { name: 'Continue to prepare' }).click();
  await expect(page.getByTestId('lab-preparation-error')).toContainText('Lab preparation failed');
  await page.getByTestId('lab-preparation-retry').click();
  await expect.poll(state.getStartCalls).toBe(2);
  await expect(page.getByTestId('lab-preparation-error')).toHaveCount(0);
  expect(page.url()).toContain('#practice');
});

test('runtime UI never renders the authenticated cookie or token-like callback values', async ({ page }) => {
  await mockLearnerRuntime(page);
  await page.goto('/?neon_auth=ok&neon_auth_token=secret-token-value#settings');
  await expect(page.getByRole('heading', { name: 'Usage & Settings' })).toBeVisible();
  const body = await page.locator('body').innerText();
  expect(body).not.toContain('secret-token-value');
  expect(body).not.toContain('opaque-session-cookie');
  expect(await page.locator('input').evaluateAll((inputs) => inputs.some((input) => input.value.includes('secret-token-value')))).toBe(false);
});

test('active Lab 10 session remains highlighted in the authenticated Session view', async ({ page }) => {
  await mockLearnerRuntime(page, { activeSession: true });
  await page.goto('/#session');
  await expect(page.getByText('Lab 10 · Configure a static pod')).toBeVisible();
  await expect(page.getByText('Running', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open' })).toBeVisible();
});
