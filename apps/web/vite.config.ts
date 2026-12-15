import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export function validateBuildEndpointConfig(env: Record<string, string | undefined>, production: boolean): void {
  if (!production) return;
  for (const [name, protocol] of [['VITE_API_BASE_URL', 'https:'], ['VITE_WS_BASE_URL', 'wss:']] as const) {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required for production builds.`);
    let url: URL;
    try { url = new URL(value); } catch { throw new Error(`${name} must be a valid URL.`); }
    if (url.protocol !== protocol || !url.hostname || url.username || url.password || url.search || url.hash) {
      throw new Error(`${name} must use ${protocol} and contain no credentials, query, or fragment.`);
    }
  }
}

/**
 * The UI talks to the backend on 127.0.0.1:5174. Proxying in dev keeps the
 * frontend origin-clean (no CORS) and lets the terminal take the same
 * `ws://<host>/ws/terminal` path in dev and in the production bundle.
 */
const BACKEND = process.env.CKA_BACKEND ?? 'http://127.0.0.1:5174';

export default defineConfig(({ mode }) => {
  const env = { ...process.env };
  validateBuildEndpointConfig(env, mode === 'production');
  return {
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    host: '127.0.0.1',
    allowedHosts: ['host.docker.internal'],
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/ws': { target: BACKEND, ws: true, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
  };
});
