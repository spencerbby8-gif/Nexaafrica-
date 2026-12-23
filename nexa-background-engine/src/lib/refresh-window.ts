/**
 * Weekly refresh window: the 7-day cooldown and the distributed execution lock.
 *
 * WHY THIS EXISTS
 * ---------------
 * The job/intelligence refresh must run ONCE PER SEVEN DAYS. A cron expression
 * alone cannot guarantee that: a manual trigger, a retried scheduled event, a
 * re-delivered invocation, or two overlapping isolates could each start another
 * ingest within the same week. The old `scheduled()` handler was worse than
 * that — it derived its instance id from `floor(scheduledTime / 3_600_000)`, an
 * HOURLY slot, so an hourly cron ingested a rotating source every hour.
 *
 * THE MECHANISM
 * -------------
 * Two properties, both durable across isolates and deployments:
 *
 *   1. COOLDOWN — time is divided into fixed 7-day windows derived from a
 *      server-side timestamp: `window = floor(ts / WEEK_MS)`. Exactly 7 days
 *      apart (the cron cadence) always lands in a DIFFERENT window, so the
 *      scheduled run is never suppressed; any second attempt inside the same
 *      window is.
 *
 *   2. LOCK — the Workflows instance id is `shadow-w<window>-<source>`. A
 *      Workflows instance id is unique for the lifetime of the workflow, and
 *      `Workflow.create()` rejects a duplicate id with `instance.already_exists`.
 *      So claiming the id IS acquiring the lock: the winner starts the ingest,
 *      every other caller (another isolate, a retry, a manual trigger) gets the
 *      real status of the run that already owns this window and does no work.
 *      No database row, no advisory lock, no lease table, no cleanup job.
 *
 * Because the window is derived from `Date.now()` / `event.scheduledTime` inside
 * the Worker, a caller cannot request a different window: there is no parameter
 * for it, so "cooldown bypass" is not an expressible request.
 *
 * RETRIES are bounded per window: attempt 0 is the scheduled run; if it ends
 * `errored`/`terminated`, at most ONE retry instance (`-r1`) may be claimed.
 * Anything after that reports `retry_exhausted` and does nothing, so a
 * permanently failing source cannot be turned into an ingest loop.
 *
 * NO CATCH-UP: only the CURRENT window is ever considered. Waking up after weeks
 * of downtime runs one fresh window; it never replays the missed ones.
 */

import { decidePersistence } from "../persistence/guard";
import { deterministicRunId } from "../persistence/supabase";
import { resolveLimits } from "./config";
import { createOrGetInstance } from "./workflow";

/** Seven days. The single source of truth for the cadence. */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Boundary the windows are measured from: Monday 1970-01-05T02:00:00Z.
 *
 * Anchoring matters. Buckets counted from the Unix epoch start on a Thursday,
 * so the Monday cron tick would land in the MIDDLE of a bucket and a manual run
 * on the preceding Sunday would consume the same window and suppress the
 * scheduled refresh. With this anchor every window opens exactly when the cron
 * fires (Monday 02:00 UTC = Monday 03:00 Africa/Lagos), so the scheduled tick
 * always starts a fresh window and can never be starved by an earlier manual
 * run. A manual run inside the current week simply IS that week's refresh.
 */
export const ANCHOR_MS = Date.UTC(1970, 0, 5, 2, 0, 0);

/** Attempts allowed per source per window (initial + one retry). */
export const MAX_WINDOW_ATTEMPTS = 2;

/**
 * Sources refreshed in one window. Kept identical to the previous rotation list
 * so the schedule change does not change WHICH sources are covered.
 */
export const REFRESH_SOURCES = [
  "wwr-sales",
  "remoteok",
  "himalayas",
  "remotive",
  "greenhouse-cloudflare",
] as const;

export type RefreshSource = (typeof REFRESH_SOURCES)[number];

/**
 * Window index for an instant: `floor((ts - ANCHOR) / 7 days)`.
 * Throws on an unusable timestamp rather than silently granting a new window.
 */
export function refreshWindow(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) throw new Error(`refreshWindow: invalid timestamp ${String(ts)}`);
  return Math.floor((ts - ANCHOR_MS) / WEEK_MS);
}

/** UTC instant the window opened (for reporting / logs). */
export function windowStartIso(window: number): string {
  return new Date(ANCHOR_MS + window * WEEK_MS).toISOString();
}

/** UTC instant the window closes; the next window opens here. */
export function windowEndIso(window: number): string {
  return new Date(ANCHOR_MS + (window + 1) * WEEK_MS).toISOString();
}

/** Durable lock key. Unique per (window, source, attempt). */
export function refreshInstanceId(window: number, source: string, attempt = 0): string {
  const base = `shadow-w${window}-${source}`;
  return attempt > 0 ? `${base}-r${attempt}` : base;
}

/**
 * Hard ceiling on records accepted across the whole window: per-source cap times
 * the number of sources. Reported in `/internal/v1/refresh/window` so the limit
 * is observable rather than implied.
 */
export function windowRecordCeiling(env: Env): number {
  const perSource = Number(env.INGEST_MAX_RECORDS_PER_SOURCE);
  const safe = Number.isFinite(perSource) && perSource > 0 ? Math.floor(perSource) : 400;
  return safe * REFRESH_SOURCES.length;
}

export type RefreshAction = "started" | "retried" | "skipped";

