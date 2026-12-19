/**
 * Proof that a guard refusal produces ZERO outbound Supabase requests — at runtime, not by
 * inspection of the decision object.
 *
 * test/unit/persistence-guard.test.ts covers the *decision* (which code the guard returns). That
 * is necessary but it is not the thing that matters after the 2026-12-16 incident, where the
 * deployed Worker was configured to write and only a broken network (error 1016) stopped it. The
 * question this file answers is the operational one: **when the guard refuses, does the Worker
 * send anything to the database at all?** Every refusal case therefore stubs global fetch, drives
 * BOTH sink methods (`persist` and `finish`, the latter being the ingest_runs audit write that is
 * deliberately exempt from the request budget), and asserts the call log is empty — not "no
 * successful calls", zero calls.
 *
 * Two details that make the suite worth having:
 *
 *   * The positive controls (enabled staging ref, enabled production ref under
 *     ENVIRONMENT=production) assert that requests DO appear. Without them, an accidentally
 *     broken recorder would turn every refusal test green — a vacuous zero is exactly the failure
 *     mode this whole guard exists to prevent, so it is tested for rather than assumed.
 *   * No real credential, project ref or host is contacted. The allowlisted "staging" ref is a
 *     literal that cannot resolve, the service-role key is a dummy string, and fetch is stubbed
 *     before the sink is constructed and restored in `afterEach`, including on failure.
 *
 * Structure of the claim: `src/persistence/sink.ts` is the only place in src/ that calls
 * createRestClient (asserted by the tripwire below), and it calls it strictly AFTER
 * decidePersistence() returns enabled — so a refusal cannot even construct a client.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createPersistenceSink } from "../../src/persistence/sink";
import { PRODUCTION_SUPABASE_PROJECT_REF, decidePersistence } from "../../src/persistence/guard";
import { classifyEligibility, type NormalizedJob } from "../../src/ingest/normalize";
import type { ShadowJobResult } from "../../src/types";

// ── outbound-request recorder ────────────────────────────────────────────────
interface Call { url: string; method: string; apikey: string; auth: string }
const realFetch = globalThis.fetch;
let calls: Call[] = [];

function startRecorder(status = 200, body: string | null = null) {
  calls = [];
  globalThis.fetch = (async (input: unknown, init: { method?: string; headers?: Record<string, string> } = {}) => {
    const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? input);
    const h = init?.headers ?? {};
    calls.push({
      url,
      method: String(init?.method ?? "GET"),
      apikey: String(h.apikey ?? ""),
      auth: String(h.Authorization ?? ""),
    });
    // Shape matters: PostgREST returns [] for a select and the written rows for an insert/upsert
    // when Prefer: return=representation is set. Returning [] everywhere made recordIngestRun's
    // `created` (row count > 0) false and the control test failed for the wrong reason — which is
    // the right outcome from a stub that lies about the protocol.
    const method = String(init?.method ?? "GET").toUpperCase();
    const payload = body ?? (method === "GET" ? "[]" : '[{"id":"00000000-0000-4000-8000-000000000001"}]');
    return new Response(payload, { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

const hosts = () => [...new Set(calls.map((c) => new URL(c.url).hostname))];

const ENTRY = { source: "remoteok" } as const;
const NOW = "2026-12-16T12:00:00.000Z";

/** A fake, unresolvable staging project ref. Deliberately not a real project. */
const STAGING_REF = "stagingfake0000000000";
const DUMMY_KEY = "dummy-service-role-key-not-a-credential";

function jobFixture(n = 1): ShadowJobResult {
  const job = {
    title: `Guard Probe Role ${n}`,
    company: "Guard Test Co",
    company_logo: null,
    description_md: "x",
    apply_url: `https://guard.invalid/job/${n}`,
    category: "engineering",
    location: "Remote",
    country: "United States",
    salary_range: null,
    employment_type: "full_time",
    tags: [],
    is_remote: true,
    is_open_to_africa: true,
    eligibility: classifyEligibility("United States", "Remote"),
    posted_at: NOW,
    source: "remoteok",
    source_id: `guard-${n}`,
    expires_at: null,
  } as unknown as NormalizedJob;
  return { job, content_hash: "0".repeat(32), slug: `guard-probe-role-${n}-guard-test-co-united-states` };
}

