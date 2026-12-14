# NEXA Background Engine — Cloudflare Workers (Phase 1)

> **Scope: Phase 1 only.** This service is the *foundation* for NEXA's Cloudflare-based
> background engine. It is intentionally isolated and does **not** yet run scraping, AI,
> or production workloads.

This is a **separate Cloudflare Workers service** for NEXA's background processing, built
with TypeScript + Wrangler. It establishes:

1. A standalone Worker (TypeScript + Wrangler) for the background engine.
2. A **Cloudflare Workflows** foundation (durable execution, retries, recovery, idempotency).
3. A **development-only R2 bucket** binding for file / object storage.
4. A **health endpoint** and a **harmless test workflow** that writes, reads, and deletes
   a test object in the dev R2 bucket.
5. **Secure internal triggering**, **structured logging**, **bounded concurrency**,
   **retry limits**, and **execution budgets**.
6. This document (local dev, Cloudflare setup, secrets, deployment, testing).

---

## Architecture fit

| Concern                | Status in Phase 1                                                        |
| ---------------------- | ----------------------------------------------------------------------- |
| Vercel (frontend/app)  | **Unchanged.** Remains the existing Next.js app host.                   |
| Supabase Postgres/Auth | **Unchanged.** Existing DB-backed AI queue (`ai_processing_queue`) kept. |
| Cloudflare Queues      | **Not introduced** (explicitly out of scope for Phase 1).               |
| Scraping / AI workloads| **Not run** in this phase (infra foundation only).                      |
| Cron schedules         | **Not activated.** (`[triggers]` deliberately omitted.)                  |
| Production CV / files  | **Not migrated.** Dev-only R2 bucket; no production data touched.       |
| Secrets / credentials  | **Never committed.** See [Secrets](#secrets-management).                |

The Worker is a sibling service to the Vercel app; the two communicate later via internal
HTTP / bindings, not by sharing the Next.js codebase.

---

## What's included

```
nexa-background-engine/
├── wrangler.toml            # Worker + env config (dev / staging / production)
├── package.json             # Scripts: dev, deploy:staging, typecheck, test, build
├── tsconfig.json
├── vitest.config.ts         # Unit tests (Node environment)
├── .dev.vars.example        # Template for local secrets (copy → .dev.vars)
├── .gitignore               # Ignores node_modules, .dev.vars, .wrangler, dist
├── src/
│   ├── env.d.ts             # Global Env / binding types
│   ├── types.ts             # Workflow params / result types
│   ├── index.ts             # Worker fetch handler (health + internal trigger + status)
│   ├── workflows/
│   │   └── test-object-lifecycle.ts   # Harmless Workflow: write→read→delete in R2
│   └── lib/
│       ├── config.ts        # Resolves runtime limits from env
│       ├── log.ts           # Structured (JSON-line) logging
│       ├── concurrency.ts   # Bounded concurrency semaphore
│       ├── budget.ts        # Execution budget (time + step limits)
│       ├── auth.ts          # Constant-time internal-token verification (fail-closed)
│       ├── idempotency.ts   # Idempotency-key validation
│       ├── r2.ts            # Harmless R2 lifecycle helpers (unit-testable)
│       └── http.ts          # JSON response / body helpers
└── test/unit/               # Unit tests for every lib module + R2 lifecycle
```

---

## Prerequisites

- **Node.js ≥ 20** and **npm**.
- A **Cloudflare account** for staging deployment (Phase 1 deploy is *optional* — see below).
- `wrangler` (installed locally as a dev dependency; run via `npx wrangler`).

---

## Local development

```bash
cd nexa-background-engine

# 1. Install dependencies
npm install

# 2. Create local secrets (git-ignored). Generate a strong token:
#    openssl rand -hex 32
cp .dev.vars.example .dev.vars
#    then edit .dev.vars and set INTERNAL_API_TOKEN

# 3. Run the Worker locally (dev environment => R2 + Workflows bindings active)
npm run dev
#    serves on http://localhost:8787
```

### Endpoints

| Method | Path                                              | Auth            | Purpose                                  |
| ------ | ------------------------------------------------ | --------------- | ---------------------------------------- |
| GET    | `/healthz` (or `/`)                              | public          | Liveness + binding presence flags        |
| POST   | `/internal/v1/trigger/test-object-lifecycle`     | internal token  | Start the harmless test workflow         |
| GET    | `/internal/v1/workflows/:id`                     | internal token  | Inspect a workflow instance's status     |

Required headers for internal endpoints:

- `X-Nexa-Internal-Token: <INTERNAL_API_TOKEN>`  (or `Authorization: Bearer <token>`)
- `Idempotency-Key: <safe-key>`  — becomes the Workflow instance id (idempotent retries)

### Example local calls

```bash
# Health
curl http://localhost:8787/healthz

# Trigger (replace token with your .dev.vars value)
curl -X POST http://localhost:8787/internal/v1/trigger/test-object-lifecycle \
  -H "Idempotency-Key: demo-001" \
  -H "X-Nexa-Internal-Token: <INTERNAL_API_TOKEN>" \
  -H "content-type: application/json" \
  -d '{"keyPrefix":"test"}'

# Poll status
curl http://localhost:8787/internal/v1/workflows/demo-001 \
  -H "X-Nexa-Internal-Token: <INTERNAL_API_TOKEN>"
```

> **Note on local Workflows execution:** `wrangler dev` bundles and serves the Worker and
> creates workflow instances, but the *local* Workflows scheduler requires the wrangler dev
> registry, which needs network/account access. In restricted/offline sandboxes the instance
> may be created but not progress. Full end-to-end execution should be verified after deploying
> to a Cloudflare **staging** environment (see Deployment). The step logic itself is covered by
> unit tests (see Testing).

---

## Cloudflare setup

1. **Account**: ensure you have a Cloudflare account with Workers + Workflows + R2 enabled.
2. **Account ID**: note your `CLOUDFLARE_ACCOUNT_ID` (Settings → General). Export it or add it to
   the top of `wrangler.toml` for deploys.
3. **R2 bucket (dev/staging)**: create the development-only bucket once:
   ```bash
   npx wrangler r2 bucket create nexa-dev-objects
   ```
   > This bucket must **never** hold production user data (CVs, etc.) in this phase.
4. **Authenticate wrangler** (only needed for staging deploy):
   ```bash
   npx wrangler login        # or set CLOUDFLARE_API_TOKEN
   ```

---

## Secrets management

| Secret                | Where it lives                                                        |
| --------------------- | -------------------------------------------------------------------- |
| `INTERNAL_API_TOKEN`  | `.dev.vars` locally (git-ignored); `wrangler secret put` for remote.  |

```bash
# Staging
npx wrangler secret put INTERNAL_API_TOKEN --env staging
# (paste a long random value, e.g. `openssl rand -hex 32`)
```

**Rules (enforced by process, not just convention):**
- `.dev.vars` is git-ignored and **never committed**.
- No real production tokens, API keys, or credentials are stored in the repo.
- The production environment (`[env.production]`) is intentionally minimal and has **no** R2
  binding and **no** workflow yet — production data is out of scope for Phase 1.

---

## Deployment

```bash
# Staging ONLY (separate environment, dev R2 bucket). Requires CF auth + secrets set.
npm run deploy:staging
# equivalent to: npx wrangler deploy --env staging
```

- **Do not** run a bare `wrangler deploy` (top-level `workers_dev = false` and no route prevent
  an accidental public publish; always deploy with `--env staging`).
- **Production is not deployed in Phase 1.** When Phase 2+ adds production buckets/Queues, a
  production environment and migration plan will be introduced separately.

---

## Testing

```bash
# Type check
npm run typecheck

# Unit tests (Node): concurrency, budget, auth, idempotency, logging, R2 lifecycle
npm test

# Build verification (bundles without deploying)
npm run build          # npx wrangler deploy --dry-run --env staging

# Local runtime smoke (manual, see Endpoints above)
npm run dev
```

**What the automated tests cover:** every durable-execution primitive is unit-tested with
deterministic, dependency-free cases — bounded concurrency (semaphore + timeouts), execution
budget (step + time limits), secure token verification (constant-time, fail-closed), idempotency
key validation, structured-log output shape, and the R2 write→read→delete helper logic (against
an in-memory fake bucket).

---

## Security model

- **Secure internal triggering**: internal endpoints require a shared secret checked with a
  constant-time comparison. If the expected token is unset, **all** internal calls are rejected
  (fail-closed).
- **Idempotency**: the caller-supplied `Idempotency-Key` becomes the Workflow instance id.
  Cloudflare dedupes by instance id, so retried triggers are safe.
- **Bounded concurrency**: an in-isolate semaphore rejects (HTTP 429) when at capacity.
  *Limitation:* multiple Worker isolates mean this is per-isolate, not a global hard cap — a
  Rate Limit binding / Durable Object is the Phase 2+ solution.
- **Retry limits**: per-step retries (e.g. write/read/delete with 2–3 attempts, exponential
  backoff) are configured on the workflow steps.
- **Execution budgets**: an `ExecutionBudget` aborts the workflow if it exceeds the configured
  time or step count, enabling recovery instead of runaway execution.
- **Development-only storage**: the R2 binding exists only in `dev`/`staging`; the test workflow
  writes only under a `test/` prefix and always deletes the object.

---

## Verification status (this build)

| Check                              | Result |
| ---------------------------------- | ------ |
| `tsc --noEmit` (type check)        | ✅ pass |
| Unit tests (`vitest`) — 13 tests   | ✅ pass |
| `wrangler deploy --dry-run` (build)| ✅ bundles 13.6 KiB; bindings resolve (NEXA_TEST_WORKFLOW, NEXA_OBJECTS) |
| `wrangler dev` boot + `/healthz`   | ✅ 200, correct payload + binding flags |
| Secure trigger (401 → 202)         | ✅ verified |
| Workflow R2 cycle end-to-end       | ⚠️ not executed locally (see note above); logic unit-tested + type-checked. Verify on staging deploy. |

---

## Known limitations / next steps

- **Local Workflows execution** depends on the wrangler dev registry (network/account). Verify
  the full write→read→delete cycle after the staging deploy.
- **Per-isolate concurrency** is a best-effort guard; add a Rate Limit binding / Durable Object
  for a true global cap (Phase 2+).
- **Production environment** is intentionally empty; add real buckets, Queues, cron, and CV
  migration in later phases.

### Exact next migration step

> After this PR is merged and a Cloudflare staging environment is configured
> (`CLOUDFLARE_ACCOUNT_ID` + `wrangler secret put INTERNAL_API_TOKEN --env staging` + R2 bucket
> `nexa-dev-objects` created), **deploy and verify the test workflow end-to-end on staging**:
>
> ```bash
> npx wrangler deploy --env staging
> curl -X POST https://<staging-host>/internal/v1/trigger/test-object-lifecycle \
>   -H "Idempotency-Key: verify-001" -H "X-Nexa-Internal-Token: $TOKEN" \
>   -d '{"keyPrefix":"test"}'
> # then poll /internal/v1/workflows/verify-001 until status=complete
> ```
>
> Only once that green run is observed should Phase 2 begin (real durable jobs, Cloudflare
> Queues ingestion, and a production environment + migration plan).
