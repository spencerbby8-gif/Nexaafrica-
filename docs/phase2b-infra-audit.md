# Phase 2B — Infrastructure Audit & Cloudflare Migration Plan

**Scope:** NEXA's quota-intensive workloads — job ingestion, scheduled/background paths, AI processing pipeline, database I/O, execution limits, env/credentials — plus a migration design onto the already-deployed Cloudflare Worker + Workflows staging infrastructure.
**Mode:** Read-only audit. No code, config, cron, Supabase or deployment changes were made. No production job was run. `docs/phase2a-cv-storage-audit.md` is untouched.
**Repo state audited:** `arena/019f4801-freeborn` @ `4fef726` (PR #68 merged). Live evidence pulled read-only from Supabase project `ydjnobnddcevbwytdvyw` and the Vercel project `v0-nexa-platform-architecture` (`prj_FDp22Mo7UJIxEUABRVCKXeX6MBXD`) on 2026-12-14.

---

## 0. Executive summary

1. **The whole pipeline is currently dormant by design.** `vercel.json` declares `crons: []`, and Vercel's API confirms the crons were disabled on **2026-12-13 08:58:42 UTC** (`crons.definitions: []`). The last ingest ran the same morning at **04:55–04:56 UTC** (the 04:00 cron inside Hobby's jitter window), inserting 839 jobs. Every automation switch (`PIPELINE_INGEST_SCHEDULE_ENABLED`, `PIPELINE_AI_SCHEDULE_ENABLED`, `PIPELINE_INGEST_AUTO_AI_ENABLED`, `PIPELINE_STALE_DEACTIVATION_ENABLED`, `PIPELINE_QUEUE_MAINTENANCE_ENABLED`) fails safe to **off** (`lib/pipeline/execution-control.ts:191`).
2. **Ingestion is plain HTTP only** — 12 adapter modules, 24 configured ATS boards (greenhouse 12, ashby 10, lever 1, recruitee 1) + 4 remote boards (remoteok, remotive, himalayas, weworkremotely). **No browser automation exists anywhere** (no playwright/puppeteer/selenium in `package.json`). Hard cap 400 records/source (`lib/ingest/run.ts:77`), 2 retries with exponential backoff, 4-way concurrency. All of this is portable to Workers *logic-wise*; the constraint is per-invocation CPU/subrequest limits, not the language.
3. **AI processing is a queue-drain worker with strict budgets**: `/api/ai/process` POST-only, bounded batches (manual ≤ 25, schedule ≤ 150, default 50 scheduled), one model-request budget per invocation (25), chaining hard-disabled (`BUDGETS.chainEnabled=false`), 15 provider configs behind a health-aware gateway with a 7-attempt cap per job, atomic queue claims, retry/backoff, opt-in maintenance RPCs. All queue state is in Supabase Postgres — the worker is stateless between invocations, which maps naturally onto Cloudflare Workflows.
4. **Live data shows a learning gate already idles most ATS sources**: `source_intelligence.crawl_priority = 0` for `greenhouse`, `ashby`, `himalayas`, `remoteok`, `weworkremotely`; only `lever`, `recruitee`, `remotive` have priority 1. Remote boards currently bypass the gate because of a **key-space mismatch** (`remoteok` vs `remoteok:api`) — a behavioural finding, not a defect to fix silently in this migration.
5. **The biggest porting work is DB access patterns**: ingest does ~1 HTTP DB call per job (per-job upsert + queue upsert + failed-recheck), which is fine on Vercel but impossible under the Workers Free **50-subrequest/invocation** limit. The migration must batch writes (bulk upserts via PostgREST) and split work into durable steps.
6. **Cloudflare Free plan is plausibly enough for orchestration and bounded steps but not guaranteed for raw feed parsing**: Free = 10 ms CPU per invocation/step, 50 external subrequests/invocation, 3,000 Workflow steps/day, 100 concurrent instances. The plan below designs every step to be small and measures real CPU on the biggest feeds in staging; a $5/mo Workers Paid upgrade (30 s CPU default, 10k subrequests) is the pre-identified fallback if measurement shows free CPU is too tight (open question 1).
7. **Recommended move order:** single-source ingestion (shadow → one tiny board → all boards) first; sweep fan-out second; AI drain (bounded manual → scheduled) third; maintenance RPCs last. Vercel stays as the front-end app and as the emergency manual trigger.

---

## 1. Code-backed inventory

### 1.1 Job ingestion — connectors and source fetchers

**Entry points (all `runtime='nodejs'`, `maxDuration=300`, Bearer `CRON_SECRET`/`INGEST_TOKEN`, constant-time compare in `lib/server/auth.ts`):**

| Route | Method | Purpose | Reference |
|---|---|---|---|
| `/api/ingest/run` | GET/POST | Canonical trigger: `?source=ats:slug`, `?ats=<family>`, `?tier=1` (default), plus `autoAi`, `strict`, `trigger` opts | `app/api/ingest/run/route.ts` (230 lines) |
| `/api/ingest` | POST | Legacy push API: accepts a JSON payload of jobs, upsert `onConflict:'slug', ignoreDuplicates` (no AI enqueue) | `app/api/ingest/route.ts:143-233` |
| `/api/ingest/status` | GET | Read-only status | — |
| `/api/pipeline/status` | GET | Read-only: effective automation switches + BUDGETS | `app/api/pipeline/status/route.ts` |

**Source catalogue (`lib/ingest/companies.ts`, `lib/ingest/remoteBoards.ts`):**

