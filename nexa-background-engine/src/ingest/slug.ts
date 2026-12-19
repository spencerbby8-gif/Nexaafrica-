export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
}

export function buildJobSlug(title: string, company: string, country: string): string {
  return [title, company, country].map(slugify).filter(Boolean).join('-')
}

/**
 * ── the design flaw, and the chosen fix ────────────────────────────────────────
 *
 * `jobs.slug` is `text not null unique` (001_init_schema.sql:31). buildJobSlug is NOT
 * injective, so it cannot honour that constraint:
 *
 *   1. Two genuinely different listings with the same title/company/country collapse to one
 *      slug — the real greenhouse failure recorded in src/persistence/supabase.ts:605-615
 *      (`Key (slug)=(customer-engineering-manager-cloudflare-worldwide) already exists`).
 *      The mitigation there bisects the batch and REJECTS the colliding row: correct parity
 *      with the app's `result.rejected += 1; continue`, but it silently loses a job that
 *      should have been published.
 *   2. The '-' join of already-'-'-internalised fields is ambiguous ACROSS field boundaries:
 *      buildJobSlug('A B','C','D') === buildJobSlug('A','B C','D'). Different inputs, same slug.
 *   3. Each field is truncated to 80 chars, so two titles sharing a first 80 characters
 *      collide even when they differ afterwards.
 *
 * Fix, chosen for backwards compatibility: buildJobSlug is left byte-identical, so every
 * slug already in production stays stable (they appear in URLs and are recomputed by the
 * validators in src/ingest/pre-split-validate.ts:124-131 — changing the algorithm would
 * turn every existing row into a "slug mismatch" error and break live links). A suffix is
 * added ONLY where a collision is actually detected:
 *
 *   buildUniqueJobSlug(job) = `${buildJobSlug(...)}-${slugSuffix([title, company, country, apply_url])}`
 *
 * The suffix is deterministic in the job's identity rather than a `-2`/`-3` counter, and that
 * is the whole point: a counter depends on which row the database happened to contain first,
 * so two concurrent ingesters both pick `-2` for different jobs and crash on the same key.
 * A hash makes the resolution converge — the same job always yields the same slug, so a retry
 * dedupes on (source, source_id) instead of duplicating, and `apply_url` in the hash input is
 * what distinguishes two same-title postings of the same role.
 *
 * `apply_url` is included in the hash but NOT in the readable prefix, because a URL-derived
 * prefix would be unreadable and could exceed any sensible length budget.
 */

/** Control character that slugify can never emit, so field boundaries survive the hash. */
export const SLUG_FIELD_SEP = '\u001f'

/**
 * FNV-1a over a delimiter-joined field list, in base36.
 *
 * Deliberately not crypto.subtle: the callers here are synchronous and this must produce the
 * identical value in Node, workerd and the app, with no async plumbing through the ingest
 * pipeline. It is an identity tag, not a security primitive. 6 base36 digits = ~2.2e9 space;
 * the birthday bound is ~46k disambiguated slugs, against ~4.5k records in the largest feed.
 */
export function slugSuffix(fields: string[]): string {
  let h = 0x811c9dc7
  const joined = fields.join(SLUG_FIELD_SEP)
  for (let i = 0; i < joined.length; i++) {
    h ^= joined.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36).padStart(6, '0').slice(-6)
}

export interface SlugIdentity {
  title: string
  company: string
  country: string
  apply_url: string
}

/** Collision-resolving slug. Deterministic for a given job identity. */
export function buildUniqueJobSlug(job: SlugIdentity & Partial<SlugOwnershipKey>): string {
  const base = buildJobSlug(job.title, job.company, job.country)
  // The same URL can arrive from independent sources on different days.
  const identity = [job.title, job.company, job.country, job.apply_url]
  if (job.source && job.source_id) identity.push(job.source, job.source_id)
  return `${base || 'job'}-${slugSuffix(identity)}`
}

/** Identity of a job for slug-ownership purposes: what makes two rows "the same row". */
export interface SlugOwnershipKey {
  source: string
  source_id: string
}

export function slugOwnershipKey(source: string, sourceId: string): string {
  return `${source}${SLUG_FIELD_SEP}${sourceId}`
}

/**
 * Resolve a batch of jobs so no two of them, and no one of them plus the database, share a slug.
 *
 * Returns a map from array index to the slug to write.
 *
 * Jobs that do not collide keep the plain, readable buildJobSlug output, so existing slugs and
 * URLs are untouched. A job gets the hashed form only when its base slug belongs to a DIFFERENT
 * row, detected two ways:
 *
 *   * intra-batch — two jobs in this batch produce the same base; the first claimant keeps it.
 *   * cross-run — `owners` says the base is already in `jobs` under another (source, source_id).
 *     Without this second input the writer still loses a job to jobs_slug_key, and that is the
 *     common case in reality: the same title/company/country re-sighted on a later ingest, or a
 *     listing that arrived under a different source. The DB-backed integration test
 *     (test/integration/staging-pipeline.test.ts, "jobs.slug uniqueness") demonstrated it: a
 *     batch of two clones of an already-persisted job landed 1 of 2.
 *
 * A base owned by the SAME (source, source_id) is left alone: that is a refresh of the row that
 * already has that slug, and rewriting it would churn every URL on every re-sighting.
 */
export function resolveSlugs(
  jobs: (SlugIdentity & SlugOwnershipKey)[],
  owners: Map<string, string> = new Map(),
  published: Map<string, string> = new Map(),
): Map<number, string> {
  const claimed = new Map(owners)
  const stable = published
  for (const [key, slug] of stable) claimed.set(slug, key)
  const out = new Map<number, string>()
  jobs.forEach((job, i) => {
    const key = slugOwnershipKey(job.source, job.source_id)
    const saved = stable.get(key)
    if (saved) {
      out.set(i, saved)
      return
    }
    const base = buildJobSlug(job.title, job.company, job.country)
    const taken = (slug: string) => claimed.has(slug) && claimed.get(slug) !== key
    let slug = base && !taken(base) ? base : buildUniqueJobSlug(job)
    // Distinct source IDs can even share the same apply URL.
    for (let n = 0; taken(slug); n++) slug = `${buildUniqueJobSlug(job)}-${n + 1}`
    claimed.set(slug, key)
    out.set(i, slug)
  })
  return out
}
