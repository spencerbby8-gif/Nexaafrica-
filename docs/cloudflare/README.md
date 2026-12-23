# NEXA web on Cloudflare Workers (vinext)

This directory documents the migration of the NEXA web application (Next.js 16
App Router) from Vercel hosting to Cloudflare Workers, using **vinext** —
Cloudflare's Vite-based Next.js runtime (`vinext@1.4.9` + `@vinext/cloudflare@1.5.1`
+ the `cf` CLI).

## Status at a glance

| Piece | State |
| --- | --- |
| Vercel hosting dependency removed from the app | **Done** (`@vercel/analytics`, `VERCEL_ENV` guards, `lib/nexa-env.ts`, `lib/nexa-build-info.ts`) |
| New CI/CD pipeline (GitHub Actions → Cloudflare) | **Done and green** (`.github/workflows/cloudflare-web.yml`: 14/14 steps pass; run `51145284724`) |
| Staging Worker deployed and verified live | **Done** (`nexa-web-staging`, version `f711c7c8-3236-4da9-bb88-1c96e8f1a3d7`, `https://nexa-web-staging.coldtruthstechnologies.workers.dev`) |
| Production configuration prepared | **Done** (`nexa-web-production` config in `cloudflare.config.ts`, secrets list in `secrets.md`) |
| Production deploy / DNS cutover | **Awaiting authorization** (do not run until approved — see `cutover.md`) |

## Files that define the Cloudflare target

| File | Purpose |
| --- | --- |
| `cloudflare.config.ts` | Worker names, R2 buckets, routes, bindings and per-mode env for `staging` / `production`. Single source of truth for both Workers. |
| `vite.config.ts` | vinext Vite build: response-store cache adapter (self-contained, single Worker), Cloudflare plugin, build-commit define. |
| `tsconfig.cloudflare.json` | Separate TypeScript project for the Cloudflare config files + generated `.cloudflare/types` (keeps workerd globals out of the app's typecheck). |
| `lib/nexa-env.ts` | Deployment-environment detection (`NEXA_DEPLOYMENT_ENV`, legacy `VERCEL_ENV` alias), Supabase project refs, and the fail-closed `assertEnvironmentIsolation()` guard. |
| `lib/nexa-build-info.ts` | `getCommitSha()` — reads the build-time `__NEXA_BUILD_COMMIT__` define, `NEXA_BUILD_COMMIT` env, or legacy `VERCEL_GIT_COMMIT_SHA`. |
| `lib/__tests__/cloudflare-env-isolation.test.ts` | 17 tests: staging can never bind or talk to the production Supabase project; mode→Worker mapping. |
| `.github/workflows/cloudflare-web.yml` | Vercel-independent pipeline: lint → typecheck → tests → CF build → local workerd run → deploy staging → verify live URL. |

## Workers and bindings

Both Workers are single-Worker deployments (no separate cache Worker):

| Binding | Type | Staging | Production |
| --- | --- | --- | --- |
| `ASSETS` | static assets (vinext build output) | yes | yes |
| `CACHE_METADATA` | Durable Object (SQLite) — ISR/render cache index | yes | yes |
| `CACHE_BODIES` | R2 bucket — cached response bodies | `nexa-web-staging-response-store-cache-bodies` | `nexa-web-production-response-store-cache-bodies` |
| `CF_VERSION_METADATA` | Worker version metadata | yes | yes |
| text vars | `NEXA_DEPLOYMENT_ENV`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_URL`, `NEXT_PUBLIC_SITE_URL`, `NEXA_SITE_ORIGIN`, `NEXA_GIT_REPO`, `NEXA_BUILD_COMMIT` | staging values | production values |
| secrets | `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, `INGEST_TOKEN` | staging values | production values (see `secrets.md`) |

Supabase stays exactly where it is — **no Postgres → D1 migration, no Hyperdrive**.
The staging Worker talks only to Supabase project `kvqldixbjdtrdfsxbdgz`; the
production Worker will talk only to `ydjnobnddcevbwytdvyw`. Background Workers
(`nexa-background-engine-staging`, `nexa-background-engine-production`,
`nexa-rc-clock-staging`, `nexa-truth-staging`) are untouched and keep their own
R2 buckets (`nexa-dev-objects`, `nexa-production-objects`).

## Docs in this folder

- [`cutover.md`](./cutover.md) — production deploy + DNS cutover procedure (awaiting authorization).
- [`rollback.md`](./rollback.md) — how to back out a Worker deploy or a DNS cutover.
- [`health-check.md`](./health-check.md) — the route/API/flow matrix used to verify staging and production.
- [`secrets.md`](./secrets.md) — the exact secret + variable list for the production Worker and GitHub Actions.
- [`migration-notes.md`](./migration-notes.md) — what changed in the app, why, and runtime/compatibility evidence.
