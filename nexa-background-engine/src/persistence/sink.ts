/**
 * Persistence sink used by the shadow-ingest workflow (Stage 3 wiring).
 *
 * Everything about talking to Supabase is behind one object with two methods so
 * the workflow stays readable and so the whole feature is controlled by env
 * bindings: with no SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY the sink is
 * `disabled` and the workflow behaves exactly as it did before this integration
 * (R2 only). That keeps the staging rollout reversible and keeps existing R2
 * evidence reproducible.
 *
 * Failure policy: a persistence error NEVER loses ingestion work and NEVER
 * silently succeeds. The sink captures the error, the workflow still writes the
 * R2 slices it already wrote, and the error is surfaced in the run summary plus
 * the ingest_runs row (ok=false). This mirrors the app's own behaviour, where
 * `/api/ingest/run` records a failed run rather than throwing away the audit
 * trail.
 */

import { createRestClient, persistJobs, recordIngestRun } from "./supabase";
import type { IngestRunCounts, RestClient } from "./supabase";
import { buildIngestRunRow } from "./supabase";
import { enrichIntelligence } from "../ingest/enrich";
import type { ShadowJobResult } from "../types";
import type { SourceRegistryEntry } from "../ingest/sources-registry";
import { ingestRunLabelFor } from "./source-vocabulary";

export interface SinkEnv {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /** "on"/"1" to write; absent means R2-only. */
  PERSIST_TO_SUPABASE?: string;
  INGEST_DB_BATCH_SIZE?: string;
  /** Hard ceiling on PostgREST requests for one run. */
  INGEST_DB_MAX_REQUESTS?: string;
}

export interface SliceCounters {
  requests: number;
  persisted: number;
  inserted: number;
  refreshed: number;
  materiallyChanged: number;
  rejected: number;
  enqueued: number;
  error: string | null;
}

const empty = (requests = 0): SliceCounters => ({
  requests,
  persisted: 0,
  inserted: 0,
  refreshed: 0,
  materiallyChanged: 0,
  rejected: 0,
  enqueued: 0,
  error: null,
});

export interface PersistenceSink {
  readonly enabled: boolean;
  readonly reason: string;
  persist(items: ShadowJobResult[]): Promise<SliceCounters>;
  finish(counts: IngestRunCounts, startedAtIso: string, error: string | null): Promise<{ created: boolean; requests: number }>;
  readonly totalRequests: () => number;
}

function onFlag(v: string | undefined): boolean {
  const s = (v ?? "").trim().toLowerCase();
  return s === "on" || s === "1" || s === "true" || s === "yes";
}

export function createPersistenceSink(
  env: SinkEnv,
  entry: Pick<SourceRegistryEntry, "source">,
  log: (msg: string, extra?: Record<string, unknown>) => void,
): PersistenceSink {
  const url = (env.SUPABASE_URL ?? "").trim();
  const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();

  if (!onFlag(env.PERSIST_TO_SUPABASE)) {
    return disabled("PERSIST_TO_SUPABASE is not on");
  }
  if (!url || !key) {
    return disabled("SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY not bound");
  }

  let label: string;
  try {
    label = ingestRunLabelFor(entry);
  } catch (e) {
    return disabled(e instanceof Error ? e.message : String(e));
  }

  const maxRequests = Math.max(1, Math.min(45, Number.parseInt(env.INGEST_DB_MAX_REQUESTS ?? "40", 10) || 40));
  const batchSize = Math.max(1, Math.min(100, Number.parseInt(env.INGEST_DB_BATCH_SIZE ?? "50", 10) || 50));
  const client: RestClient = createRestClient({
    url,
    serviceRoleKey: key,
    maxRequests,
    timeoutMs: 10_000,
  });
  let requests = 0;

  return {
    enabled: true,
    reason: "enabled",
    totalRequests: () => requests,

    async persist(items) {
      if (items.length === 0) return empty();
      try {
        const inputs = items.map((it) => ({
          job: it.job,
          slug: it.slug,
          content_hash: it.content_hash,
          // Same engine the app uses, ported and parity-tested.
          intelligence: it.job.intelligence ?? enrichIntelligence(it.job).intelligence,
        }));
        const r = await persistJobs(client, label, inputs, { batchSize });
        requests = r.requests;
        return {
          requests: r.requests,
          persisted: r.persisted,
          inserted: r.inserted,
          refreshed: r.refreshed,
          materiallyChanged: r.materiallyChanged,
          rejected: r.rejected,
          enqueued: r.enqueued,
          error: null,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Already sanitised inside the client; never include the key.
        log("persistence slice failed", { source: label, error: msg.slice(0, 200) });
        const c = empty(client.requests);
        c.error = msg.slice(0, 200);
        requests = c.requests;
        return c;
      }
    },

    async finish(counts, startedAtIso, error) {
      try {
        const row = buildIngestRunRow(label, `${label}@${startedAtIso}`, counts, startedAtIso, error);
        const r = await recordIngestRun(client, row);
        requests = client.requests;
        return { created: r.created, requests };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log("ingest_runs write failed", { source: label, error: msg.slice(0, 200) });
        return { created: false, requests: client.requests };
      }
    },
  };
}

function disabled(reason: string): PersistenceSink {
  const noop = empty();
  return {
    enabled: false,
    reason,
    async persist() {
      return noop;
    },
    async finish() {
      return { created: false, requests: 0 };
    },
    totalRequests: () => 0,
  };
}
