import { createServiceClient } from '@/lib/supabase/service'
import { buildJobSlug, resolveSlugs, slugOwnershipKey } from '@/lib/slug'
import { INGEST_SOURCES, type IngestSource } from '@/lib/ingest/companies'
import { REMOTE_BOARD_SOURCES, type RemoteBoardSource } from '@/lib/ingest/remoteBoards'
import { fetchAshby } from '@/lib/ingest/sources/ashby'
import { fetchComeet } from '@/lib/ingest/sources/comeet'
import { fetchGreenhouse } from '@/lib/ingest/sources/greenhouse'
import { fetchLever } from '@/lib/ingest/sources/lever'
import { fetchPersonio } from '@/lib/ingest/sources/personio'
import { fetchRecruitee } from '@/lib/ingest/sources/recruitee'
import { fetchSmartRecruiters } from '@/lib/ingest/sources/smartrecruiters'
import { fetchWorkable } from '@/lib/ingest/sources/workable'
import type { NormalizedJob } from '@/lib/ingest/normalize'
import { computeContentHash } from '@/lib/ingest/normalize'
import { auditClassification, validateNormalizedJob } from '@/lib/ingest/validate'
import {
  extractIntelligence,
  formatSalary,
  type JobIntelligence,
} from '@/lib/intelligence'
import { calculateTrustScore } from '@/lib/trust/engine'

/**
 * Phase 16: run the deterministic Intelligence Engine over a normalized job
 * and merge the results. Single source of extraction for all 8 ATS adapters —
 * no per-adapter duplication. Salary text already extracted by an adapter is
 * preserved; the engine adds structured values + the evidence signal store and
 * an authoritative employment_type (no silent full_time default).
 */
function enrichIntelligence(job: NormalizedJob): {
  intelligence: JobIntelligence
  salary_range: string | null
  salary_min: number | null
  salary_max: number | null
  salary_currency: string | null
  salary_period: string | null
  employment_type: NormalizedJob['employment_type']
} {
  const intelligence = extractIntelligence(
    {
      title: job.title,
      description: job.description_md,
      location: job.location,
      tags: job.tags,
    },
    // Trust an explicit adapter-provided type over free-text inference, but
    // only when it is a confident value (not the legacy 'unknown').
    job.employment_type && job.employment_type !== 'unknown'
      ? job.employment_type
      : null,
  )
  const s = intelligence.salary
  return {
    intelligence,
    // Preserve any adapter salary text; otherwise use the engine's formatting.
    salary_range: job.salary_range ?? formatSalary(s),
    salary_min: s?.min ?? null,
    salary_max: s?.max ?? null,
    salary_currency: s?.currency ?? null,
    salary_period: s?.period ?? null,
    employment_type: ['himalayas','weworkremotely'].includes(job.source) ? job.employment_type : intelligence.employment_type,
  }
}

/**
 * Hard ceiling on records one ingestion worker may ask the database to write.
 *
 * Recovery safety requirement: a bounded probe must not write an unbounded
 * number of rows just because the source returned a large feed. This is
 * enforced structurally — the per-job loop stops at the cap and the remainder
 * is reported as `truncated`, so a caller can always tell "fewer records exist"
 * from "the cap stopped me".
 *
 * With the cap in place, at most CAP jobs can enter ai_processing_queue from a
 * single source run, which also bounds how much AI work an ingest can queue.
 */
export const INGEST_MAX_RECORDS_PER_SOURCE = 400

export interface SourceResult {
  source: string
  ok: boolean
  fetched: number
  inserted: number
  skipped: number
  rejected: number
  /** Records the source returned that were never processed because of the cap. */
  truncated?: number
  /** Per-source write ceiling actually applied. */
  cap?: number
  error?: string
}

async function fetchOneWithRetry(s: IngestSource, retries = 2): Promise<NormalizedJob[]> {
  let lastError: any = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await fetchOne(s)
      return result
    } catch (e) {
      lastError = e
      if (attempt < retries) {
        const delayMs = Math.pow(2, attempt) * 1000 + Math.random() * 500
        console.log(`[ingest] retry ${attempt + 1}/${retries} for ${s.ats}:${s.slug} after ${Math.round(delayMs)}ms: ${e instanceof Error ? e.message : String(e)}`)
        await new Promise(r => setTimeout(r, delayMs))
      }
    }
  }
  throw lastError
}

async function fetchOne(s: IngestSource): Promise<NormalizedJob[]> {
  switch (s.ats) {
    case 'greenhouse':
      return fetchGreenhouse(s.slug, s.company, s.logo ?? null)
    case 'lever':
      return fetchLever(s.slug, s.company, s.logo ?? null)
    case 'ashby':
      return fetchAshby(s.slug, s.company, s.logo ?? null)
    case 'workable':
      return fetchWorkable(s.slug, s.company, s.logo ?? null)
    case 'smartrecruiters':
      return fetchSmartRecruiters(s.slug, s.company, s.logo ?? null)
    case 'recruitee':
      return fetchRecruitee(s.slug, s.company, s.logo ?? null)
    case 'personio':
      return fetchPersonio(s.slug, s.company, s.logo ?? null)
    case 'comeet':
      return fetchComeet(s.slug, s.company, s.logo ?? null)
  }
}

