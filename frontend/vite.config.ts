import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';

declare const process: { env: Record<string, string | undefined> };
const BACKEND_ORIGIN = (typeof process !== 'undefined' && process.env?.DOTABYSS_BACKEND_URL) || 'http://127.0.0.1:8777';

export default defineConfig({
  plugins: [preact()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': {
        target: BACKEND_ORIGIN,
        changeOrigin: true,
      },
      '/data': {
        target: BACKEND_ORIGIN,
        changeOrigin: true,
      },
      '/healthz': {
        target: BACKEND_ORIGIN,
        changeOrigin: true,
      },
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['tests/**/*.test.ts'],
  },
});