- **24 active ATS sources**: `greenhouse` 12 (airbnb, stripe, figma, instacart, gitlab, discord, reddit, pinterest, cloudflare, mongodb, elastic, mozilla), `ashby` 10, `lever` 1 (spotify), `recruitee` 1 (channable). 8 ATS adapters exist in code (`greenhouse, lever, ashby, workable, smartrecruiters, recruitee, personio, comeet`) — workable/smartrecruiters/personio/comeet entries are commented out in the registry.
- **4 enabled remote boards**: `remoteok:api` (1000 ms), `remotive:api` (1000 ms), `himalayas:api` (1500 ms, 5 pages × 20), `weworkremotely:rss` (2000 ms, **6 category RSS feeds** per run).
- **Fetcher modules** — all plain `fetch()` over public JSON/XML/RSS, no auth keys, no browser:
  `lib/ingest/sources/{ashby,comeet,greenhouse,himalayas,lever,personio,recruitee,remoteok,remotive,smartrecruiters,weworkremotely,workable}.ts`.
  Endpoints: `boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true`, `api.ashbyhq.com/posting-api/job-board/{org}?includeCompensation=true`, `api.lever.co/v0/postings/{slug}?mode=json`, `{slug}.recruitee.com/api/offers/`, `remoteok.com/api?limit=100`, `remotive.com/api/remote-jobs`, `himalayas.app/jobs/api?limit=20&offset=N`, `weworkremotely.com/remote-jobs.rss` + `/categories/remote-{cat}-jobs.rss`.

**Per-run mechanics (`lib/ingest/run.ts`, 969 lines):**

- **Record cap**: `INGEST_MAX_RECORDS_PER_SOURCE = 400` (`:77`), enforced structurally in both the ATS loop (`:259-262`) and the remote-board loop (`:642-645`); truncated remainder reported as `truncated` + `cap`.
- **Retries**: `fetchOneWithRetry` / `fetchRemoteBoardWithRetry` — `retries = 2`, backoff `2^attempt*1000 + rand(500)` ms; remote board also sleeps `rateLimitMs` after each fetch.
- **Concurrency**: `runAllSources(filter, concurrency=4)` chunked `Promise.all` (`:448`); `runRemoteBoards(concurrency=2)` (`:837`); `runAtsFamily` 4. `runAllTier1()` runs ATS + boards in parallel, then refreshes learning tables.
- **Pre-fetch snapshot reads (per source run)**: existing jobs by `source_id` (chunks of 100), cross-source dedupe by `apply_url` (≤100 urls; **computed but unused in the ATS path** — `duplicateUrlMap` at `:162/193` has no reader; used only in the board path at `:659`), company counts (`in(company)` limit 5000), full `company_intelligence` and `source_intelligence` selects, plus a filtered company-gate select (`total_jobs>=4`).
- **Gates**: auto-disable after 5 consecutive failures from the last 500 `ingest_runs`; company gate rejects when `rejection_rate ≥ 0.5 || flag_africa_rate < 0.2` (`total_jobs ≥ 4`); source learning skips `crawl_priority=0` (`s.ats` for ATS, `s.id` for boards — see §2 finding).
- **Validation/normalisation**: `lib/ingest/validate.ts` (159), `lib/ingest/normalize.ts` (626, uses `node-html-parser` and `node:crypto` createHash for `content_hash`), `lib/ingest/source-id.ts` (createHash), deterministic `lib/intelligence` extractor, `lib/trust/engine` scoring.
- **Writes per job**: `jobs` upsert `onConflict:'source,source_id'` (`:371`), then `ai_processing_queue` upsert `onConflict:'job_id' ignoreDuplicates` (priority 10 new / 0 refresh), then a conditional `failed→pending` reset, and — only when a prior `content_hash` differs — a priority-15 requeue (`:382-403`). Then one `ingest_runs` insert per source.
- **Post-run**: `reapplyRemoteTruthWrites()`, `refreshCompanyIntelligence()`, `refreshSourceIntelligence()` (`lib/ai/admission.ts`).

### 1.2 Schedules, cron definitions and background paths

| Where | State | Evidence |
|---|---|---|
| `vercel.json` | `{"crons": []}` — nothing scheduled | repo |
| Vercel project crons | `definitions: []`, `disabledAt 2026-12-13 08:58:42 UTC` (enabled 2026-05-26) | Vercel API |
| `vercel.crons.disabled.json` | Canonical, inactive: `/api/ingest/run?tier=1` @ `0 4 * * *`; `_disabled_ai_cron`: `/api/ai/process?batch=25` @ `0 6 * * *` | repo |
| Env gates (all default **false**) | `PIPELINE_INGEST_SCHEDULE_ENABLED`, `PIPELINE_AI_SCHEDULE_ENABLED`, `PIPELINE_INGEST_AUTO_AI_ENABLED`, `PIPELINE_STALE_DEACTIVATION_ENABLED`, `PIPELINE_QUEUE_MAINTENANCE_ENABLED` (`execution-control.ts:173`) | repo + read-only `/api/pipeline/status` contract |
| Gate behaviour | scheduled trigger with gate off → HTTP **423 schedule_disabled**; parity pinned by `lib/pipeline/__tests__/cron-runtime-parity.test.ts` | repo |
| GitHub Actions | `ci.yml`, `migration-validation.yml`, `nexa-background-engine.yml` — **no `schedule:` triggers** | repo |
| Supabase | no `pg_cron`/`pg_net`/`pgmq` extensions installed, 0 cron jobs | Supabase SELECT |
| Cloudflare worker | no cron triggers declared in `wrangler.toml`; only manual trigger endpoints | repo |
| In-function chains | `?chain=true` → 400 `chain_disabled` (`BUDGETS.chainEnabled=false`, `execution-control.ts:253`); ingest→AI hand-off only when `autoAi=true` AND `PIPELINE_INGEST_AUTO_AI_ENABLED` (`planIngestHandoff`, 4 s abort) | repo |

