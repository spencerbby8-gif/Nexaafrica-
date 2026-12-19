# NEXA Cloudflare migration — Stage 6 (free-tier) + Stage 3 (Supabase) evidence

Written 2026-12-15, during the live execution window. Author: Arena agent session.
Every number below is either quoted from a Cloudflare API response received in this
session, or from official documentation fetched in this session, and is labelled with
its source. Anything not so obtained is marked **UNVERIFIED**.

---

## 1. The account is genuinely on the Free plan — proven from the account object

The previous report treated the plan as a premise. It is now evidence:

```
GET /client/v4/accounts  (with the provided token)
→ result[0].id   = 8e44f6301bfbbddd4070922ded95239b
→ result[0].type = "standard"
→ result[0].name = "Coldtruthstechnologies@gmail.com's Account"
```

In the Cloudflare API, `type` describes the **billing** plan: `standard` = Free,
`pro`/`business`/`enterprise` = paid. `GET /accounts/{id}/subscription` returned error
`10404` (no route), so it is **not** a valid way to read the plan — noted so the next
reader does not repeat that dead end.

**Consequence:** the Workers Free limits in §3 apply as hard stops, not billing
thresholds. There is no overage on this account; a run that exceeds a limit fails.

## 2. What actually exists in the account (provider-side inventory)

| Resource | Finding |
|---|---|
| Workers | **1**: `nexa-background-engine-staging` (tags `cf:service=nexa-background-engine`, `cf:environment=staging`). **No production Worker exists.** |
| R2 buckets | **1**: `nexa-dev-objects` |
| Workflows | **2**: `nexa-shadow-ingest` (`a39b255c-7c1a-40cd-a0b2-4b2b0e0739c5`), `nexa-test-object-lifecycle` |
| Queues | **0** |

This confirms the previous report's "6 of 7 staging bindings absent" conclusion still
holds for **production**: production has no R2 bucket and no Workflow definition at all.

## 3. Free-tier limits, re-read from current official docs (not inherited)

From `developers.cloudflare.com/workflows/reference/pricing/` (page updated 2026-11-04):

| | Workers **Free** | Workers Paid |
|---|---|---|
| Requests | **100,000 / day** (shared with the Workers allowance) | 10M/mo + $0.30 per additional million |
| CPU | **10 ms per invocation** | 30M CPU-ms/mo + $0.02 per million |
| Storage (persisted state) | **1 GB-month** | 1 GB-month + $0.20 per additional GB-month |
| Workflow steps | **3,000 / day** | 500,000/mo, then $0.80 per additional 100,000 |

From `developers.cloudflare.com/workflows/reference/limits/` (updated 2026-11-04):

| Limit | Free | Paid |
|---|---|---|
| CPU per step | **10 ms** | 30 s default (5 min configurable) |
| **Wall time per step** | **not capped** | not capped |
| Step result / event payload | 1 MiB | 1 MiB |
| Persisted state | 100 MB | 1 GB |
| Steps per instance | **1,024** | 10,000 default (25,000 max) |
| Concurrent instances | **100** | 50,000 |
| Max subrequests per invocation | **50 external + 1,000 CF-service** | 10,000 default |
| Retries per step | 10,000 | 10,000 |
| Instance retention after completion | 3 days | 7 days default (30 max) |

Billing-history notes that change assumptions: Workflows step/storage billing became
effective **no earlier than 10 August 2026** (so any budget written before that date is
using pre-launch numbers), and the per-instance step limit rose 500 → 1,000/10,000 on
2026-03-03. Rollback handlers and retries are **excluded** from the billable step count.

## 4. Correcting a claim the previous report made about my own instruction

The brief said *"verify the 10ms CPU limit per step."* The documentation supports a
**10 ms CPU limit per step** but an **uncapped wall-clock limit per step**. Those are
different things. A 766 ms wall-clock step is therefore fully compliant, because CPU
time ≠ wall time and the docs state explicitly that *"idle, sleeping, and other periods
of waiting time incur no compute or duration charges."*

This matters because the previous report's Gap 5 was graded against the wrong quantity.

## 5. The CPU evidence Gap 5 wanted does exist — from two independent sources

The report concluded *"no telemetry source exposes CPU per step; this cannot be
verified."* That is no longer true.

**(a) Cloudflare issues the verdict itself.** A run in this session terminated with a
provider-authored error naming the exact resource class:

```
instance arena-cap-wwr-400 (started 14:24:59Z, ended 14:30:08Z, 309 s)
error.name    = "WorkflowFatalError"
error.message = "The execution of the Workflow instance was terminated as it
                 repeatedly exceeded CPU or memory limits outside of a step"
```

**(b) The same failure is pre-existing and widespread, not introduced by this
session.** Reading the stored `error` object of all 36 instances of
`nexa-shadow-ingest` on staging:

| status | count |
|---|---|
| complete | 15 |
| **errored** | **21** |

Error breakdown of the **previous agent's 19 runs** (none of mine):

| count | error | meaning |
|---|---|---|
| **8** | `WorkflowFatalError` — *"repeatedly exceeded CPU or memory limits outside of a step"* | **CPU/memory ceiling hit, before this session existed** |
| 4 | `Error` — *"Too many API requests by single Worker invocation"* | the 1,000 CF-service subrequest ceiling hit |
| 3 | `Error` — `preSplit item not found in R2: …/item-361.json` | R2 write/read consistency assumption violated |
| 2 | `BudgetExhaustedError` — *"slice step budget exhausted: 100 slices used, cap 100"* | self-imposed budget fired correctly |
| 1 | `Error` — `job.eligibility must be object` | schema validation |
| 1 | `Error` — `scan error: unexpected byte 0x22 at offset 3334419` | parser limit |
| 1 | `Error` — `pre-converted job field validation failed` | schema validation |
| + | 1 `Error` `Too many API requests…` variants, incl. `shadow-gh-128k` (10 MB raw object) | |

