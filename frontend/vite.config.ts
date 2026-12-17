import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Dev: Vite on :5173 proxies /api and /k8s (incl. websockets for VNC) to the Go backend on :8080.
// Build: output straight into the Go embed dir.
const backend = 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react()],
  server: {
    // the user guide is read from ../docs (Help.tsx)
    fs: { allow: ['..'] },
    proxy: {
      '/api': backend,
      '/k8s': { target: backend, ws: true },
    },
  },
  build: {
    outDir: '../backend/web/dist',
    emptyOutDir: true,
    target: 'esnext', // noVNC uses top-level await
  },
});