**Vercel runtime limits observed on the project**: `functionDefaultTimeout: 300`, region `iad1`, Node `24.x`, fluid compute on. Hobby plan: once-daily crons with ±59 min jitter, no cron retries (documented in `vercel.crons.disabled.json` notes).

### 1.3 AI processing pipeline

**Route `/api/ai/process`** (POST only — GET deliberately 405, `route.ts:428`; `maxDuration=300`):

- Bounded by default: one batch then return. Batch validation: manual ceiling 25 (`aiManualBatchMax`), scheduled ceiling 150 (`aiScheduledBatchMax`), default scheduled batch 50, manual default 25 (`execution-control.ts:232-253, 297, 311`). Over-limit → 400 (no silent clamping).
- Targeted mode `?jobId=` / `?jobIds=` (validated, pending-preflight, `fresh:true`, no maintenance/stale/chain).
- **Provider budget**: `ProviderBudget(min(batch, AI_MAX_MODEL_REQUESTS_PER_INVOCATION=25))` reserved in `orchestrator` before each provider attempt (`lib/ai/provider-budget.ts`; AsyncLocalStorage; signed cross-link token via HMAC `CRON_SECRET` for chains — currently unreachable because chains are disabled). Exhausted budget → row deferred back to `pending`, run stops claiming.
- Preflight: 503 if service client or **zero provider keys** (`lib/server/pipeline-config.ts`, `lib/ai/provider-env.ts` 14 keys).

**Engine `processAIQueue(batch, opts)` (`lib/ai/engine.ts`, 923 lines):**

- Selection: `status='pending'` and (`next_retry_at is null or ≤ now`) ordered `priority desc, created_at asc` limit batch, via partial index `ai_processing_queue_pending_priority_idx`; unique index on `job_id`.
- **Atomic claim**: `update {status:'processing', attempts+1, started_at, last_attempt_at} where id=? and status='pending'` — overlapping runs cannot double-process (`:493-502`).
- Concurrency: default 3 workers (env `AI_QUEUE_CONCURRENCY`, max 10), staggered 900 ms; pacing `MIN_INTERVAL_MS=1500` (`AI_PACING_MS`); circuit-breaker at 12 consecutive item failures (`:881`).
- Per job: `jobs` select → deterministic **admission** gate (`lib/ai/admission.ts`; rejections write `eligibility='restricted'` or `is_active=false` back to `jobs`) → **page evidence** (`lib/ai/evidence.ts`: one live `GET apply_url`, 8 s timeout, 403/429/401/challenge recorded as `blocked`; inserts `job_evidence_v1`, updates `jobs.evidence_state`) → `enrichJobWithAI` (in-memory gateway cache 24 h TTL, 256 entries; provider call via health-aware `orchestrator`, `maxAttempts = min(ranked.length, 7)`; explicit timeouts 10–120 s per provider) → `persistProviderDiags` bulk upsert `ai_provider_log` (unique `request_id,event`) → verdict-preservation guards → upsert `job_ai_intelligence` → queue `completed` + `ai_pipeline_trace` insert. Failure: `retryOutcome` (backoff `min(6h, 60s·2^attempts)`, `max_attempts` default 3 → `failed`), engine-level `backoffMs` up to 12 h.
- **Maintenance (opt-in flag)**: stuck-recovery (`processing` >5 min → `pending`), `requeue_orphan_ai(200)`, `requeue_stale_ai(REVERIFY_BATCH=150, REVERIFY_MAX_AGE_DAYS=10)` only when pending ≤ 500. RPC failures throw.
- **Stale deactivation (opt-in)**: `runDeactivateStale(60d / 14d not-seen)` RPC + dead-page pass (`lib/jobs/deactivateStale.ts`).
- Chained head only: `syncLiveModelRegistry` (80–200 s budget), learning-table refresh.
- **Providers (15 configs, `lib/ai/providers/types.ts`)**: gemini, gemini_backup, groq, cerebras, openrouter, huggingface, github_models, cloudflare (Workers AI), mistral, mistral_backup, nvidia, cohere, llm7, llm7_fast, freerouter. Gateway = `lib/ai/gateway.ts` → `lib/ai/orchestrator.ts` → `callProvider` (fetch-only transports). Cache + health persisted via `lib/ai/smart-router.ts`, `lib/ai/adaptive.ts`, registry in `ai_model_registry` (96 rows).

**Other quota-relevant routes (all Bearer-auth, service-role client):**

| Route | maxDuration | Behaviour |
|---|---|---|
| `/api/ai/reprocess` | 300 | Resets up to 200 completed/failed queue rows to pending, then `processAIQueue(min(count,50))` — **bypasses batch budgets** (calls engine directly) |
| `/api/jobs/backfill-intelligence` | 300 | Deterministic extractor only (no model calls), batch 50–1000, updates `jobs` |
| `/api/jobs/backfill-trust` | 300 | Trust score recompute |
| `/api/ai/pilot`, `/api/ai/probe`, `/api/ai/benchmark`, `/api/ai/quality` (120) | ≤300 | Provider/model experiments and quality scoring |
| `/api/ai/company-research` (+`/publish`), `/api/agent-bridge` (180), `/api/test-second-opinion` | ≤300 | Ad-hoc model workloads (`agent-bridge` guarded by `ARENA_SECRET`) |
| `/api/jobs/deactivate-stale` | — | Bulk deactivation |

### 1.4 Database I/O map (ingestion & AI)

