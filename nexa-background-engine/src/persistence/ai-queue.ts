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
 *   - Missing queue functions fail closed. The legacy claim ignores backoff.
 */

import type { RestClient } from "./supabase";

export type QueueStatus = "pending" | "processing" | "completed" | "failed" | "skipped";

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
  via: "claim_ai_queue_items_v2";
  backoffUnenforced: false;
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

  const items = await client.rpc<QueueItem[]>("claim_ai_queue_items_v2", { batch_size: n });
  if (!Array.isArray(items)) throw new Error("Invalid queue claim response");
  return { items, via: "claim_ai_queue_items_v2", backoffUnenforced: false };
}

export interface FinishInput {
  job_id: string;
  /** Preserve the exact Postgres timestamp; JS Date loses microseconds. */
  started_at: string;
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

/** Only the database may complete a claim. Never fall back to an unconditional upsert. */
export async function finishQueueItem(client: RestClient, input: FinishInput): Promise<FinishResult> {
  const rows = await client.rpc<{ claimed: boolean; new_status: string | null }[]>("finish_ai_queue_item", {
    p_job_id: input.job_id,
    p_started_at: input.started_at,
    p_status: input.status,
    p_outcome: input.outcome ?? null,
    p_error: input.error ?? null,
    p_retry_delay_seconds: input.retryDelaySeconds ?? null,
  });
  const row = rows?.[0];
  return { applied: row?.claimed === true, newStatus: row?.new_status ?? null };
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
