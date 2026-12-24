export interface JobCursor { posted_at: string; id: string }
export function encodeJobCursor(row: JobCursor): string {
  return Buffer.from(JSON.stringify([row.posted_at, row.id])).toString('base64url')
}
export function decodeJobCursor(value: string): JobCursor {
  try {
    const [posted_at, id] = JSON.parse(Buffer.from(value, 'base64url').toString())
    if (typeof posted_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(posted_at) || !Number.isFinite(Date.parse(posted_at)) || typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw Error()
    return {posted_at, id}
  } catch { throw new Error('Invalid job cursor') }
}

/**
 * Cursor predicate for the next page. The comparison has to follow the sort
 * direction: the feed is ordered by (posted_at, id) and the anchor is the last
 * row examined, so a descending feed wants rows *before* it (`lt`) and an
 * ascending ("Oldest") feed wants rows *after* it (`gt`). It was hard-coded to
 * `lt`, which made sort=oldest request rows it had already seen, dedupe them
 * away, and collapse to a handful of listings — the exact symptom reported as
 * "only a handful of jobs visible".
 */
export function buildAnchorClause(
  anchor: { posted_at: string | null; id: string },
  ascending: boolean,
): string {
  const cmp = ascending ? 'gt' : 'lt'
  return `posted_at.${cmp}.${anchor.posted_at},and(posted_at.eq.${anchor.posted_at},id.${cmp}.${anchor.id})`
}
