/**
 * Batch-vs-row conflict semantics in persistJobs().
 *
 * These behaviours came from a REAL staging run against real PostgREST, not from a
 * hypothetical:
 *
 *   * greenhouse: `upsert jobs → {"code":"23505","details":"Key (slug)=
 *     (customer-engineering-manager-cloudflare-worldwide) already exists"}` — the upsert
 *     targets (source, source_id), but jobs_slug_key is ALSO unique and
 *     buildJobSlug(title, company, country) is not unique across two different listings.
 *     One colliding row inside a 50-row statement failed all 50, and 12 of 99 greenhouse
 *     jobs ended up with no queue row.
 *   * himalayas: `{"code":"21000"}` — the feed contains the same source_id twice in one
 *     page, and Postgres refuses "ON CONFLICT DO UPDATE command cannot affect row a second
 *     time" for the whole statement. That run wrote ok=false.
 *
 * The application does not have this problem because it upserts ONE row per request and
 * does `result.rejected += 1; continue` (lib/ingest/run.ts:373-377), so it loses only the
 * colliding job. The Worker must reach the SAME outcome — hence: collapse duplicates
 * before writing, and on a constraint violation degrade that batch to per-row writes,
 * counting a lone failure as rejected instead of aborting the slice.
 */
import { describe, expect, it } from "vitest";
import {
  initialReceipts, persistJobs,
  type PersistJobInput,
  type RestClient,
} from "../../src/persistence/supabase";
import type { NormalizedJob } from "../../src/ingest/normalize";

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
    source: "greenhouse",
    source_id: "g-1",
    expires_at: null,
    ...over,
  }) as NormalizedJob;

const intelligence = {
  employment_type: "full_time",
  salary: { min: 90_000, max: 120_000, currency: "USD", period: "year" },
  skills: ["go"], africa_eligibility: "Likely", remote_eligibility: "Likely",
  company_legitimacy: "Likely", salary_transparency: "Disclosed",
  overall_confidence: 80, model_version: "regex:v1",
} as unknown as PersistJobInput["intelligence"];

const input = (n: number, over: Partial<NormalizedJob> = {}): PersistJobInput => ({
  job: job({ source_id: `g-${n}`, title: `Role ${n}`, ...over }),
  slug: `role-${n}-acme-global`,
  content_hash: `hash-${n}`,
  intelligence,
});

/**
 * Fake client that throws a PostgREST-shaped constraint error whenever a batch contains a
 * "poison" source_id — exactly the shape of a jobs_slug_key clash.
 */
function conflictClient(opts: {
  poison: string[];
  code?: string;
  maxRequests?: number;
}): { client: RestClient; batches: string[][]; written: Set<string> } {
  const batches: string[][] = [];
  const written = new Set<string>();
  let requests = 0;
  let ceiling = opts.maxRequests ?? 1000;
  const code = opts.code ?? "23505";
  const client: RestClient = {
    get requests() {
      return requests;
    },
    reserve(n) {
      ceiling = Math.max(ceiling, requests + n);
    },
    async select<T>(table: string): Promise<T[]> {
      requests += 1;
      // finalizeQueue re-selects job ids for the rows it just wrote. Emulate that from the
      // set of rows this fake actually accepted, so the queue phase cannot be what makes
      // the assertion under test fail.
      if (table !== "jobs") return [];
      return [...written].map((source_id, i) => ({ id: `id-${i}`, source_id })) as unknown as T[];
    },
    async upsert(_t, rows) {
      requests += 1;
      if (requests > ceiling) throw new Error("budget");
      const ids = rows.map((r) => String((r as Record<string, unknown>).source_id ?? ""));
      batches.push(ids);
      for (const i of ids) if (!opts.poison.includes(i)) written.add(i);
      const hit = ids.filter((i) => opts.poison.includes(i));
      if (hit.length) {
        throw new Error(
          `upsert jobs → {"code":"${code}","details":"Key (slug)=(${hit[0]}) already exists.",` +
            `"message":"duplicate key value violates unique constraint \\"jobs_slug_key\\""}`,
        );
      }
      return [];
    },
    async insert<T>(): Promise<T[]> {
      requests += 1;
      return [];
    },
    async rpc<T>(): Promise<T> {
      requests += 1;
      return [] as unknown as T;
    },
  };
  return { client, batches, written };
}

