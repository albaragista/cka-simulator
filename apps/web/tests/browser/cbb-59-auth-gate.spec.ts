import { expect, test, type Page } from '@playwright/test';

async function mockBoot(page: Page, authenticated: boolean, calls: string[]) {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (['/api/history', '/api/study/profile', '/api/study/progress'].includes(url.pathname)) {
      calls.push(url.pathname);
    }
    if (url.pathname === '/api/lockscreen/status') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: true }) });
    }
    if (url.pathname === '/api/auth/session') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        configured: true,
        authenticated,
        user: authenticated ? { id: 'u1', email: 'learner@example.com', name: 'Learner', pictureUrl: null } : null,
        drive: { scopeGranted: false, enabled: false, autoSync: false, lastSyncedAt: null, lastStatus: 'idle', lastError: null },
      }) });
    }
    if (url.pathname === '/api/exercises' || url.pathname === '/api/mock-exams' || url.pathname === '/api/study/paths') {
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    }
    if (url.pathname === '/api/attendance') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ days: [] }) });
    if (url.pathname === '/api/sessions') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: [] }) });
    if (url.pathname === '/api/usage') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: [], totals: { sessions: 0, activeMinutes: 0, attempts: 0, examHours: 0, practiceHours: 0 }, activities: [] }) });
    if (url.pathname === '/api/history') return route.fulfill({ contentType: 'application/json', body: '[]' });
    if (url.pathname === '/api/study/profile') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ profile: {} }) });
    if (url.pathname === '/api/study/progress') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ progress: { pathId: null, done: [] } }) });
    return route.fulfill({ contentType: 'application/json', body: '{}' });
  });
}

test('cold unauthenticated learner boot makes no protected calls or console errors', async ({ page }) => {
  const calls: string[] = [];
  const errors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await mockBoot(page, false, calls);
  await page.goto('/#settings');
  await expect(page.getByTestId('google-signed-out')).toBeVisible();
  await page.waitForTimeout(250);
  expect(calls).toEqual([]);
  expect(errors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('authenticated learner boot still loads history and study data', async ({ page }) => {
  const calls: string[] = [];
  await mockBoot(page, true, calls);
  await page.goto('/#settings');
  await expect.poll(() => calls).toEqual(expect.arrayContaining(['/api/history', '/api/study/profile', '/api/study/progress']));
});
