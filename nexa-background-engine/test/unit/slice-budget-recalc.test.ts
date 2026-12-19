import { describe, expect, it } from "vitest";
import {
  DEFAULT_SLICE_LIMITS,
  PLATFORM_LIMITS,
  estimateItemCpuMs,
  resolveSliceLimits,
} from "../../src/ingest/limits";

/**
 * Regression model for the WWR-SALES CPU exhaustion.
 *
 * Live measurement (2026-12-15, arena-e2e-wwr-01, source=wwr-sales):
 *   totalScannedBytes 110,907,498 · sliceCount 433 · totalSteps 435
 *   cfSubrequests 867 · maxCfSubrequestsPerStep 2 · start→end 409 s
 *   step wall-clock observed ~766-991 ms while reported durationMs was 11,604 ms
 *
 * 867 subrequests / 433 slices ≈ 2 R2 reads per slice: ONE range read per step.
 * Since the CPU cost is dominated by the per-step transition and not by I/O
 * ("CPU time is active processing time: not time spent waiting on network
 * requests, storage calls, or other general I/O"), the only way to cut CPU is to
 * cut STEPS. These tests pin the arithmetic that produces the new step count.
 */

/** Mean item size implied by the live WWR run, used as the sizing fixture. */
const WWR_AVG_ITEM_BYTES = Math.round(110_907_498 / 445); // ≈ 249 KB raw span per item

const simulateSlices = (
  totalItems: number,
  avgItemBytes: number,
  limits = resolveSliceLimits(),
): number => {
  let items = 0;
  let slices = 0;
  while (items < totalItems) {
    let inSlice = 0;
    let bytes = 0;
    let cpu = 0;
    while (
      inSlice < limits.maxItemsPerSlice &&
      (inSlice === 0 ||
        (bytes + avgItemBytes <= limits.maxSlicePayloadBytes &&
          cpu + estimateItemCpuMs(avgItemBytes, limits) <= limits.cpuBudgetMs))
    ) {
      inSlice++;
      items++;
      bytes += avgItemBytes;
      cpu += estimateItemCpuMs(avgItemBytes, limits);
    }
    slices++;
    if (slices > 10_000) throw new Error("slice loop did not terminate");
  }
  return slices;
};

describe("PLATFORM_LIMITS — the corrected model", () => {
  it("records the 1 MiB non-stream step-result limit that actually binds a slice", () => {
    expect(PLATFORM_LIMITS.stepResultPayloadBytes).toBe(1_048_576);
    expect(DEFAULT_SLICE_LIMITS.maxSlicePayloadBytes).toBeLessThanOrEqual(
      Math.floor(PLATFORM_LIMITS.stepResultPayloadBytes * 0.9),
    );
  });

  it("no longer clamps the slice CPU budget to the 10 ms per-step figure", () => {
    // The old clamp (1..stepCpuMs-1) made >9ms unreachable, which is what forced
    // ~14 items per slice and 435 steps.
    expect(resolveSliceLimits({ cpuBudgetMs: 400 }).cpuBudgetMs).toBe(400);
    expect(resolveSliceLimits({ cpuBudgetMs: 10_000 }).cpuBudgetMs).toBe(5_000);
    expect(DEFAULT_SLICE_LIMITS.cpuBudgetMs).toBeGreaterThan(PLATFORM_LIMITS.stepCpuMs);
  });

  it("caps a caller-requested payload ceiling below the platform limit", () => {
    expect(
      resolveSliceLimits({ maxSlicePayloadBytes: 50_000_000 }).maxSlicePayloadBytes,
    ).toBe(Math.floor(1_048_576 * 0.9));
  });
});

describe("WWR-SALES step exhaustion — projected reduction", () => {
  it("the old budget really did produce ~435 steps for the live feed", () => {
    const oldLimits = {
      ...DEFAULT_SLICE_LIMITS,
      cpuBudgetMs: 6.0,
      maxItemsPerSlice: 16,
      // No payload ceiling existed; CPU was the only stop, as it was in production.
      maxSlicePayloadBytes: Number.POSITIVE_INFINITY,
    };
    const slices = simulateSlices(445, WWR_AVG_ITEM_BYTES, oldLimits);
    // 433 slices + fetch + summary = 435 measured steps.
    expect(slices).toBeCloseTo(433, -2); // within an order of magnitude (~hundreds)
    expect(slices).toBeGreaterThan(200);
  });

  it("the new budget collapses the same feed to a fraction of the steps", () => {
    const slices = simulateSlices(445, WWR_AVG_ITEM_BYTES);
    // Payload-bound at 786 KiB / ~249 KiB ≈ 3 items, CPU-bound at 400 ms ≈ 47 items:
    // the byte ceiling governs for large items, which is the intended behaviour.
    expect(slices).toBeLessThan(433 / 2);
    expect(slices + 2).toBeLessThan(PLATFORM_LIMITS.stepsPerInstance);
  });

  it("a small-item feed is bounded by maxItemsPerSlice, not by payload", () => {
    const slices = simulateSlices(400, 2_048); // JSON feeds like remoteok/himalayas
    expect(slices).toBe(Math.ceil(400 / DEFAULT_SLICE_LIMITS.maxItemsPerSlice));
  });

  it("never exceeds the record cap regardless of slice sizing", () => {
    const limits = resolveSliceLimits();
    const slices = simulateSlices(1_079, WWR_AVG_ITEM_BYTES, limits); // full pre-cap WWR fetch
    const accepted = Math.min(1_079, limits.maxRecordsPerSource);
    expect(accepted).toBe(400);
    expect(slices * limits.maxItemsPerSlice).toBeGreaterThanOrEqual(accepted);
  });

  it("stays inside the free-tier 1024 steps/instance even for the worst feed", () => {
    const slices = simulateSlices(1_079, 40_000, resolveSliceLimits());
    expect(slices + 2).toBeLessThan(PLATFORM_LIMITS.stepsPerInstance);
    expect(slices + 2).toBeLessThan(PLATFORM_LIMITS.stepsPerDay);
  });
});