// Keep identity reads bounded by the same cap as writes. Never treat a failed
// ownership lookup as an empty database: that could rewrite a published URL.
async function prepareWrites(db: ReturnType<typeof createServiceClient>, fetched: NormalizedJob[]) {
  const jobs = fetched.slice(0, INGEST_MAX_RECORDS_PER_SOURCE)
  const existingMap = new Map<string, {
    id: string; first_seen_at: string | null; refresh_count: number | null; content_hash: string | null
    posted_at: string | null; created_at: string; materially_changed_at: string | null; expires_at: string | null
  }>()
  const published = new Map<string, string>()
  const owners = new Map<string, string>()
  for (const source of new Set(jobs.map(job => job.source))) {
    const ids = jobs.filter(job => job.source === source).map(job => job.source_id).filter(Boolean)
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await db.from('jobs')
        .select('source_id, slug, id, first_seen_at, refresh_count, content_hash, created_at, posted_at, materially_changed_at, expires_at')
        .eq('source', source).in('source_id', ids.slice(i, i + 100))
      if (error) throw error
      for (const row of data ?? []) {
        const key = slugOwnershipKey(source, row.source_id)
        existingMap.set(key, row)
        published.set(key, row.slug)
      }
    }
  }
  const bases = [...new Set(jobs.map(j => buildJobSlug(j.title, j.company, j.country)))]
  // Each base can reach 242 characters; keep PostgREST URLs below 8 KiB.
  for (let i = 0; i < bases.length; i += 25) {
    const { data, error } = await db.from('jobs').select('slug, source, source_id')
      .in('slug', bases.slice(i, i + 25))
    if (error) throw error
    for (const row of data ?? []) owners.set(row.slug, slugOwnershipKey(row.source, row.source_id))
  }
  return { existingMap, slugs: resolveSlugs(jobs, owners, published) }
}

/**
 * Run a single source: fetch, validate, upsert. Always records a row in
 * ingest_runs whether successful or failed. Errors from one source NEVER
 * affect another — each runs in isolation.
 */
