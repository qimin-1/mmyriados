import js from '@eslint/js';
import tseslint from 'typescript-eslint';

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
  }
);
