import { expect, test } from '@playwright/test';

test('authenticated admin can navigate to the Admin Console and load durable panels', async ({ page }) => {
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, unlocked: true }) }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'agista.albar1@gmail.com', role: 'admin', banned: false }, neonAuthConfigured: true, drive: { scopeGranted: false, enabled: false, autoSync: true, lastSyncedAt: null, lastStatus: 'idle', lastError: null } }) }));
  await page.route('**/api/admin/users', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ users: [{ email: 'learner@example.com', role: 'lab_approved', banned: false }] }) }));
  await page.route('**/api/admin/labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [{ title: 'RBAC lab', published: true }] }) }));
  await page.route('**/api/admin/activity', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ activity: [{ action: 'lab_created' }] }) }));
  await page.goto('/#admin');
  await expect(page.getByRole('heading', { name: 'Admin Console' })).toBeVisible();
  await expect(page.getByTestId('admin-console')).toBeVisible();
  await expect(page.getByText('learner@example.com')).toBeVisible();
});
