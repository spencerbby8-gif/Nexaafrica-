# NEXA web on Cloudflare — secrets and variables

**Never commit secret values.** This file lists *names* and *where each value
comes from*; values live in GitHub Actions secrets, Cloudflare Worker secrets,
or the operator's password manager only.

There are three places a value can live:

1. **Build-time variables** (GitHub Actions `env:` / local shell) — anything
   `NEXT_PUBLIC_*` because vinext inlines those at build time.
2. **Worker secrets** (Cloudflare, per Worker) — private credentials, set at
   deploy time via `--secrets-file` (a `chmod 600` temp file, deleted on exit).
3. **Worker text/JSON vars** — non-secret values declared directly in
   `cloudflare.config.ts` (`bindings.text(...)` / `bindings.json(...)`).

## Worker secrets (per Worker)

Declared in `cloudflare.config.ts` via `bindings.secret()`. The same five
names exist on both Workers with different values.

| Secret name | Staging value source | Production value source |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase project `kvqldixbjdtrdfsxbdgz` → API → anon key | Supabase project `ydjnobnddcevbwytdvyw` → API → anon key |
| `SUPABASE_ANON_KEY` | same as above (server-side read alias) | same as above |
| `SUPABASE_SERVICE_ROLE_KEY` | staging project → API → service_role key (**secret**) | production project → API → service_role key (**secret**) |
| `CRON_SECRET` | generated per environment (`openssl rand -hex 24`) | **existing production value** (from Vercel env / password manager) |
| `INGEST_TOKEN` | generated per environment (`openssl rand -hex 24`) | **existing production value** (from Vercel env / password manager) |
| `ADMIN_EMAILS` | operator allowlist, comma separated (staging worker) | operator allowlist, comma separated |
| `CLOUDFLARE_ACCOUNT_ID` | `8e44f6301bfbbddd4070922ded95239b` (public; Workers AI provider path) | `8e44f6301bfbbddd4070922ded95239b` |

> The anon key is public by design (it ships to the browser), but it is still
> supplied as a Worker secret rather than a text var so that the *staging*
> anon key never gets inlined into a production bundle or vice-versa.

## Worker text vars (declared in `cloudflare.config.ts`, not secrets)

| Var | Staging | Production |
| --- | --- | --- |
| `NEXA_DEPLOYMENT_ENV` | `staging` | `production` |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://kvqldixbjdtrdfsxbdgz.supabase.co` | `https://ydjnobnddcevbwytdvyw.supabase.co` |
| `SUPABASE_URL` | same | same |
| `NEXT_PUBLIC_SITE_URL` | `https://nexa-web-staging.coldtruthstechnologies.workers.dev` | production origin (set at cutover — see `cutover.md`) |
| `NEXA_SITE_ORIGIN` | same | same |
| `NEXA_GIT_REPO` | `https://github.com/spencerbby8-gif/Nexaafrica-` | same |
| `NEXA_BUILD_COMMIT` | `github.sha` at deploy | `github.sha` at deploy |
| `CLOUDFLARE_ACCOUNT_ID` | `8e44f6301bfbbddd4070922ded95239b` | same |

> `ADMIN_EMAILS` is *not* a text var: it is bound as a Worker secret
> (`bindings.secret()` in `cloudflare.config.ts`) so the operator allowlist is
> never committed to this public repository. It is read by
> `lib/server/admin.ts` (`isAdminUser`) and gates `/admin/*`; unset, admin
> routes fail closed (404). `CLOUDFLARE_ACCOUNT_ID` is the public account
> identifier used by the Workers AI provider path (`lib/ai/gateway.ts`,
> `lib/ai/model-discovery.ts`).

## GitHub Actions repository secrets

Used by `.github/workflows/cloudflare-web.yml` (Settings → Secrets and
variables → Actions → New repository secret):

| Secret | Used for |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | `cf deploy` (Workers Scripts:Edit, Workers R2 Storage:Edit) |
| `CLOUDFLARE_ACCOUNT_ID` | `cf deploy` account selector |
| `STAGING_SUPABASE_ANON_KEY` | build-time inlined + staging Worker secret |
| `STAGING_SUPABASE_SERVICE_ROLE_KEY` | staging Worker secret only (never inlined into the browser bundle) |
| `STAGING_CRON_SECRET` | staging Worker secret |
| `STAGING_INGEST_TOKEN` | staging Worker secret |
| `STAGING_ADMIN_EMAILS` | staging Worker secret (`ADMIN_EMAILS` binding) |

### Prepared GitHub Actions Environment: `production`

Production credentials are **not** stored as repository secrets. They belong to
a separate GitHub Actions Environment named `production`, created 2026-12-23
with a deployment branch policy limited to `recovery/nexa-integrated-ea790d0`
(all seven secrets + four variables below are set; the names are listed, the
values never leave GitHub). It contains:

| Environment entry | Kind | Value source |
| --- | --- | --- |
| `PROD_SUPABASE_ANON_KEY` | secret | production project `ydjnobnddcevbwytdvyw` → API → anon key |
| `PROD_SUPABASE_SERVICE_ROLE_KEY` | secret | production project → service_role key |
| `PROD_CRON_SECRET` | secret | **existing production value** (Vercel env / password manager) |
| `PROD_INGEST_TOKEN` | secret | **existing production value** (Vercel env / password manager) |
| `PROD_ADMIN_EMAILS` | secret | operator allowlist |
| `CLOUDFLARE_API_TOKEN` | secret | same account-scoped token already used by staging |
| `CLOUDFLARE_ACCOUNT_ID` | secret | `8e44f6301bfbbddd4070922ded95239b` |
| `PROD_SITE_ORIGIN` | variable | production origin (set at cutover) |
| `PROD_SUPABASE_URL` | variable | `https://ydjnobnddcevbwytdvyw.supabase.co` |
| `PROD_SUPABASE_REF` | variable | `ydjnobnddcevbwytdvyw` |
| `PROD_DEPLOYMENT_ENV` | variable | `production` |

Create it with:

```bash
gh auth login                       # token needs Environments + Secrets write
bash scripts/cloudflare/setup-github-production-env.sh
```

The script refuses staging values (any key whose JWT `ref` is
`kvqldixbjdtrdfsxbdgz`), prompts for secrets without echo, and writes nothing
to disk. A `workflow_dispatch`-only validation workflow
(`.github/workflows/cloudflare-production-env-check.yml`) checks the
environment without deploying anything: it asserts the production ref, that no
secret carries the staging ref, and runs the app's own
`assertEnvironmentIsolation()` — and it never runs `cf deploy`. It is
deliberately manual so a push cannot auto-create an empty `production`
environment.

Production promotion is deliberately **not automated** yet (see `cutover.md`);
no `nexa-web-production` Worker exists.

## Setting a Worker secret manually (break-glass)

```bash
export CLOUDFLARE_API_TOKEN=…           # account-scoped token
export CLOUDFLARE_ACCOUNT_ID=8e44f6301bfbbddd4070922ded95239b
npx cf workers secrets update SUPABASE_SERVICE_ROLE_KEY --text '<value>' --worker nexa-web-staging
# or bulk:
npx cf workers secrets bulk-edit --worker nexa-web-staging --secrets '{"INGEST_TOKEN":"<value>"}'
```

## Rules

- Secret values are never echoed in CI logs. The deploy step writes them to a
  `mktemp` file with `umask 077` and a `trap` that deletes it on exit.
- `assertEnvironmentIsolation()` fails closed: the staging Worker refuses to
  boot against production Supabase, and production refuses staging, regardless
  of how the secrets were set.
