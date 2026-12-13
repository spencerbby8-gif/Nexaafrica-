# MAT Cover downgrade — evidence and restoration plan

**Status: PLAN ONLY. No production data has been modified. Nothing here is
executed.** Authorisation is required before any statement in §5 is run.

Job: `27abe1dc-c59a-4c7e-8222-34d5f7d3bef9`
Slug: `senior-project-manager-mat-cover-gpc-africa`
Company: GPC · Title: "Senior Project Manager (Mat. Cover)"

---

## 1. What happened, from `ai_verification_history`

The `archive_ai_verification_after_write` trigger recorded four versions. Nothing
was deleted — the decisive verdict is still in the audit trail.

| recorded_at (UTC) | op | model | africa_eligibility | conf | evidence | source_urls |
|---|---|---|---|---|---|---|
| 2026-10-25 04:57:02.786 | INSERT | `mistral:codestral-latest` | **restricted** | **100** | "This role is UK-based." | himalayas.app/…/senior-project-manager-mat-cover |
| 2026-10-25 04:57:02.866 | UPDATE | `mistral:codestral-latest` | restricted | 100 | same | same |
| **2026-12-13 05:37:58.334** | UPDATE | **`cohere:command-a-03-2025`** | **unknown** | **0** | **"" (empty)** | same |
| 2026-12-13 05:37:58.388 | UPDATE | `cohere:command-a-03-2025` | unknown | 0 | "" | same |

So the decisive verdict was **replaced by a pure abstention** — no evidence text,
zero confidence — by a re-verification on 13 Dec. `isAiRestricted('unknown')` is
false, so the public predicate fell back to the deterministic classifier and the
role page became publicly reachable.

Live confirmation: the page returns **200**, appears in `/sitemaps/jobs/0`, and is
served with `<meta name="robots" content="index, follow">`.

## 2. The complication that changes the recommendation

The stored evidence and the structured record **disagree**, and the posting text
supports neither:

| Signal | Value | Source |
|---|---|---|
| Stored verdict evidence | "This role is UK-based." | `job_ai_intelligence.africa_evidence` (Oct) |
| `jobs.location` | **"South Africa"** | `jobs` row |
| `jobs.country` | "Africa" | `jobs` row |
| Description mentions "South Africa" | **false** | 8,814 chars scanned |
| Description mentions "United Kingdom" | **false** | 8,814 chars scanned |
| Description mentions "remote" | **false** | 8,814 chars scanned |
| Description contains an eligibility phrase | **false** | 8,814 chars scanned |
| `jobs.eligibility` (deterministic) | "explicit" | `jobs` row |
| URL slug suffix | `-africa` | generated at ingest |

The eight URL forms checked for the slug suffix were page-1 of the feed and the
sitemap; the suffix reflects `country='Africa'`, not sourced location text.

**Why this matters:** the role is titled "Mat. Cover" (maternity cover). The
description is an 8.8k-char agency boilerplate block with no location
information at all. The provider record says South Africa; the model's own October
evidence quote says UK. Neither is corroborated by the posting.

An earlier draft of this analysis concluded "an evidence-backed restriction was
silently erased, restore it." **That conclusion is not supportable as stated.**
It is true that a decisive verdict was replaced by an abstention (a real defect,
now closed in code). But it is *not* established that "restricted" is the correct
verdict for this row, and it is certainly not established that publishing it is
correct either.

## 3. What the current code would do with each candidate input

The two rules now in the branch, evaluated against this exact row:

| Incoming result | `preserveAfricaVerdict` | `checkWidening` | Written |
|---|---|---|---|
| `unknown` / 0 / "" (what happened on 13 Dec) | **preserve** `restricted`/100 | n/a | restricted — **the production incident cannot recur** |
| `likely` / 90 / prose, provider URL only | accept | **refuse** (`ungrounded_basis` or `no_independent_source`) | restricted |
| `likely` / 90 / quote, independent source, but location conflict unresolved | accept | **refuse** (`unresolved_source_conflict`) | restricted |
| `likely` / 90 / quote, independent source, **no description text** and an African `location` | accept | **refuse** (`description_missing_conflict`) | restricted |
| `restricted` / 100 / any evidence | accept | not a widening | restricted (idempotent) |
| `likely` / ≥70 / quote + independent source + description that names the location | accept | **allow** | likely |

The gate now fails closed on the page-read check too: `pageStatus` is the HTTP
code (`number | null`, `null` when `fetchJobPage()` failed through every retry).
Earlier revisions compared it against a list of strings such as `'blocked'`, so
`(null ?? '').toLowerCase()` never matched and an **unread** posting counted as
**read**. A status that is null, undefined, NaN, or outside 2xx/3xx is now a
rejection, and a missing/empty description can no longer clear an unresolved
location conflict.