async function runSource(s: IngestSource): Promise<SourceResult> {
  const sourceLabel = `${s.ats}:${s.slug}`
  const result: SourceResult = {
    source: sourceLabel,
    ok: false,
    fetched: 0,
    inserted: 0,
    skipped: 0,
    rejected: 0,
  }

  // The client is constructed INSIDE the try: a client-construction failure
  // (missing URL/key, transient auth error) must be recorded in ingest_runs
  // like any other source failure. Previously it threw before the try block,
  // aborting the whole run without a single row — which is indistinguishable
  // from "cron never fired".
  let supabase: Awaited<ReturnType<typeof createServiceClient>> | null = null
  try {
    supabase = createServiceClient()
    const jobs = await fetchOneWithRetry(s)
    result.fetched = jobs.length

    const { existingMap, slugs } = await prepareWrites(supabase, jobs)
    const duplicateUrlMap = new Map<string, string>()

    // Cross-source duplicate detection by apply_url (prevent same job from different ATS)
    try {
      const applyUrls = jobs.map(j => j.apply_url).filter(Boolean).slice(0, 100) // limit to 100 to avoid large IN query
      if (applyUrls.length > 0) {
        const { data: dupData } = await supabase
          .from('jobs')
          .select('id, apply_url')
          .in('apply_url', applyUrls)
          .neq('source', s.ats) // different source
          .eq('is_active', true)
          .limit(100)
        for (const row of (dupData || []) as any[]) {
          if (row.apply_url) duplicateUrlMap.set(row.apply_url, row.id)
        }
      }
    } catch {}

    // Batch company counts: collect unique companies, fetch counts in one grouped query per 20 companies to avoid too many ilike
    const uniqueCompanies = Array.from(new Set(jobs.map(j => j.company).filter(Boolean))) as string[]
    const companyCountMap = new Map<string, number>()
    if (uniqueCompanies.length > 0) {
      try {
        // For performance, do a single query counting jobs per company using ilike any? Simpler: fetch all active jobs for these companies in one go and count in JS
        // To keep query small, we limit to 2000 rows and count in memory (good enough for trust signal)
        const { data: companyRows } = await supabase
          .from('jobs')
          .select('company')
          .eq('is_active', true)
          .in('company', uniqueCompanies)
          .limit(5000)
        for (const c of uniqueCompanies) {
          const count = (companyRows || []).filter((r: any) => (r.company || '').toLowerCase() === c.toLowerCase()).length
          companyCountMap.set(c.toLowerCase(), count)
        }
      } catch {
        // fallback to 0
      }
    }

    // [V2] Learning-layer context for the trust engine: company + source
    // intelligence rows (both tables are small — one fetch each per run).
    const ciMap = new Map<string, any>()
    const siMap = new Map<string, any>()
    try {
      const { data: ci } = await supabase.from('company_intelligence').select('*')
      for (const r of (ci || []) as any[]) ciMap.set(String(r.company).toLowerCase(), r)
      const { data: si } = await supabase.from('source_intelligence').select('*')
      for (const r of (si || []) as any[]) siMap.set(String(r.source).toLowerCase(), r)
    } catch {}

    // [STABILIZATION] Company learning gate: companies with measured high
    // rejection or low Africa-eligibility lose crawl priority — their jobs are
    // rejected before validation/upsert.
    // [V1-HONESTY] Gate reads flag_africa_rate (the preserved deterministic
    // share) — the AI-truth africa_rate must never gate ingestion on sparse
    // evidence. Behavior unchanged by the honesty switch.
    const companyGate = new Map<string, { rejection_rate: number; africa_rate: number; total_jobs: number }>()
    try {
      const { data: ci } = await supabase
        .from('company_intelligence')
        .select('company, rejection_rate, flag_africa_rate, total_jobs')
        .gte('total_jobs', 4)
      for (const c of (ci || []) as any[]) {
        companyGate.set(String(c.company).toLowerCase(), {
          rejection_rate: Number(c.rejection_rate) || 0,
          africa_rate: Number.isFinite(Number(c.flag_africa_rate)) ? Number(c.flag_africa_rate) : (Number(c.africa_rate) || 0),
          total_jobs: Number(c.total_jobs) || 0,
        })
      }
    } catch {}

    // Hard record cap (see INGEST_MAX_RECORDS_PER_SOURCE). Counts loop
    // iterations, which is what bounds database writes and queue inserts.
    if (jobs.length > INGEST_MAX_RECORDS_PER_SOURCE) {
      result.truncated = jobs.length - INGEST_MAX_RECORDS_PER_SOURCE
      result.cap = INGEST_MAX_RECORDS_PER_SOURCE
      console.log(`[ingest] ${sourceLabel} truncated: ${jobs.length} fetched, processing first ${INGEST_MAX_RECORDS_PER_SOURCE}`)
    }
    let loopCount = 0
    for (const job of jobs) {
      if (loopCount >= INGEST_MAX_RECORDS_PER_SOURCE) break
      loopCount += 1
      const err = validateNormalizedJob(job)
      if (err) {
        result.rejected += 1
        continue
      }
      const ci = companyGate.get((job.company || '').toLowerCase())
      if (ci && (ci.rejection_rate >= 0.5 || ci.africa_rate < 0.2)) {
        console.log(`[ingest] company gate: rejected ${job.company} job "${job.title}" (rejection_rate=${ci.rejection_rate.toFixed(2)}, africa_rate=${ci.africa_rate.toFixed(2)})`)
        result.rejected += 1
        continue
      }
      for (const warning of auditClassification(job)) {
        console.log(`[v0][ingest-audit] ${warning}`)
      }
      const intel = enrichIntelligence(job)
      const slug = slugs.get(loopCount - 1)!

      const existing = existingMap.get(slugOwnershipKey(job.source, job.source_id)) || null
      const nowIso = new Date().toISOString()
      // [PHASE-4D] Content fingerprint for material-change detection.
      const newContentHash = computeContentHash({
        title: job.title,
        description_md: job.description_md,
        location: job.location,
        country: job.country,
        salary_range: intel.salary_range,
        is_remote: job.is_remote,
      })
      const companyJobCount = companyCountMap.get(job.company.toLowerCase()) || 0

      let trustResult: ReturnType<typeof calculateTrustScore> | null = null
      try {
        const jobForTrust: any = {
          id: existing?.id || `tmp-${job.source}-${job.source_id}`,
          slug,
          title: job.title,
          company: job.company,
          company_logo: job.company_logo,
          description_md: job.description_md,
          apply_url: job.apply_url,
          category: job.category,
          location: job.location,
          country: job.country,
          salary_range: intel.salary_range,
          salary_min: intel.salary_min,
          salary_max: intel.salary_max,
          salary_currency: intel.salary_currency,
          salary_period: intel.salary_period,
          employment_type: intel.employment_type,
          intelligence: intel.intelligence,
          tags: job.tags,
          is_remote: job.is_remote,
          is_open_to_africa: job.is_open_to_africa,
          eligibility: job.eligibility,
          posted_at: job.posted_at || new Date().toISOString(),
          created_at: new Date().toISOString(),
          expires_at: job.expires_at ?? existing?.expires_at ?? null,
          source: job.source,
          source_id: job.source_id,
        }
        trustResult = calculateTrustScore(jobForTrust, {
          companyJobCount,
          companyIntel: ciMap.get(String((job.company || '').toLowerCase())) || null,
          sourceIntel: siMap.get(String((job.source || '').toLowerCase())) || null,
        })
      } catch {}

      const row: Record<string, unknown> = {
        slug,
        title: job.title,
        company: job.company,
        company_logo: job.company_logo,
        description_md: job.description_md,
        apply_url: job.apply_url,
        category: job.category,
        location: job.location,
        country: job.country,
        salary_range: intel.salary_range,
        salary_min: intel.salary_min,
        salary_max: intel.salary_max,
        salary_currency: intel.salary_currency,
        salary_period: intel.salary_period,
        employment_type: intel.employment_type,
        intelligence: intel.intelligence,
        tags: job.tags,
        is_remote: job.is_remote,
        is_open_to_africa: job.is_open_to_africa,
        eligibility: job.eligibility,
        source: job.source,
        source_id: job.source_id,
        expires_at: job.expires_at ?? existing?.expires_at ?? null,

        last_seen_at: nowIso,
        last_refreshed_at: nowIso,
        refresh_count: existing ? (existing.refresh_count || 0) + 1 : 1,
        first_seen_at: existing?.first_seen_at || nowIso,
        content_hash: newContentHash,
        // [PHASE-4D] Material change: prior hash known and differs -> source
        // content actually changed; timestamp the event for re-verification.
        materially_changed_at: (existing?.content_hash && existing.content_hash !== newContentHash) ? nowIso : existing?.materially_changed_at ?? null,
        trust_score: trustResult?.score ?? null,
        trust_confidence: trustResult?.confidence ?? "unknown",
        trust_signals: trustResult?.signals ?? [],
        trust_version: trustResult?.version ?? 1,
        is_flagged: trustResult?.isFlagged ?? false,
        flagged_reason: trustResult?.flaggedReason ?? null,
      }
      if (existing?.posted_at && existing.posted_at !== existing.created_at) row.posted_at = existing.posted_at
      else row.posted_at = job.posted_at ?? existing?.posted_at ?? null
      // Repeated feed sightings must not reverse deactivate_stale_jobs(60,14).
      const observed = Date.parse(nowIso)
      row.is_active = (!row.expires_at || Date.parse(String(row.expires_at)) > observed) &&
        (!row.posted_at || Date.parse(String(row.posted_at)) >= observed - 60 * 86400000)

      const { data, error } = await supabase
        .from('jobs')
        .upsert(row, { onConflict: 'source,source_id' })
        .select('id')
      if (error) {
        result.rejected += 1
        continue
      }
      if (data && data.length > 0) {
        result.inserted += 1
        try {
          // ignoreDuplicates: a job sighted again must not duplicate its
          // queue row (unique(job_id) was throwing and being swallowed).
          // Failed rows that are re-sighted get one automatic retry.
          await supabase.from('ai_processing_queue').upsert(
            { job_id: data[0].id, status: 'pending', priority: existing ? 0 : 10 },
            { onConflict: 'job_id', ignoreDuplicates: true },
          )
          await supabase.from('ai_processing_queue')
            .update({ status: 'pending', error: null })
            .eq('job_id', data[0].id)
            .eq('status', 'failed')
          // [PHASE-4D] Material source change -> force prompt re-verification.
          // Only fires when a PRIOR hash is known and differs; a first sighting
          // or NULL prior hash never triggers extra AI (it just records the hash).
          if (existing?.content_hash && existing.content_hash !== newContentHash) {
            await supabase.from('ai_processing_queue').upsert({
              job_id: data[0].id,
              status: 'pending',
              priority: 15, // above new (10) and refresh (0) so changed content re-verifies soon
              attempts: 0,
              error: 'Material source change detected — re-verification scheduled',
              started_at: null,
              completed_at: null,
              next_retry_at: new Date().toISOString(),
            }, { onConflict: 'job_id' })
          }
        } catch {}
      }
      else result.skipped += 1
    }

    result.ok = true
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e)
  }

  if (supabase) {
    try {
      await supabase
        .from('ingest_runs')
        .insert({
          source: result.source,
          ok: result.ok,
          fetched: result.fetched,
          inserted: result.inserted,
          skipped: result.skipped,
          rejected: result.rejected,
          error: result.error ?? null,
        })
    } catch (e) {
      // A failed run-log insert must never abort the source loop; the row is
      // observability, not the work itself.
      console.error(`[ingest] run-log insert failed for ${result.source}:`, e instanceof Error ? e.message : e)
    }
  }

  return result
}

