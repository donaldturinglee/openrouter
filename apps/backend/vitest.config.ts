import {defineConfig} from 'vitest/config';

// Vitest reads this file's default export.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
