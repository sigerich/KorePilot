import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

// The license texts of everything in the binary (made by scripts/third-party-notices.mjs), served next to the SPA
// at /THIRD_PARTY_NOTICES.txt and linked from the About dialog.
const notices = (): Plugin => ({
  name: 'third-party-notices',
  apply: 'build',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'THIRD_PARTY_NOTICES.txt', source: readFileSync('../THIRD_PARTY_NOTICES.txt', 'utf8') });
  },
});

// Dev: Vite on :5173 proxies /api and /k8s (incl. websockets for VNC) to the Go backend on :8080.
// Build: output straight into the Go embed dir.
const backend = 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react(), notices()],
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
