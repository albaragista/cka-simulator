import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './apps/web/tests/browser',
  timeout: 30_000,
  use: {
    browserName: 'chromium',
    baseURL: 'http://127.0.0.1:4174',
    ignoreHTTPSErrors: true,
    headless: true,
  },
  webServer: {
    command: 'VITE_PORT=4174 VITE_NEON_AUTH_URL=https://auth.example.test npm run dev -w @cka/web -- --bypass-lock',
    url: 'http://127.0.0.1:4174',
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