/**
 * Run every configured source in parallel-batched groups. We batch to be
 * polite to ATS endpoints and to avoid hitting Vercel's serverless
 * function limits during a single invocation.
 * Auto-disables consistently failing connectors (5+ consecutive failures).
 */
export async function runAllSources(
  filter?: (s: IngestSource) => boolean,
  concurrency = 4,
): Promise<SourceResult[]> {
  const supabase = createServiceClient()
  // Fetch recent runs to calculate health and auto-disable failing connectors
  const disabledSources = new Set<string>()
  try {
    const { data: recentRuns } = await supabase
      .from('ingest_runs')
      .select('source, ok, created_at')
      .order('created_at', { ascending: false })
      .limit(500)
    
    // Calculate consecutive failures per source
    const failures = new Map<string, number>()
    const grouped = new Map<string, any[]>()
    for (const run of (recentRuns || []) as any[]) {
      if (!grouped.has(run.source)) grouped.set(run.source, [])
      grouped.get(run.source)!.push(run)
    }
    for (const [source, runs] of grouped as Map<string, any[]>) {
      const sorted = [...runs].sort((a,b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
      let cf = 0
      for (const r of sorted) {
        if (!r.ok) cf++
        else break
      }
      if (cf >= 5) {
        disabledSources.add(source)
        console.log(`[ingest] auto-disabling ${source} after ${cf} consecutive failures`)
      }
    }
  } catch {}

  // [STABILIZATION] Source learning: sources with crawl_priority=0 (measured
  // low Africa-eligibility or high rejection share) are skipped entirely.
  const zeroPrioritySources = new Set<string>()
  try {
    const { data: srcIntel } = await supabase
      .from('source_intelligence')
      .select('source, crawl_priority')
    for (const r of (srcIntel || []) as any[]) {
      if (r.crawl_priority === 0) zeroPrioritySources.add(String(r.source))
    }
  } catch {}
  if (zeroPrioritySources.size > 0) {
    console.log(`[ingest] skipping low-priority sources: ${Array.from(zeroPrioritySources).join(', ')}`)
  }

  let sources = filter ? INGEST_SOURCES.filter(filter) : INGEST_SOURCES
  // Filter out auto-disabled and learning-downgraded
  sources = sources.filter(s => !disabledSources.has(`${s.ats}:${s.slug}`) && !zeroPrioritySources.has(s.ats))

  const results: SourceResult[] = []
  for (let i = 0; i < sources.length; i += concurrency) {
    const chunk = sources.slice(i, i + concurrency)
    const chunkResults = await Promise.all(chunk.map(runSource))
    results.push(...chunkResults)
  }

  // Log disabled count
  if (disabledSources.size > 0) {
    console.log(`[ingest] ${disabledSources.size} sources auto-disabled due to 5+ failures: ${Array.from(disabledSources).join(', ')}`)
  }

  // [PHASE-3 FIX] Ingest upserts overwrite is_remote with the feed value;
  // re-apply evidenced hybrid/onsite write-backs so the revert never sticks.
  try {
    const { reapplyRemoteTruthWrites } = await import('@/lib/ai/admission')
    await reapplyRemoteTruthWrites()
  } catch (e) {
    console.log('[ingest] remote-truth reapply failed:', e instanceof Error ? e.message.slice(0, 150) : String(e))
  }

  return results
}

// ========== Tier 1 Remote Boards - Production Grade ==========

async function fetchRemoteBoardWithRetry(
  source: { id: string; fetch: () => Promise<NormalizedJob[]>; rateLimitMs: number },
  retries = 2
): Promise<NormalizedJob[]> {
  let lastError: any = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const start = Date.now()
      const jobs = await source.fetch()
      const duration = Date.now() - start
      console.log(`[remote-board] ${source.id} fetched ${jobs.length} in ${duration}ms`)
      // Respect rate limit after fetch
      await new Promise(r => setTimeout(r, source.rateLimitMs))
      return jobs
    } catch (e) {
      lastError = e
      if (attempt < retries) {
        const delayMs = Math.pow(2, attempt) * 1000 + Math.random() * 500
        console.log(`[remote-board] retry ${attempt + 1}/${retries} for ${source.id} after ${Math.round(delayMs)}ms: ${e instanceof Error ? e.message : String(e)}`)
        await new Promise(r => setTimeout(r, delayMs))
      }
    }
  }
  throw lastError
}

