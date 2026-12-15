import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/*.test.ts', 'apps/town-server/**/*.test.ts', 'apps/edge-agents/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['**/*.live.test.ts', '**/node_modules/**', '**/dist/**'],
    testTimeout: 30000,
    fileParallelism: false
  }
});
