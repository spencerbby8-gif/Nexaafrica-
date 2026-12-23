import { bindings, defineConfig, defineWorker } from "cf/config";
import { createWorkersResponseStoreSelfContainedConfig } from "@vinext/cloudflare/cache/config";

/**
 * NEXA web application — Cloudflare Workers configuration.
 *
 * Two isolated Workers are declared in this single file and selected by the
 * `cf` CLI mode (`--mode staging` / `--mode production`):
 *
 *   nexa-web-staging      Supabase kvqldixbjdtrdfsxbdgz  (workers.dev URL enabled)
 *   nexa-web-production   Supabase ydjnobnddcevbwytdvyw  (workers.dev host; apex domain pending DNS cutover)
 *
 * Values below are PUBLIC, non-secret configuration only. Private credentials
 * (SUPABASE_SERVICE_ROLE_KEY and the AI provider keys) are declared with
 * `bindings.secret()` and their values are uploaded out-of-band — never in this
 * file, never in git. See docs/cloudflare/README.md for the secret list.
 *
 * `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` are also
 * inlined at BUILD time (vinext scans process.env for NEXT_PUBLIC_*), so the
 * build environment and the Worker var must agree; lib/nexa-env.ts fails
 * closed when they do not.
 */

const CI = "https://github.com/spencerbby8-gif/Nexaafrica-";

type Mode = "staging" | "production";

const ENVS: Record<
  Mode,
  {
    worker: string;
    bucket: string;
    supabaseRef: string;
    origin: string;
    workersDev: boolean;
  }
> = {
  staging: {
    worker: "nexa-web-staging",
    bucket: "nexa-web-staging-response-store-cache-bodies",
    supabaseRef: "kvqldixbjdtrdfsxbdgz",
    origin: "https://nexa-web-staging.coldtruthstechnologies.workers.dev",
    workersDev: true,
  },
  production: {
    worker: "nexa-web-production",
    bucket: "nexa-web-production-response-store-cache-bodies",
    supabaseRef: "ydjnobnddcevbwytdvyw",
    // Phase 1 of the production cutover (2026-12-23): the Worker is deployed and
    // served on its own workers.dev hostname so it can be verified end-to-end
    // WITHOUT touching DNS. `nexajobsafrica.com` keeps pointing at the legacy
    // host until the operator changes nameservers at the registrar (the domain
    // is not a zone in this Cloudflare account, so no DNS record can be created
    // here). Flip `origin` back to https://nexajobsafrica.com and restore
    // DOMAINS.production at that moment — one-line change, plus redeploy.
    //
    // `origin` is inlined as NEXT_PUBLIC_SITE_URL / NEXA_SITE_ORIGIN and is also
    // the base for the Worker's internal self-calls (app/api/ai/process), so it
    // must be the hostname that actually resolves to this Worker right now.
    origin: "https://nexa-web-production.coldtruthstechnologies.workers.dev",
    workersDev: true,
  },
};

/**
 * Custom-domain hostnames served by each Worker. Declared as Cloudflare
 * "custom domains": the zone must exist in this account, and the records are
 * applied at deploy time.
 *
 * Production hostnames are intentionally EMPTY for now: `nexajobsafrica.com`
 * is not a zone in Cloudflare account 8e44f6301bfbbddd4070922ded95239b (the
 * account has zero zones) and its nameservers still point at the registrar
 * (ns1/ns2.hosting.businessidentity.llc). Declaring a custom domain whose zone
 * is absent makes `cf deploy` fail, so attachment waits for the registrar-side
 * nameserver change. Restore ["nexajobsafrica.com","www.nexajobsafrica.com"]
 * in the same commit that flips ENVS.production.origin back to the apex.
 */
const DOMAINS: Record<Mode, string[]> = {
  staging: [],
  production: [],
};

// `cf`/Vite pass `--mode <m>` through ctx.mode. Local development and tests
// must resolve the staging Worker (never the production one): dev mode has no
// production secrets and must never talk to the production Supabase project.
// Only an explicit production deploy (`--mode production`, or the Vite build
// default when NEXA_DEPLOYMENT_ENV=production) selects nexa-web-production.
const PRODUCTION_MODES = new Set(["production", "prod"]);
const resolveMode = (mode: string | undefined): Mode => {
  const m = (mode ?? "").toLowerCase();
  if (PRODUCTION_MODES.has(m)) return "production";
  if (m === "" && (process.env.NEXA_DEPLOYMENT_ENV ?? "").toLowerCase() === "production") return "production";
  return "staging";
};

