// Explicit CPU / subrequest budgets for the shadow ingestion pipeline.
//
// Cloudflare Workers **Free** plan limits this design is sized against:
//   - 10 ms CPU per Workflow step invocation  → every slice is sized so the
//     estimated CPU stays under `cpuBudgetMs` (default 6 ms, leaving headroom
//     for the step machinery itself), and at least one item is always allowed
//     so a single oversized item can still make progress.
//   - 50 external subrequests per Workflow instance (project constraint, not
//     merely per step) → counted across the whole instance and enforced here.
//   - 1,000 subrequests to Cloudflare services per step invocation → a slice
//     step reads at most `maxWindowReadsPerStep` R2 ranges (default 4).
//   - 1,024 steps per Workflow instance (default max on Free) → guarded by
//     `maxSlicesPerInstance`.
//
// The cost model is calibrated from measured per-item CPU (Node 22) of the
// full normalize+validate+enrich+hash pipeline over the largest captured feeds
// (see docs/phase2b-b1-shadow-evidence.md). A least-squares fit over 2,532
// real job items gave ~0.67 ms + 0.16 ms/KB; the defaults below apply roughly
// a 1.8x safety factor. They can be tuned per run via trigger params once
// real workerd CPU measurements are in.

/** Hard platform limits the defaults are designed around (documentation only). */
export const PLATFORM_LIMITS = {
  /** Free plan CPU per Workflow step invocation. */
  stepCpuMs: 10,
  /** External subrequests per Workflow instance (project constraint). */
  externalSubrequestsPerInstance: 50,
  /** Subrequests to Cloudflare services (R2, …) per step invocation. */
  cfSubrequestsPerStep: 1000,
  /** Max steps per Workflow instance (Free default). */
  stepsPerInstance: 1024,
  /** Steps per day included on Free. */
  stepsPerDay: 3000,
} as const;

export interface SliceLimits {
  /** Self-imposed CPU budget for one slice step (must stay < PLATFORM_LIMITS.stepCpuMs). */
  cpuBudgetMs: number;
  /** Fixed per-item CPU estimate (ms). */
  weightBaseMs: number;
  /** Per-KB CPU estimate (ms/KB of raw item text). */
  weightPerKbMs: number;
  /** Hard cap on items processed per slice step. */
  maxItemsPerSlice: number;
  /** R2 range bytes read per window. */
  windowBytes: number;
  /** Max bytes scanned for item boundaries per step. */
  maxScanBytesPerStep: number;
  /** Max R2 range reads per step (Cloudflare-service subrequests). */
  maxWindowReadsPerStep: number;
  /** External subrequests allowed across the whole Workflow instance (hard: 50). */
  maxExternalSubrequestsPerInstance: number;
  /** Safety guard: stop slicing after this many slice steps in one instance. */
  maxSlicesPerInstance: number;
  /**
   * Hard ceiling on the number of normalised records accepted for ONE source in
   * ONE run. Mirrors the app's `INGEST_MAX_RECORDS_PER_SOURCE` so the Worker and
   * the Vercel pipeline enforce the same semantics. Previously the Worker applied
   * no such cap (a full WWR feed ingested ~557 items), which is why the daily
   * step projections were uncapped. Enforced by `truncateToRecordCap`.
   */
  maxRecordsPerSource: number;
}

export const DEFAULT_SLICE_LIMITS: SliceLimits = {
  cpuBudgetMs: 6.0,
  weightBaseMs: 0.9,
  weightPerKbMs: 0.3,
  maxItemsPerSlice: 16,
  windowBytes: 262_144,
  maxScanBytesPerStep: 1_048_576,
  maxWindowReadsPerStep: 4,
  maxExternalSubrequestsPerInstance: 50,
  maxSlicesPerInstance: 900,
  maxRecordsPerSource: 400,
};

export class InvalidLimitsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidLimitsError";
  }
}

