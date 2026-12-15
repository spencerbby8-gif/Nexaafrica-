import { describe, expect, it } from "vitest";
import {
  DEFAULT_SLICE_LIMITS,
  envRecordCap,
  resolveSliceLimits,
  truncateToRecordCap,
} from "../../src/ingest/limits";

const seq = (n: number, from = 0): number[] =>
  Array.from({ length: n }, (_, i) => from + i);

describe("maxRecordsPerSource — default and resolution", () => {
  it("defaults to the app's 400-record ceiling", () => {
    expect(DEFAULT_SLICE_LIMITS.maxRecordsPerSource).toBe(400);
    expect(resolveSliceLimits().maxRecordsPerSource).toBe(400);
    expect(resolveSliceLimits(undefined).maxRecordsPerSource).toBe(400);
    expect(resolveSliceLimits(null).maxRecordsPerSource).toBe(400);
  });

  it("honours an explicit override", () => {
    expect(resolveSliceLimits({ maxRecordsPerSource: 100 }).maxRecordsPerSource).toBe(100);
    expect(resolveSliceLimits({ maxRecordsPerSource: 400 }).maxRecordsPerSource).toBe(400);
  });

  it("clamps instead of trusting the caller: >=1 and <=5000", () => {
    // 0 is clamped up to 1 — a run can never be configured to ingest nothing.
    expect(resolveSliceLimits({ maxRecordsPerSource: 0 }).maxRecordsPerSource).toBe(1);
    // 99999 is clamped down: an unbounded run is exactly what this cap exists to prevent.
    expect(resolveSliceLimits({ maxRecordsPerSource: 99_999 }).maxRecordsPerSource).toBe(5000);
    expect(resolveSliceLimits({ maxRecordsPerSource: 400.9 }).maxRecordsPerSource).toBe(400);
  });

  it("rejects a non-finite override loudly rather than silently", () => {
    expect(() =>
      resolveSliceLimits({ maxRecordsPerSource: Number.NaN }),
    ).toThrow(/maxRecordsPerSource must be a finite number/);
  });
});

describe("envRecordCap — parsing INGEST_MAX_RECORDS_PER_SOURCE", () => {
  it("returns undefined for anything unusable so the default survives", () => {
    expect(envRecordCap(undefined)).toBeUndefined();
    expect(envRecordCap("")).toBeUndefined();
    expect(envRecordCap("abc")).toBeUndefined();
    expect(envRecordCap("0")).toBeUndefined();
    expect(envRecordCap("-5")).toBeUndefined();
    expect(envRecordCap("Infinity")).toBeUndefined();
  });

  it("parses and floors valid positive integers", () => {
    expect(envRecordCap("400")).toBe(400);
    expect(envRecordCap(" 250 ")).toBe(250);
    expect(envRecordCap("350.7")).toBe(350);
    expect(envRecordCap("1")).toBe(1);
  });
});

describe("truncateToRecordCap — the enforcement rule", () => {
  it("keeps a batch that fits entirely under the cap", () => {
    const r = truncateToRecordCap(seq(10), 400, 0);
    expect(r.kept).toEqual(seq(10));
    expect(r.truncated).toBe(false);
    expect(r.reachedCap).toBe(false);
    expect(r.remaining).toBe(400);
  });

  it("fills the cap exactly without reporting truncation", () => {
    const r = truncateToRecordCap(seq(10), 400, 390);
    expect(r.kept).toEqual(seq(10));
    expect(r.truncated).toBe(false);
    expect(r.reachedCap).toBe(true);
  });

  it("drops only the overflow and marks the run truncated", () => {
    const r = truncateToRecordCap(seq(10), 400, 395);
    expect(r.kept).toEqual([0, 1, 2, 3, 4]);
    expect(r.kept.length).toBe(5);
    expect(r.truncated).toBe(true);
    expect(r.reachedCap).toBe(true);
    expect(r.remaining).toBe(5);
  });

  it("accepts nothing once the cap is already consumed", () => {
    const r = truncateToRecordCap(seq(10), 400, 400);
    expect(r.kept).toEqual([]);
    expect(r.truncated).toBe(true);
    expect(r.reachedCap).toBe(true);
    expect(r.remaining).toBe(0);
  });

  it("never returns more records than the cap across repeated slices", () => {
    // Simulates the workflow loop: 40 slices of 16 items against a cap of 400.
    const cap = 400;
    let accepted = 0;
    let totalKept = 0;
    let truncatedAt: number | null = null;
    for (let slice = 0; slice < 40 && truncatedAt === null; slice++) {
      const r = truncateToRecordCap(seq(16, slice * 16), cap, accepted);
      totalKept += r.kept.length;
      accepted += r.kept.length;
      if (r.truncated || r.reachedCap) truncatedAt = slice;
    }
    expect(totalKept).toBe(400);
    expect(accepted).toBeLessThanOrEqual(cap);
    // 400 / 16 = 25 full slices; the cap is reached on the 25th slice (index 24).
    expect(truncatedAt).toBe(24);
  });

  it("preserves item order and identity (no reordering, no mutation)", () => {
    const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const r = truncateToRecordCap(items, 2, 0);
    expect(r.kept).toEqual([{ id: "a" }, { id: "b" }]);
    expect(r.kept[0]).toBe(items[0]);
    expect(items.length).toBe(3); // input untouched
  });

  it("treats an empty batch as not truncated even at the cap", () => {
    const r = truncateToRecordCap([], 400, 400);
    expect(r.kept).toEqual([]);
    expect(r.truncated).toBe(false); // nothing was dropped, because nothing was offered
    expect(r.reachedCap).toBe(true);
  });

  it("separates 'cap reached' from 'this batch was cut' (a run can stop on an exact boundary)", () => {
    // 16-item batch, cap 32, 16 already accepted: fills the cap with nothing dropped,
    // yet the run must still stop because the ceiling is consumed.
    const r = truncateToRecordCap(seq(16), 32, 16);
    expect(r.kept.length).toBe(16);
    expect(r.truncated).toBe(false);
    expect(r.reachedCap).toBe(true);
  });
});