describe("persistJobs conflict handling", () => {
  it("degrades a failing batch to per-row writes and rejects ONLY the colliding row", async () => {
    const inputs = Array.from({ length: 6 }, (_, i) => input(i + 1));
    const { client, batches } = conflictClient({ poison: ["g-3"] });
    const r = await persistJobs(client, "greenhouse:cloudflare", inputs, { batchSize: 50 });

    expect(r.persisted).toBe(5);
    expect(r.rejected).toBe(1);
    expect(r.inserted).toBe(5);
    // The app's counter parity is the point: ingest_runs.inserted must not claim a row
    // that never landed.
    expect(r.persisted + r.rejected).toBe(inputs.length);
    expect(batches.length).toBeGreaterThan(1); // it bisected rather than giving up
    expect(r.conflictNote).toContain("23505");
    expect(r.conflicts).toBe(1);
    // The greenhouse symptom was 99 jobs but only 87 queue rows: a batch that died wholesale
    // left accepted jobs unqueued. Every row that landed must be enqueued.
    expect(r.enqueued).toBe(r.persisted);
  });

  it("no longer counts rows that the database rejected (the app's own bug shape)", async () => {
    // lib/ingest/run.ts:373-377 does `if (error) { rejected += 1; continue }` — a Worker
    // that counted every planned row as persisted would report inserts that never happened.
    const inputs = Array.from({ length: 4 }, (_, i) => input(i + 1));
    const { client } = conflictClient({ poison: ["g-1", "g-2", "g-3", "g-4"] });
    const r = await persistJobs(client, "greenhouse:cloudflare", inputs, { batchSize: 50 });
    expect(r.persisted).toBe(0);
    expect(r.rejected).toBe(4);
    expect(r.inserted).toBe(0);
    expect(r.enqueued).toBe(0); // nothing landed, so nothing may be queued
  });

  it("collapses a duplicate source_id inside one batch before writing (21000)", async () => {
    const dup = input(7, { title: "Duplicate Listing" });
    const inputs = [input(1), input(2), dup, input(3), { ...dup }];
    const { client, batches } = conflictClient({ poison: [], code: "23505" });
    const r = await persistJobs(client, "greenhouse:cloudflare", inputs, { batchSize: 50 });

    expect(r.dedupedInBatch).toBe(1);
    expect(batches[0].filter((id) => id === "g-7")).toHaveLength(1);
    expect(r.persisted).toBe(4); // 5 inputs, one collapsed
  });

  it("treats a 21000 'cannot affect row a second time' as a degradable conflict", async () => {
    const inputs = Array.from({ length: 4 }, (_, i) => input(i + 1));
    const { client } = conflictClient({ poison: ["g-2"], code: "21000" });
    const r = await persistJobs(client, "greenhouse:cloudflare", inputs, { batchSize: 50 });
    expect(r.persisted).toBe(3);
    expect(r.rejected).toBe(1);
  });

  it("does NOT swallow a schema error: 42703 must abort the slice", async () => {
    // Degrading on a non-conflict error would hide a missing column (the PGRST204 /
    // ran_at class of defect) behind a per-row reject and a clean-looking run.
    const inputs = Array.from({ length: 3 }, (_, i) => input(i + 1));
    let calls = 0;
    const client: RestClient = {
      requests: 0,
      reserve() {},
      async select<T>(): Promise<T[]> {
        return [];
      },
      async upsert<T>(): Promise<T[]> {
        calls += 1;
        throw new Error('upsert jobs → {"code":"42703","message":"column \\"ran_at\\" does not exist"}');
      },
      async insert<T>(): Promise<T[]> {
        return [];
      },
      async rpc<T>(): Promise<T> {
        return [] as unknown as T;
      },
    };
    await expect(
      persistJobs(client, "greenhouse:cloudflare", inputs, { batchSize: 50 }),
    ).rejects.toThrow(/42703/);
    expect(calls).toBe(1); // no pointless bisecting of a schema failure
  });

  it("aborts when the budget is exhausted instead of degrading forever", async () => {
    const inputs = Array.from({ length: 8 }, (_, i) => input(i + 1));
    // 11, not 10: since 2026-12-16 a clean run costs ONE more request than it used to, because
    // writeJobPlans asks the database which of this batch's base slugs are already owned
    // (src/persistence/supabase.ts step 2b) so a different job can no longer be rejected on
    // jobs_slug_key. Breakdown for 8 inputs at batchSize 2: dedup select, slug-owner select,
    // 4 upsert batches, finalizeQueue select, 1 queue upsert = 11. The budget under test is
    // deliberately still "just enough", so an accidental extra round trip shows up here.
    const { client } = conflictClient({ poison: ["g-9"], maxRequests: 11 });
    // g-9 is not among the inputs, so a clean run needs exactly the 11 requests above.
    const r = await persistJobs(client, "greenhouse:cloudflare", inputs, { batchSize: 2 });
    expect(r.persisted).toBe(8);
    expect(r.rejected).toBe(0);
    expect(r.slugsDisambiguated).toBe(0); // nothing in this batch collides, so nothing is renamed
    expect(client.requests).toBe(11);

    const { client: c2 } = conflictClient({ poison: ["g-1", "g-2", "g-3", "g-4", "g-5", "g-6", "g-7", "g-8"], maxRequests: 3 });
    await expect(
      persistJobs(c2, "greenhouse:cloudflare", inputs, { batchSize: 8 }),
    ).rejects.toThrow(/budget/);
  });
});