One measured nuance worth recording: `lib/ai/gateway.ts` memoises a **successful**
gateway result for 24h, keyed on `agentId:jobId:prompt`. A repeated verification of
the same job inside that window can therefore complete **without spending any
provider request**, and it is visible in the budget snapshot as `spent: 0` rather
than as a failure. That is not a defect, but an operator reading `spent: 0` should
not conclude the run was skipped.

So the code now fails **closed** on this row for every input except one that
carries genuinely corroborated evidence. That is the intended behaviour, and it is
what makes the manual action below a *review*, not a *repair*.

## 4. Why the row is still public right now

The current engine is **not deployed**: production serves PR #66 (`d61cd058`).
The 13 Dec abstention was written by the old code, and the restored verdict will
not be produced retroactively by deploying. **Deploying does not fix this row.**
Only a re-verification (or a deliberate operator decision) changes it.

## 5. Restoration plan (each step needs explicit authorisation)

### Option A — re-verify only, let the pipeline decide (recommended first)

> **Status: available in code, not yet deployed.** The targeted path below exists
> on `recovery/2026-12-12-marketplace` and is covered by tests. Production still
> serves PR #66 (`d61cd058`), where the parameter is **ignored** — see §5.0.

#### 5.0 The instruction this document used to give was wrong — do not run it

Earlier revisions told the operator to call:

```
/api/ai/process?jobIds=<uuid>&batch=1&trigger=manual     # WRONG. Do not run.
```

That call did **not** re-verify the named job. `processAIQueue()` honours
`options.jobIds` (`lib/ai/engine.ts:454` — `.in("job_id", options.jobIds)`), but
`app/api/ai/process/route.ts` never read the query parameter and never passed it
through. The filter was therefore never applied and `processAIQueue(1)` claimed
the **highest-priority pending queue row** — an arbitrary job. An operator who
believed they were re-verifying job `27abe1dc-…` would instead have spent provider
budget on, and written a verdict for, a different job, while this row stayed
exactly as it was. Note that the queue had **0 pending rows** on 2026-12-13, so
in practice the call would have processed nothing and returned `processed: 0` —
which an operator could easily have misread as "re-verification ran and the job
was fine". Silent wrong-target execution is worse than a refusal.

This is not a cosmetic documentation fix. **The old instruction cannot safely
perform a single-job re-verification, and it is withdrawn.**

#### 5.1 The supported procedure (requires authorisation, and a deployment first)

1. Authorise a **single-job** re-verification, not a batch. The route now accepts
   `jobId` (or `jobIds` with a comma-separated list, max 10) and hard-refuses
   anything that is not a canonical UUID:

   ```
   POST /api/ai/process?jobId=27abe1dc-c59a-4c7e-8222-34d5f7d3bef9&trigger=manual
   ```

   The handler is **`POST` only**, and this is now enforced rather than assumed:
   the route used to end with `export const GET = POST`, which made the endpoint
   reachable by a plain GET (browser address bar, prefetcher or crawler) from a
   mutating, budget-spending handler. The alias is **removed**. The verifier
   asserts GET returns **405** and that an unauthenticated POST returns 401 with no
   work performed. (Measured: the 405 carries **no `Allow` header** — Vercel/Next
   do not emit one — so the status code is the entire contract; do not assert the
   header.) An earlier revision of this document
   claimed POST-only on the strength of a grep for `export function`, which does
   not match `export const` — that is why the alias survived review.

   The route guarantees, and a route-level test plus a real-engine isolation test
   assert:
   - the queue select is filtered to that exact UUID — **no other queue row can
     be claimed**; an untargeted call claims the highest-priority row instead
     (asserted in the same test file, so the isolation claim is falsifiable);
   - `batch` is forced to the number of named jobs, never the caller's value;
   - if the job has no `pending` queue row the route returns **409
     `target_not_pending`** and processes nothing — it never substitutes another
     job. On 2026-12-13 this is the expected outcome, because the queue was empty;
   - `chain`, `maintenance` and `stale` are refused with 400 rather than silently
     ignored, and model sync, learning refresh, stale deactivation and queue
     maintenance are all forced off;
   - provider spend is bounded by a `ProviderBudget` whose cap is
     `min(named jobs, BUDGETS.aiMaxModelRequestsPerInvocation)`. For **one** job
     that is a cap of **exactly one provider request**. Measured against the real
     engine, not assumed:
     * a single successful provider response completes the verification
       (one transport call, one budget unit, queue row `completed`/`persisted`);
     * a provider failure is **deferred** — the row returns to `pending` with
       `Deferred: provider request budget exhausted`, is **not** marked `failed`,
       and no retry is scheduled; the fallback chain is not walked, so the
       failing job costs exactly one request and no unrelated job is touched;
     * if the target has no pending queue row, **zero** requests are spent.
     The single-request cap is therefore a deliberate policy, not an accident: it
     trades away provider fallback for a hard bound on spend per targeted call. A
     verification that needs a second provider cannot complete on a targeted run
     and will defer instead — which is the safe direction, and is what the
     deferral path above is for.
