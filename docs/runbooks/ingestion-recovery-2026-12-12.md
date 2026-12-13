# NEXA — Controlled Ingestion Recovery Runbook (v3)

**Status: PREPARED. NOT EXECUTED. No ingestion run, no AI processing, no database write has been performed.**
Supersedes v1 (2026-12-12). Requires its own explicit authorization.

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

-- B5: AI request ledger (usage proxy)
SELECT count(*) FILTER (WHERE outcome='success') AS ok_requests,
       count(*) FILTER (WHERE outcome='failure') AS failed_requests,
       max(started_at) AS last_request
FROM public.ai_model_requests;
```

Record the numbers in a log file before step 3. Without B1 you cannot prove "bounded".

**Known state at time of writing:** queue is empty (12,232 rows, all `completed`, **0 pending**), so there is no backlog to drain today. Every risk below is created by *starting* ingestion.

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

1. **Restore the schedules:** copy the `crons` array from `vercel.crons.disabled.json` into `vercel.json`, keeping the same two entries, and deploy.
   The kept definitions are:
   - `/api/ingest/run?tier=1` — `0 4 * * *`
   - `/api/ai/process?batch=150&chain=true` — `0 5 * * *`
2. **Enable the switches:** set `PIPELINE_INGEST_SCHEDULE_ENABLED=1` and `PIPELINE_AI_SCHEDULE_ENABLED=1` in Production. `CRON_SECRET` is captured per deployment, so redeploy after changing it.

Step 1 alone → invocations arrive and return 423 (safe, and visible in logs).
Step 2 alone → nothing is scheduled; manual calls still work. Neither step alone
starts the pipeline. `lib/pipeline/__tests__/cron-posture.test.ts` pins all of
this, including "`chain=0` must never appear in a schedule again" and the Hobby
limits (≤2 entries, daily interval).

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

Record `processed`, `pendingAfter`, then **B2** and **B5**. Model requests must not exceed `batch`.

### Step 3 — Verify the public surface moved correctly
```bash
/home/user/audit/verify-production-2026-12-12.sh https://v0-nexaafrica.vercel.app
```
Expect the feed count to change from 89. It must not *lose* URLs that were rendering.

### Step 4 — Hand back to the schedule
Only after steps 1–3 are clean: follow §2, then watch one full cycle
(04:00–05:00 UTC) and confirm an `ingest_runs` row appears and `pending` returns
to 0.

---

## 4. Budgets are enforced, not advised

| Dimension | Enforced by | Value |
|---|---|---|
| Manual AI batch | route rejects `batch > 25` with 400 | 25 |
| Scheduled AI batch | route rejects `batch > 150` with 400 | 150 |
| Provider requests per invocation | **reserved before each call**; refused calls are never made | ≤ budget cap |
| Provider budget figure | `budget.spent` = real reservations, NOT `processed` (one job can attempt up to 7 providers) | reported per run |
| Chained/unscheduled chaining | `chain=true` → **400 `chain_disabled`** | disabled |
| Chaining | refused for manual; `shouldChain()` requires schedule + switch + queue + depth + time | off by default |
| Chain depth | `AI_DRAIN_CHAIN_MAX` | 40 |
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
| AI spend proxy | B5 | `ok_requests` grows by ≈`processed`, never by `processed × 40` |
| Corpus | B1 | `jobs_total` up by the expected amount for the sources run |
| Public surface | verification script | zero non-200 sitemap URLs |
| Posture | `/api/pipeline/status` | all switches as intended, before and after |

**Abort immediately if:** any call returns 5xx twice, `jobs_active` drops by more
than 300 in one sweep, `pending` grows across two consecutive checks, or a
provider error_type rate exceeds 50%.

---

## 6. The deactivation coupling — now opt-in

`runDeactivateStale()` deactivates jobs not re-seen recently, and it was folded
into the AI route to work around the Hobby 2-cron limit. It was therefore
impossible to run a 1-item AI test without also sweeping the entire corpus.

It is now gated: `stale=true` **and** `PIPELINE_STALE_DEACTIVATION_ENABLED=on`.
During recovery both stay off, so **no recovery step can deactivate anything** —
including ingestion, which never had that power and still does not.

When you do enable it, note that all 2,785 currently-active jobs were last seen
on or before 2026-11-01, so the first sweep after re-ingestion can deactivate
the bulk of the corpus. That is a deliberate, separate decision: take B1
immediately before and after, and prefer a small ingest first so the sweep has
fresh evidence to work with. If the drop is unacceptable, the sweep policy — not
the ingest — is what needs a decision, and that is a code change, out of scope here.

---

## 7. Rollback of the recovery itself

- **Stop calling the routes.** There is no in-flight work beyond the 300 s cap.
- Rows created in a session are identifiable by `created_at` (record the session start before step 1) and can be deactivated (`is_active = false`) rather than deleted.
- Do **not** delete `ingest_runs` rows — they are the audit trail.
- To return to the shipped posture: set the four `PIPELINE_*` switches back to `0` (or unset them) and keep `vercel.json` `"crons": []`.