/** Drive both network-capable sink methods, so nothing that could fire is left unexercised. */
async function drive(sink: ReturnType<typeof createPersistenceSink>) {
  const items = [jobFixture(1), jobFixture(2)];
  const p = await sink.persist(items);
  // All six IngestRunCounts fields, not four: `truncated` and `cap` are real ingest_runs
  // columns, and a run record that omitted them would write NULLs that make a capped run look
  // uncapped in the audit table.
  const f = await sink.finish(
    { fetched: items.length, inserted: items.length, skipped: 0, rejected: 0, truncated: 0, cap: 400 },
    NOW,
    null,
  );
  return { p, f };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("guard refusal ⇒ zero Supabase requests, measured", () => {
  it.each([
    "ftp://ref.supabase.co", "http://ref.supabase.co", "https://ref.supabase.co:8443",
    "https://user@ref.supabase.co", "https://ref.supabase.co/../", "https://ref.supabase.co?x",
    "https://ref.supabase.co#fragment", "https://ref.supabase.co.attacker.invalid",
    "http://127.0.0.1:55331", "https://[::1]", "https://169.254.169.254", "https://db.internal",
  ])("rejects %s before sending credentials", async (url) => {
    startRecorder();
    const sink = createPersistenceSink({
      ENVIRONMENT: "staging", PERSIST_TO_SUPABASE: "on", SUPABASE_URL: url,
      SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: `ref,127.0.0.1:55331,${new URL(url).hostname}:443`,
    }, ENTRY, () => {});
    expect(sink.enabled).toBe(false);
    await drive(sink);
    expect(calls).toEqual([]);
  });

  it("the incident shape: flag on + key bound + production URL + staging env + EMPTY allowlist → nothing sent", () => {
    startRecorder();
    const logs: Array<[string, unknown]> = [];
    const env = {
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: "",
    };
    const sink = createPersistenceSink(env, ENTRY, (m, e) => logs.push([m, e]));
    expect(sink.enabled).toBe(false);
    // Denylist before allowlist would have made this forbidden_ref; here the allowlist is empty
    // so the refusal is even earlier. Either way: refused, and the reason must name the code.
    expect(sink.reason).toMatch(/forbidden_ref|allowlist_unset/);
    return drive(sink).then(({ p, f }) => {
      expect(p.persisted).toBe(0);
      expect(f.created).toBe(false);
      expect(calls, `refusal made ${calls.length} request(s): ${calls.map((c) => c.url).join(", ")}`).toEqual([]);
      expect(sink.totalRequests()).toBe(0);
      expect(logs[0]?.[0]).toBe("persistence refused");
    });
  });

  it("empty allowlist with a NON-production staging URL → allowlist_unset, nothing sent", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: "",
      },
      ENTRY,
      () => {},
    );
    expect(sink.reason).toContain("allowlist_unset");
    await drive(sink);
    expect(calls).toEqual([]);
  });

  it("allowlist present but the bound project is not in it → allowlist_denied, nothing sent", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: "someotherproject000000",
      },
      ENTRY,
      () => {},
    );
    expect(sink.reason).toContain("allowlist_denied");
    await drive(sink);
    expect(calls).toEqual([]);
  });

  it("wildcard allowlist is refused, not honoured → nothing sent", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: "*",
      },
      ENTRY,
      () => {},
    );
    expect(sink.reason).toContain("allowlist_denied");
    await drive(sink);
    expect(calls).toEqual([]);
  });

  it("the production ref EXPLICITLY allowlisted in staging is still refused (denylist wins) → nothing sent", async () => {
    startRecorder();
    const env = {
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: PRODUCTION_SUPABASE_PROJECT_REF,
    };
    expect(decidePersistence(env).reason).toBe("forbidden_ref");
    const sink = createPersistenceSink(env, ENTRY, () => {});
    expect(sink.enabled).toBe(false);
    await drive(sink);
    expect(calls, "a staging Worker must never open a socket to the production project").toEqual([]);
  });

  it("a lookalike hostname cannot borrow an allowlisted ref (suffix attack) → nothing sent", async () => {
    startRecorder();
    // Hostname ENDS in the allowlisted ref's canonical form but is a different domain entirely.
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co.attacker.invalid`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: STAGING_REF,
      },
      ENTRY,
      () => {},
    );
    expect(sink.reason).toContain("url_unparseable");
    await drive(sink);
    // The credential-bearing request is the thing that must not happen at all.
    expect(calls).toEqual([]);
  });

  it("no SUPABASE_URL → url_unbound, nothing sent", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: STAGING_REF,
      },
      ENTRY,
      () => {},
    );
    expect(sink.reason).toContain("url_unbound");
    await drive(sink);
    expect(calls).toEqual([]);
  });

  it("unparseable SUPABASE_URL → url_unparseable, nothing sent (and no fall-through to a default host)", async () => {
    startRecorder();
    for (const bad of ["not a url", "supabase.co", "://", " ", "https://"]) {
      const sink = createPersistenceSink(
        {
          ENVIRONMENT: "staging",
          PERSIST_TO_SUPABASE: "on",
          SUPABASE_URL: bad,
          SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
          ALLOWED_SUPABASE_PROJECT_REFS: STAGING_REF,
        },
        ENTRY,
        () => {},
      );
      expect(sink.reason, `input ${JSON.stringify(bad)}`).toMatch(/url_unparseable|url_unbound/);
      await drive(sink);
    }
    expect(calls).toEqual([]);
  });

  it("flag + correct allowlist but NO service key → refused last, nothing sent", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: "",
        ALLOWED_SUPABASE_PROJECT_REFS: STAGING_REF,
      },
      ENTRY,
      () => {},
    );
    expect(sink.reason).toContain("service_key_unbound");
    await drive(sink);
    // Proves the ordering claim: a bound key is never what enabled anything.
    expect(calls).toEqual([]);
  });

  it("the repository default (flag off, allowlist empty) sends nothing — which is the deployed staging state", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "off",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: "",
      },
      ENTRY,
      () => {},
    );
    expect(sink.reason).toContain("flag_off");
    await drive(sink);
    expect(calls).toEqual([]);
  });

  it("PERSIST_TO_SUPABASE ALONE can never enable persistence, under any spelling of truthy", async () => {
    startRecorder();
    for (const flag of ["on", "ON", "1", "true", "yes", " yes "]) {
      const env = {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: flag,
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        // Everything present EXCEPT the allowlist.
      };
      const sink = createPersistenceSink(env, ENTRY, () => {});
      expect(sink.enabled, `flag=${JSON.stringify(flag)} alone must not enable`).toBe(false);
      expect(sink.reason).toContain("allowlist_unset");
      await drive(sink);
    }
    expect(calls).toEqual([]);
  });

  it("a refusal never leaks the URL, ref or key into reason/detail/logs", () => {
    startRecorder();
    const logs: Array<[string, unknown]> = [];
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: "other0000000000000000",
      },
      ENTRY,
      (m, e) => logs.push([m, e]),
    );
    const dumped = JSON.stringify({ reason: sink.reason, logs });
    expect(dumped).not.toContain(STAGING_REF);
    expect(dumped).not.toContain(DUMMY_KEY);
    expect(dumped).not.toContain("supabase.co");
    expect(dumped).toContain("allowlist_denied");
  });
});

describe("positive controls: the recorder really sees traffic when persistence IS authorised", () => {
  it("restores cached usage without recounting jobs and still records an idempotent audit", async () => {
    startRecorder(200, "[]");
    const sink = createPersistenceSink({
      ENVIRONMENT: "staging", PERSIST_TO_SUPABASE: "on", INGEST_DB_MAX_REQUESTS: "10",
      SUPABASE_URL: `https://${STAGING_REF}.supabase.co`, SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: STAGING_REF,
    }, ENTRY, () => {});
    sink.restoreRequests(10);
    sink.restoreRequests(2);
    const { p, f } = await drive(sink);
    expect(p.error).toMatch(/budget exhausted/);
    expect(p.persisted).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/rest/v1/ingest_runs");
    expect(f).toEqual({ created: false, recorded: true, requests: 11 });
  });

  it("an explicitly allowlisted staging ref reaches the network, and only that host", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: STAGING_REF,
      },
      ENTRY,
      () => {},
    );
    expect(sink.enabled, `unexpectedly refused: ${sink.reason}`).toBe(true);
    const { p, f } = await drive(sink);
    expect(calls.length, "a green refusal suite with a dead recorder proves nothing").toBeGreaterThan(0);
    expect(hosts()).toEqual([`${STAGING_REF}.supabase.co`]);
    expect(p.persisted).toBeGreaterThan(0);
    expect(f.created).toBe(true);
    // The dummy credential travels to exactly the allowlisted host and nowhere else.
    for (const c of calls) {
      expect(new URL(c.url).hostname).toBe(`${STAGING_REF}.supabase.co`);
      expect(c.apikey).toBe(DUMMY_KEY);
      expect(c.auth).toBe(`Bearer ${DUMMY_KEY}`);
    }
    expect(sink.totalRequests()).toBe(calls.length);
  });

  it("the production ref IS permitted when ENVIRONMENT=production (the denylist is scoped, not absolute)", async () => {
    startRecorder();
    const env = {
      ENVIRONMENT: "production",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: PRODUCTION_SUPABASE_PROJECT_REF,
    };
    // Stubbed fetch, fake key: no real project is contacted by this test.
    const sink = createPersistenceSink(env, ENTRY, () => {});
    expect(sink.enabled, `unexpectedly refused: ${sink.reason}`).toBe(true);
    await drive(sink);
    expect(hosts()).toEqual([`${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`]);
  });

  it("an empty batch on an ENABLED sink still sends nothing (early return, not a fluke of the recorder)", async () => {
    startRecorder();
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: DUMMY_KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: STAGING_REF,
      },
      ENTRY,
      () => {},
    );
    expect(sink.enabled).toBe(true);
    await sink.persist([]);
    expect(calls).toEqual([]);
  });
});

