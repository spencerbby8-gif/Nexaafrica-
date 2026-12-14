import { describe, it, expect } from "vitest";
import { ExecutionBudget, BudgetExceededError } from "../../src/lib/budget";

describe("ExecutionBudget", () => {
  it("enforces the step budget", () => {
    const b = new ExecutionBudget(10000, 2);
    b.check("a");
    b.check("b");
    expect(() => b.check("c")).toThrow(BudgetExceededError);
  });

  it("enforces the time budget", async () => {
    const b = new ExecutionBudget(5, 100);
    b.check("a");
    await new Promise((r) => setTimeout(r, 15));
    expect(() => b.check("b")).toThrow(BudgetExceededError);
  });

  it("tracks steps and elapsed time", () => {
    const b = new ExecutionBudget(10000, 10);
    b.check("a");
    expect(b.steps).toBe(1);
    expect(b.elapsed()).toBeGreaterThanOrEqual(0);
    expect(b.remainingMs()).toBeLessThanOrEqual(10000);
  });
});