describe("acknowledged writes survive follow-on failure", () => {
  it("preserves the first chunk and duplicate without claiming the interrupted second chunk", async () => {
    const { client } = conflictClient({ poison: [], maxRequests: 3 });
    await expect(persistJobs(client, "greenhouse:cloudflare", [input(1), input(1), input(2)], { batchSize: 1 }))
      .rejects.toMatchObject({ name: "PartialPersistenceError", acknowledged: {
        inserted: 1, persisted: 1, dedupedInBatch: 1, rejected: 0, enqueued: 0,
      } });
  });

  it("counts only acknowledged queue batches", async () => {
    const { client } = conflictClient({ poison: [], maxRequests: 6 });
    await expect(persistJobs(client, "greenhouse:cloudflare", [input(1), input(2)], { batchSize: 1 }))
      .rejects.toMatchObject({ acknowledged: { persisted: 2, enqueued: 1, rejected: 0 } });
  });

  it("does not double count a missing queue ID as a rejected job", async () => {
    const { client } = conflictClient({ poison: [] });
    const missing: RestClient = { ...client, async select() { return []; } };
    await expect(persistJobs(missing, "greenhouse:cloudflare", [input(1)]))
      .rejects.toMatchObject({ acknowledged: { persisted: 1, enqueued: 0, rejected: 0 } });
  });
});

it('keeps an ordered identity receipt for duplicates, confirmed and rejected inputs',async()=>{
  const inputs=[input(1),input(1),input(2)];
  const receipts=initialReceipts(inputs);
  const {client}=conflictClient({poison:['g-2']});
  await persistJobs(client,'greenhouse:cloudflare',inputs,{receipts});
  expect(receipts.map(r=>r.state)).toEqual(['duplicate','read_back','conflict']);
  expect(receipts[1].queueSubmitted).toBe(true);
  expect(receipts[1].jobId).toBeTruthy();
});
