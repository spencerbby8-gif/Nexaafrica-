# NEXA — Controlled Ingestion Recovery Runbook (v4)

**Status: PREPARED. NOT EXECUTED. No ingestion run, no AI processing, no database write has been performed.**
Supersedes v1 (2026-12-12). Requires its own explicit authorization.

**Patch under review:** PR #67, branch `recovery/2026-12-12-marketplace`,
branch tip **`8359698a71b5210b61717b997f4e8c18770be171`**, which is the three
release-blocker fixes (`0b4638f`) plus the documentation re-point. Preview
`dpl_BqNohkMaBRewphg6TtxZ2vcVG9gr` (`https://v0-nexa-platform-architecture-bke708p88.vercel.app`) built from that exact SHA: `20 passed / 0 failed / 3 advisory`.
**Not merged, not deployed.**

> This document is prose only. `8359698` is the last commit whose *code* and *preview* were
> verified together; documentation commits after it change no runtime behaviour.


> Every earlier revision of this runbook cited HEAD `9b489bb` with preview
> `dpl_6wX3wK1UjuLQeCrJa5sVnk7Nv2sy`
> (`https://v0-nexa-platform-architecture-4a4jh7kfv.vercel.app`). Both are
> **superseded** — that commit predates the three release-blocker fixes and must
> not be used as the reference point.

> **Why v4 exists.** v3 still described the *old* restore list: it told an
> operator to copy **two** crons including `/api/ai/process?batch=150&chain=true`.
> That schedule cannot execute — `BUDGETS.chainEnabled` is `false`, so
> `planAiExecution()` refuses it with `400 chain_disabled` on every run. v3 also
> quoted a "≤2 cron entries" Hobby limit that does not exist, cited a verifier
> path outside the repository, and carried stale corpus baselines. All corrected
> below, and pinned by `lib/pipeline/__tests__/cron-runtime-parity.test.ts`.
>
> **Why v3 exists.** v2 fixed the request layer. v3 fixes the *engine* layer,
> where three further leaks were found: the provider-request budget was
> post-hoc, single-source ingestion had no record cap, and queue maintenance
> ran by default. Those are now enforced in code, not recommended in prose.
>
> | v2 assumed | Reality | Fixed by |
> |---|---|---|
> | `budget.planned = batch` bounded spend | `processed` is not spend: the orchestrator tries up to **7 providers per job** | reservation **before** every provider call (`lib/ai/provider-budget.ts`) |
> | a single-source probe was bounded | `runOneSource()` iterated **every** returned job | hard cap of **400** records per source (`INGEST_MAX_RECORDS_PER_SOURCE`) |
> | AI runs were isolated | `processAIQueue()` ran orphan requeue + stale re-verification unless told not to | maintenance is now **opt-in twice** (route flag **and** env switch) |
>
> **Scheduled chaining is disabled.** A per-invocation cap cannot bound a chain,
> because each link is a separate invocation. `chain=true` is rejected with
> `chain_disabled` until a cumulative ledger is verifiable end to end.
>
> **Why v2 exists.** v1 was written against the routes as *documented*, not as
> *implemented*. Four commands in it were wrong in the dangerous direction — they
> asked for less work and got more:
>
> | v1 command | What v1 believed | What the route actually did | Fixed by |
> |---|---|---|---|
> | `?source=<one>` | run one connector | parameter did not exist; default `tier=1` ran **every** Tier 1 source | `?source=ats:slug` now selects exactly one; unknown → **400, nothing runs** |
> | `&chain=0` | disable chaining | `chain=0` was the chain **head** — it *started* the chain | `chain=false` bounded mode; self-invocation impossible |
> | (implicit) ingest → AI | manual ingest only | every ingest with insertions POSTed `batch=100&chain=0` → unbounded AI | requires `autoAi=true` **and** `PIPELINE_INGEST_AUTO_AI_ENABLED=on` |
> | (implicit) stale sweep | not mentioned | `runDeactivateStale()` ran inside every AI invocation | requires `stale=true` **and** `PIPELINE_STALE_DEACTIVATION_ENABLED=on` |
>
> Every command below has been executed against the route handlers in
> `lib/pipeline/__tests__/route-contract.test.ts` (28 tests), so what is written
> here is what the code does.

---

## 0. Posture for the initial recovery deployment