export default defineConfig(async (ctx) => {
  const mode = resolveMode(ctx.mode);
  const env = ENVS[mode];
  // NOTE: the helper is async (it returns { cache, exports, env } with the R2
  // bucket, the SQLite Durable Object and the cache-enabled export). It MUST be
  // awaited — spreading the unresolved Promise silently yields {} and the
  // Worker would deploy without any Response Store bindings (ISR → BYPASS).
  const cache = await createWorkersResponseStoreSelfContainedConfig({
    worker: env.worker,
    bucket: env.bucket,
  });

  return {
    worker: defineWorker({
      ...cache,
      name: env.worker,
      // Custom entry: delegates to vinext's fetch handler but serves public,
      // anonymous pages from the R2 response cache first (worker/index.ts).
      // Rendering is what exceeds the account's CPU budget; cache hits cost ~1ms.
      entrypoint: "./worker/index.ts",
      compatibilityDate: "2026-12-22",
      workersDev: env.workersDev,
      // Custom domains (applied at deploy time only — no DNS change on a
      // config read/test, and staging has none).
      ...(DOMAINS[mode].length > 0 ? { domains: DOMAINS[mode] } : {}),
      assets: {
        htmlHandling: "none",
        notFoundHandling: "none",
        runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
      },
      env: {
        ...cache.env,
        ASSETS: bindings.assets(),

        // ---- Public, non-secret deployment configuration -----------------
        NEXA_DEPLOYMENT_ENV: bindings.text(mode),
        NEXT_PUBLIC_SUPABASE_URL: bindings.text(`https://${env.supabaseRef}.supabase.co`),
        // Non-public twins read by lib/supabase/public.ts (cookie-free client).
        SUPABASE_URL: bindings.text(`https://${env.supabaseRef}.supabase.co`),
        NEXT_PUBLIC_SITE_URL: bindings.text(env.origin),
        NEXA_SITE_ORIGIN: bindings.text(env.origin),
        NEXA_GIT_REPO: bindings.text(CI),

        // ---- Private credentials: declared here, values uploaded as secrets
        // See docs/cloudflare/README.md § Secrets for the exact names.
        // (The browser anon key is public by design; it is uploaded as a
        // secret only so the config file never carries a credential string.)
        NEXT_PUBLIC_SUPABASE_ANON_KEY: bindings.secret(),
        SUPABASE_ANON_KEY: bindings.secret(),
        SUPABASE_SERVICE_ROLE_KEY: bindings.secret(),
        // Pipeline/admin bearer auth (lib/server/auth.ts). Without these the
        // status endpoints answer 500 "No auth secret configured" — declaring
        // them keeps the operational visibility routes usable on staging.
        CRON_SECRET: bindings.secret(),
        INGEST_TOKEN: bindings.secret(),
        // Shared with the background engine: it publishes a new public-cache
        // generation after a successful weekly ingest (see app/api/cache/rebuild).
        CACHE_PUBLISH_TOKEN: bindings.secret(),
        // Admin allowlist (lib/server/admin.ts → isAdminUser). Read as
        // process.env.ADMIN_EMAILS; kept as a secret binding so the operator
        // allowlist is not committed to this public repository. Carried over
        // from the Vercel Preview + Production environments.
        ADMIN_EMAILS: bindings.secret(),

        // Public account identifier (not a credential) used by the Workers AI
        // provider path (lib/ai/model-discovery.ts, lib/ai/gateway.ts). The
        // matching CLOUDFLARE_API_TOKEN is a separate secret and is only
        // configured where it is authorised.
        CLOUDFLARE_ACCOUNT_ID: bindings.text("8e44f6301bfbbddd4070922ded95239b"),
        // Monthly provider request ceiling (hard, see lib/ai/monthly-budget.ts).
        // The DAILY ceiling lives in the database (`ai_queue_daily_budget
        // .request_limit`, enforced atomically by reserve_queue_request).
        AI_MONTHLY_REQUEST_LIMIT: bindings.text("2000"),
        // Deployment provenance (plain text, non-secret). Overridden at deploy.
        NEXA_BUILD_COMMIT: bindings.text(process.env.NEXA_BUILD_COMMIT || ""),
      },
    }),
  };
});
