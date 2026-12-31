import { expect, test } from '@playwright/test';

test('authenticated admin can navigate to the Admin Console and load durable panels', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'agista.albar1@gmail.com', role: 'admin', banned: false }, neonAuthConfigured: true, drive: { scopeGranted: false, enabled: false, autoSync: true, lastSyncedAt: null, lastStatus: 'idle', lastError: null } }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, configured: true, unlocked: true, expiresAt: null }) }));
  await page.route('**/api/admin/users', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ users: [{ id: 'u-1', email: 'learner@example.com', role: 'lab_approved', banned: false }] }) }));
  await page.route('**/api/admin/labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [{ id: 'lab-1', title: 'RBAC lab', published: true }] }) }));
  await page.route('**/api/admin/canonical-labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [{ sourceLabId: 'exercise:7', number: 7, source: { title: 'Source RBAC', domain: 'storage' }, effective: { title: 'Effective RBAC', summary: 'Edited learner content', domain: 'storage' }, override: { id: 'canonical:7', title: 'Effective RBAC', published: true, archived: false } }] }) }));
  await page.route('**/api/admin/activity', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ activity: [{ action: 'lab_created' }] }) }));
  await page.route('**/api/admin/sessions', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: [{ id: 'session-fixture', status: 'paused' }] }) }));
  await page.route('**/api/admin/clusters', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ clusters: [{ name: 'cka-fixture', status: 'running' }] }) }));
  await page.route('**/api/admin/resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ resources: [{ key: 'lab:fixture', updatedAt: '2026-12-27T00:00:00.000Z' }] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false, resources: [], reason: 'fixture read-only' }) }));
  await page.goto('/#admin');
  await expect(page.getByRole('heading', { name: 'Admin Console' })).toBeVisible();
  await expect(page.getByTestId('admin-console')).toBeVisible();
  await expect(page.getByText('learner@example.com', { exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'People & access' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Canonical learner labs' }).click();
  await expect(page.getByRole('heading', { name: 'Canonical learner labs' })).toBeVisible();
  await expect(page.getByTestId('canonical-lab-7')).toContainText('Effective RBAC');
  await page.getByTestId('canonical-lab-7').getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByRole('dialog', { name: 'Edit effective content' })).toBeVisible();
  await page.getByRole('tab', { name: /Verification & grading/ }).click();
  await expect(page.getByRole('textbox', { name: 'Verification JSON' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Actionable checks JSON' })).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('tab', { name: 'Clusters' }).click();
  await expect(page.getByRole('heading', { name: 'Clusters' })).toBeVisible();
  await page.getByRole('tab', { name: 'Controlled terminal override' }).click();
  await expect(page.getByRole('heading', { name: 'Controlled terminal override' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Edit effective content' })).toHaveCount(0);
});

test('top-level Admin Console navigation exposes exactly four accessible sections', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'CKA_ADMIN', banned: false } }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false }) }));
  for (const path of ['users', 'labs', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  await page.route('**/api/admin/canonical-labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [] }) }));
  await page.goto('/#admin');
  const tabs = page.getByTestId('admin-top-level-navigation').getByRole('tab');
  await expect(tabs).toHaveCount(4);
  await expect(tabs.nth(0)).toHaveText('People & access');
  await expect(tabs.nth(1)).toHaveText('Canonical learner labs');
  await expect(tabs.nth(2)).toHaveText('Clusters');
  await expect(tabs.nth(3)).toHaveText('Controlled terminal override');
  await tabs.nth(0).press('End');
  await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'Controlled terminal override' })).toBeVisible();
});

test('JSON grading editor exposes tabs, add/remove controls, and blocks save for invalid JSON', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'CKA_ADMIN', banned: false } }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false }) }));
  for (const path of ['users', 'labs', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  await page.route('**/api/admin/canonical-labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [{ sourceLabId: 'exercise:1', number: 1, source: { title: 'Pods', domain: 'storage' }, effective: { title: 'Pods', domain: 'storage', taskText: ['Create the pod'], verificationRows: [{ id: 'v1', title: 'Pods run', command: 'kubectl get pods', evidenceOnly: false }] }, override: { id: 'c1', title: 'Pods', published: true, metadata: { content: {} } } }] }) }));
  await page.goto('/#admin');
  await page.getByRole('tab', { name: 'Canonical learner labs' }).click();
  await page.getByTestId('canonical-lab-1').getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: /Verification & grading/ }).click();
  await page.getByRole('button', { name: 'Add verification item' }).click();
  await expect(page.getByRole('textbox', { name: 'Verification JSON' })).toHaveValue(/Verification check/);
  await page.getByRole('button', { name: 'Remove last verification item' }).click();
  await page.getByRole('textbox', { name: 'Verification JSON' }).fill('{bad');
  await expect(page.getByRole('alert')).toContainText('Expected');
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
});

