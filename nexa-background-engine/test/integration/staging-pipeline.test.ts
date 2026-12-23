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
import { execFileSync } from "node:child_process";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { jwt } from "../../scripts/staging-stack.mjs";
import { createPersistenceSink } from "../../src/persistence/sink";
import { createRestClient, buildIngestRunRow, type IngestRunCounts } from "../../src/persistence/supabase";
import { resolveSourceEntry } from "../../src/ingest/sources-registry";
import { mapRemoteOkJob } from "../../src/ingest/adapters";
import { computeContentHash, classifyEligibility, type NormalizedJob } from "../../src/ingest/normalize";
import { buildJobSlug, buildUniqueJobSlug } from "../../src/ingest/slug";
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
        started_at: null, completed_at: null, error: null,
        // 1e6, not the Worker's 100: both claim functions sort
        // `order by priority desc, created_at asc` and clamp to 50 rows, so with the 949
        // real pending rows a staging run leaves behind, fixtures at priority 100 are NOT
        // in the returned window and these tests fail for a reason that has nothing to do
        // with the code under test. Sorting our rows to the front makes the assertion
        // deterministic WITHOUT mutating the real rows the way a "set everything else to
        // skipped" reset would. Same reasoning as assert_claim_function_v2().
        priority: 1000000,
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
        ENVIRONMENT: "local-test",
        SUPABASE_URL: REST_URL,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
        PERSIST_TO_SUPABASE: "on",
        // Required by src/persistence/guard.ts: the flag alone never enables writes. The
        // local stack is a plain origin (not *.supabase.co), so its identity is host:port.
        ALLOWED_SUPABASE_PROJECT_REFS: new URL(REST_URL).host,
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
    // A live sample may contain zero Africa-eligible roles. Run a positive control
    // through the same adapter, persistence path and visibility checks as the feed.
    const control = mapRemoteOkJob({
      id: "visibility-control", slug: "visibility-control", epoch: 0, date: new Date().toISOString(),
      company: "Acacia Systems", position: "Senior Backend Engineer", location: "Worldwide",
      description: "We are hiring worldwide. We welcome applicants from Africa to work from anywhere on our engineering team.",
      url: "https://example.invalid/control", apply_url: "https://example.invalid/control",
      tags: ["engineering"], salary_min: 0, salary_max: 0, company_logo: "",
    });
    if (!control) throw new Error("RemoteOK adapter rejected visibility control");
    mapped.push(control);
    items = mapped.map((job) => ({
      job,
      content_hash: hashOf(job),
      slug: buildJobSlug(job.title, job.company, job.country),
    }));

    // Start clean — inside THIS scratch database only.
    const del = await fetch(`${REST_URL}/rest/v1/jobs?source=eq.${FAMILY}`, {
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
    // The handoff claim: every row the untouched app function handed out belongs to a
    // job that EXISTS — i.e. the queue row's FK to jobs(id) is satisfied for real, which
    // is what makes the app consumer able to load the job it was handed.
    const back = await c.select<{ id: string; source: string }>("jobs", {
      select: "id,source",
      in: { column: "id", values: claimed.map((r) => r.job_id) },
    });
    expect(back.length).toBe(claimed.length);
    // ...and at least one of them is from this source family, so the claim is about the
    // rows THIS pipeline writes rather than an incidental join. Note the assertion is
    // deliberately order-independent: a staging run leaves hundreds of pending rows
    // behind, and both claim functions clamp to 50 by priority/created_at.
    expect(back.some((b) => b.source === FAMILY)).toBe(true);
  });

  it("v2 and the legacy compatibility RPC both honour next_retry_at", async () => {
    const c = client();
    const seeded = await resetQueueRows(c, 4);
    expect(seeded.length).toBe(4);
    // Park one of OUR fixtures, not an arbitrary pending row. The old version picked
    // `status=eq.pending limit 1`, which after a real staging run returns some other
    // job's row at priority 100 — outside the 50-row claim window the fixtures occupy —
    // so the assertion failed for a reason unrelated to next_retry_at.
    const pending = [{ job_id: seeded[0] }];
    await c.upsert(
      "ai_processing_queue",
      [{ job_id: pending[0].job_id, status: "pending", priority: 1000000,
         next_retry_at: new Date(Date.now() + 3_600_000).toISOString() }],
      { onConflict: "job_id" },
    );

    const v2 = await claimQueueBatch(c, 50);
    expect(v2.via).toBe("claim_ai_queue_items_v2");
    expect(v2.backoffUnenforced, "v2 must be installed in staging").toBe(false);
    expect(v2.items.some((i) => i.job_id === pending[0].job_id), "parked row must not be claimed").toBe(false);

    const legacy = await c.rpc<{ job_id: string }[]>("claim_ai_queue_items", { batch_size: 50 });
    expect(legacy.some((i) => i.job_id === pending[0].job_id), "the compatibility RPC cannot bypass retry parking").toBe(false);
  });

  it("records a failure with backoff, and ownership cannot be assumed twice", async () => {
    const c = client();
    const seeded = await resetQueueRows(c, 3);
    expect(seeded.length).toBe(3);
    const claimed = await claimQueueBatch(c, 1);
    expect(claimed.items.length).toBe(1);
    const jobId = claimed.items[0].job_id;
    const started_at = claimed.items[0].started_at;
    if (!started_at) throw new Error("Claim did not return a lease");

    const fin = await finishQueueItem(c, {
      started_at,
      job_id: jobId,
      status: "failed",
      error: "injected integration failure",
      retryDelaySeconds: 600,
    });
    expect(fin.applied, "finish must accept the row it just claimed").toBe(true);
    expect(fin.newStatus).toBe("failed");

    const again = await claimQueueBatch(c, 50);
    expect(again.items.some((i) => i.job_id === jobId), "backoff must keep it out of circulation").toBe(false);

    const steal = await finishQueueItem(c, { started_at, job_id: jobId, status: "completed" });
    expect(steal.applied, "a caller that no longer owns the row must not overwrite it").toBe(false);
  });

  it("recovers a crashed invocation through the app's own reset_stuck_ai_queue()", async () => {
    const c = client();
    const seeded = await resetQueueRows(c, 3);
    expect(seeded.length).toBe(3);
    const claimed = await claimQueueBatch(c, 1);
    expect(claimed.items.length, "a seeded pending row must be claimable").toBe(1);
    const jobId = claimed.items[0].job_id;
    const started_at = claimed.items[0].started_at;
    if (!started_at) throw new Error("Claim did not return a lease");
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
      select: "source,ok,fetched", filters: { id: `eq.${row().id}` },
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].ok).toBe(true);
    expect(rows[0].fetched).toBe(items.length);
  });

  it("leaves rows the app's visibility predicate can accept", async () => {
    const c = client();
    const rows = await c.select<{
      source_id: string; title: string; location: string; country: string; description_md: string;
      is_active: boolean; is_remote: boolean; is_flagged: boolean; is_open_to_africa: boolean;
      eligibility: string; expires_at: string | null; last_seen_at: string;
      intelligence: Record<string, unknown> | null;
    }>("jobs", { select: "*", filters: { source: `eq.${FAMILY}` }, limit: 500 });
    expect(rows.length).toBeGreaterThan(0);

    // Mirrors lib/jobs/public-policy.ts#isPublicJob on the data side: those checks
    // read exactly these columns, so a failure here means the app would hide the
    // row for a reason the Worker caused.
    const cutoff = Date.now() - 30 * 86_400_000;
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
    expect(visible.map((j) => j.source_id)).toContain("remoteok:visibility-control");
    for (const item of items.filter((i) => i.job.eligibility === "restricted")) {
      expect(rows.find((j) => j.source_id === item.job.source_id)?.is_open_to_africa).toBe(false);
    }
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

// ─────────────────────────────────────────────────────────────────────────────
// The bootstrap's own guarantees. These exist because scripts/staging-stack.mjs applies a
// blanket `grant select on all tables to anon` pass: run AFTER migrations/staging it would
// silently undo 20261216b_bootstrap_grant_parity.sql and re-open ai_processing_queue +
// ingest_runs to the public role. The parity file's comment promises a test catches that;
// this is that test. Same for the numeric salary types and the no-default `ok` column, which
// are the two places where a staging-only type difference would have produced a silently
// ROUNDED value rather than an error.
// ─────────────────────────────────────────────────────────────────────────────
// skipIf like the suite above: these read the catalogue over psql against the stack, so on a
// runner with no database they must SKIP, not attempt a connection. Forgetting this is
// how a green local run turns into a red CI run — the rest of the file already gates
// itself, and this block was added outside that gate on first write.
describe.skipIf(!stackUp)("bootstrap grant / role / column parity", () => {
  // Catalogue reads need a real SQL session; the RestClient under test speaks PostgREST
  // HTTP, and PostgREST deliberately cannot see pg_roles / pg_trigger / has_table_privilege.
  // /usr/bin/psql is the system client (the embedded distribution ships no psql), and it is
  // run with -t -A below so output is bare rows with no banner or column headings.
  const PGPORT = process.env.NEXA_PGPORT || "54331";
  const PSQL = (sql: string) => execFileSync("/usr/bin/psql", ["-t", "-A", "-X", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    env: { ...process.env, PGHOST: "127.0.0.1", PGPORT, PGUSER: "postgres", PGDATABASE: "nexa_staging" },
    encoding: "utf8",
  });

  it("retains the private intelligence contract after the full bootstrap", () => {
    const matched = PSQL(`select count(*) from pg_class c
      where c.relnamespace='public'::regnamespace and c.relname in
        ('job_evidence','job_scores','job_moderation','job_investigations','job_intelligence_summary')
      and pg_get_userbyid(c.relowner)='postgres'
      and not exists (select 1 from pg_roles r where r.rolname in ('anon','authenticated') and
        (has_table_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') or
         has_any_column_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
      and has_table_privilege('service_role',c.oid,'SELECT')
      and case when c.relkind='v' then 'security_invoker=true'=any(c.reloptions)
        and not has_table_privilege('service_role',c.oid,'INSERT,UPDATE,DELETE')
        else c.relrowsecurity and c.relforcerowsecurity and
          has_table_privilege('service_role',c.oid,'INSERT') and has_table_privilege('service_role',c.oid,'UPDATE')
          and has_table_privilege('service_role',c.oid,'DELETE') end;`);
    expect(matched.trim()).toBe("5");
  });

  it("anon cannot reach the internal tables, but has full DML on jobs", () => {
    const out = PSQL(`select r.rolname||'#'||c.relname||'#'||
        case when has_table_privilege(r.rolname,c.oid,'SELECT') then 'R' else '' end||
        case when has_table_privilege(r.rolname,c.oid,'INSERT') then 'I' else '' end||
        case when has_table_privilege(r.rolname,c.oid,'UPDATE') then 'U' else '' end||
        case when has_table_privilege(r.rolname,c.oid,'DELETE') then 'D' else '' end
      from pg_roles r, pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname in ('jobs','ai_processing_queue','ingest_runs')
        and r.rolname in ('anon','authenticated') order by 1;`);
    const rows = out.split("\n").filter((l) => l.includes("#"));
    const get = (role: string, table: string) =>
      rows.find((x) => x.startsWith(`${role}#${table}#`))?.split("#")[2] ?? "";
    expect(get("anon", "jobs")).toBe("RIUD");
    expect(get("anon", "ai_processing_queue"), "anon must NOT see the AI queue").toBe("");
    expect(get("anon", "ingest_runs"), "anon must NOT see the audit table").toBe("");
    expect(get("authenticated", "jobs")).toBe("RIUD");
    expect(get("authenticated", "ai_processing_queue")).toBe("RIUD");
  });

  it("role attributes match Supabase: API roles NOLOGIN+INHERIT, admins LOGIN", () => {
    const out = PSQL(`select rolname||'#'||rolcanlogin||'#'||rolbypassrls||'#'||rolinherit
      from pg_roles where rolname in ('anon','authenticated','service_role',
        'supabase_auth_admin','supabase_storage_admin') order by 1;`);
    const rows = out.split("\n").filter((l) => l.includes("#"));
    expect(rows).toContain("anon#false#false#true");
    expect(rows).toContain("authenticated#false#false#true");
    expect(rows).toContain("service_role#false#true#true");
    expect(rows).toContain("supabase_auth_admin#true#false#false");
    expect(rows).toContain("supabase_storage_admin#true#false#false");
  });

  it("salary columns are numeric, not integer, and ingest_runs.ok has no default", () => {
    const out = PSQL(`select table_name||'#'||column_name||'#'||data_type||'#'||coalesce(column_default,'-')
      from information_schema.columns
      where table_schema='public' and ((table_name='jobs' and column_name in ('salary_min','salary_max'))
        or (table_name='ingest_runs' and column_name in ('ok','created_at'))) order by 1;`);
    const rows = out.split("\n").filter((l) => l.includes("#"));
    expect(rows).toContain("ingest_runs#created_at#timestamp with time zone#now()");
    // NO default: forgetting to set `ok` must fail loudly, as it does in production,
    // rather than record a failed-looking-but-successful-looking audit row.
    expect(rows).toContain("ingest_runs#ok#boolean#-");
    for (const col of ["salary_min", "salary_max"]) {
      const row = rows.find((x) => x.startsWith(`jobs#${col}#`)) ?? "";
      expect(row.split("#")[2], `${col} must be numeric so a decimal salary is not rounded`).toBe("numeric");
    }
  });

  it("the jobs trigger is production's BEFORE INSERT form with production's name", () => {
    const out = PSQL(`select t.tgname||'#'||pg_get_triggerdef(t.oid) from pg_trigger t
      join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname='jobs' and not t.tgisinternal;`).trim();
    expect(out).toContain("trg_set_posted_at_default");
    // The app's chain says "INSERT OR UPDATE"; production says INSERT only. A staging
    // mirror that kept UPDATE would re-default a cleared posted_at on update and pass tests
    // that production fails.
    expect(out).toContain("BEFORE INSERT ON public.jobs");
    expect(out.includes("INSERT OR UPDATE"), "must match production, not the chain").toBe(false);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// jobs.slug is `text not null unique` (001_init_schema.sql:31) and buildJobSlug is NOT
// injective. This block exercises the REAL constraint rather than a mock, because that is
// the difference between a test that passes and a bug that is fixed:
//
//   * the control proves PostgREST/Postgres rejects a second row with the same slug (409,
//     jobs_slug_key) — the failure that made a real greenhouse run drop work;
//   * the fix is proven through the production path (createPersistenceSink → writeJobPlans →
//     resolveSlugs), not by calling resolveSlugs directly, so a regression in the WIRING fails
//     too;
//   * the replay proves the disambiguating suffix is deterministic in the job's identity: a
//     second ingest of the same batch must not mint new slugs or new rows. That is exactly the
//     property a `-2`/`-3` counter would have violated.
describe.skipIf(!stackUp)("jobs.slug uniqueness against the real constraint", () => {
  const SRC = "remoteok";
  const marker = `slug-${Date.now()}`;

  const row = (slug: string, sourceId: string, applyUrl: string) => ({
    slug,
    title: "Senior Platform Engineer",
    company: `${marker} Ltd`,
    description_md: "x",
    apply_url: applyUrl,
    // Must be an existing categories(slug) value: the FK is real, and this test is about
    // proving a different constraint, not about inventing a category.
    category: "engineering",
    country: "United States",
    employment_type: "full_time",
    source: SRC,
    source_id: sourceId,
  });

  const post = async (body: unknown[], headers: Record<string, string> = {}) =>
    fetch(`${REST_URL}/rest/v1/jobs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
        ...headers,
      },
      body: JSON.stringify(body),
    });

  /**
   * Two DIFFERENT listings whose title/company/country are identical, built on a synthetic
   * title that is guaranteed absent from the database, so this test exercises ONLY the
   * intra-batch mechanism. Cross-run collisions are the next test's job; conflating the two is
   * what made the first version of this block assert the wrong count (it saw 2 disambiguations
   * because items[0]'s real slug was already in the table from the previous block).
   */
  const collidingInput = () => {
    const base = items[0]?.job;
    if (!base) throw new Error("feed fixtures absent — the previous block did not populate items");
    const job = (n: number, url: string) => ({
      ...base,
      title: `Colliding Title ${marker}`,
      company: `${marker} Ltd`,
      country: "United States",
      source_id: `${marker}-p${n}`,
      apply_url: url,
    });
    const jobs = [job(1, "https://one.invalid/job"), job(2, "https://two.invalid/job")];
    return jobs.map((j) => ({ job: j, content_hash: hashOf(j), slug: buildJobSlug(j.title, j.company, j.country) }));
  };

  const mine = () =>
    fetch(`${REST_URL}/rest/v1/jobs?source_id=in.(${marker}-p1,${marker}-p2)&select=slug,id,apply_url`, {
      headers: { Authorization: `Bearer ${SERVICE_KEY}` },
    }).then((r) => r.json() as Promise<Array<{ slug: string; id: string; apply_url: string }>>);

  afterAll(async () => {
    if (!stackUp) return;
    await fetch(`${REST_URL}/rest/v1/jobs?company=eq.${encodeURIComponent(`${marker} Ltd`)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${SERVICE_KEY}` },
    });
  });

  it("the control: Postgres really rejects a duplicate slug", async () => {
    const a: Response = await post([row(`${marker}-dup`, `${marker}-a`, "https://a.invalid/1")]);
    expect([200, 201]).toContain(a.status);
    const b = await post([row(`${marker}-dup`, `${marker}-b`, "https://b.invalid/2")]);
    expect(b.status).toBe(409);
    const body = await b.text();
    // Assert the constraint BY NAME, so an unrelated 409 cannot make this pass.
    expect(body).toMatch(/jobs_slug_key/);
    expect(body).toMatch(/23505|duplicate key value/i);
  });

  it("resolveSlugs, in the production path, lands both jobs instead of rejecting one", async () => {
    const input = collidingInput();
    const before = input[0].slug;
    expect(input[1].slug).toBe(before); // buildJobSlug cannot tell them apart

    const r = await sinkRef!.persist(input);
    expect(r.error, `persist error: ${r.error}`).toBeNull();
    // Without step 2b this batch costs a failed statement plus one rejected row.
    expect(r.conflicts, `conflicts=${r.conflicts} rejected=${r.rejected}`).toBe(0);
    expect(r.persisted).toBe(2);
    // Only the SECOND job needed a suffix; the first claimant keeps the readable slug.
    expect(r.slugsDisambiguated).toBe(1);

    const landed = await mine();
    expect(landed.length).toBe(2);
    const slugs = landed.map((x: { slug: string }) => x.slug);
    expect(new Set(slugs).size, `slugs not unique: ${slugs.join(", ")}`).toBe(2);
    expect(slugs).toContain(before);
  });

  it("re-ingesting the same batch does not mint new slugs or duplicate rows", async () => {
    const first = await mine();
    expect(first.length).toBe(2);

    // Same batch, replayed. This is the property a `-2`/`-3` counter violates: the suffix comes
    // from the job's identity, so a re-run resolves to the same slug and dedupes on
    // (source, source_id) instead of writing a second row.
    const r = await sinkRef!.persist(collidingInput());
    expect(r.error, `persist error: ${r.error}`).toBeNull();
    expect(r.slugsDisambiguated).toBe(1);

    const second = await mine();
    expect(second.length).toBe(2);
    expect(second.map((x: { id: string }) => x.id).sort()).toEqual(first.map((x: { id: string }) => x.id).sort());
    expect(second.map((x: { slug: string }) => x.slug).sort()).toEqual(
      first.map((x: { slug: string }) => x.slug).sort(),
    );
  });

  it("lands a job whose base slug was taken by an EARLIER run (the cross-run case)", async () => {
    // This is the shape the ingest actually meets: the listing was already persisted in a
    // previous slice, and a re-sighting under a different (source, source_id) has the same
    // title/company/country. Without the slugOwners probe this row is rejected on jobs_slug_key
    // — which is precisely what the first cut of the fix got wrong, so it is pinned here.
    const taken = items[0];
    const clone = { ...taken.job, source_id: `${marker}-xrun`, apply_url: `${taken.job.apply_url}?re=1` };
    const r = await sinkRef!.persist([
      { job: clone, content_hash: hashOf(clone), slug: buildJobSlug(clone.title, clone.company, clone.country) },
    ]);
    expect(r.error, `persist error: ${r.error}`).toBeNull();
    expect(r.conflicts, `conflicts=${r.conflicts} rejected=${r.rejected}`).toBe(0);
    expect(r.persisted).toBe(1);
    expect(r.slugsDisambiguated).toBe(1);
    const q = await fetch(`${REST_URL}/rest/v1/jobs?source_id=eq.${marker}-xrun&select=slug`, {
      headers: { Authorization: `Bearer ${SERVICE_KEY}` },
    });
    const got = (await q.json()) as Array<{ slug: string }>;
    expect(got.length).toBe(1);
    expect(got[0].slug).not.toBe(taken.slug); // it did NOT steal the existing row's slug
    expect(got[0].slug).toBe(
      buildUniqueJobSlug({
        title: clone.title, company: clone.company, country: clone.country, apply_url: clone.apply_url,
        source: FAMILY, source_id: clone.source_id,
      }),
    );
  });

});