| Switch | Env var | Default | Meaning |
|---|---|---|---|
| Scheduled ingestion | `PIPELINE_INGEST_SCHEDULE_ENABLED` | **off** | A `CRON_SECRET`-bearing call returns **423** and runs nothing |
| Scheduled AI | `PIPELINE_AI_SCHEDULE_ENABLED` | **off** | A scheduled AI call returns **423**; no queue item claimed, no model called |
| Ingest-launched AI | `PIPELINE_INGEST_AUTO_AI_ENABLED` | **off** | Ingest never launches AI, even with `autoAi=true` |
| Stale deactivation | `PIPELINE_STALE_DEACTIVATION_ENABLED` | **off** | Never deactivates, even with `stale=true` |
| Queue maintenance | `PIPELINE_QUEUE_MAINTENANCE_ENABLED` | **off** | Never orphan-requeues or stale-reverifies, even with `maintenance=true` |

Plus `vercel.json` declares **`"crons": []`** (see §2), so nothing is scheduled in
the first place. Manual, authenticated endpoints work throughout — that is the
whole point of the recovery window.

Defaults are fail-safe: **unset means off.** A forgotten variable does less work,
not more.

**Verify the posture before touching anything (read-only, no work done):**

```bash
curl -sS -H "Authorization: Bearer $INGEST_TOKEN" \
  https://v0-nexaafrica.vercel.app/api/pipeline/status | jq .automation
```
Expect all five switches `false` (ingest schedule, AI schedule, ingest-launched
AI, stale deactivation, queue maintenance). This endpoint reads presence only — no query against
application tables, no model call, no write.

---

## 1. Baseline snapshot (read-only)

```sql
-- B1: corpus
SELECT count(*) AS jobs_total, count(*) FILTER (WHERE is_active) AS jobs_active, max(created_at) AS newest_job
FROM public.jobs;

-- B2: queue
SELECT status, count(*) FROM public.ai_processing_queue GROUP BY status ORDER BY 1;

-- B3: intelligence coverage
SELECT count(*) AS intel_rows, count(*) FILTER (WHERE africa_eligibility = 'unknown') AS unknown_verdicts
FROM public.job_ai_intelligence;

-- B4: ingest history tail
SELECT ran_at, source, ok, fetched, inserted, skipped, rejected, left(error,120) AS err
FROM public.ingest_runs ORDER BY ran_at DESC LIMIT 10;

-- B5: AI request ledger — NOT OPERATIONAL FOR THE QUEUE ROUTE
SELECT count(*) FILTER (WHERE outcome='success') AS ok_requests,
       count(*) FILTER (WHERE outcome='failure') AS failed_requests,
       max(started_at) AS last_request
FROM public.ai_model_requests;
```

> **B5 is currently blind for `/api/ai/process`. Do not use it as an AI spend proxy.**
>
> `ai_model_requests.run_id` is `NOT NULL` and references `ai_pilot_runs`. A row can
> only exist inside a *pilot run*, and only `app/api/ai/pilot/route.ts` opens one via
> `withPilotBudget(run.id, ...)`. `processAIQueue()` is not wrapped, so
> `reserveModelRequest()` returns early (`{id, runId:null}`) and neither the RPC nor
> the insert ever happens.
>
> Measured on 2026-12-13: **102 `completed` pipeline traces, 0 `ai_model_requests`
> rows.** The ledger under-reports the queue path by everything.
>
> Use **B3** (`ai_pipeline_trace`, one `completed` event per accepted verification,
> and a `deferred` event when the budget stopped a link) as the queue-path signal.
> The durable ledger is a planned fix, not a current capability.

```sql
-- B5b: what the queue route ACTUALLY records (use this instead of B5)
SELECT event, count(*) AS n, max(created_at) AS last_seen
FROM public.ai_pipeline_trace
WHERE created_at > now() - interval '2 hours'
GROUP BY event ORDER BY n DESC;
```

Record the numbers in a log file before step 3. Without B1 you cannot prove "bounded".

**Known state at time of writing (measured 2026-12-13):** jobs 13,068 total /
2,464 active; queue 13,068 rows, **0 pending**; 5,912 intelligence rows. There is
no AI backlog to drain today. Every risk below is created by *starting* ingestion.

Of 25 publicly visible rows whose `location` names an African country, **0** carry a
`restricted` verdict and **23** are abstained — the exposure class is broader than the
one investigated row.

Note the corpus is **not** static: production still runs PR #66 (`d61cd058`) on a
platform-level daily cron at 04:55Z, and the 13 Dec run added 836 jobs. Re-measure
B1–B4 immediately before any recovery step rather than trusting these figures.

