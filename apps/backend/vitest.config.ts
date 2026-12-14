import {defineConfig} from 'vitest/config';

// Vitest reads this file's default export.
export default defineConfig({
  test: {
    environment: 'node',
    maxWorkers: 4,
    include: ['tests/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
