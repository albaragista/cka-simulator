import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './apps/web/tests/browser',
  timeout: 30_000,
  use: {
    browserName: 'chromium',
    baseURL: 'https://cka-sigma.vercel.app',
    ignoreHTTPSErrors: true,
    headless: true,
  },
  webServer: {
    command: 'VITE_NEON_AUTH_URL=https://auth.example.test npm run dev -w @cka/web',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