### Verdict preservation (added 2026-12-13)

Re-verification must never downgrade a decision into an abstention. The rule,
enforced in `lib/ai/verdict-preservation.ts` and applied in `engine.ts` before the
`job_ai_intelligence` upsert:

| previous | incoming | result |
|---|---|---|
| decisive (explicit/likely/restricted) + confidence > 0 | abstention (`unknown`, conf 0, or no evidence) | **previous preserved** |
| decisive | decisive but **no evidence** | **previous preserved** |
| decisive | decisive **and** evidence-backed | incoming accepted (reversal) |
| none | anything | incoming accepted |

The previous row is never destroyed: `ai_verification_history` records every
write via the `archive_ai_verification_after_write` trigger. A preserved verdict
emits a `verdict_preserved` row in `ai_pipeline_trace`.

Real case this closes — job `27abe1dc-c59a-4c7e-8222-34d5f7d3bef9`:

```
2026-10-25  mistral:codestral-latest   restricted / 100  "This role is UK-based."
2026-12-13  cohere:command-a-03-2025   unknown    /   0  ""              ← abstention replaced it
```

The role was published as a result. **The correct verdict for this row is not
established** — its `location` is "South Africa", the evidence says UK, and the
description mentions neither. Full evidence and the unexecuted restoration options
are in `docs/audit/mat-cover-restoration-2026-12-13.md`. The code now fails closed
on it, but deployment does not repair the existing row.

### Widening threshold (added 2026-12-13)

Preservation stops abstentions. It does **not** stop a decisive result from
widening a restriction. `lib/ai/verdict-evidence.ts` adds that gate: a
`restricted` → `likely`/`explicit` change requires a mechanical basis
(`quote`/`regex`/`metadata`), a page that was actually read, a source URL beyond
the provider listing, confidence ≥ 70, and no unresolved evidence-vs-location
conflict. Closing (`→ restricted`) is always allowed.

---

## 2. Cron re-enable procedure (and the reactivation question)

### Could the first deployment reactivate the existing schedules?

**Investigated. Answer: not with this change, on either of two independent layers.**

| Layer | Mechanism | Result |
|---|---|---|
| Deployment config | `vercel.json` now declares `"crons": []`. Vercel derives the project's scheduled jobs from the *deployment serving production*. A deployment whose config lists no crons registers none, replacing the previous deployment's list. | **No cron registered** |
| Runtime | Even if an invocation still arrived (stale registration, manual call, project-level config), both routes gate on `PIPELINE_*` switches that default to **off** → 423, no work. | **No work performed** |

So the two layers are independent: a missed layer-1 change cannot silently start
the pipeline, and a missed layer-2 change cannot either. That is deliberate.

**Residual, stated plainly:** Vercel's documentation says cron definitions are
restored from the *target* deployment on Instant Rollback, and that a project's
Cron Jobs tab can hold its own configuration. Neither can be verified from the
connector (no cron-config read endpoint; Schedules history is Pro-gated on
Hobby). **After the deployment, confirm `crons: []` took effect** with the
status check in §0 plus the project's Schedules tab. If an old entry survives
there, disable it in the UI *before* any recovery step — the runtime gate will
still prevent work, but the invoke attempts will continue.

### Re-enabling after recovery (both steps, in this order)

**The restore list contains exactly ONE cron.** `vercel.crons.disabled.json` holds:

| Cron | Schedule | State |
|---|---|---|
| `/api/ingest/run?tier=1` | `0 4 * * *` | **the only active entry** |
| `/api/ai/process?batch=25` | `0 6 * * *` | **DISABLED** — retained as documented intent under `_disabled_ai_cron`, not in `crons` |

1. **Restore the schedule:** copy the `crons` array from `vercel.crons.disabled.json`
   into `vercel.json` (one entry: the 04:00 UTC ingest) and deploy.
2. **Enable only the ingest switch:** set `PIPELINE_INGEST_SCHEDULE_ENABLED=1`.
   **Leave `PIPELINE_AI_SCHEDULE_ENABLED` unset (off).** `CRON_SECRET` is captured
   per deployment, so redeploy after changing it.

**Why no AI cron, and no chaining:**

- **Chaining is disabled in code** (`BUDGETS.chainEnabled = false`). Any schedule
  carrying `chain=true` is refused with `400 chain_disabled` on every run, so it
  would be automation that can never succeed. `batch=150&chain=true` is
  therefore not a valid restore value and appears nowhere in this runbook.
