import { describe, it, expect } from "vitest";
import { Semaphore, ConcurrencyExceededError } from "../../src/lib/concurrency";

describe("Semaphore", () => {
  it("limits concurrent acquisitions and wakes waiters", async () => {
    const s = new Semaphore(2);
    const r1 = await s.acquire();
    const r2 = await s.acquire();
    expect(s.availableCount).toBe(0);

    // Third acquire with no wait should reject immediately.
    await expect(s.acquire(0)).rejects.toBeInstanceOf(ConcurrencyExceededError);

    r1();
    // After a release, a queued acquire should resolve.
    const r3 = await s.acquire(50);
    expect(s.availableCount).toBe(0);
    r2();
    r3();
  });

  it("acquire with timeout resolves when released in time", async () => {
    const s = new Semaphore(1);
    const r1 = await s.acquire();
    const p = s.acquire(100);
    setTimeout(() => r1(), 10);
    const r2 = await p;
    expect(typeof r2).toBe("function");
    r2();
  });

  it("rejects with ConcurrencyExceededError on timeout", async () => {
    const s = new Semaphore(1);
    await s.acquire();
    await expect(s.acquire(20)).rejects.toBeInstanceOf(ConcurrencyExceededError);
  });
});
