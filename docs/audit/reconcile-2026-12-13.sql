-- NEXA — reconciliation query for the 2026-12-13 verdict-exposure figures.
-- Read-only. Safe against production.
--
-- WHY: two different "37"s were reported and read as contradictory.
-- Both are correct but measure different populations:
--
--   37 = new jobs (created_at > 2026-12-12) that pass the public flag filter AND
--        whose AI verdict is an ABSTENTION (unknown / confidence 0 / no evidence)
--   40 = ALL new jobs that pass the public flag filter (the 37 above, plus 3 with
--        a decisive AI verdict)
--
--   40 = 34 (job likely   -> ai unknown/0)      +
--        3 (job explicit  -> ai unknown/0)      = 37 abstained
--        2 (job likely    -> ai likely/100)     +
--        1 (job likely    -> ai restricted/100) =  3 decisive
--
-- Catalogue-wide, the abstention count is 98, not 37:
--   98 = 61 pre-existing (created_at <= 2026-12-12) + 37 new
--
-- The public flag filter is `is_active AND is_remote AND is_open_to_africa
-- AND eligibility <> 'restricted' AND is_flagged = false`. It is the DB-side
-- half of `isPublicJob()`; the app then applies the AI veto (isAiDisqualified)
-- and freshness. So one row below (AI restricted/100) is flag-visible but NOT
-- renderable — it returns 404, verified.

-- ── 1. Exact affected rows, with every dimension item 3 asks for ───────────
SELECT
  j.id,
  j.slug,
  j.company,
  j.eligibility              AS job_verdict,
  i.africa_eligibility       AS ai_verdict,
  i.africa_confidence        AS ai_confidence,
  i.africa_evidence          AS ai_evidence,
  (i.africa_evidence IS NULL OR btrim(i.africa_evidence) = '') AS evidence_missing,
  (i.africa_eligibility = 'unknown' AND coalesce(i.africa_confidence,0) = 0) AS ai_abstained,
  j.is_active, j.is_remote, j.is_open_to_africa, j.is_flagged,
  CASE WHEN j.is_active AND j.is_remote AND j.is_open_to_africa
        AND j.eligibility <> 'restricted' AND j.is_flagged = false
       THEN true ELSE false END                              AS passes_flag_filter,
  -- The app vetoes on the AI layer; this is what actually decides rendering.
  (i.africa_eligibility = 'restricted')                      AS ai_vetoes,
  j.created_at,
  i.last_verified_at
FROM public.jobs j
LEFT JOIN public.job_ai_intelligence i ON i.job_id = j.id
WHERE j.is_active AND j.is_remote AND j.is_open_to_africa
  AND j.eligibility <> 'restricted' AND j.is_flagged = false
  AND j.created_at > '2026-12-12'
ORDER BY (i.africa_eligibility = 'unknown' AND coalesce(i.africa_confidence,0) = 0) DESC,
         j.created_at DESC;

-- ── 2. The crosstab that makes 37 vs 40 arithmetically closed ──────────────
SELECT
  j.eligibility                          AS job_verdict,
  coalesce(i.africa_eligibility,'MISSING') AS ai_verdict,
  i.africa_confidence                    AS ai_confidence,
  count(*)                               AS n,
  count(*) FILTER (WHERE i.africa_evidence IS NULL OR btrim(i.africa_evidence)='') AS without_evidence
FROM public.jobs j
LEFT JOIN public.job_ai_intelligence i ON i.job_id = j.id
WHERE j.created_at > '2026-12-12'
  AND j.is_active AND j.is_remote AND j.is_open_to_africa
  AND j.eligibility <> 'restricted' AND j.is_flagged = false
GROUP BY 1,2,3
ORDER BY n DESC;

-- ── 3. Catalogue-wide exposure (98, split into pre-existing + new) ─────────
SELECT
  count(*)                                                                   AS catalogue_flag_visible,
  count(*) FILTER (WHERE i.africa_eligibility='unknown' AND coalesce(i.africa_confidence,0)=0) AS ai_abstained,
  count(*) FILTER (WHERE j.created_at >  '2026-12-12')                       AS new_since_1212,
  count(*) FILTER (WHERE j.created_at <= '2026-12-12'
                     AND i.africa_eligibility='unknown'
                     AND coalesce(i.africa_confidence,0)=0)                  AS ai_abstained_pre_existing,
  count(*) FILTER (WHERE i.africa_eligibility='unknown'
                     AND coalesce(i.africa_confidence,0)=0
                     AND (i.africa_evidence IS NULL OR btrim(i.africa_evidence)='')) AS abstained_without_evidence,
  count(*) FILTER (WHERE i.africa_eligibility='restricted')                   AS ai_vetoed,
  count(*) FILTER (WHERE i.africa_eligibility='restricted')
    - count(*) FILTER (WHERE i.africa_eligibility='restricted' AND false)      AS ai_vetoed_same
FROM public.jobs j
LEFT JOIN public.job_ai_intelligence i ON i.job_id = j.id
WHERE j.is_active AND j.is_remote AND j.is_open_to_africa
  AND j.eligibility <> 'restricted' AND j.is_flagged = false;

-- ── 4. The specific downgrade, from the audit history trigger ─────────────
SELECT recorded_at, operation,
       previous_row->>'africa_eligibility' AS prev_verdict,
       previous_row->>'africa_confidence'  AS prev_conf,
       previous_row->>'model_version'      AS prev_model,
       current_row->>'africa_eligibility'  AS new_verdict,
       current_row->>'africa_confidence'   AS new_conf,
       current_row->>'model_version'       AS new_model
FROM public.ai_verification_history
WHERE job_id = '27abe1dc-c59a-4c7e-8222-34d5f7d3bef9'
ORDER BY recorded_at DESC;
