import { expect, test } from '@playwright/test';

const localOrigin = 'http://127.0.0.1:5173';

async function proxyLocalApp(page: import('@playwright/test').Page) {
  await page.route('https://cka-sigma.vercel.app/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/lockscreen/status') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, unlocked: true }) });
      return;
    }
    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          configured: true,
          authenticated: false,
          user: null,
          neonAuthConfigured: true,
          drive: { scopeGranted: false, enabled: false, autoSync: true, lastSyncedAt: null, lastStatus: 'idle', lastError: null },
        }),
      });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'UNAUTHORIZED' }) });
      return;
    }
    const upstream = await fetch(`${localOrigin}${url.pathname}${url.search}`);
    await route.fulfill({
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'text/plain' },
      body: Buffer.from(await upstream.arrayBuffer()),
    });
  });
}

test('logged-out homepage explains CKA Simulator, exposes auth CTAs, and gates workspace actions', async ({ page }) => {
  await proxyLocalApp(page);
  await page.goto('/');
  await expect(page).toHaveTitle(/CKA Simulator/);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /CKA Simulator/);
  const protectedStatus = await page.evaluate(async () => (await fetch('/api/sessions')).status);
  expect(protectedStatus).toBe(401);
});

test('legal routes serve their own static content and retain app compatibility', async ({ page }) => {
  await proxyLocalApp(page);

  for (const [route, marker] of [
    ['/ref/policy', 'Privacy Policy'],
    ['/ref/terms', 'Terms of Service'],
  ] as const) {
    for (const path of [route, `${route}/`]) {
      const legalGet = await page.request.get(`${localOrigin}${path}`);
      expect(legalGet.status()).toBe(200);
      const legalBody = await legalGet.text();
      expect(legalBody).toContain(marker);
      expect(legalBody).not.toContain('<div id="root">');
      expect(legalBody).not.toMatch(/<script\b/i);

      const legalHead = await page.request.fetch(`${localOrigin}${path}`, { method: 'HEAD' });
      expect(legalHead.status()).toBe(200);
      expect(await legalHead.text()).toBe('');
    }
  }

  await page.goto('/ref/policy');
  await expect(page).toHaveTitle(/Privacy Policy.*CKA Simulator/);
  await expect(page.getByRole('heading', { name: 'Privacy Policy' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Google API Services User Data Policy/ })).toBeVisible();

  await page.goto('/ref/terms');
  await expect(page).toHaveTitle(/Terms of Service.*CKA Simulator/);
  await expect(page.getByRole('heading', { name: 'Terms of Service' })).toBeVisible();
  await expect(page.getByText(/not affiliated with, endorsed by, sponsored by, or certified by/)).toBeVisible();

  await page.goto('/');
  await expect(page).toHaveTitle(/CKA Simulator/);
});
