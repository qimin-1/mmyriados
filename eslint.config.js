import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/*
 * Node globals for plain `.mjs` helpers.
 *
 * The gate scripts and the live-test helper are Node programs, not browser code:
 * without these declarations `process`, `console` and `Buffer` are reported as
 * undefined and the lint gate fails on files that run correctly. TypeScript
 * sources get them from `@types/node` through the compiler; plain JS does not,
 * and `globals` is not a dependency of this repo.
 */
const NODE_GLOBALS = {
  process: 'readonly',
  console: 'readonly',
  Buffer: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  URL: 'readonly',
  TextEncoder: 'readonly',
  fetch: 'readonly',
};

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'data/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Zero `any` in the source tree, so this is an error rather than advice:
      // the casts that used to hide real bugs (`options: never`, wrong
      // envOptions shapes) all started life as an escape hatch.
      '@typescript-eslint/no-explicit-any': 'error'
    }
  },
  {
    files: ['**/*.mjs', '**/*.cjs', 'scripts/**/*.js', 'apps/town-server/src/live/**/*.mjs'],
    languageOptions: {
      globals: NODE_GLOBALS,
    },
  }
);
