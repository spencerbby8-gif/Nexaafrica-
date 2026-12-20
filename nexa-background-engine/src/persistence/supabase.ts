/**
 * Supabase persistence for the background Worker (Stage 3).
 *
 * Design constraints this file is written to satisfy:
 *
 * 1. NO parallel schema. Every write targets a table the app already owns
 *    (`jobs`, `ai_processing_queue`, `ingest_runs`). No new tables, no shadow
 *    copies, no Worker-specific columns.
 * 2. NO re-implementation of app semantics. The row shape, the conflict targets
 *    (`source,source_id` on jobs, `job_id` on the queue) and the inserted /
 *    skipped / rejected accounting are taken verbatim from
 *    `lib/ingest/run.ts` in the Next.js app, which remains the reference.
 * 3. BOUNDED external subrequests. Postgres over PostgREST is an *external*
 *    subrequest on the Free plan (50 per Workflow instance), so every request
 *    goes through this client and is counted. A run that would exceed its
 *    budget fails fast and loudly rather than being silently truncated by the
 *    platform mid-write, which is the worst possible place to be cut off.
 * 4. IDEMPOTENT. `ingest_runs` has no natural key, so the row's `id` is derived
 *    deterministically from (source, instanceId). A Workflow step retried by the
 *    platform re-issues the same primary key and is ignored instead of adding a
 *    second audit row.
 * 5. TRUST COLUMNS ARE NOT GUESSED. The app computes trust via
 *    `lib/trust/engine.ts` (1,037 lines, 12 signals). That logic is deliberately
 *    NOT duplicated here — duplicating it creates a second, drifting scoring
 *    implementation, which is exactly what the brief forbids. Instead trust is
 *    supplied by an injected provider; when none is configured the Writer
 *    refuses to write trust columns at all (they keep their existing values) and
 *    the run is marked as such. See `TrustProvider`.
 */

import { sha256HexBytes } from "../ingest/sha256";
import { jobsSourceFor } from "./source-vocabulary";
import { buildJobSlug, resolveSlugs, slugOwnershipKey } from "../ingest/slug";
import type { NormalizedJob } from "../ingest/normalize";
import type { JobIntelligence } from "../ingest/intelligence";

// ── Config ───────────────────────────────────────────────────────────────────

export interface SupabasePersistenceConfig {
  /** e.g. https://<ref>.supabase.co — no trailing slash. */
  url: string;
  /** service_role JWT. Never logged, never returned in an error message. */
  serviceRoleKey: string;
  /** Hard cap on PostgREST requests for one run. */
  maxRequests: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class PersistenceBudgetError extends Error {
  readonly kind = "persistence_budget" as const;
  constructor(message: string) {
    super(message);
    this.name = "PersistenceBudgetError";
  }
}

export class PersistenceError extends Error {
  readonly kind = "persistence" as const;
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "PersistenceError";
    this.status = status;
  }
}