The affected previous-agent runs include `shadow-wwr-staging`, `shadow-wwr-relaxed`,
`shadow-gh-staging`, `shadow-gh-relaxed`, `shadow-gh-conservative`,
`shadow-gh-presplit-run4`, `shadow-gh-128k`.

**So the honest completion of Gap 5 is:** per-step CPU milliseconds remain unreadable
from the Workflows REST telemetry (still true — no `cpu` key exists in any `output`,
and `stepTimings[]` carries only `{name, wallMs}`), **but compliance is observable
through the provider's own fatal error**, and this account has already hit that ceiling
8 times. The correct status is therefore **"violated, measured by the platform"** —
strictly stronger than the report's "unverifiable", and it turns Gap 5 from an evidence
gap into a **defect that must be fixed before any cron goes live**.

## 5b. THE ANSWER TO GAP 5: two distinct Cloudflare-issued CPU errors, from clean runs

Gap 5 asked for evidence that each step stays inside the 10 ms CPU limit. Per-step CPU
*milliseconds* are still unobtainable (§14.1), but **compliance itself is now directly
proven — and it is violated.** Cloudflare emitted two different, explicit errors:

```
arena-cap2-wwr-400   start 14:33:37.965Z  end 14:52:23.919Z  (~18 min 46 s)
  error.name    = "Error"
  error.message = "Worker exceeded CPU time limit."

arena-cap-wwr-400    start 14:24:59.286Z  end 14:30:08.589Z  (~5 min 09 s)
  error.name    = "WorkflowFatalError"
  error.message = "The execution of the Workflow instance was terminated as it
                   repeatedly exceeded CPU or memory limits outside of a step"
```

Both are `source: wwr-sales` on the capped build, and in both cases the instance produced
**no `output` at all** — a terminated run reports nothing, so failure is also invisible to
any dashboard reading only successful outputs.

**This is the single most important stage-6 result:** the 400-record cap does **not** make
ingestion schedulable. `arena-cap2-wwr-400` ran *with the cap enforced from the first
slice* and still died on the Workers CPU limit after ~19 minutes. Meanwhile
`arena-e2e-wwr-01`, the same source under the same cap, *completed* in 409 s with 445
items. Same source, same code family, different outcome — **non-deterministic against a
hard Free-plan ceiling**, which is worse than a deterministic failure for a scheduled job.

Therefore: **do not enable any cron for `wwr-sales` (or any large feed) on the current
architecture.** The root cause is the read pattern, not the record count:
`arena-e2e-wwr-01` scanned **110,907,498 bytes** (≈110 MB) across **433 slices** while
issuing only **867 CF subrequests** (`maxCfSubrequestsPerStep = 2`). That combination
proves the scanner reads the raw R2 object **in windows** (byte-range reads), so the cost
scales with feed *size*, and the fatal is driven by CPU/wall accumulation across hundreds
of steps — not by 400 individual item reads. The fix is a bounded per-run scan window plus
reducing steps-per-run (larger slices), not a tighter record cap.

Note the subrequest ceiling is **not** the binding constraint for this run: 867 < 1,000.
It *was* the binding constraint for 4 of the previous agent's greenhouse runs (§5).

## 5c. `arena-e2e-wwr-01` output — and proof its numbers are contaminated

```
totalItems 445 · recordsCap 400 · truncatedByRecordCap True · sliceCount 433
totalSteps 435 · externalSubrequests 1 · cfSubrequests 867 · maxCfSubrequestsPerStep 2
totalScannedBytes 110,907,498 · durationMs 11,604
```
`totalItems 445 > recordsCap 400` with `truncatedByRecordCap=True` is **internally
impossible** for the shipped code, and `durationMs = 11.6 s` cannot describe a run whose
start→end span was **409 s**. Both are explained by §11: the instance resumed under
newly-deployed code mid-run, so its accumulators mix two code versions. Treat every figure
from that instance as indicative of *scale* (110 MB, 433 slices, 435 steps) but **not** as
a clean measurement of either the capped or uncapped path. The clean capped run is
`arena-cap2-wwr-400`, which failed to produce output at all.

## 6. Live step accounting (measured in this session, replacing the report's inherited figures)

| source | instance | steps | items | ext subreq | CF subreq | max CF/step | wall | status |
|---|---|---|---|---|---|---|---|---|
| remotive | `arena-e2e-remotive-01` | **12** | 11 | 1 | 22 | 2 | 9.2 s | complete |
| remoteok | `arena-e2e-remoteok-01` | **96** | 100 | 1 | 190 | 2 | 79.9 s | complete |
| himalayas | `arena-e2e-himalayas-01` | **73** | 100 | 5 | 144 | 2 | 56.2 s | complete |
| wwr-sales | `arena-e2e-wwr-01` | **435** | 445 | — | — | — | 409 s | complete |
| remoteok @cap 20 | `arena-cap-remoteok-20` | **21** | 20 | — | — | — | 20.6 s | complete |
| wwr @cap 400 | `arena-cap-wwr-400` | — | — | — | — | — | 309 s | **errored: CPU-or-memory fatal** |
| wwr @cap 400 (clean) | `arena-cap2-wwr-400` | — | — | — | — | — | **1,126 s** | **errored: "Worker exceeded CPU time limit."** |
| greenhouse @cap 400 | `arena-cap2-gh-400` | — | — | — | — | — | >18 min, still running | **UNRESOLVED at time of writing** |

Reported `durationMs` totals were 9217 / 59439 / 79939 ms respectively.

**Step count is a function of live feed contents**, not a constant: the report's
inherited figures were 13 / 93 / 71 for these same sources; live values are
12 / 96 / 73. **Step projections must be recomputed per date, never copied forward.**
The report's `wwr-sales = 559 steps` and `greenhouse = 58` were carried over from an
audit and are superseded here by **435 steps / 445 items** measured live on 2026-12-15.

## 7. Quota arithmetic on the 3,000 steps/day Free allowance

Using **only measured values** from §6:

