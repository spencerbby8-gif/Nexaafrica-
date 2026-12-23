// Shared parameter / result types for the NEXA background engine.

export interface TestObjectParams {
  /** Prefix for the test object key (sanitized; defaults to "test"). */
  keyPrefix?: string;
  /** Arbitrary JSON-safe payload written into the test object. */
  payload?: Record<string, unknown>;
  /** Override the execution budget (ms) for this instance. */
  executionBudgetMs?: number;
  /** Override the maximum number of steps for this instance. */
  maxSteps?: number;
}

export interface TestObjectResult {
  key: string;
  written: boolean;
  read: boolean;
  deleted: boolean;
  size: number;
  durationMs: number;
  steps: number;
}

// ──────────────────────────────────────────────────────────────────
// Shadow Ingest (B1) — types
// ──────────────────────────────────────────────────────────────────

/** Supported shadow source identifiers (B1). */
export type ShadowSource =
  | "remotive"
  | "remoteok"
  | "himalayas"
  | "wwr-sales"
  | "greenhouse-cloudflare";

export interface ShadowIngestParams {
  continueFrom?: string;
  /** Source identifier — selects the default feed URL and mapper. */
  source: ShadowSource;
  /** Greenhouse board slug (optional, greenhouse sources only). */
  boardSlug?: string;
  /** Greenhouse company name (optional, greenhouse sources only). */
  companyName?: string;
  /** WWR category slug (optional, weworkremotely sources only). */
  wwrCategory?: string;
  /** Override execution budget (ms). */
  executionBudgetMs?: number;
  /** Override max steps. */
  maxSteps?: number;
  /** Override slice limits (optional). */
  sliceLimits?: Record<string, number>;
  /**
   * When true, the raw payload is assumed to already be split into individual
   * item JSON files in R2 (uploaded by an offline pre-processing script).
   * The fetch step reads a manifest instead of fetching the feed, and each
   * slice step reads one item file directly — eliminating the byte-scan
   * overhead. Used for feeds whose individual items exceed the 10 ms CPU
   * per-step limit when combined with the adapter mapping.
   */
  preSplit?: boolean;
  /**
   * R2 key prefix for preSplit items. Defaults to the workflow instance ID.
   * Use this to reuse pre-uploaded items across workflow instances.
   */
  preSplitInstanceId?: string;
}

/** A single shadow-mapped job with all computed fields for parity checking. */
export interface ShadowJobResult {
  /** The normalized job (all fields from the adapter mapper). */
  job: import("./ingest/normalize").NormalizedJob;
  /** content_hash = sha256(title|description_md|location|country|salary_range|is_remote).slice(0,32) */
  content_hash: string;
  /** buildJobSlug(title, company, country) */
  slug: string;
}

export interface ShadowSliceResult {
  /** Absolute byte offset to resume scanning from. */
  nextCursor: number;
  /** True when the entire payload has been scanned. */
  done: boolean;
  /** Payload bytes scanned in this step. */
  scannedBytes: number;
  /** Number of items mapped in this slice. */
  itemCount: number;
  /** Total bytes of mapped items (for sizing). */
  itemBytes: number;
  /** Cloudflare-service subrequests performed in this slice step (deterministic, counted after step success). */
  cfSubrequests: number;
  /** True when this slice dropped items because `maxRecordsPerSource` was reached. */
  capReached: boolean;
  /** PostgREST requests issued by this slice (external subrequests, not CF-service). */
  dbRequests?: number;
  /** Per-slice persistence accounting; absent when persistence is disabled. */
  db?: SliceDbCounters;
}

export interface SliceDbCounters {
  duplicates?: number;
  persisted: number;
  inserted: number;
  refreshed: number;
  materiallyChanged: number;
  rejected: number;
  enqueued: number;
  error: string | null;
}

export interface RunDbSummary {
  /** Post-normalization input scope. Omitted for R2-only runs and legacy summaries. */
  reconciliation?: ReturnType<typeof import('./persistence/reconcile').reconcile>;
  enabled: boolean;
  reason: string;
  requests: number;
  persisted: number;
  inserted: number;
  refreshed: number;
  materiallyChanged: number;
  rejected: number;
  enqueued: number;
  /** True when the ingest_runs audit row was written by this run. */
  runRecorded: boolean;
  /** First error seen, if any; a run with an error is NOT a silent success. */
  error: string | null;
}

export interface ShadowIngestResult {
  /** Outcome of asking the web Worker to publish the new public-cache snapshot. */
  cachePublication?: { published: boolean; generation?: number; status?: number; detail?: string };
  continuation?: {cursor:number; bytes:number; fetchedAt:number};
  source: ShadowSource;
  feedUrl: string;
  feedKind: "json" | "rss";
  instanceId: string;
  /** Total NormalizedJobs produced across all slices. */
  totalItems: number;
  /** The `maxRecordsPerSource` ceiling that applied to this run. */
  recordsCap?: number;
  /** True when records were dropped because the run hit `recordsCap`. */
  truncatedByRecordCap?: boolean;
  pausedForRequestBudget?: boolean;
  /** Wrangler var BUILD_ID at the time the summary was produced. */
  buildId?: string;
  /** BUILD_ID observed when the run's fetch step completed. */
  startBuildId?: string;
  /**
   * True when a deploy swapped the Worker code underneath this instance mid-run.
   * Cloudflare Workflows are not version-pinned, so counters from such a run are
   * a mixture of two code versions and must not be used as evidence.
   */
  codeChangedMidRun?: boolean;
  /** Supabase write summary; absent on a run that predates the integration. */
  supabase?: RunDbSummary;
  /** Total raw payload bytes scanned. */
  totalScannedBytes: number;
  /** Number of scan slice steps executed. */
  sliceCount: number;
  /** Total workflow steps executed (fetch + slices + summary). */
  totalSteps: number;
  /** External (non-Cloudflare) subrequests used. */
  externalSubrequests: number;
  /** Cloudflare-service subrequests (R2 put/get) from successful step attempts — deterministic, no local JS work counted. */
  cfSubrequests: number;
  /** Total physical R2 operations including those from failed step attempts that were retried. May exceed cfSubrequests if retries occurred. */
  cfSubrequestsPhysical: number;
  /** Maximum Cloudflare-service subrequests in any single step (per-step peak, reported separately from cumulative total). */
  maxCfSubrequestsPerStep: number;
  /** Per-step wall-clock timings (ms) for CPU compliance evidence. */
  stepTimings: StepTiming[];
  /** R2 key for the raw payload. */
  rawR2Key: string;
  /** R2 key for the summary. */
  summaryR2Key: string;
  /** Wall-clock duration of the workflow run (ms, best-effort). */
  durationMs: number;
}

/** Per-step timing record for Cloudflare CPU compliance evidence. */
export interface StepTiming {
  /** Step name (e.g. "fetch-feed", "scan-slice-1", "write-summary"). */
  name: string;
  /** Wall-clock time in ms (best-effort; actual CPU is measured by Cloudflare telemetry). */
  wallMs: number;
}
