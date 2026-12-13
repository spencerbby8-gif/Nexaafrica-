/// <reference types="@cloudflare/workers-types" />

// Global environment / binding types for the NEXA background engine Worker.
// Declared in the global scope so every module can reference `Env` without
// importing it. The actual binding values are supplied by wrangler at runtime.

declare global {
  // Client interface for a Cloudflare Workflows binding.
  // Mirrors the subset of the runtime `Workflow` binding we use.
  interface WorkflowStub {
    id: string;
    status?: string;
    output?: unknown;
    [key: string]: unknown;
  }

  interface WorkflowClient {
    create(opts: { id?: string; params?: unknown }): Promise<WorkflowStub>;
    get(id: string): Promise<WorkflowStub>;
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
    NEXA_TEST_WORKFLOW?: WorkflowClient;
  }
}

export {};