| Table | Ingest | AI | Live rows (exact) |
|---|---|---|---|
| `jobs` | read (dedupe/gates), **upsert per job**, evidence_state update | read per job, admission writes | 13,068 (2,464 active) |
| `ai_processing_queue` | upsert per job (ignoreDuplicates), failed-reset, material-change requeue | select/claim/update per job | 13,068 — 0 pending/processing, all completed (outcome: 9,444 none, 3,399 rejected, 225 persisted) |
| `ingest_runs` | 1 insert per source run | — | 1,181 |
| `job_ai_intelligence` | — | upsert per job (+ history trigger table `ai_verification_history`, 874) | 5,912 |
| `ai_provider_log` | — | bulk upsert per job | 33,677 |
| `ai_pipeline_trace` | — | insert per event | 46,323 |
| `job_evidence_v1` | — | insert per job | 19,583 |
| `company_intelligence` / `source_intelligence` | full selects + refresh | refresh (chained head) | 1,497 / 8 |
| `ai_model_registry` / `ai_model_requests` | — | model-sync / pilot ledger | 96 / 34 |

Indexes verified: `ai_processing_queue` unique(`job_id`), partial pending index on (status, priority desc, created_at), partial on `next_retry_at`; `jobs` unique `(source, source_id)` (NULLS NOT DISTINCT + partial duplicate), unique `slug`, GIN on `intelligence`, `content_hash`; `job_ai_intelligence` unique(`job_id`); `ai_provider_log` unique(`request_id,event`).

### 1.5 Execution limits, memory/CPU, network dependencies, failure recovery

| Concern | Current reality (Vercel) | Source |
|---|---|---|
| Invocation wall time | `maxDuration=300` on every pipeline route; Node 24, iad1 | routes |
| Memory/CPU | Not configured (Vercel fluid default); the work is I/O-bound: fetch waits + JSON/XML parsing; no CPU-bound loops except RSS regex parsing | code reading |
| Outbound network | ATS/board APIs over HTTPS (37-ish fetches per full sweep); job `apply_url` page fetch per AI job (8 s timeout); provider APIs (10–120 s timeouts); Supabase HTTPS | code |
| DB calls per ingest run | ~1 upsert + up to 3 queue ops **per job** + ~6 snapshot reads + 1 run-log → worst case ~1,600 HTTP calls for a 400-record source | `run.ts` |
| Recovery | Idempotent upserts; retries at fetch (2×) and queue (attempts/backoff); stuck-`processing` reset (>5 min); circuit breaker; durable state entirely in Postgres | — |
| Failure observability | `ingest_runs`, `ai_pipeline_trace`, `ai_provider_log`, structured console JSON | — |

### 1.6 Environment variables & credentials required

