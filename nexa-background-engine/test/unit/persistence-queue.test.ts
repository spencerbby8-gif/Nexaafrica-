import { describe, expect, it } from "vitest";
import {
  familyForRegistryKey,
  ingestRunLabelFor,
  jobsSourceFor,
  KNOWN_REGISTRY_KEYS,
  UnknownSourceVocabularyError,
} from "../../src/persistence/source-vocabulary";
import {
  backoffSeconds,
  claimQueueBatch,
  finishQueueItem,
  isRetryExhausted,
} from "../../src/persistence/ai-queue";
import type { RestClient, JsonPayload } from "../../src/persistence/supabase";

// ── Vocabulary: the Worker key, jobs.source and ingest_runs.source are 3 spaces ──

describe("source vocabulary — verified against production values", () => {
  // Read from production `jobs` GROUP BY source and `ingest_runs` last-30-days rows.
  const PRODUCTION_JOBS_SOURCE: Record<string, string> = {
    remotive: "remotive",
    remoteok: "remoteok",
    himalayas: "himalayas",
    "wwr-sales": "weworkremotely",
    "greenhouse-cloudflare": "greenhouse",
  };
  const PRODUCTION_RUNS_LABEL: Record<string, string> = {
    remotive: "remotive:api",
    remoteok: "remoteok:api",
    himalayas: "himalayas:api",
    "wwr-sales": "weworkremotely:rss",
  };

  it("maps every registry key to the jobs.source family that exists in production", () => {
    for (const k of KNOWN_REGISTRY_KEYS) {
      expect(familyForRegistryKey(k)).toBe(PRODUCTION_JOBS_SOURCE[k]);
    }
  });

  it("maps labels for the sources production has actually recorded", () => {
    for (const [k, v] of Object.entries(PRODUCTION_RUNS_LABEL)) {
      expect(ingestRunLabelFor({ source: k })).toBe(v);
    }
  });

  it("a label is never written into jobs.source and a family never into ingest_runs", () => {
    // The whole point of the split: these must not be interchangeable.
    const families = KNOWN_REGISTRY_KEYS.map((k) => familyForRegistryKey(k));
    const labels = KNOWN_REGISTRY_KEYS.map((k) => ingestRunLabelFor({ source: k }));
    expect(families.some((f) => labels.includes(f))).toBe(false);
    expect(labels.every((l) => l.includes(":"))).toBe(true);
    expect(families.every((f) => !f.includes(":"))).toBe(true);
  });

  it("refuses an unmapped source instead of guessing a label", () => {
    expect(() => ingestRunLabelFor({ source: "some-new-board" })).toThrow(
      UnknownSourceVocabularyError,
    );
    expect(() => familyForRegistryKey("nope")).toThrow(UnknownSourceVocabularyError);
  });

  it("takes jobs.source from the normalised jobs, not from the registry key", () => {
    // Adapters already emit the DB family, so they are the authority.
    expect(jobsSourceFor([{ job: { source: "weworkremotely" } }])).toBe("weworkremotely");
  });

  it("rejects a mixed-family slice, which would otherwise dedup against the wrong rows", () => {
    expect(() =>
      jobsSourceFor([{ job: { source: "remotive" } }, { job: { source: "remoteok" } }]),
    ).toThrow(/mixes job families/);
  });

  it("an empty slice yields '' so the caller issues no query at all", () => {
    expect(jobsSourceFor([])).toBe("");
  });
});

// ── Queue access ─────────────────────────────────────────────────────────────

interface RpcCall {
  fn: string;
  args: Record<string, unknown>;
}

function fakeClient(opts: {
  rpcImpl?: (fn: string, args: Record<string, unknown>) => unknown;
  rpcError?: { status?: number; message: string };
}): { client: RestClient; rpcs: RpcCall[]; upserts: JsonPayload[][] } {
  const rpcs: RpcCall[] = [];
  const upserts: JsonPayload[][] = [];
  const client: RestClient = {
    requests: 0,
    reserve() {
      // no-op in the fake: the real client uses this to guarantee the audit write
    },
    async select() {
      return [];
    },
    async upsert(_t, rows) {
      upserts.push(rows);
      return [];
    },
    async insert() {
      return [];
    },
    async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
      rpcs.push({ fn, args });
      if (opts.rpcError && fn !== "claim_ai_queue_items") {
        throw Object.assign(new Error(opts.rpcError.message), { status: opts.rpcError.status });
      }
      return (opts.rpcImpl ? opts.rpcImpl(fn, args) : []) as T;
    },
  };
  return { client, rpcs, upserts };
}