async function runRemoteBoard(source: { id: string; name: string; fetch: () => Promise<NormalizedJob[]>; rateLimitMs: number; trustScore: number }): Promise<SourceResult> {
  const supabase = createServiceClient()
  const result: SourceResult = {
    source: source.id,
    ok: false,
    fetched: 0,
    inserted: 0,
    skipped: 0,
    rejected: 0,
  }

  try {
    const jobs = await fetchRemoteBoardWithRetry(source as any)
    result.fetched = jobs.length

    const { existingMap, slugs } = await prepareWrites(supabase, jobs)

    // Cross-source duplicate detection by apply_url
    const applyUrls = jobs.map(j => j.apply_url).filter(Boolean)
    const duplicateApplyUrlMap = new Map<string, string>() // apply_url -> existing job id
    if (applyUrls.length > 0) {
      try {
        // Check if any existing job has same apply_url (different source)
        const { data } = await supabase
          .from('jobs')
          .select('id, apply_url')
          .in('apply_url', applyUrls.slice(0, 100)) // limit to avoid too large query
          .eq('is_active', true)
        for (const row of (data || []) as any[]) {
          if (row.apply_url) duplicateApplyUrlMap.set(row.apply_url, row.id)
        }
      } catch {}
    }

    // [STABILIZATION] Company learning gate: companies with measured high
    // rejection or low Africa-eligibility lose crawl priority — their jobs are
    // rejected before validation/upsert.
    // [V1-HONESTY] Gate reads flag_africa_rate (the preserved deterministic
    // share) — the AI-truth africa_rate must never gate ingestion on sparse
    // evidence. Behavior unchanged by the honesty switch.
    const companyGate = new Map<string, { rejection_rate: number; africa_rate: number; total_jobs: number }>()
    try {
      const { data: ci } = await supabase
        .from('company_intelligence')
        .select('company, rejection_rate, flag_africa_rate, total_jobs')
        .gte('total_jobs', 4)
      for (const c of (ci || []) as any[]) {
        companyGate.set(String(c.company).toLowerCase(), {
          rejection_rate: Number(c.rejection_rate) || 0,
          africa_rate: Number.isFinite(Number(c.flag_africa_rate)) ? Number(c.flag_africa_rate) : (Number(c.africa_rate) || 0),
          total_jobs: Number(c.total_jobs) || 0,
        })
      }
    } catch {}
    // [V2] Learning-layer context for the trust engine.
    const ciMap = new Map<string, any>()
    const siMap = new Map<string, any>()
    try {
      const { data: ci } = await supabase.from('company_intelligence').select('*')
      for (const r of (ci || []) as any[]) ciMap.set(String(r.company).toLowerCase(), r)
      const { data: si } = await supabase.from('source_intelligence').select('*')
      for (const r of (si || []) as any[]) siMap.set(String(r.source).toLowerCase(), r)
    } catch {}

    // Hard record cap — same bound as the ATS path.
    if (jobs.length > INGEST_MAX_RECORDS_PER_SOURCE) {
      result.truncated = jobs.length - INGEST_MAX_RECORDS_PER_SOURCE
      result.cap = INGEST_MAX_RECORDS_PER_SOURCE
      console.log(`[remote-board] ${source.id} truncated: ${jobs.length} fetched, processing first ${INGEST_MAX_RECORDS_PER_SOURCE}`)
    }
    let boardLoopCount = 0
    for (const job of jobs) {
      if (boardLoopCount >= INGEST_MAX_RECORDS_PER_SOURCE) break
      boardLoopCount += 1
      const err = validateNormalizedJob(job)
      if (err) {
        result.rejected += 1
        continue
      }
      const ci = companyGate.get((job.company || '').toLowerCase())
      if (ci && (ci.rejection_rate >= 0.5 || ci.africa_rate < 0.2)) {
        console.log(`[ingest] company gate: rejected ${job.company} job "${job.title}" (rejection_rate=${ci.rejection_rate.toFixed(2)}, africa_rate=${ci.africa_rate.toFixed(2)})`)
        result.rejected += 1
        continue
      }

      // Cross-source duplicate check
      if (duplicateApplyUrlMap.has(job.apply_url)) {
        result.skipped += 1
        continue
      }

      for (const warning of auditClassification(job)) {
        console.log(`[remote-board-audit] ${warning}`)
      }

      const intel = enrichIntelligence(job)
      const slug = slugs.get(boardLoopCount - 1)!
      const existing = existingMap.get(slugOwnershipKey(job.source, job.source_id)) || null
      const nowIso = new Date().toISOString()
      // [PHASE-4D] Content fingerprint for material-change detection.
      const newContentHash = computeContentHash({
        title: job.title,
        description_md: job.description_md,
        location: job.location,
        country: job.country,
        salary_range: intel.salary_range,
        is_remote: job.is_remote,
      })

      let trustResult: ReturnType<typeof calculateTrustScore> | null = null
      try {
        const jobForTrust: any = {
          id: existing?.id || `tmp-${job.source}-${job.source_id}`,
          slug,
          title: job.title,
          company: job.company,
          company_logo: job.company_logo,
          description_md: job.description_md,
          apply_url: job.apply_url,
          category: job.category,
          location: job.location,
          country: job.country,
          salary_range: intel.salary_range,
          salary_min: intel.salary_min,
          salary_max: intel.salary_max,
          salary_currency: intel.salary_currency,
          salary_period: intel.salary_period,
          employment_type: intel.employment_type,
          intelligence: intel.intelligence,
          tags: job.tags,
          is_remote: job.is_remote,
          is_open_to_africa: job.is_open_to_africa,
          eligibility: job.eligibility,
          posted_at: job.posted_at || new Date().toISOString(),
          created_at: new Date().toISOString(),
          expires_at: job.expires_at ?? existing?.expires_at ?? null,
          source: job.source,
          source_id: job.source_id,
        }
        trustResult = calculateTrustScore(jobForTrust, {
          companyJobCount: 0,
          companyIntel: ciMap.get(String((job.company || '').toLowerCase())) || null,
          sourceIntel: siMap.get(String((job.source || '').toLowerCase())) || null,
        })
      } catch {}

      const row: Record<string, unknown> = {
        slug,
        title: job.title,
        company: job.company,
        company_logo: job.company_logo,
        description_md: job.description_md,
        apply_url: job.apply_url,
        category: job.category,
        location: job.location,
        country: job.country,
        salary_range: intel.salary_range,
        salary_min: intel.salary_min,
        salary_max: intel.salary_max,
        salary_currency: intel.salary_currency,
        salary_period: intel.salary_period,
        employment_type: intel.employment_type,
        intelligence: intel.intelligence,
        tags: job.tags,
        is_remote: job.is_remote,
        is_open_to_africa: job.is_open_to_africa,
        eligibility: job.eligibility,
        source: job.source,
        source_id: job.source_id,
        expires_at: job.expires_at ?? existing?.expires_at ?? null,

        last_seen_at: nowIso,
        last_refreshed_at: nowIso,
        refresh_count: existing ? (existing.refresh_count || 0) + 1 : 1,
        first_seen_at: existing?.first_seen_at || nowIso,
        content_hash: newContentHash,
        // [PHASE-4D] Material change: prior hash known and differs -> source
        // content actually changed; timestamp the event for re-verification.
        materially_changed_at: (existing?.content_hash && existing.content_hash !== newContentHash) ? nowIso : existing?.materially_changed_at ?? null,
        trust_score: trustResult?.score ?? source.trustScore,
        trust_confidence: trustResult?.confidence ?? "medium",
        trust_signals: trustResult?.signals ?? [],
        trust_version: trustResult?.version ?? 1,
        is_flagged: trustResult?.isFlagged ?? false,
        flagged_reason: trustResult?.flaggedReason ?? null,
      }
      if (existing?.posted_at && existing.posted_at !== existing.created_at) row.posted_at = existing.posted_at
      else row.posted_at = job.posted_at ?? existing?.posted_at ?? null
      // Repeated feed sightings must not reverse deactivate_stale_jobs(60,14).
      const observed = Date.parse(nowIso)
      row.is_active = (!row.expires_at || Date.parse(String(row.expires_at)) > observed) &&
        (!row.posted_at || Date.parse(String(row.posted_at)) >= observed - 60 * 86400000)

      const { data, error } = await supabase
        .from('jobs')
        .upsert(row, { onConflict: 'source,source_id' })
        .select('id')

      if (error) {
        // Never insert broken apply URLs — already validated, but double-check
        if (error.message.includes('apply_url')) {
          result.rejected += 1
        } else {
          result.rejected += 1
        }
        continue
      }
      if (data && data.length > 0) {
        result.inserted += 1
        try {
          // ignoreDuplicates: a job sighted again must not duplicate its
          // queue row (unique(job_id) was throwing and being swallowed).
          // Failed rows that are re-sighted get one automatic retry.
          await supabase.from('ai_processing_queue').upsert(
            { job_id: data[0].id, status: 'pending', priority: existing ? 0 : 10 },
            { onConflict: 'job_id', ignoreDuplicates: true },
          )
          await supabase.from('ai_processing_queue')
            .update({ status: 'pending', error: null })
            .eq('job_id', data[0].id)
            .eq('status', 'failed')
          // [PHASE-4D] Material source change -> force prompt re-verification.
          // Only fires when a PRIOR hash is known and differs; a first sighting
          // or NULL prior hash never triggers extra AI (it just records the hash).
          if (existing?.content_hash && existing.content_hash !== newContentHash) {
            await supabase.from('ai_processing_queue').upsert({
              job_id: data[0].id,
              status: 'pending',
              priority: 15, // above new (10) and refresh (0) so changed content re-verifies soon
              attempts: 0,
              error: 'Material source change detected — re-verification scheduled',
              started_at: null,
              completed_at: null,
              next_retry_at: new Date().toISOString(),
            }, { onConflict: 'job_id' })
          }
        } catch {}
      }
      else result.skipped += 1
    }

    result.ok = true
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e)
  }

  if (supabase) {
    try {
      await supabase
        .from('ingest_runs')
        .insert({
          source: result.source,
          ok: result.ok,
          fetched: result.fetched,
          inserted: result.inserted,
          skipped: result.skipped,
          rejected: result.rejected,
          error: result.error ?? null,
        })
    } catch (e) {
      // A failed run-log insert must never abort the source loop; the row is
      // observability, not the work itself.
      console.error(`[ingest] run-log insert failed for ${result.source}:`, e instanceof Error ? e.message : e)
    }
  }

  return result
}