- **The AI cron stays disabled** because the provider budget bounds *one
  invocation*, and a scheduled drain has no durable queue-wide spend ledger
  (see §1, B5). `ai_model_requests` records nothing for the queue route.
- Even when the AI cron is eventually restored, it must be **bounded**:
  `batch` ≤ `BUDGETS.aiMaxModelRequestsPerInvocation` (25), because one job may
  attempt up to 7 providers. The 150 ceiling is a *route* limit for a scheduled
  call, not a safe spend figure, and is not used here.

Step 1 alone → the ingest invocation arrives and returns **423** (safe, visible in
logs). Step 2 alone → nothing is scheduled; manual calls still work. Neither step
alone starts the pipeline.

Pinned by two tests: `cron-posture.test.ts` (restore list shape, once-daily,
denies `chain=true`) and `cron-runtime-parity.test.ts` (every declared path is
pushed through the real `planAiExecution()`, so a schedule the runtime would
refuse fails CI). Hobby limits are stated correctly there: **100 cron jobs per
project on all plans including Hobby; the real Hobby constraint is once-daily
scheduling.**

---

## 3. Step plan (each step needs approval)

### Step 0 — Diagnose before touching anything
Filter Vercel runtime logs for `/api/ingest/run` since 2026-11-02:
- **503** → a preflight refused the invocation; fix the named variable.
- **504** → timeout; reduce scope.
- **No entries** → the invocation path is broken. Fix the schedule (§2) *first*, or you will be re-running this runbook daily.

### Step 1 — Single-source probe (exactly one connector)

```bash
# Greenhouse/Airbnb only. `strict=1` turns a source failure into HTTP 502,
# so a failed probe cannot read as success.
curl -sS -m 300 -w '\nHTTP %{http_code}\n' \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  "https://v0-nexaafrica.vercel.app/api/ingest/run?source=greenhouse:airbnb&trigger=manual&strict=1"
```

Expect a body with `selection.mode: "source"`, `sources: 1`, `aiHandoff.launched: false`, `drainTriggered: false`.

- `400 unknown_source` → the key is wrong; the response lists valid keys. **Nothing ran.** Do not retry with a wider mode.
- `423 schedule_disabled` → you used `CRON_SECRET` without `trigger=manual`.
- `502` with `strict=1` → the source failed; read `results[0].error`. Do not retry blindly.
- Verify in the database: **B4** gains exactly one row whose `source` is `greenhouse:airbnb`, and **B1** reflects the insertion. The response carries `cap: 400` and — if the feed was larger — a non-zero `truncated`. A `truncated` value means the cap stopped the run, not that the source had fewer jobs.

**Judgement:** one row, one source, no AI. Otherwise stop.

### Step 2 — Bounded AI on a small slice

```bash
curl -sS -m 300 -w '\nHTTP %{http_code}\n' \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  "https://v0-nexaafrica.vercel.app/api/ai/process?batch=5&trigger=manual"
```

Expect `execution.bounded: true`, `execution.batch: 5`, `chained: false`,
`chainDecision.chain: false`, `budget.cap: 5`, `maintenance.run: false`,
`stale.skipped: true`, and `budget.spent` ≤ 5.

`budget.spent` counts **real provider reservations**, not processed jobs. A
value above `budget.cap` is impossible; a value of 0 with `processed > 0` means
those jobs were admission-rejected before any model call (the cheap path).

- `400 batch_too_large` → the manual ceiling is 25. **Do not widen the batch to clear a backlog** — process more batches instead.
- `400 chain_requires_schedule` → remove `chain=true`; chaining is refused for manual calls.
- `423` → you used `CRON_SECRET` without `trigger=manual`, or the AI schedule switch is on when it should be off.

Record `processed`, `pendingAfter`, then **B2** and **B5b**. Provider requests must not exceed
the invocation budget (`BUDGETS.aiMaxModelRequestsPerInvocation`, 25) — the route's
`providerBudget.spent` is the authoritative number, and `processed` is not a spend
figure because one job may attempt up to 7 providers. **Do not** use B5 for this: the
durable ledger does not record queue-route calls at all.

### Step 3 — Verify the public surface moved correctly
```bash
./docs/audit/verify-production-2026-12-13.sh https://v0-nexaafrica.vercel.app
```
The v2 verifier asserts invariants rather than a pinned count (the corpus grows
daily). Expect 0 hard failures. It must not *lose* URLs that were rendering, and the
sitemap must never advertise a URL that returns non-200.