/** Redact anything that could carry a credential before it reaches a log. */
export function sanitizeErrorBody(body: string): string {
  return body
    .replace(/eyJ[A-Za-z0-9_-]{8,}[.A-Za-z0-9_-]*/g, "[redacted-jwt]")
    .replace(/(service_role|apikey|authorization)["'\s:=]+[^,"'}\s]+/gi, "$1:[redacted]")
    .slice(0, 400);
}

// ── Pure row builders (unit-testable, no I/O) ────────────────────────────────

/**
 * Deterministic UUIDv5-style id, using the project's pure SHA-256 rather than
 * crypto.subtle so it is awaitable-free and identical across runtimes.
 */
export function deterministicRunId(namespace: string, ...parts: string[]): string {
  // Joined on U+0000. The separator is load-bearing: without it the arguments
  // ablate into each other, so ("ab","c") and ("a","bc") would derive the same id
  // and a retried step could collide with an unrelated run. It is written as an
  // escape rather than a raw byte on purpose — a literal NUL in the source made
  // this file "binary" to grep/diff and easy to delete by accident.
  const NUL = "\u0000";
  const hex = sha256HexBytes(
    new TextEncoder().encode([namespace, ...parts].join(NUL)),
  ).slice(0, 32);
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    variant + hex.slice(18, 20),
    hex.slice(20, 32),
  ].join("-");
}

/** Minimal projection of the rows that currently own a base slug. */
export interface SlugOwnerRow {
  slug: string;
  source: string;
  source_id: string;
}

export interface ExistingJobRow {
  slug?: string;
  /** Needed to re-emit created_at unchanged: see the PGRST102 note in buildJobWritePlan. */
  created_at?: string | null;
  posted_at?: string | null;
  expires_at?: string | null;
  materially_changed_at?: string | null;
  id: string;
  source_id: string;
  first_seen_at: string | null;
  refresh_count: number | null;
  content_hash: string | null;
}

export interface PersistJobInput {
  job: NormalizedJob;
  slug: string;
  content_hash: string;
  intelligence: JobIntelligence;
}

export type JobOutcome = "inserted" | "refreshed" | "materially_changed";

export interface JobWritePlan {
  row: Record<string, unknown>;
  existing: ExistingJobRow | null;
  outcome: JobOutcome;
  /** App parity: new job -> priority 10, re-sighted -> 0. */
  queuePriority: number;
  /** Only true when a PRIOR hash is known and differs. */
  materialChange: boolean;
}

/**
 * Build the `jobs` upsert payload exactly as `lib/ingest/run.ts` does.
 *
 * Note what is deliberately absent: `id` (DB default), `trust_*` / `is_flagged`
 * / `flagged_reason` (owned by the app's trust engine — see TrustProvider), and
 * `duplicate_of` / `evidence_state` (written by other app paths).
 */
export function buildJobWritePlan(
  input: PersistJobInput,
  existing: ExistingJobRow | null,
  nowIso: string,
  trust?: TrustFields | null,
): JobWritePlan {
  const { job, slug, content_hash, intelligence } = input;
  const s = intelligence.salary;
  const posted = existing?.posted_at && existing.posted_at !== existing.created_at
    ? existing.posted_at : job.posted_at ?? existing?.posted_at ?? null;
  const expires = job.expires_at ?? existing?.expires_at ?? null;
  // Match deactivate_stale_jobs(60,14); seeing a record again does not
  // reset the original provider date or override an explicit expiration.
  const now = Date.parse(nowIso);
  const active = (!expires || Date.parse(expires) > now) &&
    (!posted || Date.parse(posted) >= now - 60 * 86400000);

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
    // Intelligence columns come from the SAME engine the app uses
    // (`src/ingest/intelligence.ts` is a port of lib/intelligence.ts).
    salary_range: job.salary_range ?? null,
    salary_min: s?.min ?? null,
    salary_max: s?.max ?? null,
    salary_currency: s?.currency ?? null,
    salary_period: s?.period ?? null,
    employment_type: job.source === 'himalayas' || job.source === 'weworkremotely'
      ? job.employment_type : intelligence.employment_type,
    intelligence,
    tags: job.tags,
    is_remote: job.is_remote,
    is_open_to_africa: job.is_open_to_africa,
    // jobs.eligibility is TEXT with default 'unknown'. A NormalizedJob carries a
    // string union, so pass it straight through; object-shaped eligibility is the
    // shape that produced the historic `job.eligibility must be object` failures.
    eligibility: job.eligibility,
    source: job.source,
    source_id: job.source_id,
    expires_at: expires,
    is_active: active,
    last_seen_at: nowIso,
    last_refreshed_at: nowIso,
    refresh_count: existing ? (existing.refresh_count || 0) + 1 : 1,
    first_seen_at: existing?.first_seen_at || nowIso,
    content_hash,
    materially_changed_at:
      existing?.content_hash && existing.content_hash !== content_hash ? nowIso : existing?.materially_changed_at ?? null,
    // POSTED_AT and CREATED_AT must always be present. PostgREST rejects a JSON
    // array whose objects do not all carry the same keys (PGRST102 'All object keys
    // must match'), so a conditional key makes an upsert fail for the WHOLE batch —
    // including the rows that had it. Found by running the real path against a real
    // PostgREST, invisible to the mock client. created_at keeps the existing value so
    // merge-duplicates cannot reset a job's original date; it is not omitted.
    posted_at: posted,
    created_at: existing?.created_at ?? nowIso,
  };
  // Only include trust when a provider actually computed it. Never invent it.
  if (trust) Object.assign(row, trust);

  const materialChange = Boolean(
    existing?.content_hash && existing.content_hash !== content_hash,
  );

  return {
    row,
    existing,
    outcome: !existing ? "inserted" : materialChange ? "materially_changed" : "refreshed",
    queuePriority: existing ? 0 : 10,
    materialChange,
  };
}