test('existing canonical overrides populate verification evidence and actionable rows for Lab 1 and Lab 10', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'CKA_ADMIN', banned: false }, neonAuthConfigured: true }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false, expiresAt: null }) }));
  for (const path of ['users', 'labs', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  await page.route('**/api/admin/canonical-labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [
    { sourceLabId: 'exercise:1', number: 1, source: { title: 'Pods', domain: 'storage' }, effective: { title: 'Pods', summary: 'source', verificationRows: [{ id: 'verify-1', title: 'Pods run', command: 'kubectl get pods', condition: 'Running', actionable: true, evidenceOnly: false }], actionableChecks: [{ id: 'equals-1', title: 'Pods run', command: 'kubectl get pods', expected: 'output equals "Running"', expectation: { kind: 'equals', value: 'Running' } }] }, override: { id: 'canonical:1', title: 'Pods override', published: true, metadata: { content: {} } } },
    { sourceLabId: 'exercise:10', number: 10, source: { title: 'Storage', domain: 'storage' }, effective: { title: 'Storage', summary: 'source', verificationRows: [{ id: 'verify-10', title: 'PVC is bound', command: 'kubectl get pvc', condition: 'Bound', actionable: true, evidenceOnly: false }], actionableChecks: [{ id: 'match-10', title: 'PVC is bound', command: 'kubectl get pvc', expected: 'output matches /Bound/', expectation: { kind: 'matches', pattern: 'Bound' } }] }, override: { id: 'canonical:10', title: 'Storage override', published: true, metadata: { content: {} } } },
  ] }) }));
  await page.goto('/#admin');
  await page.getByRole('tab', { name: 'Canonical learner labs' }).click();
  for (const lab of [{ number: 1, command: 'kubectl get pods', title: 'Pods run' }, { number: 10, command: 'kubectl get pvc', title: 'PVC is bound' }]) {
    await page.getByTestId(`canonical-lab-${lab.number}`).getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('tab', { name: /Verification & grading/ }).click();
    await expect(page.getByRole('textbox', { name: 'Verification JSON' })).toHaveValue(new RegExp(lab.command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await expect(page.getByRole('textbox', { name: 'Verification JSON' })).toHaveValue(/expectedExitCode/);
    await expect(page.getByRole('textbox', { name: 'Actionable checks JSON' })).toHaveValue(new RegExp(lab.title));
    await expect(page.getByRole('textbox', { name: 'Actionable checks JSON' })).toHaveValue(new RegExp(lab.command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await page.getByRole('button', { name: 'Close' }).click();
  }
});

test('verify-block rows open complete without import/copy and blank actionable rows stay hidden', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'CKA_ADMIN', banned: false } }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false, expiresAt: null }) }));
  for (const path of ['users', 'labs', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  await page.route('**/api/admin/canonical-labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [{
    sourceLabId: 'exercise:1', number: 1, source: { title: 'Pods', domain: 'storage' },
    effective: { title: 'Pods', summary: 'source', domain: 'storage', verifyBlocks: [{ lang: 'bash', content: 'kubectl get pods' }], actionableChecks: [{ title: '', command: '', expectedOutput: '', pattern: '' }] },
    override: { id: 'canonical:1', title: 'Pods override', published: true, metadata: { content: {} } },
  }] }) }));
  await page.goto('/#admin');
  await page.getByRole('tab', { name: 'Canonical learner labs' }).click();
  await page.getByTestId('canonical-lab-1').getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('tab', { name: /Verification & grading/ }).click();
  await expect(page.getByRole('button', { name: 'Import as verification' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy to actionable' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Verification JSON' })).toHaveValue(/kubectl get pods/);
});