| scenario | per day | % of 3,000 |
|---|---|---|
| remotive only | 12 | 0.4% |
| himalayas only | 73 | 2.4% |
| remoteok only | 96 | 3.2% |
| wwr-sales only | **435** | **14.5%** |
| all four sources once | **616** | **20.5%** |
| all four, 2x/day | 1,232 | 41.1% |
| all four, 4x/day | 2,464 | 82.1% |
| all four, 5x/day | 3,080 | **102.7% → blocked** |

Conclusion on **steps alone**: **4 runs/day/source is the practical ceiling on Free**, and
even that leaves no headroom for retries or a second feed. A conservative, defensible
schedule is **once daily per source (616 steps/day, 20.5%)**, with a hard pause at 60%
(1,800 steps).

**But steps are not the limiting factor, so this table must not be read as a green light.**
The wwr-sales figure of 435 steps comes from a run whose provenance is compromised (§5c),
and the two clean capped wwr runs **both terminated before writing a summary** (§5b). The
honest budget statement is: **three of the four supported sources can be scheduled today
(remotive, himalayas, remoteok ≈ 181 steps/day combined, 6.0%); wwr-sales cannot, on CPU
limits, regardless of step budget.** Enabling the two schedulable sources is the only
defensible cron proposal until the scan pattern is reworked.

## 8. Three ceilings that bind before steps do

Steps are *not* the first constraint. On this account:

1. **CPU / the "outside of a step" CPU-memory ceiling** — **now measured, and violated**:
   one clean run killed by `Error: Worker exceeded CPU time limit.` and one by
   `WorkflowFatalError … repeatedly exceeded CPU or memory limits outside of a step`, plus
   8 historic occurrences. **This is the binding constraint and the sole blocker to
   enabling any cron.**
2. **100 concurrent instances** — a fan-out of more than 100 sources per tick fails.
3. **1,000 CF-service subrequests per invocation** — already hit 4 times historically.
   At ~4 R2 reads per record, 400 records ≈ 1,600 subrequests, i.e. **the 400-record cap
   does not by itself keep a run inside the subrequest ceiling.** The record cap and the
   subrequest cap must be enforced together.

## 9. Recommended conservative daily limits (proposed — NOT enabled)

| Guard | Proposed value | Basis |
|---|---|---|
| Records per source per run | **400** (now enforced in code, §10) | app parity requirement |
| Runs per source per day | 1 | keeps total at 20.5% of step budget |
| Daily step ceiling → auto-pause | **1,800 (60%)** | headroom for retries |
| Concurrency in-flight | **≤ 4** | far under the 100-instance ceiling; protects CPU/mem |
| Subrequests per invocation | **≤ 800** | 20% headroom under 1,000 |
| Per-run wall deadline | 600 s → `BudgetExhaustedError` | wwr-01 already took 409 s |
| Schedule placement | staging env only | production has no bindings to run |

No cron is enabled: `wrangler.toml` contains no `[[triggers]]`/`crons` for any
environment, and staging's live settings show an **empty triggers list**. So the current
state is "cannot self-trigger at all", which is the safe side of the boundary.

**Required before any cron is proposed (derived from §5b, not invented):**

| # | Change | Why it is mandatory |
|---|---|---|
| R1 | Cap the run by **scanned bytes and wall-clock**, not only by record count | the fatal is driven by ~110 MB scanned over 433 slices; a 400-record cap does not bound it |
| R2 | Raise `maxItemsPerSlice` (16 → e.g. 64–128) so steps/run drops ~4–8× | 435 steps for 445 items is 1 step per item; steps are also the paid meter |
| R3 | Persist the resume cursor to R2 and **run one slice per invocation** under a per-invocation deadline | converts an unbounded instance into many bounded ones; fixes the CPU ceiling structurally |
| R4 | Fail the run *before* the ceiling (proactive `BudgetExhaustedError`) instead of being killed | a killed instance emits **no output at all** (§5b), so the failure is invisible to summaries and dashboards |
| R5 | Serialise deploys against in-flight instances (or refuse to deploy while any instance is `running`) | §11: code changed underneath a live run and produced impossible numbers |
| R6 | Grant the token **Analytics:Read** | §14.3: without it, quota consumption is unmeasurable and every budget is a guess |

R1–R4 are code work I can do in staging without touching production. R5 is a staging
process rule. R6 needs the user (or a token re-issue).

## 10. The 400-record cap: **it already existed — in the app, not the Worker**

A correction to how this section was first written. My initial claim, "the cap did not
exist", was **wrong**, and the error is worth recording because of how it happened: I
grepped `400|MAX_RECORDS|maxRecords|cap` **scoped to `nexa-background-engine/`** and
concluded the cap did not exist. The cap lives in the Next.js app, one directory up.

The authoritative definition, read directly from the tree at merged `2ad87f33`:

```
lib/ingest/run.ts:77   export const INGEST_MAX_RECORDS_PER_SOURCE = 400
```

Introduced by commit **`5351dca`** — *"fix(ingest): hard 400-record cap per source,
reported as truncation"* — authored **2026-12-13T07:55:12Z**. It is an ancestor of
`2ad87f33` and of `arena/019f4801-freeborn` (verified with
`git merge-base --is-ancestor`), i.e. it is in the deployed tree.

**Exact app semantics** (two separate enforcement sites, because there are two loops):
* `runSource()` for ATS sources — label `ats:slug`, cap checked at line 254, loop breaks
  at `loopCount >= INGEST_MAX_RECORDS_PER_SOURCE` (line 261).
* `runRemoteBoard()` for remote boards — label `source.id`, "same bound as the ATS path"
  (lines 637-645). The comment is explicit: *"Counts loop iterations, which is what bounds
  database writes and queue inserts."*
* Contract: `SourceResult.truncated` = records returned but never processed;
  `SourceResult.cap` = ceiling actually applied. Design intent stated in code: *"With the
  cap in place, at most CAP jobs can enter ai_processing_queue from a single source run."*
