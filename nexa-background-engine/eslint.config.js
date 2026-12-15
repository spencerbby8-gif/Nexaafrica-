// ESLint flat config (ESLint 9+).
//
// Two typed projects:
//   - src/**     → tsconfig.json (production; no node types)
//   - test/**    → tsconfig.test.json (test; includes node types + @ alias)
//
// This ensures Worker tests are linted with the test tsconfig without
// polluting production typechecking.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // ── Base ignores ────────────────────────────────────────────
  {
    ignores: ['dist/**', 'node_modules/**', '.wrangler/**', 'wrangler.toml', 'scripts/**/*.mjs'],
  },

  // ── JS recommended (base) ──────────────────────────────────
  js.configs.recommended,

  // ── TypeScript recommended (base, untyped) ─────────────────
  ...tseslint.configs.recommended,

  // ── Production project: src/** with tsconfig.json ───────────
  tseslint.config(
    {
      files: ['src/**/*.ts'],
      languageOptions: {
        parserOptions: {
          project: './tsconfig.json',
          tsconfigRootDir: import.meta.dirname,
        },
      },
      rules: {
        // Relax a few rules for the Worker context
        '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
        '@typescript-eslint/no-explicit-any': 'warn',
      },
    },
    {
      files: ['src/**/*.ts'],
      linterOptions: {
        // Cloudflare Workers use eslint-plugin-worker? No — keep standard.
      },
    },
  ),

  // ── Test project: test/** with tsconfig.test.json ───────────
  tseslint.config(
    {
      files: ['test/**/*.ts'],
      languageOptions: {
        parserOptions: {
          project: './tsconfig.test.json',
          tsconfigRootDir: import.meta.dirname,
        },
      },
      rules: {
        // Tests can use node: imports, console, etc.
        'no-console': 'off',
        '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      },
    },
  ),

  // ── Vitest config file ──────────────────────────────────────
  {
    files: ['vitest.config.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.test.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
);
