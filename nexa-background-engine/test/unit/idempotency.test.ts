import { describe, it, expect } from "vitest";
import { normalizeIdempotencyKey, InvalidIdempotencyKeyError } from "../../src/lib/idempotency";

describe("normalizeIdempotencyKey", () => {
  it("accepts safe keys", () => {
    expect(normalizeIdempotencyKey("abc-123")).toBe("abc-123");
    expect(normalizeIdempotencyKey("a.b_c")).toBe("a.b_c");
    expect(normalizeIdempotencyKey("  trimmed  ")).toBe("trimmed");
  });

  it("rejects unsafe keys", () => {
    expect(() => normalizeIdempotencyKey("")).toThrow(InvalidIdempotencyKeyError);
    expect(() => normalizeIdempotencyKey("has space")).toThrow(InvalidIdempotencyKeyError);
    expect(() => normalizeIdempotencyKey("evil/../x")).toThrow(InvalidIdempotencyKeyError);
    expect(() => normalizeIdempotencyKey("a".repeat(200))).toThrow(InvalidIdempotencyKeyError);
  });
});
