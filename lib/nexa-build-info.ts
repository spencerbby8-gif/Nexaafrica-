/**
 * Build/deployment provenance for the current Worker instance.
 *
 * Replaces the Vercel-injected `VERCEL_GIT_COMMIT_SHA` reads. The commit SHA
 * is injected at build time by Vite (`define`, see vite.config.ts:
 * `__NEXA_BUILD_COMMIT__`) from `NEXA_BUILD_COMMIT`, which the GitHub Actions
 * pipeline sets to `${{ github.sha }}`. At runtime a Worker var named
 * `NEXA_BUILD_COMMIT` (plain text, non-secret) is also honoured so a hot-fix
 * deploy can pin the same value without rebuilding.
 */

declare const __NEXA_BUILD_COMMIT__: string | undefined

export function getCommitSha(): string | null {
  try {
    if (typeof __NEXA_BUILD_COMMIT__ === 'string' && __NEXA_BUILD_COMMIT__) return __NEXA_BUILD_COMMIT__
  } catch {
    /* not substituted (plain node/vitest) */
  }
  const env = process.env.NEXA_BUILD_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || ''
  return env || null
}
