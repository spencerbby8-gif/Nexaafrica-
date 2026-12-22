# Rollback — NEXA web on Cloudflare

Two independent things can be rolled back: a **Worker deployment** and a
**DNS cutover**. Staging rollback is always safe; production rollback should be
planned (see `cutover.md`).

## A. Roll back a Worker to a previous version (no DNS change)

`cf deploy` prints a `Current Version ID`. To return a Worker to a known-good
version:

```bash
export CLOUDFLARE_API_TOKEN=…
export CLOUDFLARE_ACCOUNT_ID=8e44f6301bfbbddd4070922ded95239b

# list versions of the Worker
npx cf workers versions list --worker nexa-web-staging      # or nexa-web-production

# roll back to a specific version id via the Cloudflare dashboard
# (Workers → <worker> → Deployments → Rollback), or re-deploy a known-good git commit:
git checkout <known-good-sha>
npm ci --ignore-scripts && npm run build:vinext -- --mode staging
npx cf deploy --mode staging --prebuilt --secrets-file "$SECRETS_FILE"
```

Rolling back the **staging** Worker has no user impact. Rolling back the
**production** Worker reverts code but not DNS.

## B. Roll back a DNS cutover

1. Restore the DNS records captured in `cutover.md` step 4.1 (the pre-cutover
   snapshot).
2. The Vercel project was intentionally **left in place** (deployment-disabled,
   returning 402). If the operator wants Vercel serving again, re-enable
   deployments on the Vercel project and point DNS back to Vercel.
3. Confirm the production Supabase project was never altered by the migration
   (it was not — no schema/data change is part of this migration), so reverting
   hosting does not require any database action.

## What does NOT need rolling back

- **Supabase** — unchanged; the same database serves both hosts.
- **Background Workers** (`nexa-background-engine-*`, `nexa-rc-clock-staging`,
  `nexa-truth-staging`) — never touched by this migration.
- **R2 buckets** — the response-store cache buckets are Worker-private caches;
  leaving them in place is harmless.

## Emergency contacts / signals

- Cloudflare dashboard → Workers & Pages → `nexa-web-*` → Logs / Metrics.
- `health-check.md` matrix is the fastest "is it broken" check.
- A version that fails to boot will surface as repeated 5xx or a
  `assertEnvironmentIsolation` error in the Worker logs — that is the guard
  working, not a data problem.