export interface TrustFields {
  trust_score: number | null;
  trust_confidence: string;
  trust_signals: unknown;
  trust_version: number;
  is_flagged: boolean;
  flagged_reason: string | null;
}

/**
 * Implemented in app-land (or by a future shared package) and injected here.
 * Returning null means "do not touch the trust columns for this job".
 */
export type TrustProvider = (job: NormalizedJob) => TrustFields | null;

export interface QueuePlan {
  job_id: string;
  status: "pending";
  priority: number;
}

export interface MaterialChangeQueuePlan {
  job_id: string;
  status: "pending";
  priority: 15;
  attempts: 0;
  error: string;
  started_at: null;
  completed_at: null;
  next_retry_at: string;
}

/** Mirrors `ai_processing_queue` upsert with `ignoreDuplicates: true`. */
export function buildQueueUpsert(plan: JobWritePlan, jobId: string): QueuePlan {
  return { job_id: jobId, status: "pending", priority: plan.queuePriority };
}

/**
 * Mirrors the app's Phase-4D forced re-verification. `next_retry_at` is set to
 * now() so the row is immediately eligible — and, critically, a claim path that
 * honours next_retry_at will still see it as due.
 */
export function buildMaterialChangeQueue(
  jobId: string,
  nowIso: string,
): MaterialChangeQueuePlan {
  return {
    job_id: jobId,
    status: "pending",
    priority: 15,
    attempts: 0,
    error: "Material source change detected — re-verification scheduled",
    started_at: null,
    completed_at: null,
    next_retry_at: nowIso,
  };
}

export interface IngestRunCounts {
  updated?: number;
  unaccounted?: number;
  fetched: number;
  inserted: number;
  skipped: number;
  rejected: number;
  truncated: number;
  cap: number;
}

export interface IngestRunRow {
  updated?: number;
  unaccounted?: number;
  id: string;
  source: string;
  ok: boolean;
  fetched: number;
  inserted: number;
  skipped: number;
  rejected: number;
  error: string | null;
  ran_at: string;
}

/**
 * `ingest_runs` has no unique key, so idempotency comes from a deterministic
 * primary key. `source` keeps the app's label format (e.g. `remotive:api` for
 * ATS sources, bare `weworkremotely:rss` for remote boards) so Worker-written
 * rows are indistinguishable from app-written ones in the existing dashboards.
 */
export function buildIngestRunRow(
  source: string,
  instanceId: string,
  counts: IngestRunCounts,
  ranAt: string,
  error: string | null = null,
): IngestRunRow {
  return {
    id: deterministicRunId("nexa-ingest-run", source, instanceId),
    source,
    ok: error === null && (counts.unaccounted ?? 0) === 0,
    ...(counts.updated !== undefined ? { updated: counts.updated, unaccounted: counts.unaccounted } : {}),
    fetched: counts.fetched,
    inserted: counts.inserted,
    skipped: counts.skipped,
    rejected: counts.rejected,
    error,
    ran_at: ranAt,
  };
}

// ── PostgREST client ─────────────────────────────────────────────────────────

export interface PostgrestQuery {
  select?: string;
  filters?: Record<string, string>;
  /** PostgREST `in.(...)` filter, value-escaped. */
  in?: { column: string; values: string[] };
  order?: string;
  limit?: number;
}

export interface WriteOptions {
  onConflict?: string;
  /** `ignoreDuplicates` maps to Prefer: resolution=ignore-duplicates. */
  ignoreDuplicates?: boolean;
  /** Ask for the written rows back, so inserted vs skipped can be counted. */
  returnRepresentation?: boolean;
}

export type JsonPayload = object;

