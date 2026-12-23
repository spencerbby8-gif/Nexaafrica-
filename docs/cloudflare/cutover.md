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

## 1. Production hostname — DECIDED: `https://nexajobsafrica.com`

The operator chose `https://nexajobsafrica.com` as the intended production
origin (2026-12-23). It is now **prepared in code** (nothing is live yet):

- `cloudflare.config.ts` → `ENVS.production.origin = "https://nexajobsafrica.com"`
  (drives `NEXT_PUBLIC_SITE_URL` / `NEXA_SITE_ORIGIN` on the production Worker,
  so canonical tags, sitemap `<loc>`, `robots.txt` Host and OG URLs agree).
- `DOMAINS.production = ["nexajobsafrica.com", "www.nexajobsafrica.com"]` —
  declared as Cloudflare *custom domains* on the production Worker. These are
  applied **only when the production Worker is deployed** (which is not
  authorized yet); reading/testing the config touches no DNS.
- `lib/site.ts` exports `PRODUCTION_SITE_URL` for tests/docs; the legacy
  `CANONICAL_SITE_URL` (Vercel host) remains only as the last-resort fallback.
- Locked by a test: production config must resolve to `nexajobsafrica.com` with
  both custom domains declared and `workersDev: false`; staging must stay on
  `workers.dev` with **no** custom domains.

### 1.1 Domain readiness — state observed 2026-12-23 (read-only checks)

| Check | Result |
| --- | --- |
| Zone `nexajobsafrica.com` in Cloudflare account `8e44f6301bfbbddd4070922ded95239b` | **No** — account has **0 zones** (`GET /zones` → `total_count: 0`) |
| Authoritative nameservers | `ns1.hosting.businessidentity.llc`, `ns2.hosting.businessidentity.llc` (not Cloudflare) |
| `nexajobsafrica.com` A record | **none** (NOANSWER) |
| `www.nexajobsafrica.com` A record | `66.223.49.89` (existing host — the current live deployment) |
| SPF TXT | `v=spf1 a mx include:spf.postal.businessidentity.llc ~all` — **must be preserved** when the zone is created |

**No DNS, nameserver, zone or routing change was made.** Everything below is a
gated checklist for the operator; do not start until production hosting is
authorized.

1. Add the zone `nexajobsafrica.com` to the Cloudflare account (dashboard →
   Add a domain; or API `POST /zones`). Recreate the existing mail records
   (SPF TXT, MX) **before** changing nameservers so email keeps working.
2. At the registrar, replace the `businessidentity.llc` nameservers with the
   two Cloudflare nameservers shown for the zone. This is the DNS cutover
   point — lower TTLs first, snapshot the old records (`rollback.md`).
3. Only after the zone is Active: deploy `nexa-web-production`
   (`cf deploy --mode production`) — `domains` in `cloudflare.config.ts`
   creates the Worker custom domains for the apex and `www`.
4. Keep `www` → apex redirect (Cloudflare Redirect Rule) and the canonical
   host on the apex. Re-verify in Search Console (`next.config.mjs` /
   `app/layout.tsx` pick up `GOOGLE_SITE_VERIFICATION`, `BING_SITE_VERIFICATION`,
   `YANDEX_VERIFICATION` when set).
5. Rollback: re-point nameservers at the old host, or (before the NS change)
   simply do nothing — nothing was modified.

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