**Pipeline/auth (Vercel, names confirmed present via Vercel API):** `CRON_SECRET`, `INGEST_TOKEN` (both encrypted, target preview+production), `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SECRET_KEY`), `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `ARENA_SECRET`, `DIAG_TOKEN`.

**AI provider keys (14, all present in Vercel env; `lib/ai/provider-env.ts`):** `GEMINI_API_KEY`, `GEMINI_API_KEY_BACKUP`, `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`, `HUGGINGFACE_API_KEY`, `GITHUB_MODELS_TOKEN`, `MISTRAL_API_KEY`, `MISTRAL_API_KEY_BACKUP`, `NVIDIA_API_KEY`, `COHERE_API_KEY`, `LLM7_API_KEY`, `FREEROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN` (+`CLOUDFLARE_ACCOUNT_ID` for Workers AI).

**Tuning knobs (code defaults in parentheses; no override appears among visible Vercel env entries):** `AI_MAX_MODEL_REQUESTS_PER_INVOCATION` (25), `AI_MAX_MODEL_REQUESTS_PER_CHAIN` (200), `AI_DRAIN_CHAIN_MAX` (40), `AI_QUEUE_CONCURRENCY` (3), `AI_PACING_MS` (1500), `AI_COOLDOWN_MAX` (3), `REVERIFY_BATCH` (150), `REVERIFY_MAX_AGE_DAYS` (10), `MODEL_SYNC_BUDGET_MS` (140000), and the 5 `PIPELINE_*` switches. *(The Vercel env listing was truncated mid-response — absence of `PIPELINE_*` there is not proof; the 2026-12-13 04:55 cron run proves the ingest schedule switch was on before the crons were disabled.)*

**Cloudflare worker (staging, already deployed):** `INTERNAL_API_TOKEN` (wrangler secret, rotated during Phase 1 verification), R2 binding `NEXA_OBJECTS → nexa-dev-objects`, workflow binding `NEXA_TEST_WORKFLOW → nexa-test-object-lifecycle`; vars `ENVIRONMENT, SERVICE_NAME, LOG_LEVEL, MAX_CONCURRENCY=8, MAX_STEP_RETRIES=3, EXECUTION_BUDGET_MS=30000`. No Supabase creds in the worker yet.

---

## 2. Live workload evidence (read-only Supabase reads, 2026-12-14)

**Queue/backlog:** `ai_processing_queue` fully drained — 13,068/13,068 completed, **0 pending, 0 processing**; `job_ai_intelligence` 5,912 rows; 0 active remote Africa-eligible jobs without AI output; `requeue_stale_ai` candidate set currently **0** (though 5,790 `job_ai_intelligence` rows are >10 days old, they don't satisfy the RPC's eligibility filter).

**Ingestion volume (from `ingest_runs`):**

| Source family | Runs | Last run (UTC) | Fetched | Inserted |
|---|---|---|---|---|
| weworkremotely | 60 | 2026-12-13 04:56:52 | 18,220 | 13,935 |
| himalayas | 60 | 2026-12-13 04:56:05 | 5,376 | 4,189 |
| remoteok | 60 | 2026-12-13 04:55:49 | 5,910 | 1,637 |
| remotive | 60 | 2026-12-13 04:55:41 | 1,150 | 35 |
| recruitee | 65 | 2026-12-13 04:55:40 | 593 | 73 |
| lever | 54 | 2026-12-13 04:55:39 | 1,261 | 914 |
| greenhouse | 538 | **2026-10-15** 04:56:42 | 112,500 | 51,843 |
| ashby | 268 | **2026-08-19** 10:41:45 | 31,344 | 26,084 |
| personio / smartrecruiters / workable | 4–6 | 2026-07-23 | 0 | 0 |

Last active day (2026-12-13): 6 runs, 1,296 fetched, **839 inserted**, 451 rejected, 0 failed — including **654 inserts from weworkremotely alone**, which exceeded the 400 cap because that run happened at 04:55 UTC, before the cap commit `5351dca` landed at 07:55 UTC the same day.

**Why the ATS families stopped:** `source_intelligence` rows show `crawl_priority = 0` for `greenhouse`, `ashby`, `himalayas`, `remoteok`, `weworkremotely` (and 1 for `lever`, `recruitee`, `remotive`). The gate condition is `total > 10 && (africa/total < 0.25 || dup/total ≥ 0.3) || runs ≥ 5 && trust < 35 || agree ≥ 8 && agree/agreeN < 0.5` (`lib/ai/admission.ts:476`). Greenhouse has 44/44 successful runs but africa_rate 0 → permanently skipped until the learning table changes.

**Finding — learning-gate key mismatch for remote boards:** `refreshSourceIntelligence` keys rows by `source.split(':')[0]` (`admission.ts:367`) → stored keys `remoteok`, `weworkremotely`, `himalayas`. `runRemoteBoards` filters with `zeroPriority.has(s.id)` where ids are `remoteok:api` etc. (`run.ts:860`) → the gate never matches → those boards keep crawling despite `crawl_priority=0`. Net effect: the 12-13 run executed exactly the 4 boards + lever + recruitee, i.e. the two priority-1 ATS families plus all boards.

**AI activity:** `ai_provider_log` spans 2026-07-26 → 2026-12-13 (33,677 rows). Dominant provider: mistral (12,020 attempts, 9,334 success, 589 failure). On 12-13, after the ingest run: 126 attempts / 122 successes / 4 failures between **04:57:22 and 05:41:18 UTC** — consistent with a bounded AI drain following ingestion (the exact trigger — disabled cron window, hand-off, or manual — is not recorded in the data).

**Vercel project state:** `crons.enabledAt 2026-05-26`, `disabledAt 2026-12-13 08:58:42 UTC`, `definitions: []`; `functionDefaultTimeout 300`; region `iad1`; Node 24.x; fluid on.

---

## 3. Workload mapping (what each workload needs from any new runtime)

| # | Workload | Trigger today | External calls | DB ops | Wall time profile | Idempotency | Recovery |
|---|---|---|---|---|---|---|---|
| W1 | Single-source ingest probe (`?source=`) | manual Bearer | 1–6 fetches | ~6 reads + ~3 writes/job | seconds | upsert (source,source_id); unique slug | retry 2×; ingest_runs row |
| W2 | ATS family ingest (`?ats=`) | manual | 1 per board | same | seconds–minutes | same | same |
| W3 | Tier-1 sweep (all ATS + 4 boards) | cron 04:00 (disabled) | ~37 fetches | thousands of small writes at 400 cap | up to 300 s on Vercel; **exceeds Workers free limits as-is** | same + auto-disable + learning gates | same |
| W4 | Targeted AI re-verify (`?jobId=`) | manual | 1 page fetch + 1–7 provider calls | ~6–10 | seconds | atomic claim; queue row must be pending | retry/backoff |
| W5 | Bounded AI drain (batch ≤25 manual / ≤150 sched) | cron 06:00 (disabled) / manual | batch × (1 page + 1–7 providers) | batch × ~8 | up to 300 s | same | same + budget deferral |
| W6 | Queue maintenance (stuck reset, orphan/stale requeue) | opt-in flag | — | 2 RPCs + 1 update + 1 count | seconds | RPCs use FOR UPDATE SKIP LOCKED | throws on RPC error |
| W7 | Stale deactivation | opt-in flag | — | RPC + updates | seconds | RPC | — |
| W8 | Backfills (intelligence/trust) | manual | — | bulk updates | ≤300 s | deterministic, re-runnable | — |

Non-negotiables the migration must preserve: Supabase Postgres + Auth as source of truth; existing queue semantics and budget controls; upsert idempotency (no duplicate jobs); bounded batches; durable retries; resumability; HTTP fetching only; Vercel for the user-facing app.

---

## 4. Proposed architecture on Cloudflare Worker + Workflows (staging)

### 4.1 Building blocks already in the repo (`nexa-background-engine/`, 767 LOC TS, deployed to staging)

- Worker HTTP surface (`src/index.ts`): `GET /healthz`, `POST /internal/v1/trigger/test-object-lifecycle` (Bearer `INTERNAL_API_TOKEN`, constant-time compare), `GET /internal/v1/workflows/:id` (instance inspection) — the trigger/auth/idempotency pattern to extend.
- Primitives: `ExecutionBudget` (wall-time + max-steps guard, `src/lib/budget.ts`), in-isolate `Semaphore` (`src/lib/concurrency.ts`, documented as best-effort), idempotency key → workflow instance id (`src/lib/idempotency.ts`), R2 helpers, structured logging (`src/lib/log.ts`).
- Durable-step pattern proven in `TestObjectLifecycleWorkflow` (retries per step, instance-id dedupe; verified live in staging: trigger 202 → complete in 4 s, duplicate → same instance, R2 object written/read/deleted).
- Config: `wrangler.toml` with `env.dev`/`env.staging` bindings and a deliberately bare `env.production` (`workers_dev=false`, no R2, no workflows). CI: typecheck, 21 unit tests, local Workflows E2E (`.github/workflows/nexa-background-engine.yml`).

### 4.2 Target design

**Principles:** the Worker becomes the *scheduler + orchestrator*; every unit of work is a durable Workflow instance whose state lives in step outputs; Postgres remains the system of record and the queue; every step is sized against Free-plan limits (**≤ ~40 external subrequests, ≤ ~8 ms CPU target**) and can be retried independently.

```
Cloudflare Cron Trigger (staging, later prod)
  ├─► IngestSweepWorkflow (id: ingest-sweep:YYYY-MM-DD)
  │     └─ fan-out: create IngestSourceWorkflow per configured source (id: ingest:{ats:slug}:YYYY-MM-DD)
  │          1. fetch-feed            (external fetch, retries 2, exp backoff)
  │          2. persist-raw [optional] (R2 staging temp if body large; CF-service subrequest)
  │          3. parse-slice(i)         (normalize ≤ N items; pure CPU — the part to measure on Free)
  │          4. write-slice(i)         (ONE bulk upsert jobs[] + ONE bulk queue upsert[]; ≤ 50 subreq)
  │          5. log-run                (ingest_runs row + totals)
  └─► AiDrainWorkflow (id: ai-drain:YYYY-MM-DD:HH, or manual: {uuid})
        ├─ 1. select-batch             (1 SELECT … pending … limit batch)
        ├─ 2..k. process-one(job)      (evidence fetch + gateway call(s) + job_ai_intelligence upsert + queue update)
        │        — budget counter carried in workflow state (explicit object returned by each step)
        └─ last. summarize             (pendingAfter count; chain decision stays OFF)
  └─► MaintenanceWorkflow (opt-in; requeue RPCs + stale deactivation)  ← last to migrate
