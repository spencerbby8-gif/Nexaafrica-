// Resolves runtime limits / configuration from the Worker environment.
// All values are optional and fall back to safe Phase 1 defaults.

export interface ServiceLimits {
  maxConcurrency: number;
  maxStepRetries: number;
  executionBudgetMs: number;
  logLevel: "debug" | "info" | "warn" | "error";
}

function toNumberOr(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveLimits(env: Env): ServiceLimits {
  const lvl = (env.LOG_LEVEL ?? "info").toLowerCase();
  const logLevel = (["debug", "info", "warn", "error"].includes(lvl) ? lvl : "info") as ServiceLimits["logLevel"];
  return {
    maxConcurrency: toNumberOr(env.MAX_CONCURRENCY, 8),
    maxStepRetries: toNumberOr(env.MAX_STEP_RETRIES, 3),
    executionBudgetMs: toNumberOr(env.EXECUTION_BUDGET_MS, 30000),
    logLevel,
  };
}
