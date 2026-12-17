import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * The UI talks to the backend on 127.0.0.1:5174. Proxying in dev keeps the
 * frontend origin-clean (no CORS) and lets the terminal take the same
 * `ws://<host>/ws/terminal` path in dev and in the production bundle.
 */
const BACKEND = process.env.CKA_BACKEND ?? 'http://127.0.0.1:5174';

const isVercelPreview = process.env.VERCEL_ENV === 'preview';
const previewVercelUrl =
  process.env.VITE_VERCEL_URL ?? (isVercelPreview ? process.env.VERCEL_URL : undefined);
const previewVercelBranchUrl =
  process.env.VITE_VERCEL_BRANCH_URL ?? (isVercelPreview ? process.env.VERCEL_BRANCH_URL : undefined);

const previewDefine: Record<string, string> = {};
if (previewVercelUrl) {
  previewDefine['import.meta.env.VITE_VERCEL_URL'] = JSON.stringify(previewVercelUrl);
}
if (previewVercelBranchUrl) {
  previewDefine['import.meta.env.VITE_VERCEL_BRANCH_URL'] = JSON.stringify(previewVercelBranchUrl);
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: previewDefine,
  server: {
    port: 5173,
    strictPort: true,
    host: '127.0.0.1',
    allowedHosts: ['host.docker.internal', '.vercel.run'],
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/ws': { target: BACKEND, ws: true, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