### Step 4 — Hand back to the schedule
Only after steps 1–3 are clean: follow §2, then watch one full cycle
(04:00–05:00 UTC) and confirm an `ingest_runs` row appears and `pending` returns
to 0.

---

## 4. Budgets are enforced, not advised

| Dimension | Enforced by | Value |
|---|---|---|
| Manual AI batch | route rejects `batch > 25` with 400 | 25 |
| Scheduled AI batch | route rejects `batch > 150` with 400 — **route ceiling only; no AI cron is restored, and a bounded schedule uses 25** | 150 ceiling, 25 used |
| Provider requests per invocation | **reserved before each call**; refused calls are never made | ≤ budget cap |
| Provider budget figure | `budget.spent` = real reservations, NOT `processed` (one job can attempt up to 7 providers) | reported per run |
| Chained/unscheduled chaining | `chain=true` → **400 `chain_disabled`** | disabled |
| Chaining | **master switch `BUDGETS.chainEnabled = false`** → `chain=true` is a 400 for every trigger; `shouldChain()` additionally requires schedule + switch + queue + depth + time | **disabled** |
| Chain depth | `AI_DRAIN_CHAIN_MAX` — inert while chaining is disabled | 40 (not used) |
| Ingest-launched AI | `autoAi=true` + switch + budget, batch ≤ 25 | off by default |
| Ingest records per source | loop stops at the cap; remainder reported as `truncated` | 400 |
| Ingest / AI wall clock | `maxDuration = 300` | 300 s |
| Queue maintenance (orphan requeue + stale re-verify) | `maintenance=true` **and** `PIPELINE_QUEUE_MAINTENANCE_ENABLED=on` | off |
| Stale deactivation | `stale=true` + switch | off by default |

The two silent coercions are gone: an unparseable `autoAi`/`chain`/`stale` value
is a **400**, not a quiet `0`.

---

## 5. Usage monitoring

| Signal | Query | Expected |
|---|---|---|
| Ingest health | B4 | one row per probe; `rejected` not exploding |
| Queue depth | B2 | returns to 0 within the run |
| AI spend proxy | **not B5** (blind for the queue route) | use B3 traces; `deferred` events must appear if the budget stopped the link |
| Corpus | B1 | `jobs_total` up by the expected amount for the sources run |
| Public surface | verification script | zero non-200 sitemap URLs |
| Posture | `/api/pipeline/status` | all switches as intended, before and after |

**Abort immediately if:** any call returns 5xx twice, `jobs_active` drops by more
than 300 in one sweep, `pending` grows across two consecutive checks, or a
provider error_type rate exceeds 50%.

---

## 6. The deactivation coupling — now opt-in

`runDeactivateStale()` deactivates jobs not re-seen recently, and it was folded
into the AI route (originally justified by a "Hobby 2-cron limit" that is NOT a documented
Vercel limit — 100 crons per project on all plans; Hobby's real constraint is once-daily
scheduling). It was therefore
impossible to run a 1-item AI test without also sweeping the entire corpus.

It is now gated: `stale=true` **and** `PIPELINE_STALE_DEACTIVATION_ENABLED=on`.
During recovery both stay off, so **no recovery step can deactivate anything** —
including ingestion, which never had that power and still does not.

When you do enable it, note that the corpus has two very different vintages: 2,464
jobs are active, but only **40** were seen in the last 14 days (the 13 Dec run) —
the rest were last seen on or before 2026-11-01. The first sweep after a small
re-ingestion would therefore deactivate most of the catalogue. Measure B1
immediately before and after. That is a deliberate, separate decision: take B1
immediately before and after, and prefer a small ingest first so the sweep has
fresh evidence to work with. If the drop is unacceptable, the sweep policy — not
the ingest — is what needs a decision, and that is a code change, out of scope here.

---

## 7. Rollback of the recovery itself

- **Stop calling the routes.** There is no in-flight work beyond the 300 s cap.
- Rows created in a session are identifiable by `created_at` (record the session start before step 1) and can be deactivated (`is_active = false`) rather than deleted.
- Do **not** delete `ingest_runs` rows — they are the audit trail.
- To return to the shipped posture: set the four `PIPELINE_*` switches back to `0` (or unset them) and keep `vercel.json` `"crons": []`.