export interface RestClient {
  readonly requests: number;
  /**
   * Guarantee room for `n` more requests, even if the run has already spent its
   * budget. Used ONLY for the ingest_runs audit row: the first staging run proved
   * that a starved budget refuses exactly the write you cannot afford to lose,
   * leaving a failed ingest with no record that it ever happened (the same silent
   * pipeline failure the app's 2026-12-12 recovery sprint was about).
   */
  reserve(n: number): void;
  select<T>(table: string, q: PostgrestQuery): Promise<T[]>;
  upsert<T>(table: string, rows: JsonPayload[], o: WriteOptions): Promise<T[]>;
  insert<T>(table: string, rows: JsonPayload[], o: WriteOptions): Promise<T[]>;
  rpc<T>(fn: string, args: Record<string, unknown>): Promise<T>;
}

function preferHeader(o: WriteOptions): string {
  const parts: string[] = [];
  if (o.returnRepresentation !== false) parts.push("return=representation");
  if (o.ignoreDuplicates) parts.push("resolution=ignore-duplicates");
  else parts.push("resolution=merge-duplicates");
  return parts.join(",");
}

export function createRestClient(cfg: SupabasePersistenceConfig): RestClient & { restoreRequests(n: number): void } {
  if (!cfg.url) throw new PersistenceError("SUPABASE_URL is not configured");
  if (!cfg.serviceRoleKey) throw new PersistenceError("SUPABASE_SERVICE_ROLE_KEY is not configured");
  const base = cfg.url.replace(/\/+$/, "");
  const doFetch = cfg.fetchImpl ?? fetch;
  let requests = 0;
  // Mutable so the audit write can be reserved below; the configured value stays the
  // ceiling for everything else.
  let ceiling = Math.max(1, cfg.maxRequests);

  async function call<T>(
    path: string,
    init: RequestInit,
  ): Promise<{ data: T; status: number; errorText: string | null }> {
    if (requests >= ceiling) {
      throw new PersistenceBudgetError(
        `PostgREST request budget exhausted (${ceiling}); aborting before an unbounded write`,
      );
    }
    requests++;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs ?? 10_000);
    try {
      const res = await doFetch(`${base}${path}`, {
        ...init,
        signal: ctrl.signal,
        redirect: "manual",
        headers: {
          apikey: cfg.serviceRoleKey,
          Authorization: `Bearer ${cfg.serviceRoleKey}`,
          "Content-Type": "application/json",
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      const text = await res.text();
      if (!res.ok) {
        return { data: text as unknown as T, status: res.status, errorText: sanitizeErrorBody(text) || `HTTP ${res.status}` };
      }
      return { data: (text ? JSON.parse(text) : null) as T, status: res.status, errorText: null };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new PersistenceError(`PostgREST request failed: ${msg.slice(0, 200)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get requests() {
      return requests;
    },

    restoreRequests(n: number) {
      // Replayed Cloudflare steps return cached results without calling this client.
      requests = Math.max(requests, n);
    },

    reserve(n: number) {
      ceiling = Math.max(ceiling, requests + Math.max(1, n));
    },

    async select<T>(table: string, q: PostgrestQuery): Promise<T[]> {
      const params = new URLSearchParams();
      if (q.select) params.set("select", q.select);
      for (const [k, v] of Object.entries(q.filters ?? {})) params.set(k, v);
      if (q.in) {
        if (!q.in.values.length) return [];
        // URL decoding happens before PostgREST parses list separators.
        const values = q.in.values.map((v) => /^[a-zA-Z0-9_-]+$/.test(v)
          ? v : `"${v.replace(/["\\]/g, "\\$&")}"`);
        params.set(q.in.column, `in.(${values.join(",")})`);
      }
      if (q.order) params.set("order", q.order);
      if (q.limit) params.set("limit", String(q.limit));
      const qs = params.toString();
      const r = await call<T[]>(`/rest/v1/${table}${qs ? `?${qs}` : ""}`, { method: "GET" });
      if (r.errorText) throw new PersistenceError(`select ${table} → ${r.errorText}`, r.status);
      return Array.isArray(r.data) ? r.data : [];
    },

    async upsert<T>(table: string, rows: JsonPayload[], o: WriteOptions) {
      const params = new URLSearchParams();
      if (o.onConflict) params.set("on_conflict", o.onConflict);
      const r = await call<T[]>(
        `/rest/v1/${table}?${params.toString()}`,
        {
          method: "POST",
          headers: { Prefer: preferHeader(o) },
          body: JSON.stringify(rows),
        },
      );
      if (r.errorText) throw new PersistenceError(`upsert ${table} → ${r.errorText}`, r.status);
      if (!o.returnRepresentation) return [] as T[];
      return Array.isArray(r.data) ? r.data : [];
    },

    async insert<T>(table: string, rows: JsonPayload[], o: WriteOptions) {
      const r = await call<T[]>(`/rest/v1/${table}`, {
        method: "POST",
        headers: { Prefer: preferHeader(o) },
        body: JSON.stringify(rows),
      });
      if (r.errorText) throw new PersistenceError(`insert ${table} → ${r.errorText}`, r.status);
      return Array.isArray(r.data) ? r.data : [];
    },

    async rpc<T>(fn: string, args: Record<string, unknown>) {
      const r = await call<T>(`/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });
      if (r.errorText) throw new PersistenceError(`rpc ${fn} → ${r.errorText}`, r.status);
      return r.data;
    },
  };
}

/**
 * Group rows so every request carries one uniform object shape.
 *
 * PostgREST requires all objects in a POST array to have identical keys; mixing a
 * row that has `trust_score` with one that does not would 400 the entire batch.
 * buildJobWritePlan now emits a fixed set for the common columns, but a per-job
 * TrustProvider can still return fields for some rows and null for others, so the
 * batching is keyed on the actual signature. Cost: at most a few extra requests,
 * tracked against the same budget as everything else.
 */
export function batchByRowShape<T extends { plan: { row: Record<string, unknown> } }>(
  items: T[],
  batchSize: number,
): T[][] {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const sig = Object.keys(it.plan.row).sort().join("|");
    const g = groups.get(sig);
    if (g) g.push(it);
    else groups.set(sig, [it]);
  }
  const out: T[][] = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.length; i += batchSize) out.push(g.slice(i, i + batchSize));
  }
  return out;
}

// ── The Writer ───────────────────────────────────────────────────────────────

export interface PersistResult {
  /**
   * App-parity counter: rows the upsert accepted. `lib/ingest/run.ts` increments
   * `result.inserted` whenever the upsert returns a row, i.e. for BOTH genuinely
   * new jobs and refreshed ones. Use this value for `ingest_runs.inserted` so a
   * Worker-written audit row means the same thing as an app-written one.
   */
  persisted: number;
  /** Split of `persisted`: no prior row existed. */
  inserted: number;
  /** Split of `persisted`: prior row existed, identical content_hash. */
  refreshed: number;
  /** Split of `persisted`: prior row existed, different content_hash. */
  materiallyChanged: number;
  rejected: number;
  /** Jobs whose queue row was created/reset. */
  enqueued: number;
  /**
   * Duplicate (source, source_id) pairs found inside a SINGLE batch, collapsed before the
   * upsert. NOT an ingest_runs column, purely a diagnostic. Feeds contain their own
   * repeats (the live himalayas feed does), and an uncollapsed duplicate makes Postgres
   * raise 21000 for the WHOLE statement, taking every valid row in that batch with it.
   */
  dedupedInBatch: number;
  /** Rows lost to a unique-constraint conflict (jobs_slug_key / 21000), counted per row. */
  conflicts: number;
  /**
   * Jobs whose slug was rewritten with a deterministic disambiguating suffix because a
   * DIFFERENT job in the same batch produced the same buildJobSlug output. Purely a
   * diagnostic, not an ingest_runs column. Every increment here is a job that would otherwise
   * have been rejected on jobs_slug_key — it counts recovered rows, not lost ones.
   */
  slugsDisambiguated: number;
  /** Text of the last conflict, for logging. NOT ingest_runs.error: see below. */
  conflictNote: string | null;
  requests: number;
  /** True when trust columns were left untouched because no provider was wired. */
  trustSkipped: boolean;
}

/** Only acknowledged chunks are counted. An interrupted request is not evidence of rollback. */
export class PartialPersistenceError extends Error {
  constructor(cause: unknown, readonly acknowledged: Readonly<PersistResult>) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "PartialPersistenceError";
  }
}

export type Receipt = {
  ordinal: number; sourceId: string; contentHash: string;
  state: 'not_attempted' | 'unknown' | 'duplicate' | 'invalid' | 'conflict' | 'acknowledged' | 'read_back';
  planned?: JobOutcome; jobId?: string; queueSubmitted?: boolean;
};
export function initialReceipts(items: Pick<PersistJobInput, 'job'|'content_hash'>[]): Receipt[] {
  return items.map((item,ordinal)=>({ordinal, sourceId:item.job.source_id, contentHash:item.content_hash, state:'not_attempted'}));
}
export interface PersistOptions {
  receipts?: Receipt[];
  /** Rows per PostgREST request. Larger = fewer subrequests, bigger payload. */
  batchSize?: number;
  nowIso?: string;
}

/**
 * Persist one slice's normalised jobs, preserving the app's dedup + queue rules.
 *
 * Request budget per slice of N jobs at batchSize B:
 *   1 (existing lookup) + ceil(N/B) (jobs upsert) + ceil(N/B) (queue) + optional
 *   material-change queue updates. Nothing scales with the whole feed.
 */
export async function persistJobs(
  client: RestClient,
  sourceLabel: string,
  inputs: PersistJobInput[],
  opts: PersistOptions = {},
  trustProvider?: TrustProvider,
): Promise<PersistResult> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const batchSize = opts.batchSize ?? 50;
  const out: PersistResult = {
    persisted: 0,
    inserted: 0,
    refreshed: 0,
    materiallyChanged: 0,
    rejected: 0,
    enqueued: 0,
    dedupedInBatch: 0,
    slugsDisambiguated: 0,
    conflicts: 0,
    conflictNote: null,
    requests: client.requests,
    trustSkipped: !trustProvider,
  };
  if (inputs.length === 0) return out;

  // 1. Dedup lookup. Scoped by `source` = the FAMILY (jobs.source vocabulary),
  //    never by the ingest_runs label — the two are different namespaces and the
  //    unique constraint is on (source, source_id). See source-vocabulary.ts.
  const ids = inputs.map((i) => i.job.source_id);
  const family = jobsSourceFor(inputs);
  const existingRows = await client.select<ExistingJobRow>("jobs", {
    select: "id,slug,source_id,first_seen_at,refresh_count,content_hash,created_at,posted_at,expires_at,materially_changed_at",
    filters: { source: `eq.${family}` },
    in: { column: "source_id", values: ids },
  });
  const existingMap = new Map(existingRows.map((r) => [r.source_id, r]));

  const receipts = opts.receipts ?? initialReceipts(inputs);
  const plans: { plan: JobWritePlan; input: PersistJobInput; receipt: Receipt }[] = [];
  for (const [index,input] of inputs.entries()) {
    const receipt = receipts[index];
    const existing = existingMap.get(input.job.source_id) ?? null;
    try {
      const trust = trustProvider ? trustProvider(input.job) : null;
      plans.push({ plan: buildJobWritePlan(input, existing, nowIso, trust), input, receipt });
    } catch {
      receipt.state = 'invalid';
      // A provider that throws for one job must not abort the slice.
      out.rejected += 1;
    }
  }

  // 2. Collapse duplicate (source, source_id) inside this batch.
  //    Found by a real himalayas run: the feed returns the same listing twice in one
  //    page, and Postgres raises 21000 ("ON CONFLICT DO UPDATE command cannot affect row
  //    a second time") for the WHOLE statement — one duplicate cost the slice every job
  //    in it. Keeping the last occurrence matches "most recent sighting wins".
  const uniquePlans: typeof plans = [];
  const seenKey = new Set<string>();
  for (let i = plans.length - 1; i >= 0; i--) {
    const key = `${plans[i].plan.row.source}\u0000${plans[i].input.job.source_id}`;
    if (seenKey.has(key)) {
      plans[i].receipt.state = 'duplicate';
      out.dedupedInBatch += 1;
      continue;
    }
    seenKey.add(key);
    uniquePlans.unshift(plans[i]);
  }

  // 2b. Give two DIFFERENT jobs in this batch different slugs.
  //
  //     `jobs.slug` is `text not null unique`, and buildJobSlug(title, company, country) is
  //     not injective, so this batch can be internally inconsistent before it ever reaches
  //     the database. Left to step 3, an internal collision costs a whole failed statement
  //     and then a rejected row; here it costs nothing, because the two listings are visible
  //     to each other. resolveSlugs keeps the plain readable slug for every job that does not
  //     collide (so existing slugs and URLs are untouched) and appends a deterministic hash
  //     of (title, company, country, apply_url) only where a different job claims the same
  //     base — see src/ingest/slug.ts for why a hash and not a -2/-3 counter.
  //
  //     Cross-run collisions ARE handled: the `slugOwners` probe below asks the database which
  //     of these base slugs are already taken and by which (source, source_id). That query is
  //     what the first version of this fix was missing — the integration test caught it, landing
  //     1 of 2 clones of an already-persisted job. Only the reject-and-continue path in step 3
  //     remains for the case the probe cannot see: the SAME disambiguated slug claimed by a row
  //     this batch cannot identify (a concurrent writer inserting between the probe and the
  //     upsert), which is rare, self-healing on the next run, and still matches the app.
  // The ownership probe: which of these base slugs are ALREADY taken, and by whom. One extra
  // request per slice, against a set the caller already fetches (the dedup lookup is a request
  // too). `prefer: return=minimal` is not used because PostgREST must return rows, not a count.
  const bases = [...new Set(uniquePlans.map((c) => buildJobSlug(c.input.job.title, c.input.job.company, c.input.job.country)))];
  const slugOwners = new Map<string, string>();
  if (bases.length > 0) {
    const taken = await client.select<SlugOwnerRow>("jobs", {
      select: "slug,source,source_id",
      in: { column: "slug", values: bases },
    });
    for (const r of taken) slugOwners.set(r.slug, slugOwnershipKey(r.source, r.source_id));
  }

  const resolved = resolveSlugs(
    uniquePlans.map((c) => ({
      title: c.input.job.title,
      company: c.input.job.company,
      country: c.input.job.country,
      apply_url: c.input.job.apply_url,
      source: String(c.plan.row.source ?? ""),
      source_id: c.input.job.source_id,
    })),
    slugOwners,
    new Map(existingRows.filter((r) => r.slug).map((r) => [slugOwnershipKey(family, r.source_id), r.slug!])),
  );
  for (let i = 0; i < uniquePlans.length; i++) {
    const next = resolved.get(i);
    if (next && next !== uniquePlans[i].plan.row.slug) {
      uniquePlans[i].plan.row.slug = next;
      out.slugsDisambiguated += 1;
    }
  }

  // 3. Upsert against the real constraint UNIQUE NULLS NOT DISTINCT (source, source_id),
  //    degrading to per-row writes when a batch fails on a constraint.
  //
  //    Why degradation is required and not optional: an upsert of 50 rows is ONE
  //    statement, so a single row violating a DIFFERENT unique index — jobs_slug_key —
  //    fails all 50. Observed on a real greenhouse run: `Key (slug)=
  //    (customer-engineering-manager-cloudflare-worldwide) already exists`, because
  //    buildJobSlug(title, company, country) is not unique across two different listings
  //    with the same title/company/country. The application's own ingest writes one row
  //    per request and does `result.rejected += 1; continue` (lib/ingest/run.ts:373-377),
  //    so it loses only the colliding job. Bisecting reproduces that per-row outcome
  //    while keeping batch cost for the normal case. A row that still fails alone is
  //    counted rejected — same as the app — and the run continues.
  let lastWriteError: string | null = null;
  const landed: typeof plans = [];
  const isConflict = (m: string) => /23505|21000|duplicate key value|cannot affect row/i.test(m);

  const writeChunk = async (chunk: typeof plans): Promise<void> => {
    if (chunk.length === 0) return;
    try {
      for (const item of chunk) item.receipt.state = 'unknown';
      await client.upsert<{ id: string }>(
        "jobs",
        chunk.map((c) => c.plan.row as JsonPayload),
        { onConflict: "source,source_id", returnRepresentation: false },
      );
      // Counted from the dedup plan, which is authoritative for intent: a row with
      // no prior match is an insert, a match with a different hash is a material
      // change, anything else is a refresh (the app counts all three as "inserted"
      // because its upsert returns a row; `persisted` below keeps that parity).
      for (const c of chunk) {
        c.receipt.state = 'acknowledged';
        c.receipt.planned = c.plan.outcome;
        out.persisted += 1;
        if (c.plan.outcome === "inserted") out.inserted += 1;
        else if (c.plan.outcome === "materially_changed") out.materiallyChanged += 1;
        else out.refreshed += 1;
      }
      landed.push(...chunk);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (chunk.length > 1 && isConflict(msg)) {
        lastWriteError = msg.slice(0, 200);
        const mid = Math.ceil(chunk.length / 2);
        await writeChunk(chunk.slice(0, mid));
        await writeChunk(chunk.slice(mid));
        return;
      }
      if (chunk.length === 1 && isConflict(msg)) {
        lastWriteError = msg.slice(0, 200);
        out.rejected += 1;   // parity with the app's `rejected += 1; continue`
        chunk[0].receipt.state = 'conflict';
        out.conflicts += 1;
        return;
      }
      throw e;              // budget / auth / network: abort the slice as before
    }
  };

  try {
    for (const chunk of batchByRowShape(uniquePlans, batchSize)) {
      await writeChunk(chunk);
    }
    if (lastWriteError) out.conflictNote = lastWriteError;
    // Await inside the catch boundary: a later queue failure does not undo job writes.
    return await finalizeQueue(client, family, landed, out, nowIso, batchSize);
  } catch (cause) {
    throw new PartialPersistenceError(cause, { ...out, requests: client.requests });
  }
}

/** Queue upserts, failed-row reset and material-change re-verification. */
async function finalizeQueue(
  client: RestClient,
  family: string,
  plans: { plan: JobWritePlan; input: PersistJobInput; receipt: Receipt }[],
  out: PersistResult,
  nowIso: string,
  batchSize: number,
): Promise<PersistResult> {
  // Resolve ids for the jobs we just wrote (representation may be empty if the
  // server ignored it, so fall back to one keyed lookup).
  const wanted = plans.map((p) => p.input.job.source_id);
  const rows = await client.select<{ id: string; source_id: string }>("jobs", {
    select: "id,source_id",
    // Same family scoping as the dedup lookup: a source_id is only unique WITHIN
    // a source family, so an unscoped lookup could enqueue the wrong job.
    filters: { source: `eq.${family}` },
    in: { column: "source_id", values: wanted },
  });
  const idBySourceId = new Map(rows.map((r) => [r.source_id, r.id]));

  const queueUpserts: QueuePlan[] = [];
  const material: MaterialChangeQueuePlan[] = [];
  for (const { plan, input, receipt } of plans) {
    const jobId = idBySourceId.get(input.job.source_id);
    if (!jobId) {
      throw new Error("Queue lookup incomplete after acknowledged job write");
    }
    receipt.state = 'read_back';
    receipt.jobId = jobId;
    queueUpserts.push(buildQueueUpsert(plan, jobId));
    if (plan.materialChange) material.push(buildMaterialChangeQueue(jobId, nowIso));
  }

  for (let i = 0; i < queueUpserts.length; i += batchSize) {
    const batch = queueUpserts.slice(i, i + batchSize);
    await client.upsert("ai_processing_queue", batch, {
      onConflict: "job_id",
      ignoreDuplicates: true,
      returnRepresentation: false,
    });
    // Acknowledged submissions, not necessarily new queue rows (ignoreDuplicates).
    for (const item of plans.slice(i,i+batch.length)) item.receipt.queueSubmitted = true;
    out.enqueued += batch.length;
  }
  if (material.length > 0) {
    // merge-duplicates here: the app intentionally OVERWRITES the row to force
    // re-verification. Using ignoreDuplicates would silently drop it.
    await client.upsert("ai_processing_queue", material, {
      onConflict: "job_id",
      returnRepresentation: false,
    });
  }

  out.requests = client.requests;
  return out;
}

/** Write the run's audit row. Idempotent across Workflow step retries. */
export async function recordIngestRun(
  client: RestClient,
  row: IngestRunRow,
): Promise<{ created: boolean }> {
  const created = await client.insert<{ id: string }>("ingest_runs", [row], {
    // ingest_runs has only a pkey; conflict on id is the idempotency mechanism.
    onConflict: "id",
    ignoreDuplicates: true,
    returnRepresentation: true,
  });
  return { created: created.length > 0 };
}
