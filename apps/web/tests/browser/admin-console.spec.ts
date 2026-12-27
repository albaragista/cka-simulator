import { expect, test } from '@playwright/test';

test('authenticated admin can navigate to the Admin Console and load durable panels', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'agista.albar1@gmail.com', role: 'admin', banned: false }, neonAuthConfigured: true, drive: { scopeGranted: false, enabled: false, autoSync: true, lastSyncedAt: null, lastStatus: 'idle', lastError: null } }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, configured: true, unlocked: true, expiresAt: null }) }));
  await page.route('**/api/admin/users', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ users: [{ id: 'u-1', email: 'learner@example.com', role: 'lab_approved', banned: false }] }) }));
  await page.route('**/api/admin/labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [{ id: 'lab-1', title: 'RBAC lab', published: true }] }) }));
  await page.route('**/api/admin/activity', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ activity: [{ action: 'lab_created' }] }) }));
  await page.route('**/api/admin/sessions', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: [{ id: 'session-fixture', status: 'paused' }] }) }));
  await page.route('**/api/admin/clusters', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ clusters: [{ name: 'cka-fixture', status: 'running' }] }) }));
  await page.route('**/api/admin/resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ resources: [{ key: 'lab:fixture', updatedAt: '2026-12-27T00:00:00.000Z' }] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false, resources: [], reason: 'fixture read-only' }) }));
  await page.goto('/#admin');
  await expect(page.getByRole('heading', { name: 'Admin Console' })).toBeVisible();
  await expect(page.getByTestId('admin-console')).toBeVisible();
  await expect(page.getByText('learner@example.com', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Clusters' })).toBeVisible();
});

test('cancelled destructive actions do not call the admin API', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'agista.albar1@gmail.com', role: 'admin', banned: false }, neonAuthConfigured: true }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false, expiresAt: null }) }));
  await page.route('**/api/admin/users', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ users: [{ id: 'u-1', email: 'learner@example.com', role: null, banned: false }] }) }));
  await page.route('**/api/admin/labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [] }) }));
  await page.route('**/api/admin/activity', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ activity: [] }) }));
  await page.route('**/api/admin/sessions', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  await page.route('**/api/admin/clusters', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ clusters: [{ name: 'cka-fixture', status: 'running' }] }) }));
  await page.route('**/api/admin/resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ resources: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  let deleteCalls = 0;
  await page.route('**/api/admin/clusters/**', (route) => { if (route.request().method() === 'POST') deleteCalls += 1; return route.fulfill({ contentType: 'application/json', body: JSON.stringify(route.request().method() === 'POST' ? { ok: true } : { clusters: [{ name: 'cka-fixture', status: 'running' }] }) }); });
  await page.goto('/#admin');
  await page.evaluate(() => { window.confirm = () => false; });
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: 'Clusters' })).toBeVisible();
  expect(deleteCalls).toBe(0);
});

test('shows read-only lockscreen protection state for enabled and disabled startup configuration', async ({ page }) => {
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, configured: true, unlocked: true, expiresAt: '2026-12-27T12:00:00.000Z' }) }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'admin', banned: false } }) }));
  for (const path of ['users', 'labs', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  await page.goto('/#admin');
  await expect(page.getByTestId('lockscreen-protection-status')).toContainText('Protected');
  await expect(page.getByTestId('lockscreen-protection-status')).toContainText('Configuration present');
});

test('authoring roundtrip uses the canonical lab contract', async ({ page }) => {
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false }) }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'admin', banned: false }, drive: { scopeGranted: false, enabled: false, autoSync: true, lastSyncedAt: null, lastStatus: 'idle', lastError: null } }) }));
  for (const path of ['users', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  let labs = [{ id: 'lab-1', accountId: 'acct-1', title: 'RBAC lab', taskSteps: ['Inspect'], commandValidations: [{ command: 'kubectl get pods', expectedOutput: 'Running' }], references: [], domainId: 'storage', notes: 'Initial notes', published: false, createdAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z' }];
  const payloads: Array<{ method: string; body: Record<string, unknown> }> = [];
  await page.route('**/api/admin/labs', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs }) });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    payloads.push({ method: route.request().method(), body });
    labs = [{ ...labs[0]!, ...body, id: labs[0]!.id } as typeof labs[number]];
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(labs[0]) });
  });
  await page.route('**/api/admin/labs/lab-1', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    payloads.push({ method: route.request().method(), body });
    labs = [{ ...labs[0]!, ...body, id: 'lab-1' } as typeof labs[number]];
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(labs[0]) });
  });
  await page.goto('/#admin');
  await page.getByRole('button', { name: 'Add task step' }).click();
  await page.getByRole('button', { name: 'Add task step' }).click();
  await page.getByRole('textbox', { name: 'Task step 1' }).fill('Inspect');
  await page.getByRole('textbox', { name: 'Task step 2' }).fill('Apply fix');
  await page.getByRole('button', { name: 'Add command validation' }).click();
  await page.getByLabel('Validation command 1').fill('kubectl get deploy');
  await page.getByLabel('Expected output 1').fill('Available');
  await page.getByLabel('Lab title').fill('New RBAC lab');
  await page.getByLabel('Lab domain').selectOption('storage');
  await page.getByLabel('Lab notes').fill('Canonical notes');
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect.poll(() => payloads.length).toBeGreaterThan(0);
  expect(payloads[0]).toMatchObject({ method: 'POST', body: { taskSteps: ['Inspect', 'Apply fix'], domainId: 'storage', notes: 'Canonical notes', commandValidations: [{ command: 'kubectl get deploy', expectedOutput: 'Available' }] } });
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByLabel('Lab notes')).toHaveValue('Canonical notes');
  await page.getByLabel('Lab notes').fill('Edited notes');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect.poll(() => payloads.filter((entry) => entry.method === 'PATCH').length).toBe(1);
  expect(payloads[1]).toMatchObject({ method: 'PATCH', body: { domainId: 'storage', notes: 'Edited notes' } });
});
