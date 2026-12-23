import { bindings, defineConfig, defineWorker } from "cf/config";
import { createWorkersResponseStoreSelfContainedConfig } from "@vinext/cloudflare/cache/config";

/**
 * NEXA web application — Cloudflare Workers configuration.
 *
 * Two isolated Workers are declared in this single file and selected by the
 * `cf` CLI mode (`--mode staging` / `--mode production`):
 *
 *   nexa-web-staging      Supabase kvqldixbjdtrdfsxbdgz  (workers.dev URL enabled)
 *   nexa-web-production   Supabase ydjnobnddcevbwytdvyw  (no workers.dev, no routes yet)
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
    // Intended production origin. It was pinned to the legacy Vercel hostname
    // until the operator chose the production domain (2026-12-23). The Worker
    // still has no workers.dev hostname and no DNS is attached until an
    // approved cutover — see docs/cloudflare/cutover.md §3a.
    origin: "https://nexajobsafrica.com",
    workersDev: false,
  },
};

/**
 * Custom-domain hostnames served by each Worker. Declared as Cloudflare
 * "custom domains": the zone must exist in this account, and the records are
 * applied at deploy time, so this is PREPARED configuration — it does not
 * change any DNS until a production deploy runs (which is not authorized yet).
 *
 * `www.nexajobsafrica.com` is the current live host (matched by a redirect to
 * the apex once the custom domain exists); the apex is the canonical host.
 */
const DOMAINS: Record<Mode, string[]> = {
  staging: [],
  production: ["nexajobsafrica.com", "www.nexajobsafrica.com"],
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
      entrypoint: "vinext/server/fetch-handler",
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
        // Deployment provenance (plain text, non-secret). Overridden at deploy.
        NEXA_BUILD_COMMIT: bindings.text(process.env.NEXA_BUILD_COMMIT || ""),
      },
    }),
  };
});
