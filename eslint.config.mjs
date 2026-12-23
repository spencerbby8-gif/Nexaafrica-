// Flat-config lint gate (ESLint 9 + typescript-eslint 8).
//
// `npm run lint` previously pointed at `eslint .` with no eslint dependency and
// no config file, so the script could not run at all. This config makes the
// gate real: JS recommended + TypeScript recommended (type-aware rules are
// intentionally not enabled yet — they surface hundreds of pre-existing
// `any`-related findings and would block unrelated work), plus Next's
// core-web-vitals rules.
//
// Rules deliberately tuned for this codebase, with the reason recorded here so
// the exceptions are auditable rather than accidental:
//   - no-explicit-any: OFF. ~530 sites; the AI gateway and Supabase result
//     mappings deliberately handle untyped JSON payloads. A blanket ban would
//     force a mechanical rewrite of unrelated modules.
//   - no-unused-vars: WARN. 117 pre-existing dead bindings (admin pages,
//     scripts, leftover `await` results). Reported, not blocking; promoting to
//     error needs a dedicated cleanup pass.
//   - no-empty: empty *catch* blocks are allowed (deliberate best-effort
//     recovery), any other empty block is an error.
//   - react-hooks/error-boundaries: OFF. The rule targets the legacy
//     `componentDidCatch` API removed in React 19.
//   - react-hooks/purity, set-state-in-effect, exhaustive-deps, use-memo:
//     WARN. Framework-version-specific heuristics that fire on intentional
//     SSR/cookie patterns in this app.
import js from '@eslint/js'
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      'out/**',
      'coverage/**',
      'next-env.d.ts',
      'tsconfig.tsbuildinfo',
      'nexa-background-engine/**',
      // Cloudflare build artefacts (vinext / cf CLI). Generated, not authored.
      '.cloudflare/**',
      '.vinext/**',
      'dist/**',
      // Cloudflare tooling config files are type-checked by their own project
      // (tsconfig.cloudflare.json), not by the app's type-aware lint project.
      'vite.config.ts',
      'cloudflare.config.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...nextCoreWebVitals,
  {
    rules: {
      'no-explicit-any': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'warn',
      'prefer-const': 'error',
      'no-useless-escape': 'error',
      'no-useless-catch': 'error',
      'no-constant-binary-expression': 'error',
      'no-control-regex': 'error',
      'react/no-unescaped-entities': 'error',
      '@typescript-eslint/ban-ts-comment': 'warn',
      '@typescript-eslint/no-unsafe-function-type': 'warn',
      '@typescript-eslint/no-require-imports': 'warn',
      'react-hooks/error-boundaries': 'off',
      'react-hooks/purity': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/exhaustive-deps': 'warn',
      'react-hooks/use-memo': 'warn',
      '@next/next/no-location-assign-relative-destination': 'warn',
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
)