2. Queue the job for re-verification first, or the request returns 409. Queueing
   is a **write** and needs its own authorisation; it is out of scope here.
3. Read the outcome from `ai_pipeline_trace` for that job:
   - `verdict_preserved` → the restriction held; check `reason` for
     `widening_refused:*` to see which threshold stopped it;
   - `completed` with a `likely`/`explicit` verdict → the new evidence passed the
     threshold, which means the role genuinely opened; accept it.
4. Confirm `ai_verification_history` gained a row with a non-empty evidence text.

This uses the product's own mechanism and produces a defensible audit trail. It
does **not** require writing a verdict by hand. **It has not been run.** No
statement in this repository should be read as "targeted re-verification works in
production" — it works *in the code and tests on this branch*, and is untested
against the live deployment.

### Option B — restore the October verdict if Option A abstains again

> **READ-ONLY INSPECTION ONLY.** Everything below is a *review* query, not an
authorised restoration procedure. No restoration procedure has been prepared,
reviewed or authorised. Even if it were, the `UPDATE` would be a production data
mutation and is explicitly out of scope for this work. Do not treat the presence
of this SQL as permission to run it.

Only if Option A yields `unknown`/0 again, meaning the page still yields no
location evidence. Restoring the last decisive verdict is honest (it is what the
only evidence-backed assessment said) but it is a **human editorial act**, not an
automatic repair:

```sql
-- READ-ONLY INSPECTION. Not executed, not authorised. The BEGIN/COMMIT wrapper
-- below exists so a future reviewer can rehearse safely; this document does not
-- authorise it. Only SELECT statements are sanctioned today.
BEGIN;
  -- 1. Show the current row and the version to restore.
  SELECT africa_eligibility, africa_confidence, africa_evidence, model_version, last_verified_at
  FROM public.job_ai_intelligence WHERE job_id = '27abe1dc-c59a-4c7e-8222-34d5f7d3bef9';

  SELECT previous_row->>'africa_eligibility', previous_row->>'africa_confidence',
         previous_row->>'africa_evidence', previous_row->>'model_version'
  FROM public.ai_verification_history
  WHERE job_id = '27abe1dc-c59a-4c7e-8222-34d5f7d3bef9'
    AND previous_row->>'africa_eligibility' = 'restricted'
  ORDER BY recorded_at DESC LIMIT 1;
COMMIT;  -- change to ROLLBACK while rehearsing
```

If applied, the row must be labelled so nobody mistakes a restored verdict for a
fresh one: set `model_version = 'operator-restored:mistral:codestral-latest'`
(keeps provenance) and append the reviewer and date to `africa_evidence`. The
history trigger then records the restoration with `previous_row` = the abstention,
so the full chain stays auditable.

### Option C — leave it public and fix the data instead

If the role really is South Africa based (the record's claim), the correct fix is
the *source*: `location` is unsupported by the description and the model evidence
says UK. Cross-check the live posting at
`https://himalayas.app/companies/gpc/jobs/senior-project-manager-mat-cover`, then
either correct `jobs.location` or deactivate the row. Do not "fix" the verdict to
match a location the posting does not support.

### Not recommended

Blanket `verifiedOnly` filtering, or a bulk UPDATE over every `unknown`/0 row.
98 of 121 publicly visible rows carry an abstention, so a blanket gate changes the
whole corpus, hides 3 genuine Africa roles, and still leaves this row's conflict
unresolved. The defect is per-row evidence quality, not a missing global gate.

## 6. Residual risk

- **The 61 pre-existing abstained rows** are still public and unexamined. This
  analysis covers one row. A per-row review of the other 60 has not been done.
- **`location` vs evidence disagreement is not unique to this row.** Measured
  read-only against production on 2026-12-13: of **25** publicly visible rows whose
  `location` names an African country, **0** carry a `restricted` AI verdict and
  **23** carry an abstention (`unknown`, confidence 0). So the conflict class is
  broad: nearly every Africa-located public row is resting on an abstention rather
  than a verified verdict. One row was investigated in depth; the other 22 have
  not been.

Reproduce with:

```sql
-- Read-only; no writes. Result on 2026-12-13: public_rows 25, restricted 0, abstained 23.
SELECT count(*) AS public_rows,
       count(*) FILTER (WHERE i.africa_eligibility = 'restricted')      AS restricted,
       count(*) FILTER (WHERE i.africa_eligibility = 'unknown'
                          AND coalesce(i.africa_confidence,0) = 0)      AS abstained
FROM public.jobs j
LEFT JOIN public.job_ai_intelligence i ON i.job_id = j.id
WHERE j.is_active AND j.is_remote AND j.is_open_to_africa
  AND j.is_flagged = false AND j.eligibility <> 'restricted'
  AND (j.location ILIKE '%south africa%' OR j.location ILIKE '%nigeria%'
       OR j.location ILIKE '%kenya%'    OR j.location ILIKE '%ghana%'
       OR j.location ILIKE '%egypt%'    OR j.location ILIKE '%morocco%');
```
