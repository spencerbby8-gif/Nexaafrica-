import { describe, expect, it } from "vitest";
import {
  buildIngestRunRow,
  buildJobWritePlan,
  buildMaterialChangeQueue,
  buildQueueUpsert,
  createRestClient,
  deterministicRunId,
  persistJobs,
  recordIngestRun,
  sanitizeErrorBody,
  PersistenceBudgetError,
  type ExistingJobRow,
  type PersistJobInput,
} from "../../src/persistence/supabase";
import type { NormalizedJob } from "../../src/ingest/normalize";

const FAKE_KEY = "eyJhbGciOiJIUzI1NiJ9.SUPERSECRETVALUE.sig";

const job = (over: Partial<NormalizedJob> = {}): NormalizedJob =>
  ({
    title: "Backend Engineer",
    company: "Acme",
    company_logo: null,
    description_md: "Build things that last for many years and do real work.",
    apply_url: "https://example.com/apply/1",
    category: "Engineering",
    location: "Remote",
    country: "Global",
    salary_range: "$90k - $120k",
    employment_type: "full_time",
    tags: ["remote"],
    is_remote: true,
    is_open_to_africa: true,
    eligibility: "likely",
    posted_at: null,
    source: "remotive",
    source_id: "r-1",
    expires_at: null,
    ...over,
  }) as NormalizedJob;

const intelligence = {
  employment_type: "full_time",
  salary: { min: 90_000, max: 120_000, currency: "USD", period: "year" },
  signals: [],
} as never;

const input = (over: Partial<NormalizedJob> = {}): PersistJobInput => ({
  job: job(over),
  slug: "backend-engineer-acme-global",
  content_hash: "hash-a",
  intelligence,
});

const existing = (over: Partial<ExistingJobRow> = {}): ExistingJobRow => ({
  id: "11111111-1111-4111-8111-111111111111",
  source_id: "r-1",
  first_seen_at: "2026-01-01T00:00:00.000Z",
  refresh_count: 3,
  content_hash: "hash-a",
  ...over,
});

