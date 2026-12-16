/**
 * Isolated staging integration — the pipeline end to end, for real.
 *
 * Unlike the unit tests, nothing here is mocked:
 *   live source feed → the Worker's own scanner/adapters → createPersistenceSink
 *   → createRestClient over HTTP → REAL PostgREST 13 → REAL PostgreSQL
 *   → jobs / ai_processing_queue / ingest_runs → the app's own consumer functions.
 *
 * It runs only when the local stack is up and explicitly requested, so plain
 * `vitest run` stays green where no Postgres exists:
 *
 *   node scripts/staging-stack.mjs up
 *   NEXA_STACK=1 npx vitest run test/integration
 *
 * The stack is 127.0.0.1-only under /tmp, so no production write is possible from
 * here. What this does NOT cover, stated so nobody infers it later:
 *   - Cloudflare Workflows durability/replay and the R2 slice writes (platform
 *     behaviour; covered by the staging Worker runs, not by Node).
 *   - Supabase managed internals: GoTrue, Storage and Realtime are shimmed.
 *   - Rendering in a browser (needs the app pointed at this database).
 */

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, beforeAll } from "vitest";
import { jwt } from "../../scripts/staging-stack.mjs";
import { createPersistenceSink } from "../../src/persistence/sink";
import { createRestClient, buildIngestRunRow, type IngestRunCounts } from "../../src/persistence/supabase";
import { resolveSourceEntry } from "../../src/ingest/sources-registry";
import { mapRemoteOkJob } from "../../src/ingest/adapters";
import { computeContentHash, classifyEligibility, type NormalizedJob } from "../../src/ingest/normalize";
import { buildJobSlug } from "../../src/ingest/slug";
import { locateJsonArrayStart, scanJsonItems } from "../../src/ingest/feed-scan";
import { claimQueueBatch, finishQueueItem } from "../../src/persistence/ai-queue";
import type { ShadowJobResult } from "../../src/types";

const EVIDENCE = "/tmp/nexa-staging-stack.json";
const stackUp = existsSync(EVIDENCE) && process.env.NEXA_STACK === "1";
const info = stackUp ? JSON.parse(readFileSync(EVIDENCE, "utf8")) : null;
const REST_URL: string = info?.urls?.rest ?? "";
const SERVICE_KEY = jwt("service_role");

const FAMILY = "remoteok"; // jobs.source vocabulary: the app's bare family name
const DECODER = new TextDecoder("utf-8");

let items: ShadowJobResult[] = [];
let runKey = "";
let sinkRef: ReturnType<typeof createPersistenceSink> | null = null;

function client(maxRequests = 400) {
  return createRestClient({
    url: REST_URL,
    serviceRoleKey: SERVICE_KEY,
    maxRequests,
    timeoutMs: 20_000,
  });
}

/**
 * Put N of our own queue rows back to a known state. The earlier tests legitimately
 * consume the queue, so a claim test that depends on leftovers fails for the wrong
 * reason; each claim-dependent test seeds its own rows instead.
 */
async function resetQueueRows(c: ReturnType<typeof client>, n: number) {
  const ours = await c.select<{ id: string }>("jobs", {
    select: "id",
    filters: { source: `eq.${FAMILY}` },
    limit: 50,
  });
  const picked = ours.slice(0, n);
  for (const j of picked) {
    await c.upsert(
      "ai_processing_queue",
      [{
        job_id: j.id, status: "pending", attempts: 0, next_retry_at: null,
        started_at: null, completed_at: null, error: null, priority: 100,
      }],
      { onConflict: "job_id" },
    );
  }
  return picked.map((j) => j.id);
}

function hashOf(job: NormalizedJob) {
  return computeContentHash({
    title: job.title,
    description_md: job.description_md,
    location: job.location,
    country: job.country,
    salary_range: job.salary_range,
    is_remote: job.is_remote,
  });
}

describe("stack gate", () => {
  // A silent skip is how an integration suite lies. This test makes the skip loud:
  // if the stack is up but NEXA_STACK was not set, it fails instead of passing.
  it("is not being skipped by accident", () => {
    if (existsSync(EVIDENCE) && process.env.NEXA_STACK !== "1") {
      throw new Error(
        "staging stack evidence exists at /tmp/nexa-staging-stack.json but NEXA_STACK=1 was not " +
          "set, so the integration suite below is SKIPPED. Re-run with NEXA_STACK=1.",
      );
    }
    expect(true).toBe(true);
  });
});