export async function runRemoteBoards(concurrency = 2): Promise<SourceResult[]> {
  let supabase: Awaited<ReturnType<typeof createServiceClient>>
  try {
    supabase = createServiceClient()
  } catch (e) {
    // Same failure shape as runSource: a client-construction error must not
    // abort the whole tier-1 run before the ATS half has reported.
    return [{
      source: 'remote-boards:unavailable',
      ok: false,
      fetched: 0,
      inserted: 0,
      skipped: 0,
      rejected: 0,
      error: `service client unavailable: ${e instanceof Error ? e.message : String(e)}`,
    }]
  }
  // [STABILIZATION] Source learning applies to remote boards too: sources
  // with crawl_priority=0 (measured low Africa-eligibility / high rejection)
  // are skipped entirely.
  const zeroPriority = new Set<string>()
  try {
    const { data: srcIntel } = await supabase
      .from('source_intelligence')
      .select('source, crawl_priority')
    for (const r of (srcIntel || []) as any[]) {
      if (r.crawl_priority === 0) zeroPriority.add(String(r.source))
    }
  } catch {}
  const enabled = REMOTE_BOARD_SOURCES.filter(s => s.enabled && !zeroPriority.has(s.id))
  if (zeroPriority.size > 0) {
    console.log(`[ingest] remote boards skipped by learning: ${Array.from(zeroPriority).join(', ')}`)
  }
  const results: SourceResult[] = []
  for (let i = 0; i < enabled.length; i += concurrency) {
    const chunk = enabled.slice(i, i + concurrency)
    const chunkResults = await Promise.all(chunk.map(runRemoteBoard))
    results.push(...chunkResults)
  }
  return results
}