```

**Key adaptations of existing code (design only — not implemented):**

1. **Bulk DB writes.** Replace per-job upserts with array upserts via PostgREST (`supabase.from('jobs').upsert(rows, {onConflict:'source,source_id'})` — one HTTP call per ≤100 rows; same for `ai_processing_queue` with `ignoreDuplicates`). Preserves semantics (unique indexes unchanged) and cuts a 400-record source from ~1,600 calls to ~10–15. The material-change requeue becomes a set-based second upsert of the changed subset.
2. **Chunked parsing.** Feed payloads are downloaded once; normalisation (the only CPU-heavy part — RSS regex, HTML strip) is split across steps of N items. N is chosen per source from staging CPU measurements (start N=25 for boards with large items, N=100 for compact ATS JSON). If a step return value risks the 1 MiB step-output ceiling, the slice is stored in R2 (CF subrequests have a 1,000/invocation allowance) and the key is passed on.
3. **Budget accounting without AsyncLocalStorage.** `ProviderBudget` (node:async_hooks) is replaced by an explicit counter object passed step→step; the HMAC chain token (`CRON_SECRET`) is retained as defence-in-depth. Behaviour identical: refuse the call when exhausted, defer the queue row to `pending`.
4. **Runtime compatibility.** `node:crypto` createHash/createHmac/timingSafeEqual, `AsyncLocalStorage`, and `@supabase/supabase-js` v2 (fetch) work under `nodejs_compat`; `node-html-parser` is pure JS; no `pg`/`ws` usage in these paths; `server-only`/Next `@/` imports need a build alias or vendored copy. `wrangler.toml` compatibility_date is already 2026-12-13.
5. **Idempotency & duplicate prevention.** Workflow instance id = deterministic key (e.g. `ingest:greenhouse:stripe:2026-12-14`) — Cloudflare dedupes by instance id, so a duplicate trigger returns the existing instance (proven in staging). Same Postgres unique indexes as today remain the final guard. Retried steps are safe because every write is an upsert keyed on `(source, source_id)` / `job_id`.
6. **Scheduling.** Cloudflare Cron Triggers (or Workflows schedules) replace Vercel crons; the cron handler only calls `env.INGEST_SWEEP.create({params})` — a few ms of CPU. The Vercel routes stay deployed and functional as emergency manual triggers; the `PIPELINE_*` env switches keep their fail-safe default-off meaning on Vercel; the Worker gets its own explicit enable vars (e.g. `INGEST_SCHEDULE_ENABLED` default `"false"`).
7. **Secrets.** Staging worker secrets: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (staging DB only), `INTERNAL_API_TOKEN`, plus provider keys only for the AI phase. Never reuse the account-wide CF token from the deploy session.

**What does not move:** Next.js front-end, Supabase Auth, all user-facing routes, the CV storage path (Phase 2A on hold), provider console pages that read the DB.

---

## 5. Quota analysis — Cloudflare Free plan vs this workload

**Documented limits (cloudflare.com docs):**

| Limit | Workers Free | Workers Paid ($5/mo) |
|---|---|---|
| Requests | 100,000/day (shared with Workflows, resets 00:00 UTC) | 10M/mo included |
| **CPU per HTTP request / cron / Workflow step** | **10 ms** | 30 s default, configurable to 5 min |
| **Subrequests per invocation** | **50 external** (1,000 to Cloudflare services) | 10,000 default (configurable) |
| Memory | 128 MB | 128 MB |
| Workflow steps | 1,024 per instance; **3,000 steps/day**; 100,000 state MB; **3-day** instance retention | 10k steps default (25k max); 500k steps/month; 7+ day retention |
| Concurrent Workflow instances | 100 | 50,000 |
| Workflow instance creation rate | 100/s | 300/s |
| Schedules | ≤100 cron expressions/account | same |

**Estimated daily demand after migration (all 24 ATS + 4 boards + scheduled AI drain):**

| Item | Estimate/day | Free budget | Verdict |
|---|---|---|---|
| Workflow instances | ~30–40 (28 source + 1 sweep + 1–2 AI + maintenance) | 100 concurrent, 100k/day shared | OK |
| Requests | < 2,000 | 100,000 | OK (2%) |
| Steps | ~200–450 (per source ~6–12; AI drain ~15–40) | 3,000 | OK (~10–15%) |
| External subrequests **per invocation** | designed ≤ 40 (bulk upsert chunk ≤ 100 rows = 1; snapshot reads ≤ 6; feed fetch ≤ 6 for WWR) | **50 per invocation** | OK **only if writes are batched** — the current per-job pattern (400+ calls) fails on step 1 |
| CPU **per step** | must be measured; largest feeds (WWR RSS ~1,079 items, greenhouse board ~519 jobs) cannot be parsed in one 10 ms slice | **10 ms** | **Binding constraint** — requires chunked parsing; verify in staging before committing to Free |
| Workflow step state | step outputs kept compact (slices ≤ N items) | 1 MiB event payload; 100 MB state/instance | OK with sizing |
| External API rate politics | 24+ boards fetched sequentially per source workflow; boards ≤ 6 fetches spaced by rateLimitMs | — | OK |

**Honest conclusion:** Free plan comfortably covers orchestration, scheduling, queue selection, and small write steps. The two hard gates are (a) **50 external subrequests per invocation** → forces the bulk-upsert refactor, and (b) **10 ms CPU per step** → forces chunked parsing and measurement; there is no `limits.cpu_ms` escape hatch on the Free plan. If staging measurement shows the biggest feeds cannot be parsed under 10 ms/slice without complexity explosion, the fallback is Workers Paid ($5/mo), which removes the CPU wall (30 s default) and raises subrequests to 10k. This is presented as a decision point, not assumed.

---

## 6. Migration sequence (what moves first and why)

| Stage | What moves | Why this order | Exit check |
|---|---|---|---|
| **B0 — Prep (no runtime change)** | Vendor/sync pure modules into `nexa-background-engine` (`lib/ingest/{sources,normalize,validate,companies,remoteBoards}`, `lib/intelligence`, `lib/trust`, `lib/ai/{queue-policy,provider-budget,admission,evidence,…}`); add `[env.staging]` workflow bindings + Supabase staging secrets; add dry-run mode | Zero risk; proves the code compiles and unit-tests under the Workers toolchain | Worker repo tsc + vitest green; dry-run workflow returns counts identical to a local Node run on the same feed |
| **B1 — Ingest shadow** | `IngestSourceWorkflow` with steps fetch → parse-slice → *no writes*; triggered manually via `/internal/v1/ingest/source` with Idempotency-Key | Smallest blast radius; validates network access, CPU per slice, step sizing against real feeds; writes nothing | CPU per step within limit (wrangler tail); normalised record counts/hashes match the Vercel path for ≥ 5 sources |
| **B2 — First writes (one tiny source)** | Enable `write-slice` for `remotive:api` only (12 fetches/day, tiny payload) against staging DB; upsert jobs + queue + ingest_runs | Proves the batched upsert + queue semantics with minimal rows; idempotency checkable by re-running same instance key | Re-run yields 0 duplicate jobs, identical `ingest_runs` shape, queue rows created once |
| **B3 — All single sources, then sweep** | Enable all 28 sources one-by-one; then `IngestSweepWorkflow` fan-out; drop the per-job write loop | Single sources isolate failures per connector; sweep is only a fan-out over proven units. Learning-gate behaviour kept as-is unless the user decides otherwise (open question 3) | Full sweep parity vs 2026-12-13 run profile; truncation reported for >400 sources |
| **B4 — AI drain** | `AiDrainWorkflow`: shadow (select-batch only, no provider calls) → targeted single job → bounded manual batch (≤25) with budget → scheduled batch (default 50) | AI is the only workload that spends money; move last among "active" workloads. Queue mechanics (atomic claim, attempts, backoff) already protect against duplicates | Budget never exceeded; `ai_processing_queue`/`ai_provider_log`/`job_ai_intelligence` rows match Vercel-run shape; 0 double-claims under concurrent instances |
| **B5 — Maintenance + cutover** | Maintenance RPCs + stale deactivation as opt-in workflow; Cloudflare cron triggers enabled in staging, then production behind env flag; Vercel crons stay removed | Bulk writes and "delete"-like actions last; scheduling only after every unit is proven manually | 24 h unattended staging soak; then 1 week production with Vercel routes as manual fallback |
| **Rollback** | Disable Cloudflare cron + env flag; Vercel routes remain deployable with `PIPELINE_*` switches; queues remain consistent because both paths share the same upsert semantics | — | — |

---

## 7. Staging test plan (no production writes anywhere)

1. **Unit/CI in worker repo**: port `queue-policy`, budget, idempotency and normaliser tests; keep `nexa-background-engine.yml` green (typecheck, vitest, dry-run bundle, local Workflows E2E).
2. **Local (miniflare / `wrangler dev --env dev`)**: workflow happy path; forced failure to exercise step retries; duplicate Idempotency-Key returns existing instance; budget-exhaustion deferral; oversized step output rejection.
3. **Data strategy (open question 2)**: staging writes need a non-production database — options: activate one of the two paused Supabase projects as a schema clone, or a scratch Postgres. Until decided, B1 runs read-only and B2+ is blocked. Direct production Supabase writes from the worker must not be enabled.
4. **Staging deploy checks (already-proven harness from Phase 1)**: `/healthz` 200; 3× auth-rejection 401; idempotent trigger 202→duplicate 200; instance inspection endpoint; R2 object lifecycle (dev bucket only).
5. **CPU/subrequest measurement**: run each real feed through fetch→parse steps with `wrangler tail`; record CPU ms per step and subrequests per invocation; largest feeds (WWR 6 RSS feeds, greenhouse largest board) are the acceptance cases. Pass = every step ≤ 8 ms CPU and ≤ 40 external subrequests; otherwise switch to paid plan or increase slicing.
6. **Parity harness**: for ≥ 5 feeds, compare normalised output (counts, `content_hash` set, slugs) between Worker output and a local Node run of the same modules.
7. **Write idempotency**: run the same source workflow twice (same instance key → dedupe; new key → upserts converge); verify unique indexes untouched, `ingest_runs` counts, `ai_processing_queue` single row per job.
8. **AI drain**: provider stub first; then a single real call budgeted; verify budget refusal path, deferral to `pending`, retry/backoff fields, no double claim with two concurrent drain instances.
9. **Soak + rollback drill**: 24 h with schedules on in staging only; kill mid-run and verify resumption from the last completed step; then disable everything and confirm the Vercel manual path still answers.

---

## 8. Findings and open questions for review

**Findings (read-only observations; none fixed):**

- **F1 — Learning gate key mismatch**: `crawl_priority=0` is never applied to remote boards (`remoteok` vs `remoteok:api`) while it *does* disable 12 greenhouse + 10 ashby sources today. Consequence: today's "tier-1" would crawl exactly 4 boards + lever + recruitee. Decide before migration whether to preserve bug-for-bug or fix in a separate change.
- **F2 — ATS path dead query**: `duplicateUrlMap` (apply_url cross-source dedupe) is built in `runSource` but never read — ~1 extra DB query per source run, no dedupe effect on ATS.
- **F3 — `/api/ai/reprocess` bypasses invocation budgets**: it calls `processAIQueue(min(count,50))` directly without a `ProviderBudget` (unlike `/api/ai/process`). Not reachable by cron; manual-only.
- **F4 — Cap timing**: the 400-record cap (`5351dca`, 07:55 UTC 12-13) post-dates the last ingest run (04:55 UTC); the 654-insert WWR record is pre-cap, not a cap failure.
- **F5 — Subrequest wall**: per-job DB writes make the current ingest code impossible on Workers Free as-is; the bulk-upsert refactor is a prerequisite, not an optimisation.

**Open questions:**

1. **CPU plan**: if staging measurement shows the largest feeds (WWR RSS, biggest greenhouse boards) cannot be parsed in ≤10 ms slices, is a Workers Paid plan ($5/mo, 30 s CPU default) acceptable, or should the design stay strictly Free (deeper slicing, possible R2 staging of raw payloads)?
2. **Staging database**: which target for write tests — revive one of the two paused Supabase projects as a clone, stand up a scratch Postgres, or keep staging read-only (shadow) and rely on parity tests?
3. **F1 behaviour at cutover**: preserve the current gating behaviour exactly, or fix the remote-board key mismatch as a separately-approved change?
4. **Scheduling cutover**: does this migration include re-enabling schedules (Cloudflare cron) as the final step, with `PIPELINE_INGEST_SCHEDULE_ENABLED` staying off on Vercel, or keep everything manual until a later decision?
5. **Code sharing**: vendor-copy the pure modules into `nexa-background-engine` (fast, drift risk) or extract a shared package (cleaner, more build work)?
6. **Scope of legacy routes**: should `/api/ingest` (push API), backfills, reprocess and the agent-bridge stay on Vercel untouched? (Assumed yes.)

---

## Appendix — principal evidence locations

- Cron/gates: `vercel.json`, `vercel.crons.disabled.json`, `lib/pipeline/execution-control.ts`, `lib/pipeline/__tests__/cron-runtime-parity.test.ts`; Vercel API project record (`crons.disabledAt`).
- Ingest: `lib/ingest/run.ts`, `lib/ingest/companies.ts`, `lib/ingest/remoteBoards.ts`, `lib/ingest/sources/*.ts`, `app/api/ingest/run/route.ts`, `app/api/ingest/route.ts`.
- AI: `app/api/ai/process/route.ts`, `lib/ai/engine.ts`, `lib/ai/gateway.ts`, `lib/ai/orchestrator.ts`, `lib/ai/provider-budget.ts`, `lib/ai/providers/types.ts`, `lib/ai/evidence.ts`, `lib/ai/queue-policy.ts`, `lib/ai/admission.ts`.
- Worker: `nexa-background-engine/wrangler.toml`, `src/index.ts`, `src/lib/*`, `src/workflows/test-object-lifecycle.ts`, `.github/workflows/nexa-background-engine.yml`.
- Live data (read-only): `pg_stat_user_tables`, exact counts on `jobs`, `ai_processing_queue`, `job_ai_intelligence`, `ingest_runs`, `ai_provider_log`, `ai_pipeline_trace`, `job_evidence_v1`, `company_intelligence`, `source_intelligence`; `pg_indexes`; `pg_proc` for `requeue_orphan_ai` / `requeue_stale_ai`; `pg_extension`.
