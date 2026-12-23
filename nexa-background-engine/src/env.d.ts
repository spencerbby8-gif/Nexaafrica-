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

  // Params carried by a shadow-ingest workflow instance (mirrors src/types.ts).
  interface ShadowIngestParams {
    source: string;
    feedUrl?: string;
    boardSlug?: string;
    companyName?: string;
    wwrCategory?: string;
    executionBudgetMs?: number;
    maxSteps?: number;
    sliceLimits?: Record<string, number>;
  }

  interface Env {
    // --- Non-secret configuration (from wrangler `vars`) ---
    ENVIRONMENT: string;
    SERVICE_NAME: string;
    LOG_LEVEL?: string;
    MAX_CONCURRENCY?: string;
    MAX_STEP_RETRIES?: string;
    EXECUTION_BUDGET_MS?: string;
    /** Per-source record ceiling for one ingestion run (default 400). */
    INGEST_MAX_RECORDS_PER_SOURCE?: string;
    /**
     * Necessary but NOT sufficient. src/persistence/guard.ts refuses every write unless the
     * resolved project ref also appears in ALLOWED_SUPABASE_PROJECT_REFS.
     */
    PERSIST_TO_SUPABASE?: string;
    SUPABASE_URL?: string;
    SUPABASE_SERVICE_ROLE_KEY?: string;
    /**
     * Fail-closed allowlist (comma-separated). Empty/absent = nothing is writable, which is
     * the repository default for every environment. Entries are Supabase project refs, or
     * host:port for a non-supabase.co origin.
     */
    ALLOWED_SUPABASE_PROJECT_REFS?: string;
    /** Extra project refs treated as forbidden (in addition to the built-in production ref). */
    NEXA_FORBIDDEN_SUPABASE_PROJECT_REFS?: string;
    INGEST_DB_BATCH_SIZE?: string;
    INGEST_DB_MAX_REQUESTS?: string;
    /**
     * Identifies the deployed code for this run. Must be bumped (via wrangler var
     * or CI) on every deploy so a mid-run code swap is detectable: Workflows
     * instances are NOT pinned to the version that created them.
     */
    BUILD_ID?: string;

    /** Base URL of the web Worker whose public cache this engine publishes. */
    NEXA_WEB_ORIGIN?: string;
    /** Bearer token for POST /api/cache/rebuild (secret). */
    CACHE_PUBLISH_TOKEN?: string;

    // --- Secret (set via `wrangler secret put` / `.dev.vars`) ---
    // Shared secret used to authorize internal trigger calls.
    INTERNAL_API_TOKEN: string;

    // --- Bindings (DEV / STAGING only in this phase) ---
    // Development-only R2 bucket for file / object storage.
    NEXA_OBJECTS?: R2Bucket;
    // Workflows binding used to start / inspect the test lifecycle workflow.
    NEXA_TEST_WORKFLOW?: Workflow<TestWorkflowParams>;
    // Workflows binding used to start / inspect the B1 shadow ingest workflow.
    NEXA_SHADOW_WORKFLOW?: Workflow<ShadowIngestParams>;
  }

  // The differential parity tests import the parent app's source
  // (lib/ingest/sources/*.ts), which calls `fetch(url, { cache: 'no-store' })`.
  // The Workers types' RequestInit deliberately omits `cache` (the Workers
  // runtime does not implement it), so this augmentation adds it back for test
  // typechecking only. It does not affect the production bundle — the app code
  // is never shipped in the Worker.
  //
  // workers-types declares `RequestInit<Cf = CfProperties>` as a generic
  // interface, so the augmentation must match the type-parameter name exactly
  // to merge correctly.
  interface RequestInit<Cf = CfProperties> {
    cache?: RequestCache | 'no-store';
  }

  interface RequestCache {
    readonly mode: 'default' | 'reload' | 'no-cache' | 'force-cache' | 'only-if-cached';
  }
}

export {};
