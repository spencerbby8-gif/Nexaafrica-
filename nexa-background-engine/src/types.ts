// Shared parameter / result types for the NEXA test object lifecycle workflow.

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
