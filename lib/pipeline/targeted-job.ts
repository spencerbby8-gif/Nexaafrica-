/**
 * Strict validation for a targeted single-job AI run.
 *
 * Why this exists. The MAT Cover restoration plan told an operator to call
 *
 *     /api/ai/process?jobIds=<uuid>&batch=1&trigger=manual
 *
 * That was unsafe: `/api/ai/process` never parsed `jobIds`, so the parameter was
 * silently ignored and `processAIQueue(1)` claimed the **highest-priority
 * pending queue row** — an arbitrary job. An operator believing they were
 * re-verifying one specific row would have spent provider budget on, and written
 * verdicts for, a different one. Silent wrong-target execution is worse than a
 * refusal, so an unparseable/unsupported target is a hard 400 and nothing runs.
 *
 * The route now accepts `jobId` (single) and `jobIds` (comma-separated), validates
 * every value as a canonical UUID, rejects duplicates, and refuses anything that
 * is not a plain UUID list. It then refuses to run if the queue has no pending row
 * for that job — it never falls back to "process something else instead".
 */

/** Canonical UUID (v1-5 form, case-insensitive), anchored. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Hard ceiling on how many ids one targeted call may name. */
export const MAX_TARGETED_JOB_IDS = 10

export type TargetParseResult =
  | { ok: true; jobIds: string[] }
  | { ok: false; code: string; message: string }

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * Parse `jobId` / `jobIds` query parameters.
 *
 * Returns `{ok:true, jobIds: []}` when neither parameter is present, so the
 * caller can distinguish "no target requested" (normal batch semantics) from
 * "a target was requested and it is invalid" (400).
 */
export function parseTargetJobIds(input: {
  jobId?: string | null
  jobIds?: string | null
}): TargetParseResult {
  const single = (input.jobId ?? '').trim()
  const many = (input.jobIds ?? '').trim()

  if (!single && !many) return { ok: true, jobIds: [] }

  const raw: string[] = []
  if (many) raw.push(...many.split(','))
  if (single) raw.push(single)

  const cleaned = raw.map((v) => v.trim()).filter((v) => v.length > 0)
  if (cleaned.length === 0) {
    return { ok: false, code: 'invalid_job_id', message: 'jobId/jobIds was provided but contained no value' }
  }

  const invalid = cleaned.filter((v) => !UUID_RE.test(v))
  if (invalid.length > 0) {
    // Echo nothing back verbatim beyond a short, safe excerpt: the point is to
    // fail, not to reflect arbitrary caller input into logs/responses.
    return {
      ok: false,
      code: 'invalid_job_id',
      message: `jobId must be a single UUID; ${invalid.length} value(s) are not. Nothing was processed.`,
    }
  }

  const normalized = cleaned.map(normalize)
  const unique = Array.from(new Set(normalized))
  if (unique.length !== normalized.length) {
    return { ok: false, code: 'duplicate_job_id', message: 'jobId/jobIds contained the same id more than once' }
  }

  if (unique.length > MAX_TARGETED_JOB_IDS) {
    return {
      ok: false,
      code: 'too_many_job_ids',
      message: `at most ${MAX_TARGETED_JOB_IDS} job ids may be targeted; use a normal batch for larger sets`,
    }
  }

  return { ok: true, jobIds: unique }
}

/**
 * The batch size a targeted run must use.
 *
 * One id must mean one queue row. Passing a larger batch would still be capped by
 * `jobIds` inside the engine, but making it explicit removes any reliance on that
 * happening correctly.
 */
export function targetedBatchSize(jobIds: string[]): number {
  return Math.max(1, jobIds.length)
}
