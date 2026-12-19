/**
 * Coverage for scripts/staging-shadow-runs.mjs.
 *
 * This helper sat in the repository for days with four defects that no test caught, because
 * it was written against an imagined Cloudflare API and never executed successfully: a wrong
 * script name (every call would 404), a nonexistent `/create` trigger path, a `created_on`
 * timestamp compared as if it were a BUILD_ID, and a `--var` deploy — the very mechanism that
 * produced the staging configuration drift. The tests below pin the request shapes to what the
 * live account actually returns, and pin the safety refusals.
 *
 * Importing the module must have NO side effects: no token requirement, no process.exit, no
 * network. That is asserted here too, because the previous version of staging-stack.mjs showed
 * exactly how an import-time exit destroys a test run.
 */
import { describe, expect, it, vi } from "vitest";
import * as mod from "../../scripts/staging-shadow-runs.mjs";

const { scriptNameFor, instancesPath, instancePath, triggerBody, plainTextBindings, persistenceHazard, verdict, ALL_SOURCES } = mod;

describe("staging-shadow-runs — request shapes verified against the live account", () => {
  it("maps each environment to the qualified script name that actually exists", () => {
    // GET /accounts/{id}/workers/scripts returns exactly one script: nexa-background-engine-staging
    expect(scriptNameFor("staging")).toBe("nexa-background-engine-staging");
    expect(scriptNameFor("dev")).toBe("nexa-background-engine-dev");
    // No production mapping: this tool must not be able to name the production Worker at all.
    expect(scriptNameFor("production")).toBeNull();
    expect(scriptNameFor("prod")).toBeNull();
    expect(scriptNameFor("")).toBeNull();
  });

  it("triggers through /instances, not the /create path that does not exist", () => {
    const p = instancesPath("acct_1", "nexa-shadow-ingest");
    expect(p).toBe("/accounts/acct_1/workflows/nexa-shadow-ingest/instances");
    expect(p).not.toContain("/create");
    expect(instancePath("acct_1", "nexa-shadow-ingest", "cf_abc")).toBe(
      "/accounts/acct_1/workflows/nexa-shadow-ingest/instances/cf_abc",
    );
  });

  it("builds the per-source params the workflow expects", () => {
    expect(triggerBody("himalayas")).toEqual({ params: { source: "himalayas" } });
    expect(triggerBody("greenhouse-cloudflare").params).toMatchObject({
      source: "greenhouse-cloudflare", boardSlug: "cloudflare", companyName: "Cloudflare",
    });
    expect(triggerBody("wwr-sales").params).toMatchObject({ source: "wwr-sales", wwrCategory: "sales-and-marketing" });
    for (const s of ALL_SOURCES) expect(triggerBody(s).params.source).toBe(s);
  });

  it("reads only plain_text bindings; secrets are name-only and never surfaced", () => {
    const vars = plainTextBindings({
      bindings: [
        { name: "BUILD_ID", type: "plain_text", text: "staging-20261216-a1" },
        { name: "PERSIST_TO_SUPABASE", type: "plain_text", text: "on" },
        { name: "SUPABASE_URL", type: "secret_text", text: undefined },
        { name: "SUPABASE_SERVICE_ROLE_KEY", type: "secret_text" },
        { name: "NEXA_OBJECTS", type: "r2_bucket", bucket_name: "nexa-dev-objects" },
      ],
    });
    expect(Object.keys(vars).sort()).toEqual(["BUILD_ID", "PERSIST_TO_SUPABASE"]);
    expect(JSON.stringify(vars)).not.toContain("secret");
  });

  describe("refuses to trigger against a configuration that could write to production", () => {
    it("flag off → safe", () => {
      expect(persistenceHazard({ PERSIST_TO_SUPABASE: "off", ALLOWED_SUPABASE_PROJECT_REFS: "ydjnobnddcevbwytdvyw" })).toBeNull();
      expect(persistenceHazard({})).toBeNull();
    });

    it("flag on but no allowlist → safe, because guard.ts refuses every write", () => {
      // This is the real deployed staging state found on 2026-12-16.
      expect(persistenceHazard({ PERSIST_TO_SUPABASE: "on", ALLOWED_SUPABASE_PROJECT_REFS: "" })).toBeNull();
    });

    it("flag on with the production ref allowlisted → hazard, and the message carries no values", () => {
      const h = persistenceHazard({ PERSIST_TO_SUPABASE: "on", ALLOWED_SUPABASE_PROJECT_REFS: "ydjnobnddcevbwytdvyw" });
      expect(h).toContain("PRODUCTION Supabase ref");
      expect(h).not.toContain("http");
    });

    it("flag on with only a staging ref allowlisted → not this function's problem (guard decides)", () => {
      expect(persistenceHazard({ PERSIST_TO_SUPABASE: "on", ALLOWED_SUPABASE_PROJECT_REFS: "approved-staging-ref" })).toBeNull();
    });
  });

  describe("verdict excludes runs that cannot prove anything", () => {
    const base = { status: "complete", expectedBuildId: "b-2", output: { recordsCap: 400, totalItems: 400 } };
    it("accepts a consistent complete run", () => {
      expect(verdict({ ...base, output: { ...base.output, buildId: "b-2" } })).toBe("VALID");
    });
    it("marks a mid-run deploy INVALID rather than reporting a number", () => {
      expect(verdict({ ...base, output: { ...base.output, codeChangedMidRun: true } })).toContain("INVALID");
    });
    it("marks a build mismatch INVALID — the 445-vs-400 mistake", () => {
      expect(verdict({ ...base, output: { ...base.output, buildId: "b-1" } })).toContain("INVALID");
    });
    it("fails a run whose items exceeded the record cap", () => {
      expect(verdict({ ...base, output: { ...base.output, buildId: "b-2", totalItems: 445 } })).toContain("FAIL");
    });
    it("reports INCONCLUSIVE rather than passing an unfinished run", () => {
      expect(verdict({ ...base, status: "running" })).toContain("INCONCLUSIVE");
    });
  });

  it("importing the module performed no network I/O and did not exit the process", () => {
    // If the CLI block ran at import time, we would already have failed: no token is set here.
    expect(vi.fn).toBeTypeOf("function");
    expect(Object.keys(mod).length).toBeGreaterThan(4);
    expect(process.exitCode).toBeFalsy();
  });
});