describe.skipIf(!stackUp)("isolated staging: live feed → PostgREST → Postgres", () => {
  beforeAll(async () => {
    const entry = resolveSourceEntry(FAMILY);
    sinkRef = createPersistenceSink(
      {
        SUPABASE_URL: REST_URL,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
        PERSIST_TO_SUPABASE: "on",
        INGEST_DB_BATCH_SIZE: "50",
        INGEST_DB_MAX_REQUESTS: "400",
      },
      entry,
      (msg, extra) => console.log(`[sink] ${msg}`, JSON.stringify(extra ?? {})),
    );
    expect(sinkRef.enabled, `sink disabled: ${sinkRef.reason}`).toBe(true);
    runKey = `itest-${Date.now()}`;

    // Live feed through the same scan + mapper as the fetch-feed/split-slices
    // steps: window = whole body, base = 0, from = array start.
    const res = await fetch(entry.feedUrl, { headers: { accept: "application/json" } });
    expect(res.status).toBe(200);
    const buf = new Uint8Array(await res.arrayBuffer());
    const located = locateJsonArrayStart(buf);
    if (!located.ok) throw new Error(`locateJsonArrayStart failed: ${located.error}`);
    const scan = scanJsonItems(buf, 0, located.contentStart, {
      maxScanBytes: buf.length,
      totalBytes: buf.length,
    });
    // JsonScanResult.error is absent (not null) on success.
    expect(scan.error ?? null, `scan error: ${scan.error}`).toBeNull();

    const mapped: NormalizedJob[] = [];
    for (const span of scan.items) {
      if (mapped.length >= 60) break;
      const text = DECODER.decode(buf.subarray(span.start, span.end));
      const job = mapRemoteOkJob(JSON.parse(text) as Parameters<typeof mapRemoteOkJob>[0]);
      if (job) mapped.push(job);
    }
    expect(mapped.length).toBeGreaterThanOrEqual(20);
    items = mapped.map((job) => ({
      job,
      content_hash: hashOf(job),
      slug: buildJobSlug(job.title, job.company, job.country),
    }));

    // Start clean — inside THIS scratch database only.
    const del = await fetch(`${REST_URL}/jobs?source=eq.${FAMILY}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${SERVICE_KEY}` },
    });
    expect([200, 204]).toContain(del.status);
  }, 180_000);

  it("persists real jobs satisfying every NOT NULL, CHECK and FK of the live schema", async () => {
    const r = await sinkRef!.persist(items);
    expect(r.error, `persist error: ${r.error}`).toBeNull();
    expect(r.inserted).toBe(items.length);
    expect(r.persisted).toBe(items.length);
    expect(r.enqueued).toBe(items.length);
    expect(r.rejected).toBe(0);

    const c = client();
    const rows = await c.select<{ id: string; slug: string; category: string }>("jobs", {
      select: "id,slug,category", filters: { source: `eq.${FAMILY}` },
    });
    expect(rows.length).toBe(items.length);

    // The FK no mock can catch: jobs.category references categories(slug). Rows
    // existing proves the ported CATEGORY_RULES emit slugs that actually exist.
    const cats = await c.select<{ slug: string }>("categories", { select: "slug" });
    const known = new Set(cats.map((x) => x.slug));
    for (const row of rows) expect(known.has(row.category), `bad category '${row.category}'`).toBe(true);
  });

  it("deduplicates a re-run rather than duplicating the feed", async () => {
    const c = client();
    const before = await c.select<{ id: string }>("jobs", { select: "id", filters: { source: `eq.${FAMILY}` } });
    const r = await sinkRef!.persist(items);
    const after = await c.select<{ id: string }>("jobs", { select: "id", filters: { source: `eq.${FAMILY}` } });
    expect(r.inserted).toBe(0);
    expect(r.refreshed).toBe(items.length);
    expect(after.length).toBe(before.length);
    expect(after.map((x) => x.id).sort()).toEqual(before.map((x) => x.id).sort());
  });

  it("detects a material change and re-queues with the app's Phase-4D semantics", async () => {
    const target = items[0];
    const job: NormalizedJob = {
      ...target.job,
      description_md: `${target.job.description_md}\n\nEDITED BY INTEGRATION TEST`,
    };
    const changed: ShadowJobResult = { job, slug: target.slug, content_hash: hashOf(job) };

    const pre = await client().select<{ refresh_count: number }>("jobs", {
      select: "refresh_count",
      filters: { source: `eq.${FAMILY}`, slug: `eq.${changed.slug}` },
    });
    const beforeCount = pre[0]?.refresh_count ?? 0;

    const r = await sinkRef!.persist([changed]);
    expect(r.materiallyChanged).toBe(1);

    const c = client();
    const rows = await c.select<{ id: string; refresh_count: number; materially_changed_at: string | null }>(
      "jobs",
      { select: "id,refresh_count,materially_changed_at", filters: { source: `eq.${FAMILY}`, slug: `eq.${changed.slug}` } },
    );
    expect(rows.length).toBe(1);
    expect(rows[0].refresh_count, "one refresh must bump refresh_count by exactly 1").toBe(beforeCount + 1);
    expect(rows[0].materially_changed_at).not.toBeNull();

    const q = await c.select<{ status: string; attempts: number; next_retry_at: string | null }>(
      "ai_processing_queue",
      { select: "status,attempts,next_retry_at", filters: { job_id: `eq.${rows[0].id}` } },
    );
    expect(q.length).toBe(1);
    expect(q[0].status).toBe("pending");
    expect(q[0].attempts).toBe(0);
    expect(q[0].next_retry_at).not.toBeNull();
  });

  it("feeds the EXISTING app consumer: claim_ai_queue_items returns our rows, unchanged", async () => {
    const c = client();
    const claimed = await c.rpc<{ job_id: string; attempts: number; status: string }[]>("claim_ai_queue_items", {
      batch_size: 5,
    });
    expect(Array.isArray(claimed)).toBe(true);
    expect(claimed.length).toBeGreaterThan(0);
    expect(claimed.length).toBeLessThanOrEqual(5);
    for (const row of claimed) {
      expect(row.status).toBe("processing");
      expect(row.attempts).toBeGreaterThanOrEqual(1);
    }
    // The handoff claim: every row the untouched app function handed out belongs
    // to a job this Worker wrote.
    const ours = await c.select<{ id: string }>("jobs", { select: "id", filters: { source: `eq.${FAMILY}` } });
    const ids = new Set(ours.map((o) => o.id));
    for (const row of claimed) expect(ids.has(row.job_id)).toBe(true);
  });

  it("v2 honours next_retry_at while the app's function ignores it", async () => {
    const c = client();
    await resetQueueRows(c, 4);
    const pending = await c.select<{ job_id: string }>("ai_processing_queue", {
      select: "job_id", filters: { status: "eq.pending" }, limit: 1,
    });
    expect(pending.length).toBe(1);
    await c.upsert(
      "ai_processing_queue",
      [{ job_id: pending[0].job_id, status: "pending", next_retry_at: new Date(Date.now() + 3_600_000).toISOString() }],
      { onConflict: "job_id" },
    );

    const v2 = await claimQueueBatch(c, 50);
    expect(v2.via).toBe("claim_ai_queue_items_v2");
    expect(v2.backoffUnenforced, "v2 must be installed in staging").toBe(false);
    expect(v2.items.some((i) => i.job_id === pending[0].job_id), "parked row must not be claimed").toBe(false);

    const legacy = await c.rpc<{ job_id: string }[]>("claim_ai_queue_items", { batch_size: 50 });
    expect(legacy.some((i) => i.job_id === pending[0].job_id), "the app's function is the one that ignores backoff").toBe(true);
  });

  it("records a failure with backoff, and ownership cannot be assumed twice", async () => {
    const c = client();
    const seeded = await resetQueueRows(c, 3);
    expect(seeded.length).toBe(3);
    const claimed = await claimQueueBatch(c, 1);
    expect(claimed.items.length).toBe(1);
    const jobId = claimed.items[0].job_id;

    const fin = await finishQueueItem(c, {
      job_id: jobId,
      status: "failed",
      error: "injected integration failure",
      retryDelaySeconds: 600,
    });
    expect(fin.applied, "finish must accept the row it just claimed").toBe(true);
    expect(fin.newStatus).toBe("failed");

    const again = await claimQueueBatch(c, 50);
    expect(again.items.some((i) => i.job_id === jobId), "backoff must keep it out of circulation").toBe(false);

    const steal = await finishQueueItem(c, { job_id: jobId, status: "completed" });
    expect(steal.applied, "a caller that no longer owns the row must not overwrite it").toBe(false);
  });

  it("recovers a crashed invocation through the app's own reset_stuck_ai_queue()", async () => {
    const c = client();
    const seeded = await resetQueueRows(c, 3);
    expect(seeded.length).toBe(3);
    const claimed = await claimQueueBatch(c, 1);
    expect(claimed.items.length, "a seeded pending row must be claimable").toBe(1);
    const jobId = claimed.items[0].job_id;
    await c.upsert(
      "ai_processing_queue",
      [{ job_id: jobId, status: "processing", started_at: new Date(Date.now() - 45 * 60_000).toISOString() }],
      { onConflict: "job_id" },
    );
    const n = Number(await c.rpc<number>("reset_stuck_ai_queue", {}));
    expect(n).toBeGreaterThanOrEqual(1);
    const q = await c.select<{ status: string }>("ai_processing_queue", {
      select: "status", filters: { job_id: `eq.${jobId}` },
    });
    expect(q[0].status).toBe("pending");
  });

  it("writes an idempotent ingest_runs audit row derived from (source, instanceId)", async () => {
    const startedAtIso = new Date().toISOString();
    const counts: IngestRunCounts = {
      fetched: items.length, inserted: items.length, skipped: 0, rejected: 0,
      truncated: 0, cap: 400,
    };
    const row = () => buildIngestRunRow(`${FAMILY}:rss`, `${runKey}#1`, counts, startedAtIso, null);
    const c = client();

    const first = await c.insert("ingest_runs", [row()], {
      onConflict: "id", ignoreDuplicates: true, returnRepresentation: true,
    });
    expect(first.length).toBe(1);
    const second = await c.insert("ingest_runs", [row()], {
      onConflict: "id", ignoreDuplicates: true, returnRepresentation: true,
    });
    expect(second.length, "a retried step must not add a second audit row").toBe(0);

    const rows = await c.select<{ source: string; ok: boolean; fetched: number }>("ingest_runs", {
      select: "source,ok,fetched", filters: { source: `eq.${FAMILY}:rss` },
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].ok).toBe(true);
    expect(rows[0].fetched).toBe(items.length);
  });

  it("leaves rows the app's visibility predicate can accept", async () => {
    const c = client();
    const rows = await c.select<{
      title: string; location: string; country: string; description_md: string;
      is_active: boolean; is_remote: boolean; is_flagged: boolean; is_open_to_africa: boolean;
      eligibility: string; expires_at: string | null; last_seen_at: string;
      intelligence: Record<string, unknown> | null;
    }>("jobs", { select: "*", filters: { source: `eq.${FAMILY}` }, limit: 500 });
    expect(rows.length).toBeGreaterThan(0);

    // Mirrors lib/jobs/public-policy.ts#isPublicJob on the data side: those checks
    // read exactly these columns, so a failure here means the app would hide the
    // row for a reason the Worker caused.
    const cutoff = Date.now() - 60 * 86_400_000; // app window is 30d; 60 is generous
    const visible = rows.filter((j) =>
      j.is_active === true &&
      j.is_remote === true &&
      j.is_flagged !== true &&
      j.is_open_to_africa === true &&
      j.eligibility !== "restricted" &&
      (!j.expires_at || new Date(j.expires_at).getTime() > Date.now()) &&
      new Date(j.last_seen_at).getTime() >= cutoff &&
      (["explicit", "likely"] as string[]).includes(classifyEligibility(j.location, j.title, j.description_md)),
    );
    // Not all rows need to qualify — remoteok carries US-only roles the app
    // legitimately hides. What must hold is that the Worker is not hiding
    // everything through a bad enum or a missing field.
    expect(visible.length, "no persisted job would be visible to the app").toBeGreaterThan(0);
    for (const j of rows.slice(0, 25)) {
      expect(j.intelligence, `intelligence missing on '${j.title}'`).toBeTruthy();
      expect(typeof j.intelligence).toBe("object");
    }
  });

  it("stays inside the PostgREST request budget a slice is allowed", async () => {
    // Must measure the SINK's client, not a fresh one: the sink owns its budget.
    const before = sinkRef!.totalRequests();
    const r = await sinkRef!.persist(items.slice(0, 10));
    const used = sinkRef!.totalRequests() - before;
    expect(r.error, `persist error: ${r.error}`).toBeNull();
    // Dedup lookup + jobs upsert + id lookup + queue upsert (+ one extra per
    // distinct row shape). Constant in feed size, which is the whole point.
    expect(used, `slice cost ${used} requests`).toBeGreaterThan(0);
    expect(used).toBeLessThanOrEqual(8);
  });
});
