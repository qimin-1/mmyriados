import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['**/*.live.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 120000,
    fileParallelism: false
  }
});