// ========== Bounded execution: one source, or one connector family ==========
//
// The recovery runbook required a genuine single-source probe. Before this,
// `/api/ingest/run?source=...` did not exist, and the default `tier=1` ran every
// Tier 1 source — so an operator asking for one source silently got all of
// them. These helpers make the narrow request real, and are deliberately built
// on the SAME per-source workers (`runSource`, `runRemoteBoard`,
// `fetchRemoteBoardWithRetry`) so a single-source run is not a second,
// divergent code path.

/** `ats:slug` keys for every configured ATS connector. */
export function listAtsSourceKeys(): string[] {
  return INGEST_SOURCES.map((s) => `${s.ats}:${s.slug}`)
}

/** Source ids for every configured remote board (`remoteok:api`, …). */
export function listRemoteBoardKeys(): string[] {
  return REMOTE_BOARD_SOURCES.map((s) => s.id)
}

export function listAllSourceKeys(): string[] {
  return [...listAtsSourceKeys(), ...listRemoteBoardKeys()]
}

export function findAtsSource(key: string): IngestSource | undefined {
  return INGEST_SOURCES.find((s) => `${s.ats}:${s.slug}` === key)
}

export function findRemoteBoard(key: string): RemoteBoardSource | undefined {
  return REMOTE_BOARD_SOURCES.find((s) => s.id === key)
}

