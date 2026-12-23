/**
 * Production Worker entry.
 *
 * Delegates to vinext's fetch handler exactly as documented
 * (`import handler from "vinext/server/fetch-handler"`), but wraps it in the
 * public response cache so anonymous visitors are served pre-rendered HTML from
 * R2 instead of paying for a full Next.js render on every request — the render
 * is what exceeds the account's CPU budget and returns error 1102.
 *
 * What is deliberately NOT here:
 *   - no caching of authenticated traffic (the request gate in `edge-cache.ts`
 *     refuses any request carrying a Supabase auth cookie or Authorization);
 *   - no caching of `Set-Cookie` responses;
 *   - no unbounded key space (allowlisted query params only);
 *   - no stampede: cold keys collapse into one render, stale keys are served
 *     immediately while one background refresh runs.
 *
 * Every request still invokes the Worker and therefore still counts against the
 * account's daily request quota. This cache reduces CPU, not invocations.
 */

import handler from "vinext/server/fetch-handler";
export * from "vinext/server/fetch-handler";

import {
  MemoryCache,
  isFresh,
  isServable,
  isStorable,
  planRequest,
  replayableHeaders,
  singleFlight,
  toResponse,
  type CacheState,
  type Entry,
  type Plan,
} from "./edge-cache";
import { readEntry, readGeneration, registerCacheBucket, writeEntry, type Env } from "./r2-cache-store";

export interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

type HandlerEnv = Env & { NEXA_BUILD_COMMIT?: string; CF_VERSION_METADATA?: { id?: string } };

const memory = new MemoryCache();

/** Identifies the deployed build, so a deploy can never serve the previous HTML. */
function buildId(env: HandlerEnv): string {
  const version = env.CF_VERSION_METADATA?.id;
  if (version) return version;
  const commit = env.NEXA_BUILD_COMMIT;
  return commit && commit.length >= 7 ? commit.slice(0, 12) : "dev";
}

function withCacheState(res: Response, state: CacheState): Response {
  try {
    const headers = new Headers(res.headers);
    headers.set("x-nexa-cache", state.toLowerCase());
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  } catch {
    return res;
  }
}

/**
 * Render through vinext and, when eligible, store the result.
 *
 * Returns the ENTRY (immutable text + headers), never a `Response`: a Response
 * body can be consumed once, so handing the same instance to every request that
 * joined this flight produced "Body has already been used". Each caller builds
 * its own Response from the entry instead.
 *
 * Returns null when the response is not storable (redirect, 404, Set-Cookie,
 * oversized, stream) — the caller then renders for itself, because such a
 * response cannot be shared at all.
 */
async function renderToEntry(
  plan: Plan,
  request: Request,
  env: HandlerEnv,
  ctx: WorkerContext,
  generation: number,
): Promise<Entry | null> {
  const res = await handler.fetch(request as never, env as never, ctx as never);
  if (!isStorableCandidate(res)) {
    // Nothing to store, and this body belongs to the caller: drain it there.
    return null;
  }
  let body: string;
  try {
    body = await res.clone().text();
  } catch {
    return null;
  }
  if (!isStorable(res, body.length)) return null;

  const entry: Entry = {
    body,
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'text/html; charset=utf-8',
    headers: replayableHeaders(res),
    storedAt: Date.now(),
    generation,
    url: plan.url,
  };
  memory.set(plan.key, entry);
  ctx.waitUntil(writeEntry(env.CACHE_BODIES, plan.key, entry));
  return entry;
}

/** Render without sharing the response with anyone else in this flight. */
async function renderDirect(request: Request, env: HandlerEnv, ctx: WorkerContext): Promise<Response> {
  const res = await handler.fetch(request as never, env as never, ctx as never);
  return withCacheState(res, 'MISS');
}

function isStorableCandidate(res: Response): boolean {
  if (res.status !== 200) return false;
  if (res.headers.has("set-cookie")) return false;
  return true;
}

/** Re-render a key in the background; one refresh per key across the isolate. */
async function refresh(plan: Plan, env: HandlerEnv, ctx: WorkerContext, generation: number): Promise<void> {
  await singleFlight(`refresh:${plan.key}`, async () => {
    const request = new Request(plan.url, {
      headers: { accept: "text/html,application/xhtml+xml", "x-nexa-cache-refresh": "1" },
    });
    await renderToEntry(plan, request, env, ctx, generation);
  });
}

async function handle(request: Request, env: HandlerEnv, ctx: WorkerContext): Promise<Response> {
  // Expose the binding to Next route handlers (app/api/cache/rebuild).
  registerCacheBucket(env.CACHE_BODIES);
  const plan = planRequest(request, buildId(env));
  if (!plan) return handler.fetch(request as never, env as never, ctx as never);

  let generation = 0;
  try {
    generation = await readGeneration(env.CACHE_BODIES);

    const local = memory.get(plan.key);
    if (local && isFresh(local, plan, generation)) return toResponse(local, "HIT");

    const stored = local ?? (await readEntry(env.CACHE_BODIES, plan.key));
    if (stored && isServable(stored, plan)) {
      memory.set(plan.key, stored);
      const fresh = isFresh(stored, plan, generation);
      if (!fresh) ctx.waitUntil(refresh(plan, env, ctx, generation));
      return toResponse(stored, fresh ? "HIT" : "STALE");
    }
  } catch {
    // Cache infrastructure problems must degrade to a plain render, never a 5xx.
  }

  const outcome = await singleFlight(plan.key, () => renderToEntry(plan, request, env, ctx, generation));
  if (outcome) return toResponse(outcome, "MISS");
  // Not storable (redirect / 404 / Set-Cookie / too large): this response is the
  // caller's own, so render it here rather than sharing one body.
  return renderDirect(request, env, ctx);
}

export default {
  async fetch(request: Request, env: HandlerEnv, ctx: WorkerContext): Promise<Response> {
    try {
      return await handle(request, env, ctx);
    } catch {
      // Last resort: uncaught errors inside the wrapper must not turn a page
      // request into a 500 that the platform would report as a Worker exception.
      try {
        return await handler.fetch(request as never, env as never, ctx as never);
      } catch {
        return new Response("Service temporarily unavailable", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
    }
  },
};
