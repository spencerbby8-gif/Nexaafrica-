/// <reference types="@cloudflare/workers-types" />

// Binding types for the NEXA background engine Worker.
//
// `@cloudflare/workers-types` is pulled in through the triple-slash reference
// above and through `types: ["@cloudflare/workers-types"]` in tsconfig.json.
// That provides the real runtime types used below: `R2Bucket`, `R2Object`,
// `R2ObjectBody`, `ExecutionContext`, and the `Workflow` binding with its
// `WorkflowInstance` handles (whose `status()` is an async METHOD).
//
// Do NOT redeclare those globals locally. An earlier revision declared a
// custom `WorkflowStub` with an optional `status` property; the real API has
// `status(): Promise<{ status, error?, output? }>` and the local stub silently
// shadowed it.
//
// This file only adds the `Env` contract the Worker code is written against.

declare global {
  // Params carried by a test-workflow instance (mirrors src/types.ts).
  // Kept structural here so env.d.ts does not import application modules.
  interface TestWorkflowParams {
    keyPrefix?: string;
    payload?: Record<string, unknown>;
    executionBudgetMs?: number;
    maxSteps?: number;
  }

  interface Env {
    // --- Non-secret configuration (from wrangler `vars`) ---
    ENVIRONMENT: string;
    SERVICE_NAME: string;
    LOG_LEVEL?: string;
    MAX_CONCURRENCY?: string;
    MAX_STEP_RETRIES?: string;
    EXECUTION_BUDGET_MS?: string;

    // --- Secret (set via `wrangler secret put` / `.dev.vars`) ---
    // Shared secret used to authorize internal trigger calls.
    INTERNAL_API_TOKEN: string;

    // --- Bindings (DEV / STAGING only in this phase) ---
    // Development-only R2 bucket for file / object storage.
    NEXA_OBJECTS?: R2Bucket;
    // Workflows binding used to start / inspect the test lifecycle workflow.
    NEXA_TEST_WORKFLOW?: Workflow<TestWorkflowParams>;
  }
}

export {};