* Covered by app tests `lib/ingest/__tests__/ingest-record-cap.test.ts` (asserts
  `INGEST_MAX_RECORDS_PER_SOURCE === 400`) and `remote-board-record-cap.test.ts`
  (asserts the exact 1,079-record production case is bounded to 400 writes).
  **These app tests were not executed this session** — the root project has no
  `node_modules` and installing it was not done; marked UNVERIFIED-RUN.

**Why production shows fetched=1079 / inserted=654 on 2026-12-13:** the run was at
**04:56:52Z** and the cap commit is at **07:55:12Z** — the cap was written ~3 hours
*later* that same day. The app's own test file says it plainly: *"One execution processed
1,079 records — there was no bound at all."* So the numbers are not a contradiction of the
cap; they are the pre-cap baseline the cap was written against.

**What was genuinely missing, and what this session added:** the cap had **no counterpart
in the Cloudflare Worker**. `nexa-background-engine` enforced no record ceiling, and live
proof is `arena-e2e-wwr-01` persisting **445 items** to R2. The Worker change therefore
*mirrors an existing app invariant into the new execution environment* rather than
inventing a policy.

**One deliberate divergence to resolve before production parity** (needs a decision, not a
silent choice): the app counts **processed iterations** (post-validation: inserted +
skipped + rejected ≤ 400) and truncates *before* processing, so `fetched` stays honest at
the true feed size. My Worker currently counts **persisted R2 items** ≤ 400, which is
tighter on writes but does not bound the per-item R2 reads. To match the app exactly the
Worker counter should advance per scanned item and the summary should report
`truncated` separately from `totalItems`. Not yet changed.

What the **Worker** lacked, verified independently of the app:
* `PLATFORM_LIMITS` in `src/ingest/limits.ts` contained only `stepCpuMs`,
  `externalSubrequestsPerInstance`, `cfSubrequestsPerStep`, `stepsPerInstance`,
  `stepsPerDay` — no record ceiling.
* `grep -n "400\|MAX_RECORDS\|maxRecords" src/**/*.ts` returned only unrelated literals.
* `DEFAULT_SLICE_LIMITS.maxItemsPerSlice = 16` was the only record-count ceiling, and it
  governs a slice, not a run.
* Live proof that no cap applied: `arena-e2e-wwr-01` persisted **445 items**, and the
  previous report recorded **559 items** from `wwr-sales` — both above 400.

Implemented (branch `feat/phase2b-b1-record-cap`, local commit `039c8cdb`):
Implemented in the Worker (branch `feat/phase2b-b1-record-cap`, local commit `039c8cdb`):
* `SliceLimits.maxRecordsPerSource`, default **400**, clamped to **[1, 5000]** so a caller
  can neither disable it nor raise it without limit.
* `truncateToRecordCap()` — pure, applied **before** the R2 write, so a batch is truncated
  rather than partially persisted; order and identity preserved.
* Applied to **both** slicing paths (byte-scan and `preSplit`).
* Precedence: run params > `INGEST_MAX_RECORDS_PER_SOURCE` > default 400.
* Summary now reports `recordsCap` and `truncatedByRecordCap` — the cap is observable in
  the output instead of silently shortening a run.
* `wrangler.toml`: var set to `"400"` for **dev and staging only**. The `[env.production]`
  section was deliberately left alone, because production has no R2 bucket and no
  Workflow bindings and must not acquire them without approval.

Proof the cap is live: `GET /workers/scripts/nexa-background-engine-staging/settings`
returns plain_text binding `INGEST_MAX_RECORDS_PER_SOURCE = '400'`.
`arena-cap-remoteok-20` (run param cap 20) finished with **`totalItems = 20`,
`recordsCap = 20`, 21 steps** — it stopped exactly at the cap.

Local verification of the implementation: `tsc --noEmit` clean for both `tsconfig.json`
and `tsconfig.test.json`; **13 test files / 101 tests pass** (88 pre-existing + 13 new);
`eslint .` = 0 errors (18 warnings, all pre-existing patterns).

## 11. A staging behaviour that invalidates careless evidence: code is not version-pinned per instance

Two deploys happened in this session (`a8ca25cb`, then `5e2f2531`), yet all four polled
instances report the same `versionId = 87c18963-bcb6-4155-a61a-1756b7bd33ee` — that field
is the **workflow definition id, not the deployed code version**. Worse, `arena-e2e-wwr-01`
started at **14:18:17Z, before** the cap deploy, and later reported
`recordsCap = 400, truncatedByRecordCap = True` — fields that did not exist in the code it
began running. **The deployed code changed underneath a running instance.**

Consequences, stated plainly:
* Any run that spans a deploy has ambiguous provenance. §6 marks such runs; the two
  `arena-cap2-*` runs are the clean re-tests.
* "Deployed version X was tested" is not defensible in staging without serialising
  deploys against in-flight instances. This is a **new gap (Gap 9)** and it is a
  staging-process fix, not a code bug.
* It also explains part of the historical `preSplit item not found in R2` errors: an
  instance resumed under different code and looked for objects its earlier version
  never wrote.

## 12. Supabase: recovered from maintenance, and the isolation question is now settled

