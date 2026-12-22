# Migration notes — Vercel → Cloudflare Workers (vinext)

## Why vinext

`npx vinext check` ran against the repo under Node 22/24 and found no
showstopper for the App Router app: App Router, React Server Components,
Server Actions, route handlers, middleware, metadata/SEO and ISR are all
supported. OpenNext (`@opennextjs/cloudflare`) was therefore **not** needed.
Known vinext gaps that do not affect NEXA: `cacheComponents`/`"use cache"`
(partial), build-time image/font optimization (incomplete), native modules
(`sharp`, `resvg`, `satori`, `lightningcss`) may fail in App Router dev,
`preferredRegion` ignored. NEXA uses none of those at request time.

Toolchain versions that matter: Node **24** for `vite build` / `cf` CLI (Node
22 hits a loader-hook error with `@cloudflare/config`), `vinext@1.4.9`,
`@vinext/cloudflare@1.5.1`, `cf@1.3.0`, `vite@8.2.1`, and
`react`/`react-dom` **^19.3.1** (vinext requires ≥19.3.1 — bumped from 19.2.x).

## Application changes (Vercel dependency removal)

| File | Change |
| --- | --- |
| `app/layout.tsx` | removed `@vercel/analytics/next`; no analytics beacon wired (Cloudflare Web Analytics is beacon-only and not configured for this account) |
| `lib/analytics.ts` | Vercel analytics calls removed; no-op/neutral shim |
| `app/robots.ts` | preview/staging `noindex` driven by Cloudflare-aware env (`NEXA_DEPLOYMENT_ENV`), not `VERCEL_ENV` |
| `lib/nexa-env.ts` (new) | deployment env detection + Supabase refs + fail-closed isolation guard |
| `lib/nexa-build-info.ts` (new) | `getCommitSha()` with build-time define fallback chain |
| `next.config.mjs` | env gate keyed on `NEXA_DEPLOYMENT_ENV` (legacy `VERCEL_ENV` accepted), default ref = staging |
| `lib/site.ts`, `lib/research/truth-query.ts`, `app/api/ai/process/route.ts`, +2 routes | `VERCEL_GIT_COMMIT_SHA` → `getCommitSha()`; origin resolves from `NEXA_SITE_ORIGIN` |
| `app/api/ai/process/route.ts` | preview guard switched from `VERCEL_ENV` to `NEXA_DEPLOYMENT_ENV` |
| `package.json` | `@vercel/analytics` removed; vinext/cf/vite scripts + deps added (`dev:vinext`, `build:vinext`, `start:vinext`, `deploy:vinext`) |
| `eslint.config.mjs` | ignores `.cloudflare/**`, `.vinext/**`, `dist/**`, `vite.config.ts`, `cloudflare.config.ts` |
| `.gitignore` | ignores `/dist/`, `.vinext/`, `.cloudflare/` |
| `tsconfig.json` | app project stays clean; Cloudflare types split into `tsconfig.cloudflare.json` |
| `tsconfig.cloudflare.json` (new) | typechecks `cloudflare.config.ts`, `vite.config.ts`, `lib/nexa-env.ts` + `.cloudflare/types` |
| `cloudflare.config.ts` (new) | staging/production Workers, buckets, bindings, env |
| `vite.config.ts` (new) | vinext + self-contained response-store cache adapter + CF plugin |
| `.github/workflows/cloudflare-web.yml` (new) | Vercel-independent pipeline |

`vercel.json` was **left in place** (crons `[]` + a security header) as a
harmless fallback; it is not referenced by the Cloudflare path and can be
removed at cutover if desired. `next.config.mjs` is retained (vinext reads it).

## Binding bug found and fixed during the migration

`createWorkersResponseStoreSelfContainedConfig()` is **async**. `cloudflare.config.ts`
originally called it without `await`, so spreading the returned Promise yielded
`{}` — no `CACHE_METADATA`/`CACHE_BODIES` bindings and no store exports, so every
route bypassed the cache. Fixed by making `defineConfig` async and awaiting the
helper. After the fix: `exports: ['CacheMetadata','ResponseStoreBinding']`,
bindings `CACHE_BODIES` (R2), `CACHE_METADATA` (Durable Object, SQLite),
`CF_VERSION_METADATA` are all present.

## Runtime / compatibility evidence

- **Build:** `vite build --mode staging` exits 0 (~19 s); 86 assets uploaded.
- **Deploy:** `cf deploy --mode staging --prebuilt --secrets-file …` →
  `Deploy complete`; Worker `nexa-web-staging`; startup **11 ms**.
- **Tests:** `vitest run` → 58 files / 499 tests pass (includes 17 isolation
  tests). `tsc --noEmit` (app) and `tsc --noEmit -p tsconfig.cloudflare.json`
  both exit 0. `eslint` on all changed files: 0 errors (1 pre-existing warning).
- **Next.js build still works:** `next build` exit 0 (the app is not locked to
  Cloudflare; both toolchains build).
- **workerd Node compat (verified directly with the workerd binary, compat date
  2026-08-04):** `node:https.request/get/Agent`, `node:net.connect/Socket/createConnection`,
  `node:dns.lookup` are all present, and `https.request('https://…')`
  constructs without throwing. This clears the earlier risk around
  `lib/research/public-fetch.ts` and `lib/ai/public-page.ts` importing
  `node:https`/`node:net`.
- **Caching:** every HTML route reports `x-vinext-cache: BYPASS` and the R2
  response-store bucket stays empty. Cause: every page reads Supabase auth
  cookies (`cookies()`), so the render is personalized/dynamic — identical Next
  semantics (a route that uses a dynamic API is not statically cached). Sitemap
  route handlers correctly emit `cache-control: public, s-maxage=300`.
- **Live staging verification:** 200 on the public routes, 307→`/sign-in` on
  auth-gated routes, 404 on unknown routes, `robots.txt` = staging `Disallow: /`.

## Environment isolation (staging vs production)

`assertEnvironmentIsolation()` in `lib/nexa-env.ts` is fail-closed:

- staging Worker may only use Supabase ref `kvqldixbjdtrdfsxbdgz`;
- production Worker may only use Supabase ref `ydjnobnddcevbwytdvyw`;
- a mismatch throws at boot rather than silently serving staging data with
  production credentials (or vice-versa).

The 17 tests in `lib/__tests__/cloudflare-env-isolation.test.ts` prove this and
the mode→Worker mapping (dev/staging → `nexa-web-staging`; explicit production →
`nexa-web-production`, `workersDev:false`).