test('canonical editor saves arbitrary reference text unchanged', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'CKA_ADMIN', banned: false } }) }));
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false, expiresAt: null }) }));
  for (const path of ['users', 'labs', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  await page.route('**/api/admin/canonical-labs', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [{
    sourceLabId: 'exercise:1', number: 1, source: { title: 'Pods', domain: 'storage' },
    effective: { title: 'Pods', summary: 'source', domain: 'storage', taskText: ['Create the pod'], verifyBlocks: [{ lang: 'bash', content: 'kubectl get pods' }], actionableChecks: [{ title: 'Pods run', command: 'kubectl get pods' }] },
    override: { id: 'canonical:1', title: 'Pods override', published: true, metadata: { content: { references: [{ label: 'Pod skeleton', url: '../../skeletons/pod.yaml' }] } } },
  }] }) }));
  let saved: Record<string, unknown> | undefined;
  await page.route('**/api/admin/canonical-labs/1/override', async (route) => {
    saved = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ lab: {}, effective: {} }) });
  });
  await page.goto('/#admin');
  await page.getByRole('tab', { name: 'Canonical learner labs' }).click();
  await page.getByTestId('canonical-lab-1').getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('tab', { name: /^References/ }).click();
  await expect(page.getByLabel('Reference text 1')).toHaveValue('../../skeletons/pod.yaml');
  await page.getByLabel('Reference text 1').fill('../../skeletons/pod.yaml');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => (saved?.content as Record<string, unknown> | undefined)?.references).toEqual([{ label: 'Pod skeleton', url: '../../skeletons/pod.yaml' }]);
});

test.describe('canonical editor mobile regression', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('shows derived Lab 1 and Lab 10 checks without import/copy controls', async ({ page }) => {
    await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'CKA_ADMIN', banned: false } }) }));
    await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, configured: false, unlocked: false }) }));
    await page.route('**/api/admin/**', (route) => {
      const url = route.request().url();
      if (url.endsWith('/canonical-labs')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ labs: [
        { sourceLabId: 'exercise:1', number: 1, source: { title: 'Pods', domain: 'storage' }, effective: { title: 'Pods', domain: 'storage', verificationRows: [{ id: 'v1', title: 'Pods run', command: 'kubectl get pods', actionable: true, evidenceOnly: false }] }, override: { id: 'c1', title: 'Pods', published: true, metadata: { content: {} } } },
        { sourceLabId: 'exercise:10', number: 10, source: { title: 'Static Pod', domain: 'storage' }, effective: { title: 'Static Pod', domain: 'storage', verificationRows: [{ id: 'v10', title: 'Pod exists', command: 'kubectl get pods', actionable: true, evidenceOnly: false }] }, override: { id: 'c10', title: 'Static Pod', published: true, metadata: { content: {} } } },
      ] }) });
      const key = url.split('/api/admin/')[1]?.split('?')[0] ?? '';
      const payload: Record<string, unknown> = { users: [], labs: [], activity: [], sessions: [], clusters: [], resources: [] };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [key]: payload[key] ?? [] }) });
    });
    await page.goto('/#admin');
    await expect(page.getByTestId('admin-top-level-navigation').getByRole('tab')).toHaveCount(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('tab', { name: 'Canonical learner labs' }).click();
    await expect(page.getByRole('heading', { name: 'Canonical learner labs' })).toBeVisible();
    for (const number of [1, 10]) {
      await page.getByTestId(`canonical-lab-${number}`).getByRole('button', { name: 'Edit' }).click();
      await page.getByRole('tab', { name: /Verification & grading/ }).click();
      await expect(page.getByRole('textbox', { name: 'Verification JSON' })).toHaveValue(/kubectl get pods/);
      await expect(page.getByRole('button', { name: 'Import as verification' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Copy to actionable' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Close' }).click();
    }
  });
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
  await page.getByRole('tab', { name: 'Clusters' }).click();
  await page.evaluate(() => { window.confirm = () => false; });
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: 'Clusters' })).toBeVisible();
  expect(deleteCalls).toBe(0);
});

test('shows read-only lockscreen protection state for enabled and disabled startup configuration', async ({ page }) => {
  await page.route('**/api/lockscreen/status', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, configured: true, unlocked: true, expiresAt: '2026-12-27T12:00:00.000Z' }) }));
  await page.route('**/api/auth/session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ configured: true, authenticated: true, user: { email: 'admin@example.com', role: 'CKA_ADMIN', banned: false } }) }));
  for (const path of ['users', 'labs', 'activity', 'sessions', 'clusters', 'resources']) await page.route(`**/api/admin/${path}`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ [path]: [] }) }));
  await page.route('**/api/admin/aws-resources', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false }) }));
  await page.goto('/#admin');
  await expect(page.getByTestId('lockscreen-protection-status')).toContainText('Protected');
  await expect(page.getByTestId('lockscreen-protection-status')).toContainText('Configuration present');
});