describe("tripwire: the guard cannot be bypassed by construction", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  // Vitest runs this as ESM, where __dirname does not exist.
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = join(here, "..", "..", "src");

  it("src/ has exactly one createRestClient call site, and it is inside the guarded sink", () => {
    // This is a tripwire, not a proof: it fails the moment someone mints a client in a route or a
    // workflow and writes to Supabase without going through decidePersistence().
    const sites = files(srcDir)
      .filter((f) => {
        const body = readFileSync(f, "utf8").replace(/export function createRestClient\(/, "DEF ");
        return /\bcreateRestClient\s*\(/.test(body);
      })
      .map((f) => relative(join(srcDir, ".."), f).split("\\").join("/"));
    expect(sites, `createRestClient call sites: ${sites.join(", ")}`).toEqual(["src/persistence/sink.ts"]);
  });

  it("the client is constructed strictly AFTER the guard decision in sink.ts", () => {
    const sink = readFileSync(join(srcDir, "persistence", "sink.ts"), "utf8");
    const decide = sink.indexOf("decidePersistence(env)");
    const refusal = sink.indexOf("disabled(decision.reason");
    const client = sink.indexOf("createRestClient({");
    expect(decide).toBeGreaterThan(-1);
    expect(refusal).toBeGreaterThan(decide);
    expect(client, "createRestClient must not be reachable before the guard returns").toBeGreaterThan(refusal);
  });

  it("the exported network helpers are not reachable from a route or workflow without the sink", () => {
    const offenders: string[] = [];
    for (const f of files(srcDir)) {
      if (f.endsWith("persistence/supabase.ts") || f.endsWith("persistence/sink.ts")) continue;
      const body = readFileSync(f, "utf8");
      if (/\b(persistJobs|recordIngestRun)\s*\(/.test(body)) offenders.push(f);
    }
    expect(offenders, `calls outside the sink: ${offenders.join(", ")}`).toEqual([]);
  });
});
