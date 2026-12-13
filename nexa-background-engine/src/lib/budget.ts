// Execution budget for durable workflow steps.
// Enforces (a) a wall-clock time budget and (b) a maximum step count, so a
// misbehaving or stuck workflow cannot run unbounded. Checked before each
// durable step; exceeding the budget throws BudgetExceededError for recovery.

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export class ExecutionBudget {
  private start = Date.now();
  public steps = 0;

  constructor(
    private budgetMs: number,
    private maxSteps: number,
  ) {}

  /** Call before each durable step. Throws BudgetExceededError if exceeded. */
  check(label: string): void {
    this.steps++;
    const elapsed = Date.now() - this.start;

    if (this.steps > this.maxSteps) {
      throw new BudgetExceededError(
        `step budget exceeded at "${label}" (max ${this.maxSteps} steps)`,
      );
    }
    if (elapsed > this.budgetMs) {
      throw new BudgetExceededError(
        `time budget exceeded at "${label}" (${elapsed}ms > ${this.budgetMs}ms)`,
      );
    }
  }

  elapsed(): number {
    return Date.now() - this.start;
  }

  remainingMs(): number {
    return Math.max(0, this.budgetMs - (Date.now() - this.start));
  }
}
