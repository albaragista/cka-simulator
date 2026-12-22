import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

function legalRoutePlugin() {
  return {
    name: 'cka-legal-route-index',
    configureServer(server: { middlewares: { use: (handler: (req: any, res: any, next: () => void) => void) => void } }) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split('?', 1)[0];
        const file = pathname === '/ref/policy'
          ? resolve(process.cwd(), 'public/ref/policy/index.html')
          : pathname === '/ref/terms'
            ? resolve(process.cwd(), 'public/ref/terms/index.html')
            : null;
        if (!file) return next();
        res.statusCode = 200;
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(readFileSync(file));
      });
    },
  };
}
if (previewVercelBranchUrl) {
  previewDefine['import.meta.env.VITE_VERCEL_BRANCH_URL'] = JSON.stringify(previewVercelBranchUrl);
}

export default defineConfig({
  plugins: [legalRoutePlugin(), react(), tailwindcss()],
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
