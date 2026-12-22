# Production deploy and DNS cutover — PROCEDURE (AWAITING AUTHORIZATION)

> **Do not run any step in this file until the operator explicitly authorizes
> production hosting, production ingestion and the DNS change.** Everything up
> to and including staging is done; production is prepared but not deployed, and
> production DNS still points wherever it points today. Vercel configuration is
> intentionally left intact as a fallback until cutover is signed off.

## 0. Preconditions (all must be true before starting)

- [ ] Staging Worker `nexa-web-staging` verified green on the latest commit
      (see `health-check.md`).
- [ ] CI green on the release commit: lint, typecheck, both typechecks
      (`tsconfig.json` + `tsconfig.cloudflare.json`), tests, CF build, local
      workerd run.
- [ ] Production Supabase project `ydjnobnddcevbwytdvyw` healthy; production
      `CRON_SECRET` and `INGEST_TOKEN` values retrieved from the current Vercel
      production env (or password manager).
- [ ] Operator approval recorded for: (a) creating/deploying
      `nexa-web-production`, (b) DNS cutover, (c) production ingestion/AI.
- [ ] Rollback plan (`rollback.md`) read and understood.

## 1. Decide the production hostname

`cloudflare.config.ts` currently pins the production origin to the legacy
Vercel hostname as a placeholder (`workersDev: false`, so the Worker is not
exposed on `*.workers.dev`). At cutover, set the real production origin (the
value of `NEXT_PUBLIC_SITE_URL` / `NEXA_SITE_ORIGIN` for production) and add
the custom-domain route in `cloudflare.config.ts`. Keep the origin and the
custom domain identical so canonical URLs, sitemaps, `robots.txt` and OG tags
stay stable.

## 1a. Prepare the GitHub Actions Environment `production` (settings only)

Before any production deploy, create the isolated credential set. This touches
GitHub configuration only — no Worker, no DNS, no Vercel change:

```bash
gh auth login
bash scripts/cloudflare/setup-github-production-env.sh          # DRY_RUN=1 to preview
gh workflow run "Cloudflare production environment check (settings only)"   # optional validation
```

The environment holds `PROD_*` secrets + `PROD_*` variables plus
`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` (see `secrets.md`). Staging
credentials are rejected by the script and by the validation workflow; the
production set is never stored as repository secrets.

## 2. Create the production Worker (no DNS change yet)

1. Build-time env comes from the `production` Environment (see §1a); the Worker
   secrets are written from a `chmod 600` temp file at deploy time.
2. Build for production:

   ```bash
   NEXA_DEPLOYMENT_ENV=production \
   NEXT_PUBLIC_SUPABASE_URL=https://ydjnobnddcevbwytdvyw.supabase.co \
   SUPABASE_URL=https://ydjnobnddcevbwytdvyw.supabase.co \
   NEXT_PUBLIC_SUPABASE_ANON_KEY=<production anon> \
   SUPABASE_ANON_KEY=<production anon> \
   NEXT_PUBLIC_SITE_URL=<production origin> \
   NEXA_SITE_ORIGIN=<production origin> \
   NEXA_BUILD_COMMIT=$(git rev-parse HEAD) \
   npm run build:vinext -- --mode production
   ```

3. Deploy with production secrets supplied through a `chmod 600` temp file
   (`NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_ANON_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, `INGEST_TOKEN`):

   ```bash
   npx cf deploy --mode production --prebuilt --secrets-file "$SECRETS_FILE"
   ```

4. The production Worker is **not** reachable on `workers.dev`
   (`workersDev: false`). Verify it via a temporary preview/custom route or by
   reading the deploy output's version id, **before** touching DNS.

## 3. Production verification before DNS

- [ ] `assertEnvironmentIsolation()` passes (Worker boots → it is on
      `ydjnobnddcevbwytdvyw`, not staging).
- [ ] Run the route matrix in `health-check.md` against the production Worker
      through a non-public path (preview URL or `/etc/hosts` override).
- [ ] Confirm `robots.txt` is **not** the staging `Disallow: /` — production
      must allow crawling.
- [ ] Confirm preview/staging hosts still return `noindex` (`X-Robots-Tag`).
- [ ] Confirm background Workers (`nexa-background-engine-production`, etc.)
      were **not** modified or renamed.

## 4. DNS cutover

1. Snapshot current DNS (TTL, records) — this is the rollback source of truth.
2. Lower TTL on the production hostname to 60 s at least one TTL window ahead.
3. Add the Cloudflare custom domain / worker route for `nexa-web-production`.
4. Switch DNS to Cloudflare (proxy enabled) for the production hostname.
5. Watch `health-check.md` matrix + Cloudflare analytics for 30 minutes.

## 5. Post-cutover

- [ ] Sitemaps resolve and are listed in Search Console (resubmit).
- [ ] Auth flows (sign-in, callback, sign-out) work via Supabase SSR cookies
      on the new host.
- [ ] Applicant/employer flows, CV upload (R2/Supabase storage path unchanged),
      server actions verified in browser.
- [ ] Keep the Vercel project (currently 402/deployment-disabled) untouched as a
      dormant fallback until the operator says to remove it. Do **not** delete
      Vercel config in this migration.
- [ ] Only after cutover is signed off: authorize production ingestion/AI
      (`/api/ingest/*`, `/api/ai/*`) — these stay inert until then.