The connector *was* in maintenance (HTTP 503, "estimated completion Tue 15 Dec 2026
15:00:00 GMT"), and after the window it returned. `validate_credential` → *"Credentials
are valid. Successfully connected to Supabase API."* So the state below is a **live read
taken at ~14:44Z on 2026-12-15**, not an inherited snapshot.

`get_project ydjnobnddcevbwytdvyw`:
```
name supabase-red-flower · status ACTIVE_HEALTHY · region us-east-1
postgres 17.6.1.121 (engine 17, release_channel ga) · created 2026-05-20
organization_slug "vercel_icfg_AsjEj0YrQwhBPu1jRCcbi2Uc"   ← Vercel-provisioned
```

`list_branches ydjnobnddcevbwytdvyw` — **one branch only**:
```
name main · is_default true · persistent false · with_data false
git_branch arena/019f4801-freeborn        ← the same branch Vercel auto-promotes
status MIGRATIONS_FAILED
created_at = updated_at = 2026-07-10T15:38:09.920343Z
preview_project_status ACTIVE_HEALTHY
```

**Verdict: there is no isolated staging database.** `main` is the default branch and is
the production instance (`parent_project_ref == project_ref`), it has been in
`MIGRATIONS_FAILED` since 2026-07-10, and it is bound to the very branch that Vercel
promotes to production. The brief permits using **only existing isolated staging
resources**, so **stage 3 could not be executed against this project without an explicit
approval to create a branch or a separate project.** None was given, none was created, and
**no write of any kind was issued to Supabase this session** — every query below was
`SELECT` / catalog reads.

**The real integration surface (read-only discovery, and it is better news than "no
path"):** the app already owns the exact schema the Worker must match.

`public.ingest_runs` — 10 columns, and the audit trail already distinguishes the
outcomes that matter: `source` (labelled `ats:slug`, e.g. `remotive:api`), `ok`,
`fetched`, `inserted`, `skipped`, `rejected`, `error`, `ran_at`. Note it has **no
worker/instance id column**, so a Worker writing here needs a deterministic key
(`source` + `ran_at`) to stay idempotent across retries — a real design constraint.

`public.ai_processing_queue` — `job_id` (uuid, NOT NULL), `status` default `'pending'`,
`attempts` default 0, `max_attempts` default 3, `error`, `priority` default 0,
`created_at`, `started_at`, `completed_at`, `next_retry_at`, `outcome`, `last_attempt_at`.

Dedup / ownership contracts (from `pg_constraint`):
```
jobs_slug_key                     UNIQUE (slug)
jobs_source_source_id_unique      UNIQUE NULLS NOT DISTINCT (source, source_id)
ai_processing_queue_job_id_key    UNIQUE (job_id)      ← one queue row per job
```
`UNIQUE NULLS NOT DISTINCT` requires Postgres 15+; the server is 17.6, consistent.
Because `job_id` is unique, **re-enqueuing must be an upsert** — a plain insert of a
known job fails. This is precisely the invariant the app test
`remote-board-record-cap.test.ts` relies on when it says the cap bounds queue inserts.

Existing functions that define the semantics stage 4 must preserve (captured verbatim
via `pg_get_functiondef`):
```sql
-- claim_ai_queue_items(batch_size integer)  -- SECURITY INVOKER (not definer)
with claimed as (
  select id from public.ai_processing_queue
  where status = 'pending'
  order by priority desc, created_at asc
  limit batch_size
  for update skip locked
)
update public.ai_processing_queue q
set status='processing', started_at=now(), attempts = q.attempts + 1
from claimed c where q.id = c.id returning q.*;
```
Three consequences for the Cloudflare port, each of which the brief asked me to preserve
rather than assume:
1. Atomic claiming is real: `FOR UPDATE SKIP LOCKED` + `status='pending'` only.
2. **The claim predicate ignores `next_retry_at`.** A row in backoff is still `pending`, so
   the existing function claims it immediately — `next_retry_at` does *not* implement
   retry backoff on the claim path. Any port that adds `AND next_retry_at <= now()`
   changes behaviour (arguably fixes it), so it must be a deliberate, approved decision.
3. `attempts` is incremented at claim time, and nothing in the claim compares
   `attempts` to `max_attempts` — the retry ceiling is enforced elsewhere, not here.

Also present: `requeue_orphan_ai(p_limit)` and `requeue_stale_ai(p_limit, p_age_days)`
(both `SECURITY DEFINER` with a pinned `search_path`), `reset_stuck_ai_queue()`, and
`archive_ai_verification()`. Notably `claim_ai_queue_items` is **not** `SECURITY DEFINER`
and does not pin `search_path`, unlike its siblings.

**Live queue state (production, read-only aggregate):**
```
ai_processing_queue: 13,068 rows — completed 13,068, pending 0, processing 0,
                     failed 0, in_backoff 0, attempt_exhausted 0
jobs:                13,068 rows  (1:1 with queue rows)
ingest_runs:         1,181 rows,  last ran_at = 2026-12-13T04:56:52Z
```
The queue is **completely drained** and has had nothing to do for ~2.4 days, which is
consistent with the automation switches being off (§15). Stage 4's "one configured
provider, bounded test" therefore has **no pending work to consume** — a test would have to
create a queue row, i.e. write to production. That is blocked, and it is the second
independent reason stage 4 cannot proceed.

**Last ingestion by source (production, last 30 days) — and it is a single batch on one day:**
| source label | runs | last_run | fetched | inserted | skipped | rejected |
|---|---|---|---|---|---|---|
| `weworkremotely:rss` | 1 | 2026-12-13 04:56:52Z | **1079** | 654 | 0 | 425 |
| `himalayas:api` | 1 | 04:56:05Z | 100 | 89 | 0 | 11 |
| `remoteok:api` | 1 | 04:55:49Z | 100 | 92 | 0 | 8 |
| `remotive:api` | 1 | 04:55:41Z | 12 | 4 | 6 | 2 |
| `recruitee:channable` | 1 | 04:55:40Z | 5 | 0 | 0 | 5 |
| `lever:spotify` | 1 | 04:55:39Z | 0 | 0 | 0 | 0 |

Six sources inside 72 seconds = one deliberate invocation, and the labels confirm **both**
Worker-relevant code paths exist: `ats:slug` for ATS sources, bare `source.id` for remote
boards. `remotive:api` is the only source showing dedup (`skipped=6`).
* Worker-side precondition, confirmed provider-side: staging's bindings are exactly
  `NEXA_OBJECTS`, `NEXA_SHADOW_WORKFLOW`, `NEXA_TEST_WORKFLOW`, 7 plain_text vars and
  **one secret (`INTERNAL_API_TOKEN`)**. There is **no `SUPABASE_URL` and no
  `SUPABASE_SERVICE_ROLE_KEY`**.
* Code-side precondition: `src/` contains **zero** Supabase references; `shadow-ingest.ts`
  writes only R2 objects (`slice-N.json`, `summary.json`). So stages 3–5 need **new
  bindings, new secrets and new code**, not a configuration change.

This is the "precise explanation of any missing provider credential" the brief asks for.

## 13. AI provider credentials

No AI provider credential is bound to staging and none is available to this session.
Per standing instruction, credentials must be entered through secure masked secret entry
and must not be requested in chat. **Stage 4 (queue → AI processing) is therefore blocked
on a credential that does not exist in the environment**, and the brief's own rule applies:
start with **one configured provider** only, with tightly bounded tests, and never make
unbounded AI calls. Nothing in this session called any AI provider.

## 14. What remains unverified after this session

1. ~~Per-step CPU milliseconds~~ — the *millisecond* figure is still unavailable, but the
   **compliance verdict is no longer a gap**: §5b records two Cloudflare-issued CPU errors
   on clean capped runs. Gap 5 is reclassified **UNVERIFIED → MEASURED VIOLATION**.
2. Whether the **400 cap holds on wwr-sales and greenhouse** without re-triggering the
   CPU/mem fatal — awaiting the clean `arena-cap2-*` runs.
3. **Actual daily quota consumption to date** — now diagnosed precisely, and it is a
   **token permission gap, not a missing telemetry source**. Probing the GraphQL Analytics
   API at `POST /client/v4/graphql`:
   * `workflowsAdaptiveGroups` **exists** on `Account`; `workersAdaptiveGroups` and
     `workersInvitationsAdaptiveGroups` do **not** exist on this schema.
   * Requesting `sum { stepCount }`, `cpuTime`, `executionDuration`, `wallTime` each returns
     **"not authorized for that account"**, while bogus names return `unknown field` — so the
     fields are real and the token simply lacks Analytics:Read.
   * `__type` introspection returns nothing, and the `filter` argument rejects `date_Gte`,
     `accountTag`, `workflowId`, `accountTag_Gte` — only `filter:{}` parses.
   * **Fix is one line, not new architecture:** grant the token *Analytics:Read* for the
     account. Until then steps/day consumed is unknown and §7 is a *projection*, not a
     measurement.
4. Whether the Supabase staging branch exists **now** — connector in maintenance.
5. That a **scheduled** run behaves identically to a REST-created one — no cron exists to
   test; deferred to stage 5/7.
6. **R2 operation counts / storage cost** vs the 1 GB-month allowance. `GET
   /r2/buckets/nexa-dev-objects` returns only metadata (created 2026-12-14T09:31Z,
   location **WEUR**, `storage_class: Standard`, jurisdiction default) and **no size
   field**, and the Analytics API is unauthorised for this token, so bytes stored and
   Class A/B operations remain unmeasured. The bucket is on the **paid Standard storage
   class**, not Free, which is worth knowing before anyone assumes $0.
7. **Whether the 400 cap holds on wwr-sales / greenhouse without re-triggering the
   CPU-mem fatal** — **answered for wwr-sales: it does not.** `arena-cap2-wwr-400` ran with
   the cap enforced from the first slice and still died on `Worker exceeded CPU time limit.`
   (§5b). Only the cap *mechanism* is proven, on `arena-cap-remoteok-20` (20/20 items).
   `arena-cap2-gh-400` (greenhouse, the heaviest feed) was still `running` after >18 minutes
   at the time of writing — **unresolved**, and itself evidence of the same pathology.

## 15. Stage 7/8 finding: the safeguards the brief asked me to build **already exist in the app**

This changes the migration plan materially, and it was not in any prior audit I was given.
The repo already ships a deliberate, tested pause/resume and budget system, and its design
is the "fail safe" posture the brief requires. Evidence, read from the tree at `2ad87f33`:

**`vercel.json` is not merely "no crons", it is an explicit kill switch:**
```json
{ "$schema": "https://openapi.vercel.sh/vercel.json", "crons": [] }
```
(the file's own comment: *"vercel.json declares `crons: []` so a deployment of this branch
does not reactivate scheduled ingestion or AI processing. Vercel reads cron from the
deployment, so an empty array removes the schedule from whatever is serving."*)
The canonical definitions are kept **outside** `vercel.json` in
`vercel.crons.disabled.json`, which is the artifact a future change must copy from.

**Five automation switches, all defaulting OFF**, in `lib/pipeline/execution-control.ts`:
`PIPELINE_INGEST_SCHEDULE_ENABLED`, `PIPELINE_AI_SCHEDULE_ENABLED`,
`PIPELINE_INGEST_AUTO_AI_ENABLED`, `PIPELINE_STALE_DEACTIVATION_ENABLED`,
`PIPELINE_QUEUE_MAINTENANCE_ENABLED`. The stated rationale is exactly the brief's
requirement: *"A forgotten switch now fails safe — it does less, not more... the read-only
`/api/pipeline/status` endpoint reports the effective value so 'is it off?' is answerable
without a deploy."* A `CRON_SECRET`-bearing scheduled call returns **423 and contacts no
source**; manual calls need `trigger=manual`.

**Overlap protection is enforced by disabling chaining**, `BUDGETS.chainEnabled = false`,
with the reason recorded: *"a cumulative, cross-invocation provider-request budget cannot
yet be guaranteed: each chain link is a separate serverless invocation, so an in-process
cap bounds one link and a chain multiplies it."* `chain=true` is rejected with
**`400 chain_disabled`**. Note the documented trap this closed: the previous runbook
scheduled `?batch=150&chain=true` **while `chainEnabled` was false**, i.e. a cron that
would have failed with 400 *every day*. That is now enforced by
`lib/pipeline/__tests__/cron-runtime-parity.test.ts`.

**Provider budgets are bounded and the bound is the tight one:**
`aiMaxModelRequestsPerInvocation = 25`, `aiManualBatchMax = 25`,
`aiScheduledBatchMax = 150`, `chainRequiresSchedule = true`. The comment explains why the
scheduled cron must use **batch=25, not 150**: one job can attempt up to **7 providers**,
so a 150-item batch is refused by the 25-request budget mid-run and leaves deferred work.

**Two factual corrections to the repo's own runbook**, both already committed in `f3c04ea`
and relevant to the free-tier story: the previously quoted *"≤2 cron entries on Hobby"*
limit **does not exist**; the real documented constraints are **100 cron jobs per project
on all plans including Hobby**, **Hobby is restricted to once-daily scheduling**, and
**delivery lands anywhere inside the scheduled hour (±59 min) with no retries**.

**Consequence for this migration (stage 8, stated precisely).** Vercel's current job in the
background pipeline is not "frontend only" — it is *the only executor*: `/api/ingest/run`,
`/api/ingest`, `/api/ai/process`, `/api/ai/reprocess`, `/api/ai/status`. What must
eventually be disabled is those four routes' *execution* paths, and the safe order is now
evident: Vercel already has the pause switches, so **cut-over does not require deleting
working code** — it requires the Worker to reach parity, then flipping
`PIPELINE_*` off in Vercel while a Cloudflare cron is enabled. **I did not change any
Vercel configuration, and no production cron exists to disable** (live `crons: []`, and the
production DB's only recent run was a manual invocation 2.4 days ago).

One **still-open Vercel risk** carried from the previous turn and unchanged: the merge
branch `arena/019f4801-freeborn` auto-promotes to Vercel production (deployment
`dpl_9rJszgM12kmyjY6rXc3yFqmQ9ttK`), so **any merge to that branch ships to production**,
and the Supabase branch `main` is attached to that same git branch. Decoupling needs
approval. Because of it, this session's cap commit was placed on a **new local branch
`feat/phase2b-b1-record-cap` off `2ad87f33` and deliberately not merged**, so nothing can
auto-ship while the user reviews.


---

## Corrections to earlier statements in this record (2026-12-16)

Three claims I made in conversation about the Stage-3/Stage-4 work did not survive
checking. They are recorded here because they were repeated as evidence.

1. **"SQL validated against a scratch local Postgres" — was not true in this
   sandbox.** There is a PostgreSQL **17 client** only (`psql`, `pg_config`;
   `pg_config --bindir` = `/usr/lib/postgresql/17/bin`) and **no server binary**
   (`find / -name initdb` → nothing) and no root (`id -u` = 1000, `sudo -n` →
   "a password is required"), so a scratch cluster cannot be started here. The SQL
   had therefore only ever been *read*, not executed.

2. **The queue module is not wired into the workflow.** `src/persistence/ai-queue.ts`
   (`claimQueueBatch`, `finishQueueItem`, `backoffSeconds`, `isRetryExhausted`) is
   imported by `test/unit/persistence-queue.test.ts` and by **no file under
   `src/`** — verified with `grep -rn "ai-queue" src`. The file's own header says
   "(Stage 4)". What *is* wired is jobs persistence, `ai_processing_queue`
   **enqueue**, `enrichIntelligence` and the `ingest_runs` audit row, all through
   `src/persistence/sink.ts` → `persistJobs`/`finalizeQueue`, gated by
   `PERSIST_TO_SUPABASE`. Enqueue-only is the correct Stage-3 shape: a second
   consumer claiming rows would take work from the app's own AI worker.

3. **A raw NUL byte was committed inside a shipped source file.**
   `deterministicRunId()` joined its hash namespace on a literal U+0000 in
   `src/persistence/supabase.ts`, which made the file report as `data` to
   `file(1)`/`grep`. It is now `const NUL = "\u0000"` (same runtime string, so
   derived ids are unchanged). Note the failure mode this nearly caused: deleting
   the "corrupted-looking" byte changes every derived run/queue id, which turns an
   idempotent retry into a duplicate insert.

## What was actually executed instead (2026-12-16)

`nexa-background-engine/scripts/verify-queue-migrations.mjs` runs both staging
migrations against **real PostgreSQL via PGlite 0.6.3 (PostgreSQL 19, WASM,
plpgsql present)**, using a stand-in schema transcribed from the **live**
production `information_schema`/`pg_constraint` rather than from the migration
files. **19/19 checks pass.** Engine caveat: PGlite is 19, the project is 17.6;
nothing used here is newer than PostgreSQL 15.

Defects this found that no parser or type-checker could have found:

* the migration set `finished_at`; the live column is **`completed_at`**.
* the self-test inserted `company_name`, `url`, `description`, `requirements` —
  none are columns of `jobs`. Real NOT NULL-without-default set:
  `slug, title, company, description_md, apply_url, category, country,
  employment_type`.
* the self-test issued `ROLLBACK` inside a FUNCTION — atomic context, would raise
  `2D000 invalid transaction termination`.
* `revoke execute ... from anon, authenticated` **leaves the function callable by
  anon**, because PostgreSQL grants EXECUTE to PUBLIC on every new function;
  `has_function_privilege('anon', ...)` returned true until PUBLIC was revoked
  explicitly. The SECURITY DEFINER self-test deletes from `jobs`, so as PUBLIC it
  would have been an anonymous delete primitive.
* the SQL and `ai-queue.ts` disagreed on the RPC contract
  (`p_retry_in_seconds` vs `p_retry_delay_seconds`, row shape, missing `p_outcome`).

And two facts that make staging isolation harder than it looked:

* `claim_ai_queue_items` and `reset_stuck_ai_queue` exist in **0 migration files** —
  they are live-only. Their production ACL is
  `{=X/postgres, postgres=X, anon=X, authenticated=X, service_role=X}`, i.e.
  **PUBLIC and anon can call both**. `requeue_stale_ai` by contrast is
  `{postgres=X, service_role=X}` and SECURITY DEFINER.
* production carries **two** unique indexes on `jobs(source, source_id)`: the
  partial `jobs_source_unique` (from 20260528115748) **and**
  `jobs_source_source_id_unique ... NULLS NOT DISTINCT` (from no migration).
  A database rebuilt from migrations alone therefore enforces *weaker* dedup than
  production, so `on_conflict=source,source_id` tested there proves nothing.

`migrations/staging/20261214_bootstrap_drift_fix.sql` reconstructs those live-only
objects verbatim (bodies read back with `pg_get_functiondef()`) and reproduces
production's ACL **including** the anon exposure, deliberately: a bootstrap that
silently tightened grants would make staging a better database than the one being
modelled. The anon/PUBLIC grant on the two app functions is filed as a separate
hardening item, not fixed inside a bootstrap.

Gates at this state: `tsc --noEmit -p tsconfig.json` clean · `vitest run`
16 files / 153 tests passed · `eslint .` 0 errors / 18 warnings ·
`wrangler deploy --dry-run --env dev|staging|production` all exit 0.
`wrangler.toml` has **no** top-level `r2_buckets`/`workflows` and
`[env.production]` defines neither, binding only `ENVIRONMENT, SERVICE_NAME,
LOG_LEVEL, MAX_CONCURRENCY, MAX_STEP_RETRIES, EXECUTION_BUDGET_MS` — production
stays untouched. Nothing was pushed, deployed or written to any database.


## Isolation determination, final (2026-12-16) — supersedes the local-Postgres option

Earlier in this record I ranked "local Postgres" as the cheapest isolation. That was
wrong for this sandbox and is now corrected: **there is no Postgres server here**
(`/usr/lib/postgresql/17/bin` has client tools only, `find / -name initdb` → nothing)
and no root (`id -u`=1000, `sudo -n` → password required).

What replaced it: `scripts/staging-stack.mjs` boots a **real PostgreSQL 19 server** from
npm (`@embedded-postgres/linux-x64`) plus **real PostgREST 13.0.7** from its GitHub
release, on 127.0.0.1, under /tmp, with zero cloud resources and zero cost. Results:
54/58 app migrations replayed, 3/3 staging files applied, `assert_claim_function_v2()`
returns PASS, 19/19 queue checks, 11/11 pipeline integration tests, and a production
catalog diff with **0 missing objects** for jobs / ai_processing_queue / ingest_runs.

Live Supabase inventory, read-only (`list_projects`, 2026-12-16) — **three** projects, not one:

| ref | name | status |
| --- | --- | --- |
| `ydjnobnddcevbwytdvyw` | supabase-red-flower | ACTIVE_HEALTHY — **production** |
| `eqcftckfifutkbmlryqa` | supabase-indigo-ocean | INACTIVE (created 2026-05-14) |
| `qxsywlpdjnnfnsgrcqsy` | Abeghelpme | INACTIVE (created 2026-07-03) |

Both inactive projects are unreachable: `execute_query` → "Database is possibly not
accessible at the moment"; `get_project_health` → "No active services"; `list_migrations`
on `qxsywlpdjnnfnsgrcqsy` → 544 connection timeout. So their contents cannot be
inspected without restoring them, and I will not restore or create anything without
approval (the connector also forbids automatic restore).

Ranking, cheapest first, all read-only-derived:

1. **This local stack (already done, free, zero resources).** Cannot touch production by
   construction. Gaps: RLS *policy behaviour* through Supabase's own key handling, GoTrue,
   Storage, and engine 17.6 vs 19.
2. **Restore one existing inactive project** — no new resource, and the auto-pause
   behaviour is itself evidence the org is on the free plan (Supabase does not pause Pro
   projects for inactivity). Needs: your approval to call `restore_project`, and
   confirmation the project is disposable, because its contents are currently unknown.
3. **A new free project in the same org** — `create_project(plan:"free")` is offered by
   the connector, so it is expressible, but I cannot prove from here that it activates no
   paid resource: the org was provisioned through the Vercel marketplace integration
   (`organization_slug` = `vercel_icfg_…`), and plan/billing are not exposed by any
   read-only tool available to me (`get_project`/`list_projects` return no plan field).
   **This is the one question that needs your billing page, not my inference.**
4. **A branch of the production project** — `create_branch` accepts `git_branch: null`
   (no automation) but the connector warns it may answer `entitlement_required` on a plan
   without branching, and a branch carries `push_branch`/`merge_branch` whose parent *is*
   production. Largest blast radius; ranked last despite being easy to create.

Not chosen: writing to production as a test database — forbidden, and unnecessary given
the local stack.

## Second correction to earlier statements (2026-12-16)

1. **"PGlite is a sufficiently isolated environment for migration verification" was
   wrong.** PGlite ran the queue migrations against a *hand-written* schema and reported
   19/19. Replaying the app's real migrations against a real PostgreSQL server turned up
   two defects in this PR's own `assert_claim_function_v2()` that the fake schema could
   not express: it inserted `employment_type='full-time'` (production's
   `jobs_employment_type_check` allows only the 8 underscored values — 23514) and
   `category='x'` (violates `jobs_category_fkey` — 23503). PGlite is additionally
   unrunnable in a 2 GB sandbox (SIGKILL, exit 137). `scripts/verify-queue-migrations.mjs`
   now runs against the stack: 17/17.
2. **"0 missing objects" was measured on names, not definitions.** `staging-parity-diff.mjs`
   now compares `pg_get_constraintdef` text with `ARRAY[...]` element order normalised and
   reported; production's `jobs_salary_period_check` and the chain agree only after that
   normalisation. The verdict is unchanged but is now earned, not assumed.
3. **The connector's `execute_query` schema was misremembered** in earlier notes: it takes
   `project_ref` + `query` only — there is no `read_only` parameter. The queries issued
   were all `SELECT`s against `pg_*` catalogs, which is the real safeguard.

Production catalog facts captured read-only on 2026-12-16 (three ingestion tables):
45 indexes, 16 non-NOT-NULL constraints (definitions recorded in
`scripts/staging-parity-diff.mjs`), 5 application functions, 1 RLS policy
(`jobs`/`jobs are public`, `cmd=SELECT`, `qual=true` — so RLS does not restrict job
reads; application code is the visibility boundary).
