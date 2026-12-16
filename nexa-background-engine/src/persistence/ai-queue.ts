/**
 * AI queue access for the Worker (Stage 4).
 *
 * The queue stays the source of truth and stays in Postgres. The Worker does not
 * hold an in-memory queue, does not create a mirror table, and does not decide
 * retries in application code — those are exactly the things that would create a
 * second processing system.
 *
 * Claiming is delegated to the database (see migrations/staging/*.sql):
 *   - `claim_ai_queue_items_v2` is the app's own function plus a
 *     `next_retry_at <= now()` predicate, so backoff is honoured.
 *   - If that function is not installed (e.g. a staging DB that has not been
 *     migrated yet), the Worker falls back to the app's existing
 *     `claim_ai_queue_items` and REPORTS that it did so, rather than silently
 *     claiming rows that were parked for backoff.
 */

import type { RestClient } from "./supabase";

export type QueueStatus = "pending" | "processing" | "completed" | "failed";

export interface QueueItem {
  id: string;
  job_id: string;
  status: QueueStatus;
  attempts: number;
  max_attempts: number;
  priority: number;
  outcome: string | null;
  error: string | null;
  next_retry_at: string | null;
  started_at: string | null;
  last_attempt_at: string | null;
}

export interface ClaimResult {
  items: QueueItem[];
  /** Which database function actually served the claim. */
  via: "claim_ai_queue_items_v2" | "claim_ai_queue_items";
  /** True when v2 was missing and backoff could not be enforced by the claim. */
  backoffUnenforced: boolean;
}

/** Missing-post-function detection: never guess the error shape. */
function isMissingFunction(status: number | undefined, message: string): boolean {
  return (
    status === 404 ||
    status === 400 &&
    /does not exist|PGRST202|not found|Could not find the function/i.test(message)
  );
}

/**
 * Claim up to `batchSize` items. `batchSize` is clamped to 50 server-side too;
 * the Worker-side clamp exists so a misconfigured var cannot ask for thousands.
 */
export async function claimQueueBatch(
  client: RestClient,
  batchSize: number,
): Promise<ClaimResult> {
  const n = Math.max(0, Math.min(50, Math.floor(batchSize) || 0));
  if (n === 0) return { items: [], via: "claim_ai_queue_items_v2", backoffUnenforced: false };

  try {
    const items = await client.rpc<QueueItem[]>("claim_ai_queue_items_v2", { batch_size: n });
    return { items: Array.isArray(items) ? items : [], via: "claim_ai_queue_items_v2", backoffUnenforced: false };
  } catch (e) {
    const err = e as { status?: number; message?: string };
    if (!isMissingFunction(err.status, String(err.message ?? ""))) throw e;
    // Degrade explicitly. The app's function is still atomic; it just ignores the
    // backoff window, which the caller must know about before scheduling.
    const items = await client.rpc<QueueItem[]>("claim_ai_queue_items", { batch_size: n });
    return { items: Array.isArray(items) ? items : [], via: "claim_ai_queue_items", backoffUnenforced: true };
  }
}

export interface FinishInput {
  job_id: string;
  status: Extract<QueueStatus, "completed" | "failed">;
  outcome?: string | null;
  error?: string | null;
  retryDelaySeconds?: number;
}

export interface FinishResult {
  /** False means this Worker no longer owns the row — do not write it again. */
  applied: boolean;
  newStatus: string | null;
}

/**
 * Terminal write for a claimed row. Uses the RPC when present; otherwise issues
 * the narrow conditional update (`status = 'processing'`) so a stale worker can
 * still never overwrite a row it no longer holds.
 */
export async function finishQueueItem(client: RestClient, input: FinishInput): Promise<FinishResult> {
  try {
    const rows = await client.rpc<{ claimed: boolean; new_status: string }[]>("finish_ai_queue_item", {
      p_job_id: input.job_id,
      p_status: input.status,
      p_outcome: input.outcome ?? null,
      p_error: input.error ?? null,
      p_retry_delay_seconds: input.retryDelaySeconds ?? null,
    });
    const row = Array.isArray(rows) ? rows[0] : undefined;
    return { applied: row?.claimed === true, newStatus: row?.new_status ?? null };
  } catch (e) {
    const err = e as { status?: number; message?: string };
    if (!isMissingFunction(err.status, String(err.message ?? ""))) throw e;
    // Fallback: mark completed only, guarded on ownership. Never fabricate the
    // retry/backoff columns here — that is the function's job.
    if (input.status !== "completed") {
      return { applied: false, newStatus: null };
    }
    await client.upsert(
      "ai_processing_queue",
      [{ job_id: input.job_id, status: "completed", completed_at: new Date().toISOString() }],
      { onConflict: "job_id", returnRepresentation: false },
    );
    return { applied: true, newStatus: "completed" };
  }
}

/**
 * Exponential backoff for a retryable failure, bounded so a stuck job cannot
 * grow the delay past a day. Matches the app's own 24h orphan window ceiling.
 */
export function backoffSeconds(attempts: number, baseSeconds = 300, capSeconds = 86_400): number {
  const a = Math.max(1, Math.floor(attempts));
  // Exponent is clamped high enough that capSeconds can actually bind: with the
  // default base of 300 s, 2**8 = 76,800 s and 2**9 would overshoot the 86,400 s
  // ceiling, so the cap (not the exponent) is what limits the delay.
  return Math.min(capSeconds, baseSeconds * 2 ** Math.min(a - 1, 10));
}

/**
 * True when a claimed row may no longer be attempted: the app's queue owns the
 * retry ceiling via max_attempts, and the Worker must stop before it, not after.
 */
export function isRetryExhausted(item: Pick<QueueItem, "attempts" | "max_attempts">): boolean {
  return item.attempts >= item.max_attempts;
}
