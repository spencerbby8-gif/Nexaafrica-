import { decidePersistence } from "./persistence/guard";
import { TestObjectLifecycleWorkflow } from "./workflows/test-object-lifecycle";
import { ShadowIngestWorkflow } from "./workflows/shadow-ingest";
import type { TestObjectParams, ShadowIngestParams } from "./types";
import { resolveLimits } from "./lib/config";
import { makeLogger, type LogContext } from "./lib/log";
import { verifyInternalToken } from "./lib/auth";
import { normalizeIdempotencyKey } from "./lib/idempotency";
import { Semaphore, ConcurrencyExceededError } from "./lib/concurrency";
import { jsonResponse, readJsonBody } from "./lib/http";
import { createOrGetInstance, getInstanceSnapshot } from "./lib/workflow";
import {
  REFRESH_SOURCES,
  WEEK_MS,
  refreshInstanceId,
  refreshWindow,
  runRefreshWindow,
  windowEndIso,
  windowRecordCeiling,
  windowStartIso,
} from "./lib/refresh-window";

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
  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    // Weekly cadence: the cron is "0 2 * * 1" (Monday 03:00 Africa/Lagos) and
    // the window below is what actually enforces once-per-seven-days. A
    // re-delivered event re-derives the SAME window and is therefore skipped.
    const window = refreshWindow(event.scheduledTime > 0 ? event.scheduledTime : Date.now());
    const events = await runRefreshWindow(env, window);
    console.info(JSON.stringify({ event: "refresh_window", trigger: "cron", window, windowStart: windowStartIso(window), events }));

    const exhausted = events.filter((e) => e.action === "skipped" && e.reason === "retry_exhausted");
    if (exhausted.length > 0) {
      // Surfaced as a failed scheduled invocation so it is visible in Workers
      // logs/metrics; the next tick cannot amplify it (same window => skipped).
      throw new Error(`refresh retries exhausted for ${exhausted.map((e) => e.source).join(",")}`);
    }
  },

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

      // ---- Weekly refresh: manual trigger, same cooldown as the cron ----------
      // No window/force parameter exists: the window is derived here, so a
      // manual trigger CANNOT bypass the 7-day cooldown or start an extra run.
      if (request.method === "POST" && url.pathname === "/internal/v1/trigger/refresh") {
        if (!verifyInternalToken(request, env)) {
          logger.warn("unauthorized refresh trigger attempt", logCtx);
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const window = refreshWindow(Date.now());
        const events = await runRefreshWindow(env, window);
        const started = events.filter((e) => e.action !== "skipped").length;
        logger.info("refresh window evaluated", { ...logCtx, window, started });
        return jsonResponse(
          {
            ok: true,
            trigger: "manual",
            window,
            windowStart: windowStartIso(window),
            cooldownMs: WEEK_MS,
            recordCeiling: windowRecordCeiling(env),
            started,
            skipped: events.length - started,
            events,
          },
          started > 0 ? 202 : 200,
        );
      }

      // ---- Weekly refresh: read-only view of the current window --------------
      if (request.method === "GET" && url.pathname === "/internal/v1/refresh/window") {
        if (!verifyInternalToken(request, env)) {
          logger.warn("unauthorized refresh status attempt", logCtx);
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const client = env.NEXA_SHADOW_WORKFLOW;
        if (!client) return jsonResponse({ error: "workflow binding not configured" }, 503);
        const window = refreshWindow(Date.now());
        const sources: Array<{ source: string; instanceId: string; status: string; error?: string }> = [];
        for (const source of REFRESH_SOURCES) {
          const id = refreshInstanceId(window, source, 0);
          try {
            const snap = await getInstanceSnapshot(client as unknown as Workflow<unknown>, id);
            sources.push({ source, instanceId: id, status: snap.status });
          } catch (e) {
            sources.push({ source, instanceId: id, status: "absent", error: String(e) });
          }
        }
        return jsonResponse({
          window,
          windowStart: windowStartIso(window),
          windowEnd: windowEndIso(window),
          cooldownMs: WEEK_MS,
          recordCeiling: windowRecordCeiling(env),
          sources,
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

          const outcome = await createOrGetInstance(
            client as unknown as Workflow<never>,
            instanceId,
            body,
          );
          const { snapshot } = outcome;

          if (outcome.created) {
            logger.info("workflow triggered", { ...logCtx, instanceId, status: snapshot.status });
            return jsonResponse(
              {
                ok: true,
                created: true,
                alreadyTriggered: false,
                instanceId,
                workflow: WORKFLOW_NAME,
                status: snapshot.status,
                statusUrl: `/internal/v1/workflows/${instanceId}`,
              },
              202,
            );
          }

          // Idempotent replay: the instance already existed. Report its real,
          // freshly-read status; never claim a new run was started.
          logger.info("workflow already triggered (idempotent replay)", {
            ...logCtx,
            instanceId,
            status: snapshot.status,
          });
          return jsonResponse(
            {
              ok: true,
              created: false,
              alreadyTriggered: true,
              instanceId,
              workflow: WORKFLOW_NAME,
              status: snapshot.status,
              error: snapshot.error,
              statusUrl: `/internal/v1/workflows/${instanceId}`,
            },
            200,
          );
        } catch (e) {
          logger.error("trigger failed", { ...logCtx, error: String(e) });
          return jsonResponse({ error: "trigger failed", detail: String(e) }, 500);
        } finally {
          release();
        }
      }

      // ---- Secure internal trigger: shadow ingest (B1) ----
      // Manual authenticated trigger only — no cron, no schedules.
      // Zero Supabase writes; results go to the dev R2 bucket only.
      if (request.method === "POST" && url.pathname === "/internal/v1/trigger/shadow-ingest") {
        if (!verifyInternalToken(request, env)) {
          logger.warn("unauthorized shadow-ingest trigger attempt", logCtx);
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

        let release: () => void;
        try {
          release = await limiter(env).acquire(250);
        } catch (e) {
          if (e instanceof ConcurrencyExceededError) {
            logger.warn("shadow-ingest concurrency limit reached", logCtx);
            return jsonResponse({ error: "concurrency limit reached", retryAfterMs: 500 }, 429);
          }
          throw e;
        }

        try {
          const body = (await readJsonBody<ShadowIngestParams>(request)) as ShadowIngestParams | null;
          if (!body) {
            return jsonResponse({ error: "missing request body" }, 400);
          }
          if (!body.source) {
            return jsonResponse({ error: "missing required field: source" }, 400);
          }
          const client = env.NEXA_SHADOW_WORKFLOW;
          if (!client) {
            return jsonResponse({ error: "shadow workflow binding not configured" }, 503);
          }

          const outcome = await createOrGetInstance(
            client as unknown as Workflow<never>,
            instanceId,
            body,
          );
          const { snapshot } = outcome;

          if (outcome.created) {
            logger.info("shadow-ingest workflow triggered", {
              ...logCtx,
              instanceId,
              source: body.source,
              status: snapshot.status,
            });
            return jsonResponse(
              {
                ok: true,
                created: true,
                alreadyTriggered: false,
                instanceId,
                workflow: "nexa-shadow-ingest",
                source: body.source,
                status: snapshot.status,
                statusUrl: `/internal/v1/workflows/${instanceId}`,
              },
              202,
            );
          }

          logger.info("shadow-ingest already triggered (idempotent replay)", {
            ...logCtx,
            instanceId,
            source: body.source,
            status: snapshot.status,
          });
          return jsonResponse(
            {
              ok: true,
              created: false,
              alreadyTriggered: true,
              instanceId,
              workflow: "nexa-shadow-ingest",
              source: body.source,
              status: snapshot.status,
              error: snapshot.error,
              statusUrl: `/internal/v1/workflows/${instanceId}`,
            },
            200,
          );
        } catch (e) {
          logger.error("shadow-ingest trigger failed", { ...logCtx, error: String(e) });
          return jsonResponse({ error: "trigger failed", detail: String(e) }, 500);
        } finally {
          release();
        }
      }

      // ---- Internal workflow status ----
      // Route to the correct workflow binding based on the instance ID prefix:
      //   shadow-* → NEXA_SHADOW_WORKFLOW (B1 shadow ingest)
      //   anything else → NEXA_TEST_WORKFLOW (test object lifecycle)
      const m = url.pathname.match(/^\/internal\/v1\/workflows\/([A-Za-z0-9._-]+)$/);
      if (request.method === "GET" && m) {
        if (!verifyInternalToken(request, env)) {
          logger.warn("unauthorized status attempt", logCtx);
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        const id = m[1];
        const isShadow = id.startsWith("shadow-");
        const client = isShadow ? env.NEXA_SHADOW_WORKFLOW : env.NEXA_TEST_WORKFLOW;
        if (!client) {
          return jsonResponse({ error: "workflow binding not configured" }, 503);
        }
        try {
          const snapshot = await getInstanceSnapshot(client as unknown as Workflow<unknown>, id);
          return jsonResponse(snapshot);
        } catch (e) {
          // A missing instance surfaces here; report it honestly, not as an empty object.
          logger.warn("workflow status lookup failed", { ...logCtx, instanceId: id, error: String(e) });
          return jsonResponse({ error: "instance not found or status unavailable", instanceId: id, detail: String(e) }, 404);
        }
      }

      return jsonResponse({ error: "not found" }, 404);
    } catch (e) {
      logger.error("unhandled error", { ...logCtx, error: String(e) });
      return jsonResponse({ error: "internal error" }, 500);
    }
  },
};

export { TestObjectLifecycleWorkflow };
export { ShadowIngestWorkflow };
