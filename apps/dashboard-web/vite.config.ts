import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vitest/config';

// Where @openrouter/backend answers in local development.
const BACKEND = 'http://127.0.0.1:3000';

// Vite and Vitest read this file's default export.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    // `.env.development` leaves VITE_BASE_URL empty so browser requests stay on
    // the Vite dev server's origin and proxy directly to the local backend.
    proxy: {
      '^/(?:api|v1|v1beta|mj|pg|claude|kling|sora|jimeng)(?:/|$)': {
        target: BACKEND,
        ws: true,
      },
    },
  },
  build: {
    // Vite builds into dist by default. The backend builds into build, so
    // naming it here lets one Turbo output and one ignore rule cover both.
    outDir: 'build',
  },
  test: {
    env: {
      VITE_BASE_URL: '',
      VITE_APP_TITLE: 'OpenRouter',
      VITE_TURNSTILE_SITE_KEY: '',
    },
    environment: 'jsdom',
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}', 'src/tests/**/*.test.{ts,tsx}'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