function clampNumber(value: unknown, min: number, max: number, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new InvalidLimitsError(`${name} must be a finite number`);
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Merge caller-supplied overrides into the defaults, clamping each value into
 * a safe range. The CPU budget can never be raised to or above the hard
 * 10 ms step limit, and the external-subrequest ceiling can never exceed 50.
 */
export function resolveSliceLimits(overrides?: Partial<SliceLimits> | null): SliceLimits {
  const o = overrides ?? {};
  const merged: SliceLimits = { ...DEFAULT_SLICE_LIMITS };

  const cpu = clampNumber(o.cpuBudgetMs, 1, PLATFORM_LIMITS.stepCpuMs - 1, "cpuBudgetMs");
  if (cpu !== undefined) merged.cpuBudgetMs = cpu;
  const base = clampNumber(o.weightBaseMs, 0.05, 5, "weightBaseMs");
  if (base !== undefined) merged.weightBaseMs = base;
  const perKb = clampNumber(o.weightPerKbMs, 0.01, 2, "weightPerKbMs");
  if (perKb !== undefined) merged.weightPerKbMs = perKb;
  const items = clampNumber(o.maxItemsPerSlice, 1, 64, "maxItemsPerSlice");
  if (items !== undefined) merged.maxItemsPerSlice = Math.floor(items);
  const win = clampNumber(o.windowBytes, 16_384, 2_097_152, "windowBytes");
  if (win !== undefined) merged.windowBytes = Math.floor(win);
  const scan = clampNumber(o.maxScanBytesPerStep, 32_768, 4_194_304, "maxScanBytesPerStep");
  if (scan !== undefined) merged.maxScanBytesPerStep = Math.floor(scan);
  const reads = clampNumber(o.maxWindowReadsPerStep, 1, 16, "maxWindowReadsPerStep");
  if (reads !== undefined) merged.maxWindowReadsPerStep = Math.floor(reads);
  const ext = clampNumber(
    o.maxExternalSubrequestsPerInstance,
    1,
    PLATFORM_LIMITS.externalSubrequestsPerInstance,
    "maxExternalSubrequestsPerInstance",
  );
  if (ext !== undefined) merged.maxExternalSubrequestsPerInstance = Math.floor(ext);
  const slices = clampNumber(o.maxSlicesPerInstance, 1, 1000, "maxSlicesPerInstance");
  if (slices !== undefined) merged.maxSlicesPerInstance = Math.floor(slices);
  const records = clampNumber(o.maxRecordsPerSource, 1, 5000, "maxRecordsPerSource");
  if (records !== undefined) merged.maxRecordsPerSource = Math.floor(records);

  return merged;
}

/**
 * Parse `INGEST_MAX_RECORDS_PER_SOURCE` from the environment. Returns
 * undefined for anything unusable (unset, non-numeric, non-positive) so a
 * malformed var falls back to the default rather than failing every run.
 */
export function envRecordCap(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

export interface RecordCapResult<T> {
  /** The subset of `batch` that may still be accepted. */
  kept: T[];
  /** True when items were dropped because the cap was hit. */
  truncated: boolean;
  /** True once the cap is fully consumed (no further slices are needed). */
  reachedCap: boolean;
  /** Records still allowed before the cap. */
  remaining: number;
}

/**
 * Enforce `maxRecordsPerSource` against a batch of freshly mapped records.
 *
 * Pure and side-effect free so the truncation rule can be unit-tested without
 * a Workflow runtime. Callers must run this immediately before the R2 write, so
 * a capped batch is never partially persisted.
 */
export function truncateToRecordCap<T>(
  batch: readonly T[],
  cap: number,
  acceptedSoFar: number,
): RecordCapResult<T> {
  const remaining = Math.max(0, cap - acceptedSoFar);
  const kept = batch.slice(0, remaining);
  return {
    kept,
    truncated: kept.length < batch.length,
    reachedCap: acceptedSoFar + kept.length >= cap,
    remaining,
  };
}

/** Estimated CPU (ms) to decode+map+digest one item of `itemBytes` raw text. */
export function estimateItemCpuMs(itemBytes: number, limits: SliceLimits): number {
  return limits.weightBaseMs + limits.weightPerKbMs * (Math.max(0, itemBytes) / 1024);
}

/**
 * Estimated CPU (ms) for a byte-level boundary scan. Measured throughput on
 * Node 22: ~300 MB/s for the JSON brace scanner, ~700 MB/s for the RSS marker
 * scanner. Use the slower figure as the blanket estimate.
 */
export function estimateScanCpuMs(scannedBytes: number): number {
  return (Math.max(0, scannedBytes) / 1024) * 0.0035;
}

export interface InstanceBudgetState {
  /** External (non-Cloudflare) subrequests used by the whole instance. */
  externalSubrequests: number;
  /** Cloudflare-service subrequests (R2, …) used by the whole instance. */
  cfSubrequests: number;
  /** Slice steps executed. */
  slices: number;
}

export class BudgetExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

/**
 * Enforce the 50-external-subrequest ceiling across the WHOLE Workflow
 * instance (the user-mandated constraint: not merely per step). Throws before
 * exceeding it so the instance fails loudly instead of hitting a platform
 * quota error with a confusing shape.
 */
export function assertExternalBudget(
  state: InstanceBudgetState,
  limits: SliceLimits,
  additional: number,
): void {
  const cap = Math.min(limits.maxExternalSubrequestsPerInstance, PLATFORM_LIMITS.externalSubrequestsPerInstance);
  if (state.externalSubrequests + additional > cap) {
    throw new BudgetExhaustedError(
      `external subrequest budget exhausted: ${state.externalSubrequests} used, ${additional} requested, cap ${cap} per Workflow instance`,
    );
  }
}

/** Guard the per-instance slice-step ceiling (keeps instances well under 1,024 steps). */
export function assertSliceBudget(state: InstanceBudgetState, limits: SliceLimits): void {
  if (state.slices >= limits.maxSlicesPerInstance) {
    throw new BudgetExhaustedError(
      `slice step budget exhausted: ${state.slices} slices used, cap ${limits.maxSlicesPerInstance}`,
    );
  }
}