const MISSING_V2 = { status: 404, message: "Could not find the function claim_ai_queue_items_v2" };

describe("claimQueueBatch — backoff must be honoured", () => {
  it("prefers the v2 function that filters on next_retry_at", async () => {
    const { client, rpcs } = fakeClient({ rpcImpl: () => [{ id: "a", job_id: "j" }] });
    const r = await claimQueueBatch(client, 10);
    expect(r.via).toBe("claim_ai_queue_items_v2");
    expect(r.backoffUnenforced).toBe(false);
    expect(r.items.length).toBe(1);
    expect(rpcs[0].fn).toBe("claim_ai_queue_items_v2");
    expect(rpcs[0].args).toEqual({ batch_size: 10 });
  });

  it("falls back to the app's existing function but REPORTS that backoff is unenforced", async () => {
    const { client, rpcs } = fakeClient({
      rpcError: MISSING_V2,
      rpcImpl: (fn) => (fn === "claim_ai_queue_items" ? [{ id: "b", job_id: "j2" }] : []),
    });
    const r = await claimQueueBatch(client, 5);
    expect(r.via).toBe("claim_ai_queue_items");
    expect(r.backoffUnenforced).toBe(true);
    expect(rpcs.map((c) => c.fn)).toEqual([
      "claim_ai_queue_items_v2",
      "claim_ai_queue_items",
    ]);
  });

  it("does NOT swallow a real database error into a silent fallback", async () => {
    const { client } = fakeClient({
      rpcError: { status: 500, message: "deadlock detected" },
    });
    await expect(claimQueueBatch(client, 5)).rejects.toThrow(/deadlock/);
  });

  it("clamps an oversized batch locally so one run cannot take the whole queue", async () => {
    const { client, rpcs } = fakeClient({ rpcImpl: () => [] });
    await claimQueueBatch(client, 100_000);
    expect(rpcs[0].args.batch_size).toBe(50);
  });

  it("issues no request for a zero or negative batch", async () => {
    const { client, rpcs } = fakeClient({});
    expect((await claimQueueBatch(client, 0)).items).toEqual([]);
    expect((await claimQueueBatch(client, -5)).items).toEqual([]);
    expect(rpcs.length).toBe(0);
  });
});

describe("finishQueueItem", () => {
  it("routes through the guarded RPC so a stale worker cannot rewrite a row", async () => {
    const { client, rpcs } = fakeClient({ rpcImpl: () => [{ claimed: true, new_status: "completed" }] });
    const r = await finishQueueItem(client, { job_id: "j1", status: "completed", outcome: "ok" });
    expect(r).toEqual({ applied: true, newStatus: "completed" });
    expect(rpcs[0].fn).toBe("finish_ai_queue_item");
    expect(rpcs[0].args.p_job_id).toBe("j1");
  });

  it("reports applied=false when the row is no longer ours", async () => {
    const { client } = fakeClient({ rpcImpl: () => [{ claimed: false, new_status: null }] });
    const r = await finishQueueItem(client, { job_id: "j1", status: "failed", error: "x" });
    expect(r.applied).toBe(false);
  });

  it("with no RPC installed, still completes but refuses to fake a retry write", async () => {
    const { client, upserts } = fakeClient({ rpcError: MISSING_V2, rpcImpl: () => [] });
    const ok = await finishQueueItem(client, { job_id: "j1", status: "completed" });
    expect(ok.applied).toBe(true);
    expect(upserts[0][0]).toMatchObject({ job_id: "j1", status: "completed" });

    const failed = await finishQueueItem(client, { job_id: "j1", status: "failed", error: "boom" });
    expect(failed.applied).toBe(false); // never guess backoff columns
  });
});

describe("retry arithmetic", () => {
  it("backs off exponentially and caps at the app's 24h orphan window", () => {
    expect(backoffSeconds(1)).toBe(300);
    expect(backoffSeconds(2)).toBe(600);
    expect(backoffSeconds(3)).toBe(1200);
    expect(backoffSeconds(30)).toBe(86_400);
  });

  it("stops at max_attempts, i.e. before the queue's own ceiling is exceeded", () => {
    expect(isRetryExhausted({ attempts: 2, max_attempts: 3 })).toBe(false);
    expect(isRetryExhausted({ attempts: 3, max_attempts: 3 })).toBe(true);
    // claim increments attempts at claim time, so 1 attempt already means 1 used.
    expect(isRetryExhausted({ attempts: 1, max_attempts: 1 })).toBe(true);
  });
});
