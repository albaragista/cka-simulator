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

export function isVercelPreviewBuild(env: Record<string, string | undefined>): boolean {
  // Only an explicit preview environment may relax production validation.
  return env.VERCEL_ENV === 'preview';
}

export function resolveBuildEndpoints(env: Record<string, string | undefined>): {
  api?: string;
  ws?: string;
  preview: boolean;
} {
  const preview = isVercelPreviewBuild(env);
  const previewHost = env.VERCEL_URL || env.VERCEL_BRANCH_URL;
  return {
    api: preview && !env.VITE_API_BASE_URL && previewHost ? `https://${previewHost}` : env.VITE_API_BASE_URL,
    ws: preview && !env.VITE_WS_BASE_URL && previewHost ? `wss://${previewHost}` : env.VITE_WS_BASE_URL,
    preview,
  };
}

/**
 * The UI talks to the backend on 127.0.0.1:5174. Proxying in dev keeps the
 * frontend origin-clean (no CORS) and lets the terminal take the same
 * `ws://<host>/ws/terminal` path in dev and in the production bundle.
 */
const BACKEND = process.env.CKA_BACKEND ?? 'http://127.0.0.1:5174';

export default defineConfig(({ mode }) => {
  const env = { ...process.env };
  // Vercel preview deployments have a stable HTTPS URL supplied by Vercel,
  // but do not necessarily have the production backend secrets configured.
  // Point previews at their own origin so same-origin routing still works;
  // production builds continue to require explicit endpoint configuration.
  const { api: previewApi, ws: previewWs, preview: vercelPreview } = resolveBuildEndpoints(env);
  const buildEnv = { ...env, VITE_API_BASE_URL: previewApi, VITE_WS_BASE_URL: previewWs };
  // Preview bundles can use same-origin defaults when Vercel's URL is not
  // forwarded through a wrapper; deployed production still fails closed.
  validateBuildEndpointConfig(buildEnv, mode === 'production' && !vercelPreview);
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
  define: {
    'import.meta.env.VITE_API_BASE_URL': JSON.stringify(previewApi),
    'import.meta.env.VITE_WS_BASE_URL': JSON.stringify(previewWs),
  },
  };
});
