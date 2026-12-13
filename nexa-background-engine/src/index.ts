// NEXA background engine -- Phase 1 Cloudflare Worker entrypoint.
//
// Responsibilities (this phase only):
//   - GET  /healthz  (public, harmless) : liveness + binding presence.
//   - POST /internal/v1/trigger/test-object-lifecycle (auth required): starts the
//     harmless test workflow (write/read/delete a test object in dev R2).
//   - GET  /internal/v1/workflows/:id (auth required): inspect instance status.
//
// Architecture rules honored:
//   - Vercel / Supabase / the existing DB-backed AI queue are NOT touched here.
//   - R2 is development-only (dev/staging bindings); production has none yet.
//   - No scraping, no AI workloads, no cron, no production data migration.

import { TestObjectLifecycleWorkflow } from "./workflows/test-object-lifecycle";
import type { TestObjectParams } from "./types";
import { resolveLimits } from "./lib/config";
import { makeLogger, type LogContext } from "./lib/log";
import { verifyInternalToken } from "./lib/auth";
import { normalizeIdempotencyKey } from "./lib/idempotency";
import { Semaphore, ConcurrencyExceededError } from "./lib/concurrency";
import { jsonResponse, readJsonBody } from "./lib/http";

const VERSION = "0.1.0-phase1";
const WORKFLOW_NAME = "nexa-test-object-lifecycle";

// Per-isolate concurrency limiter. See lib/concurrency.ts for the Phase 1
// limitation (multiple isolates => not a global hard cap).
let gate: Semaphore | null = null;
function limiter(env: Env): Semaphore {
  if (!gate) gate = new Semaphore(resolveLimits(env).maxConcurrency);
  return gate;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const limits = resolveLimits(env);
    const logger = makeLogger(env, limits.logLevel);
    const traceId = request.headers.get("x-trace-id") ?? crypto.randomUUID();
    const logCtx: LogContext = { traceId, method: request.method, path: url.pathname };

    try {
      // ---- Health (public, harmless) ----
      if (request.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/")) {
        logger.info("healthcheck", logCtx);
        return jsonResponse({
          status: "ok",
          service: env.SERVICE_NAME,
          environment: env.ENVIRONMENT,
          version: VERSION,
          ts: new Date().toISOString(),
          bindings: {
            devR2: !!env.NEXA_OBJECTS,
            workflow: !!env.NEXA_TEST_WORKFLOW,
            internalTokenConfigured: !!env.INTERNAL_API_TOKEN,
          },
        });
      }

      // ---- Secure internal trigger ----
      if (request.method === "POST" && url.pathname === "/internal/v1/trigger/test-object-lifecycle") {
        if (!verifyInternalToken(request, env)) {
          logger.warn("unauthorized trigger attempt", logCtx);
          return jsonResponse({ error: "unauthorized" }, 401);
        }

        const rawKey = request.headers.get("idempotency-key");
        if (!rawKey) {
          return jsonResponse({ error: "missing Idempotency-Key header" }, 400);
        }
        let instanceId: string;
        try {
          instanceId = normalizeIdempotencyKey(rawKey);
        } catch {
          return jsonResponse({ error: "invalid Idempotency-Key" }, 400);
        }

        // Bounded concurrency guard.
        let release: () => void;
        try {
          release = await limiter(env).acquire(250);
        } catch (e) {
          if (e instanceof ConcurrencyExceededError) {
            logger.warn("concurrency limit reached", logCtx);
            return jsonResponse({ error: "concurrency limit reached", retryAfterMs: 500 }, 429);
          }
          throw e;
        }

        try {
          const body = (await readJsonBody<TestObjectParams>(request)) ?? {};
          const client = env.NEXA_TEST_WORKFLOW;
          if (!client) {
            return jsonResponse({ error: "workflow binding not configured" }, 503);
          }
          // `id` makes the instance idempotent for a given Idempotency-Key.
          const instance = await client.create({ id: instanceId, params: body });
          const id = instance.id ?? instanceId;
          logger.info("workflow triggered", { ...logCtx, instanceId: id });
          return jsonResponse(
            {
              ok: true,
              instanceId: id,
              workflow: WORKFLOW_NAME,
              statusUrl: `/internal/v1/workflows/${id}`,
            },
            202,
          );
        } catch (e) {
          logger.error("trigger failed", { ...logCtx, error: String(e) });
          return jsonResponse({ error: "trigger failed", detail: String(e) }, 500);
        } finally {
          release();
        }
      }

      // ---- Internal workflow status ----
      const m = url.pathname.match(/^\/internal\/v1\/workflows\/([A-Za-z0-9._-]+)$/);
      if (request.method === "GET" && m) {
        if (!verifyInternalToken(request, env)) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const id = m[1];
        const client = env.NEXA_TEST_WORKFLOW;
        if (!client) return jsonResponse({ error: "workflow binding not configured" }, 503);
        const inst = await client.get(id);
        return jsonResponse({ instanceId: id, status: inst.status, instance: inst });
      }

      return jsonResponse({ error: "not found" }, 404);
    } catch (e) {
      logger.error("unhandled error", { ...logCtx, error: String(e) });
      return jsonResponse({ error: "internal error" }, 500);
    }
  },
};

export { TestObjectLifecycleWorkflow };