describe("buildJobWritePlan — app parity", () => {
  it("a first sighting is an insert: refresh_count 1, priority 10, no material change", () => {
    const p = buildJobWritePlan(input(), null, "2026-12-15T12:00:00.000Z");
    expect(p.outcome).toBe("inserted");
    expect(p.queuePriority).toBe(10);
    expect(p.materialChange).toBe(false);
    expect(p.row.refresh_count).toBe(1);
    expect(p.row.first_seen_at).toBe("2026-12-15T12:00:00.000Z");
    expect(p.row.materially_changed_at).toBeNull();
  });

  it("a re-sighting increments refresh_count and keeps first_seen_at", () => {
    const p = buildJobWritePlan(input(), existing(), "2026-12-15T12:00:00.000Z");
    expect(p.outcome).toBe("refreshed");
    expect(p.queuePriority).toBe(0);
    expect(p.row.refresh_count).toBe(4); // 3 + 1, exactly as run.ts does
    expect(p.row.first_seen_at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("a differing content_hash is a material change and stamps materially_changed_at", () => {
    const p = buildJobWritePlan(
      input(),
      existing({ content_hash: "hash-OLD" }),
      "2026-12-15T12:00:00.000Z",
    );
    expect(p.outcome).toBe("materially_changed");
    expect(p.materialChange).toBe(true);
    expect(p.row.materially_changed_at).toBe("2026-12-15T12:00:00.000Z");
  });

  it("never sends an object to the TEXT eligibility column", () => {
    const p = buildJobWritePlan(input({ eligibility: "explicit" }), null, "x");
    expect(typeof p.row.eligibility).toBe("string");
    expect(p.row.eligibility).toBe("explicit");
  });

  it("omits trust columns entirely when no provider is wired, and includes them when one is", () => {
    const without = buildJobWritePlan(input(), null, "x");
    for (const k of ["trust_score", "trust_confidence", "trust_signals", "is_flagged"]) {
      expect(without.row).not.toHaveProperty(k);
    }
    const withTrust = buildJobWritePlan(input(), null, "x", {
      trust_score: 71,
      trust_confidence: "medium",
      trust_signals: [],
      trust_version: 1,
      is_flagged: false,
      flagged_reason: null,
    });
    expect(withTrust.row.trust_score).toBe(71);
  });

  it("writes only columns that exist on jobs — no invented parallel fields", () => {
    const realColumns = new Set([
      "id", "slug", "title", "company", "company_logo", "description_md", "apply_url",
      "category", "location", "country", "salary_range", "employment_type", "tags",
      "is_remote", "is_open_to_africa", "source", "source_id", "created_at", "expires_at",
      "is_active", "posted_at", "eligibility", "salary_min", "salary_max", "salary_currency",
      "salary_period", "intelligence", "trust_score", "trust_confidence", "trust_signals",
      "trust_version", "is_flagged", "flagged_reason", "duplicate_of", "first_seen_at",
      "last_seen_at", "refresh_count", "last_refreshed_at", "evidence_state", "content_hash",
      "materially_changed_at",
    ]);
    const p = buildJobWritePlan(input(), null, "x");
    const extras = Object.keys(p.row).filter(
      (k) => !realColumns.has(k) && p.row[k] !== undefined,
    );
    expect(extras).toEqual([]);
  });
});

describe("queue plans", () => {
  it("defaults to pending with the app's priority mapping", () => {
    expect(buildQueueUpsert(buildJobWritePlan(input(), null, "x"), "j1")).toEqual({
      job_id: "j1",
      status: "pending",
      priority: 10,
    });
    expect(buildQueueUpsert(buildJobWritePlan(input(), existing(), "x"), "j1").priority).toBe(0);
  });

  it("a material change forces priority 15, resets attempts and sets next_retry_at=now", () => {
    const now = "2026-12-15T12:00:00.000Z";
    const p = buildMaterialChangeQueue("j1", now);
    expect(p.priority).toBe(15); // above new (10) and refresh (0)
    expect(p.attempts).toBe(0);
    expect(p.next_retry_at).toBe(now);
    expect(p.started_at).toBeNull();
    expect(p.completed_at).toBeNull();
  });
});

describe("ingest_runs row", () => {
  it("id is deterministic per (source, instanceId) so a step retry cannot duplicate the audit row", () => {
    const a = buildIngestRunRow("remotive:api", "inst-1", {
      fetched: 12, inserted: 4, skipped: 6, rejected: 2, truncated: 0, cap: 400,
    }, "2026-12-15T04:55:41.000Z");
    const b = buildIngestRunRow("remotive:api", "inst-1", {
      fetched: 99, inserted: 99, skipped: 0, rejected: 0, truncated: 0, cap: 400,
    }, "2026-12-15T09:00:00.000Z");
    expect(a.id).toBe(b.id);
    expect(buildIngestRunRow("remoteok:api", "inst-1", {
      fetched: 0, inserted: 0, skipped: 0, rejected: 0, truncated: 0, cap: 400,
    }, "x").id).not.toBe(a.id);
  });

  it("is a valid UUID (8-4-4-4-12, version nibble 5)", () => {
    const r = deterministicRunId("nexa-ingest-run", "s", "i");
    expect(r).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("keeps the app's ok=false rule and reports the cap as truncation, not a short feed", () => {
    const r = buildIngestRunRow(
      "weworkremotely:rss", "i", {
        fetched: 1079, inserted: 400, skipped: 0, rejected: 0, truncated: 679, cap: 400,
      }, "x", "boom",
    );
    expect(r.ok).toBe(false);
    expect(r.error).toBe("boom");
  });
});

// ── Client behaviour, against a stub fetch ───────────────────────────────────

interface Recorded {
  url: string;
  decoded: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const cfg = (fetchImpl: typeof fetch, maxRequests = 50) => ({
  url: "https://ref.supabase.co",
  serviceRoleKey: FAKE_KEY,
  maxRequests,
  fetchImpl,
});

function stubFetch(
  handler: (url: string, init: RequestInit) => { status: number; body: unknown },
): { calls: Recorded[]; fetchImpl: typeof fetch } {
  const calls: Recorded[] = [];
  const fetchImpl = (async (url: unknown, init: RequestInit) => {
    const u = String(url);
    calls.push({
      url: u,
      decoded: decodeURIComponent(u),
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const r = handler(u, init);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)),
    } as Response;
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("createRestClient — budget and secret hygiene", () => {
  it("counts every PostgREST call and refuses the one after the budget", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 200, body: [] }));
    const client = createRestClient(cfg(fetchImpl, 2));
    await client.select("jobs", { select: "id" });
    await client.select("jobs", { select: "id" });
    await expect(client.select("jobs", { select: "id" })).rejects.toBeInstanceOf(
      PersistenceBudgetError,
    );
    // The refusal happened BEFORE a third request left the Worker.
    expect(calls.length).toBe(2);
    expect(client.requests).toBe(2);
  });

  it("never puts the service key in a URL and sends it as both required headers", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 200, body: [] }));
    await createRestClient(cfg(fetchImpl)).select("jobs", { select: "id" });
    expect(calls[0].url).not.toContain(FAKE_KEY);
    expect(calls[0].headers.apikey).toBe(FAKE_KEY);
    expect(calls[0].headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
  });

  it("redacts a JWT-shaped error body before it can reach a log or an output field", async () => {
    const { fetchImpl } = stubFetch(() => ({
      status: 400,
      body: `{"message":"bad","apikey":"${FAKE_KEY}"}`,
    }));
    const err = await createRestClient(cfg(fetchImpl))
      .select("jobs", { select: "id" })
      .catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("SUPERSECRETVALUE");
    expect((err as Error).message).toContain("[redacted");
  });

  it("sanitizeErrorBody strips both JWTs and named credentials", () => {
    const s = sanitizeErrorBody(`k=${FAKE_KEY} apikey: abc123 service_role="z"`);
    expect(s).not.toContain("SUPERSECRETVALUE");
    expect(s).not.toContain("abc123");
  });

  it("maps app-parity options onto PostgREST Prefer and query params", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 201, body: [{ id: "x" }] }));
    const client = createRestClient(cfg(fetchImpl));
    // ignoreDuplicates: true — the queue re-sight path
    await client.upsert("ai_processing_queue", [{ job_id: "j" }], {
      onConflict: "job_id",
      ignoreDuplicates: true,
      returnRepresentation: true,
    });
    expect(calls[0].url).toContain("on_conflict=job_id");
    expect(calls[0].headers.Prefer).toContain("resolution=ignore-duplicates");
    expect(calls[0].headers.Prefer).toContain("return=representation");
    // merge-duplicates — the default the jobs upsert needs
    await client.upsert("jobs", [{ slug: "s" }], { onConflict: "source,source_id" });
    expect(calls[1].headers.Prefer).toContain("resolution=merge-duplicates");
    expect(calls[1].url).toContain("on_conflict=source%2Csource_id");
  });

  it("uses the Supabase gateway prefix and rejects an empty HTTP error", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 404, body: "" }));
    await expect(createRestClient(cfg(fetchImpl)).rpc("claim_ai_queue_items_v2", {})).rejects.toThrow(/404/);
    expect(calls[0].url).toContain("/rest/v1/rpc/claim_ai_queue_items_v2");
  });

  it("escapes the in.() list so a source_id cannot inject filter syntax", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 200, body: [] }));
    await createRestClient(cfg(fetchImpl)).select("jobs", {
      select: "id",
      in: { column: "source_id", values: ["a,b", "c.d", "e&f"] },
    });
    expect(new URL(calls[0].url, "https://local.test").searchParams.get("source_id"))
      .toBe('in.("a,b","c.d","e&f")');
    // Double-encoding regression: a pre-escaped comma must not become %252C.
    expect(calls[0].url).not.toContain("%25");
  });
});