export interface RefreshEvent {
  window: number;
  source: string;
  attempt: number;
  action: RefreshAction;
  reason: string;
  instanceId: string;
  status?: string;
}

/**
 * Persist one scheduler decision (every run AND every skip) into `ingest_runs`.
 *
 * `ingest_runs` is the existing ingestion ledger, so a skip is recorded next to
 * the runs it explains instead of only going to the log. The row is written with
 * `source = 'scheduler'` — deliberately not a real source label — so
 * per-source health/failure accounting (`refresh_engine.sql` consecutive
 * failures, `/api/ingest/status`) is unaffected by scheduler bookkeeping.
 *
 * The row id is deterministic from (window, source, action, reason), so a burst
 * of repeated triggers records ONE skip row per window rather than N.
 *
 * Returns `{recorded:false}` when persistence is not authorised or the write
 * fails; the caller still logs, and never fails the refresh because of it.
 */
export async function recordRefreshEvent(
  env: Env,
  ev: RefreshEvent,
): Promise<{ recorded: boolean; detail?: string }> {
  const gate = decidePersistence(env);
  if (!gate.enabled) return { recorded: false, detail: "persistence_disabled" };

  const url = (env.SUPABASE_URL ?? "").replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return { recorded: false, detail: "missing_credentials" };

  const now = new Date().toISOString();
  const row = {
    id: deterministicRunId("nexa-refresh-event", String(ev.window), ev.source, ev.action, ev.reason),
    source: "scheduler",
    ok: false,
    fetched: 0,
    inserted: 0,
    skipped: 0,
    rejected: 0,
    error: `refresh ${ev.action}: window=${ev.window} attempt=${ev.attempt} source=${ev.source} reason=${ev.reason} instance=${ev.instanceId}${ev.status ? ` status=${ev.status}` : ""}`.slice(0, 400),
    created_at: now,
    ran_at: now,
  };

  try {
    const res = await fetch(`${url}/rest/v1/ingest_runs?on_conflict=id`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        apikey: key,
        authorization: `Bearer ${key}`,
        // Duplicate deterministic id => this window already recorded it.
        prefer: "resolution=ignore-duplicates,return=minimal",
      },
      body: JSON.stringify([row]),
    });
    if (!res.ok) return { recorded: false, detail: `http_${res.status}` };
    return { recorded: true };
  } catch (e) {
    return { recorded: false, detail: String(e) };
  }
}

/**
 * Run ONE weekly refresh window.
 *
 * Everything about the cadence lives here:
 *  - the window is passed in and never accepted from a caller (no bypass);
 *  - the Workflows instance id doubles as the distributed lock, so a duplicate
 *    or concurrent invocation cannot start a second ingest for the same
 *    (window, source);
 *  - at most MAX_WINDOW_ATTEMPTS attempts per source per window (initial + one
 *    retry after errored/terminated), so a failing source cannot loop;
 *  - sources run sequentially, keeping concurrent writers at one;
 *  - only the current window is considered — no catch-up of missed weeks;
 *  - every start AND every skip is written to `ingest_runs` (source
 *    `scheduler`) before the handler returns.
 */
export async function runRefreshWindow(env: Env, window: number): Promise<RefreshEvent[]> {
  const workflow = env.NEXA_SHADOW_WORKFLOW;
  if (!workflow) throw new Error("missing ingest workflow");
  if (env.ENVIRONMENT === "production" && !decidePersistence(env).enabled) {
    throw new Error("scheduled production persistence is not authorized");
  }

  const perSourceEnv = Number(env.INGEST_MAX_RECORDS_PER_SOURCE);
  const maxRecordsPerSource =
    Number.isFinite(perSourceEnv) && perSourceEnv > 0 ? Math.floor(perSourceEnv) : 400;
  const params = {
    sliceLimits: { maxRecordsPerSource },
    executionBudgetMs: resolveLimits(env).executionBudgetMs,
  };

  const events: RefreshEvent[] = [];
  for (const source of REFRESH_SOURCES) {
    const claim = { ...params, source };
    const firstId = refreshInstanceId(window, source, 0);
    const first = await createOrGetInstance(workflow as unknown as Workflow<never>, firstId, claim);
    if (first.created) {
      events.push({ window, source, attempt: 0, action: "started", reason: "window_claimed", instanceId: firstId, status: first.snapshot.status });
      continue;
    }
    const status = first.snapshot.status;
    if (status === "errored" || status === "terminated") {
      // Bounded retry: one attempt per window, and only after a real failure.
      const retryId = refreshInstanceId(window, source, 1);
      const retry = await createOrGetInstance(workflow as unknown as Workflow<never>, retryId, claim);
      if (retry.created) {
        events.push({ window, source, attempt: 1, action: "retried", reason: `retry_after_${status}`, instanceId: retryId, status: retry.snapshot.status });
      } else {
        events.push({ window, source, attempt: MAX_WINDOW_ATTEMPTS - 1, action: "skipped", reason: "retry_exhausted", instanceId: retryId, status: retry.snapshot.status });
      }
      continue;
    }
    // Cooldown inside the window: a run already owns this (window, source).
    events.push({ window, source, attempt: 0, action: "skipped", reason: "cooldown_active", instanceId: firstId, status });
  }

  for (const ev of events) {
    const rec = await recordRefreshEvent(env, ev);
    if (!rec.recorded) {
      console.warn(JSON.stringify({ event: "refresh_record_failed", window, source: ev.source, action: ev.action, detail: rec.detail }));
    }
  }
  return events;
}