function notFoundResult(key: string): SourceResult {
  return {
    source: key,
    ok: false,
    fetched: 0,
    inserted: 0,
    skipped: 0,
    rejected: 0,
    error: `source_not_found: ${key}`,
  }
}

/**
 * Run exactly one source. Resolves the key against the ATS catalogue first,
 * then remote boards. An unknown key returns a single failed `SourceResult`
 * and contacts nothing — it never degrades into a wider run.
 */
export async function runOneSource(key: string): Promise<SourceResult[]> {
  const atsSource = findAtsSource(key)
  if (atsSource) return [await runSource(atsSource)]
  const board = findRemoteBoard(key)
  if (board) {
    if (!board.enabled) {
      return [{ ...notFoundResult(key), error: `source_disabled: ${key}` }]
    }
    return [await runRemoteBoard(board as any)]
  }
  return [notFoundResult(key)]
}

/** Run every configured connector for one ATS family (e.g. `greenhouse`). */
export async function runAtsFamily(ats: string): Promise<SourceResult[]> {
  const members = INGEST_SOURCES.filter((s) => s.ats === ats)
  if (members.length === 0) return [notFoundResult(`ats:${ats}`)]
  const results: SourceResult[] = []
  const concurrency = 4
  for (let i = 0; i < members.length; i += concurrency) {
    const chunk = members.slice(i, i + concurrency)
    results.push(...(await Promise.all(chunk.map(runSource))))
  }
  return results
}

export async function runAllTier1(): Promise<SourceResult[]> {
  console.log('[acquisition] Starting Tier 1: ATS + Remote Boards')
  const [atsResults, remoteResults] = await Promise.all([
    runAllSources(),
    runRemoteBoards(),
  ])
  // [STABILIZATION] Refresh learning after every full run so the next run's
  // gates (company rejection, source crawl priority) use fresh measurements.
  try {
    const { refreshCompanyIntelligence, refreshSourceIntelligence } = await import('@/lib/ai/admission')
    await Promise.all([refreshCompanyIntelligence(), refreshSourceIntelligence()])
  } catch (e) {
    console.log('[ingest] learning refresh failed:', e instanceof Error ? e.message.slice(0, 150) : String(e))
  }
  return [...atsResults, ...remoteResults]
}