describe("persistJobs — the integration contract", () => {
  it("uses three shared lookups plus two writes per batch, never N+1s", async () => {
    const { fetchImpl, calls } = stubFetch((url) => {
      if (decodeURIComponent(url).includes("select=id,source_id")) {
        return { status: 200, body: Array.from({ length: 40 }, (_, i) => ({ id: `j${i}`, source_id: `r-${i}` })) };
      }
      return { status: 201, body: [] };
    });
    const client = createRestClient(cfg(fetchImpl));
    const inputs = Array.from({ length: 40 }, (_, i) =>
      input({ source_id: `r-${i}` }),
    );
    const res = await persistJobs(client, "remotive:api", inputs, { batchSize: 20 });
    // Existing IDs + slug ownership + resolved IDs + 2 job writes + 2 queue writes.
    expect(calls).toHaveLength(7);
    expect(res.enqueued).toBe(40);
    expect(res.rejected).toBe(0);
    expect(res.persisted).toBe(40);
    expect(res.requests).toBe(calls.length);
  });

  it("sends on_conflict=source,source_id for jobs and job_id + ignore-duplicates for the queue", async () => {
    const { fetchImpl, calls } = stubFetch((url) => ({
      status: 200,
      body: decodeURIComponent(url).includes("select=id,source_id")
        ? [{ id: "j1", source_id: "r-1" }]
        : [],
    }));
    await persistJobs(createRestClient(cfg(fetchImpl)), "remotive:api", [input()]);
    const jobsCall = calls.find((c) => c.url.includes("/rest/v1/jobs?") && c.method === "POST");
    const queueCall = calls.find((c) => c.url.includes("ai_processing_queue"));
    expect(jobsCall?.decoded).toContain("on_conflict=source,source_id");
    expect(queueCall?.decoded).toContain("on_conflict=job_id");
    expect(queueCall?.headers.Prefer).toContain("resolution=ignore-duplicates");
  });

  it("a material change gets a SECOND queue write that merges (overwrites) rather than ignores", async () => {
    const { fetchImpl, calls } = stubFetch((url) => {
      const d = decodeURIComponent(url);
      // Prior row with a DIFFERENT hash -> this is the material-change path.
      if (d.includes("content_hash")) return { status: 200, body: [existing({ content_hash: "hash-OLD" })] };
      if (d.includes("select=id,source_id")) return { status: 200, body: [{ id: "j1", source_id: "r-1" }] };
      return { status: 201, body: [] };
    });
    const client = createRestClient(cfg(fetchImpl));
    const res = await persistJobs(
      client,
      "remotive:api",
      [input()],
      { nowIso: "2026-12-15T12:00:00.000Z" },
      undefined,
    );
    expect(res.materiallyChanged).toBe(1);
    const queueCalls = calls.filter((c) => c.url.includes("ai_processing_queue"));
    expect(queueCalls.length).toBe(2);
    expect(queueCalls[0].headers.Prefer).toContain("ignore-duplicates");
    expect(queueCalls[1].headers.Prefer).toContain("merge-duplicates");
    expect(queueCalls[1].body).toMatchObject([{ priority: 15, status: "pending" }]);
  });

  it("an existing row with the same hash produces exactly one queue write, priority 0", async () => {
    const stub = stubFetch((url) => {
      const d = decodeURIComponent(url);
      if (d.includes("content_hash")) return { status: 200, body: [existing()] };
      if (d.includes("select=id,source_id")) return { status: 200, body: [{ id: "j1", source_id: "r-1" }] };
      return { status: 201, body: [] };
    });
    const res = await persistJobs(
      createRestClient(cfg(stub.fetchImpl)),
      "remotive:api",
      [input()],
      { nowIso: "2026-12-15T12:00:00.000Z" },
    );
    expect(res.refreshed).toBe(1);
    expect(res.inserted).toBe(0);
    const q = stub.calls.find((c) => c.url.includes("ai_processing_queue"));
    expect(q?.body).toMatchObject([{ priority: 0 }]);
  });

  it("trustSkipped is reported rather than silently writing NULL trust over real scores", async () => {
    const { fetchImpl } = stubFetch((url) => ({
      status: 200,
      body: decodeURIComponent(url).includes("select=id,source_id") ? [{ id: "j1", source_id: "r-1" }] : [],
    }));
    const res = await persistJobs(createRestClient(cfg(fetchImpl)), "remotive:api", [input()]);
    expect(res.trustSkipped).toBe(true);
  });

  it("an empty slice issues zero requests (a truncated-to-zero run cannot spam Postgres)", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 200, body: [] }));
    const res = await persistJobs(createRestClient(cfg(fetchImpl)), "remotive:api", []);
    expect(calls.length).toBe(0);
    expect(res.persisted).toBe(0);
  });

  it("aborts before any write when the budget is smaller than the slice needs", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 200, body: [] }));
    const client = createRestClient(cfg(fetchImpl, 1));
    await expect(
      persistJobs(client, "remotive:api", [input(), input({ source_id: "r-2" })]),
    ).rejects.toBeInstanceOf(PersistenceBudgetError);
    expect(calls.length).toBe(1);
  });
});

