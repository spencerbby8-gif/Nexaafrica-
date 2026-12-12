/**
 * ONE freshness contract for every surface that decides whether a job may be
 * shown publicly.
 *
 * Why this module exists: the feed used a 30-day `last_seen_at` window while
 * the sitemap used a 90-day `posted_at` window. The two disagreed, which
 * produced an indexed-but-404 crawl surface — and, once ingestion stopped,
 * an empty feed while 2,785 rows were still `is_active`.
 *
 * The visibility window is 90 days, i.e. the horizon the sitemap had already
 * advertised. This is not a licence to invent freshness: `last_seen_at` is
 * written only by the ingest pipeline (or by a job's initial insert), never by
 * a reader, and rows older than the window stay invisible. A job inside the
 * window but older than the "prime" window is not hidden; it is labelled
 * `is_stale` in the API payload so consumers can still tell how recent it is.
 */
const DAY_MS = 86_400_000

/** Maximum age of `last_seen_at` for a job to be publicly visible. */
export const JOB_VISIBILITY_WINDOW_DAYS = 90

/**
 * Age beyond which a still-visible listing is flagged `is_stale` in API
 * responses. Used for labelling only — it never hides a row.
 */
export const JOB_PRIME_WINDOW_DAYS = 30

/** True when `lastSeenAt` parses and is inside the visibility window. */
export function isWithinVisibilityWindow(
  lastSeenAt: string | null | undefined,
  nowMs: number = Date.now(),
  days: number = JOB_VISIBILITY_WINDOW_DAYS,
): boolean {
  if (!lastSeenAt) return false
  const seen = new Date(lastSeenAt).getTime()
  if (Number.isNaN(seen)) return false
  return seen >= nowMs - days * DAY_MS
}

/** True when a parseable timestamp is older than `days` (never throws). */
export function isOlderThan(
  value: string | null | undefined,
  days: number,
  nowMs: number = Date.now(),
): boolean {
  if (!value) return false
  const parsed = new Date(value).getTime()
  if (Number.isNaN(parsed)) return false
  return parsed < nowMs - days * DAY_MS
}

/** True when a visible listing is past the prime window (labelling only). */
export function isStaleListing(
  lastSeenAt: string | null | undefined,
  nowMs: number = Date.now(),
  primeDays: number = JOB_PRIME_WINDOW_DAYS,
): boolean {
  return isWithinVisibilityWindow(lastSeenAt, nowMs) && isOlderThan(lastSeenAt, primeDays, nowMs)
}

/** ISO cutoff for PostgREST `.gte()` filters. */
export function visibilityCutoffIso(days: number = JOB_VISIBILITY_WINDOW_DAYS, nowMs: number = Date.now()): string {
  return new Date(nowMs - days * DAY_MS).toISOString()
}