describe("recordIngestRun", () => {
  it("inserts with ignore-duplicates on the deterministic pkey", async () => {
    const { fetchImpl, calls } = stubFetch(() => ({ status: 201, body: [{ id: "x" }] }));
    const client = createRestClient(cfg(fetchImpl));
    const row = buildIngestRunRow("remotive:api", "i", {
      fetched: 1, inserted: 1, skipped: 0, rejected: 0, truncated: 0, cap: 400,
    }, "2026-12-15T12:00:00.000Z");
    const r = await recordIngestRun(client, row);
    expect(r.created).toBe(true);
    expect(calls[0].url).toContain("/rest/v1/ingest_runs");
    expect(calls[0].headers.Prefer).toContain("resolution=ignore-duplicates");
    expect(calls[0].body).toMatchObject([{ id: row.id, source: "remotive:api", ok: true }]);
  });

  it("reports created=false when the row already existed (a retried step)", async () => {
    const { fetchImpl } = stubFetch(() => ({ status: 201, body: [] }));
    const client = createRestClient(cfg(fetchImpl));
    const r = await recordIngestRun(
      client,
      buildIngestRunRow("remotive:api", "i", {
        fetched: 0, inserted: 0, skipped: 0, rejected: 0, truncated: 0, cap: 400,
      }, "x"),
    );
    expect(r.created).toBe(false);
  });
});

it("does not revive expired or stale jobs when a provider repeats them", () => {
  const now = "2026-12-20T12:00:00Z";
  const yesterday = "2026-12-19T12:00:00Z";
  const old = existing({ posted_at: "2026-07-01T00:00:00Z" });
  expect(buildJobWritePlan(input({ posted_at: yesterday }), old, now).row.is_active).toBe(false);
  expect(buildJobWritePlan(input({ expires_at: yesterday }), null, now).row.is_active).toBe(false);
  expect(buildJobWritePlan(input({ posted_at: yesterday }), null, now).row.is_active).toBe(true);
});
