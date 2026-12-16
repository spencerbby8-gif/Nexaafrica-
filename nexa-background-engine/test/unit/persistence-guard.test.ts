/**
 * Fail-closed persistence authorisation.
 *
 * These tests exist because of a real incident, not as hypotheticals: the deployed
 * nexa-background-engine-staging Worker ran with PERSIST_TO_SUPABASE="on" while the repository
 * said "off" (a `--var` CLI override baked into the version's bindings), and SUPABASE_URL +
 * SUPABASE_SERVICE_ROLE_KEY were bound as secrets. Under the old three-line check in sink.ts
 * that configuration WAS enabled — the only reason nothing was written is that no hosted
 * database was reachable from the edge (error 1016). A control that depends on the network
 * being broken is not a control.
 *
 * The scenario is reproduced here with the exact live binding shape, minus the values.
 */
import { describe, expect, it } from "vitest";
import {
  PRODUCTION_SUPABASE_PROJECT_REF,
  decidePersistence,
  fingerprint,
  hostIdentity,
} from "../../src/persistence/guard";
import { createPersistenceSink } from "../../src/persistence/sink";

const KEY = "service-role-secret-value-must-never-appear-in-logs";
const STAGING_URL = "https://staging-isolated-project.supabase.co";

const code = (env: Record<string, string | undefined>) => decidePersistence(env as never).reason;

describe("persistence guard — fail closed", () => {
  it("refuses when the flag is absent or off", () => {
    expect(code({ PERSIST_TO_SUPABASE: undefined, SUPABASE_URL: STAGING_URL, SUPABASE_SERVICE_ROLE_KEY: KEY })).toBe("flag_off");
    expect(code({ PERSIST_TO_SUPABASE: "off", SUPABASE_URL: STAGING_URL, SUPABASE_SERVICE_ROLE_KEY: KEY })).toBe("flag_off");
    // Not a truthiness joke: "ON " is a typo magnet, and it must still be denied without an allowlist.
    expect(code({ PERSIST_TO_SUPABASE: "ON", SUPABASE_URL: STAGING_URL, SUPABASE_SERVICE_ROLE_KEY: KEY })).toBe("allowlist_unset");
  });

  it("a bound service-role secret alone NEVER enables persistence (requirement 2)", () => {
    // Exactly the deployed staging shape: flag on, both secrets bound, no allowlist configured.
    const d = decidePersistence({
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: STAGING_URL,
      SUPABASE_SERVICE_ROLE_KEY: KEY,
    });
    expect(d.enabled).toBe(false);
    expect(d.reason).toBe("allowlist_unset");
  });

  it("requires an explicit allowlist that contains the ref (requirement 3)", () => {
    const base = {
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: STAGING_URL,
      SUPABASE_SERVICE_ROLE_KEY: KEY,
    };
    expect(code({ ...base, ALLOWED_SUPABASE_PROJECT_REFS: "" })).toBe("allowlist_unset");
    expect(code({ ...base, ALLOWED_SUPABASE_PROJECT_REFS: "  ,  " })).toBe("allowlist_unset");
    expect(code({ ...base, ALLOWED_SUPABASE_PROJECT_REFS: "some-other-ref" })).toBe("allowlist_denied");
    // A wildcard is NOT honoured: "allow everything" must be expressible only by naming everything.
    expect(code({ ...base, ALLOWED_SUPABASE_PROJECT_REFS: "*" })).toBe("allowlist_denied");
    const ok = decidePersistence({ ...base, ALLOWED_SUPABASE_PROJECT_REFS: "other-ref, staging-isolated-project" });
    expect(ok.enabled).toBe(true);
    expect(ok.reason).toBe("enabled");
    // Case and separators are tolerated in the LIST, not in semantics.
    expect(decidePersistence({ ...base, ALLOWED_SUPABASE_PROJECT_REFS: "STAGING-ISOLATED-PROJECT" }).enabled).toBe(true);
  });

  it("rejects the production project ref in staging even when explicitly allowlisted (requirement 4)", () => {
    const env = {
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: PRODUCTION_SUPABASE_PROJECT_REF, // operator mistake
    };
    const d = decidePersistence(env);
    expect(d.enabled).toBe(false);
    expect(d.reason).toBe("forbidden_ref");
  });

  it("allows the production ref only when ENVIRONMENT=production and allowlisted", () => {
    const env = {
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: PRODUCTION_SUPABASE_PROJECT_REF,
    };
    expect(decidePersistence({ ...env, ENVIRONMENT: "production" }).enabled).toBe(true);
    expect(code({ ...env, ENVIRONMENT: "dev" })).toBe("forbidden_ref");
  });

  it("honours additional forbidden refs", () => {
    const d = decidePersistence({
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: "https://legacy-prod-2.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: "legacy-prod-2",
      NEXA_FORBIDDEN_SUPABASE_PROJECT_REFS: "legacy-prod-2",
    });
    expect(d.enabled).toBe(false);
    expect(d.reason).toBe("forbidden_ref");
  });

  it("missing, malformed or unidentifiable configuration disables safely (requirement 5)", () => {
    const base = {
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: "staging-isolated-project",
    };
    expect(code({ ...base, SUPABASE_URL: undefined })).toBe("url_unbound");
    expect(code({ ...base, SUPABASE_URL: "   " })).toBe("url_unbound");
    expect(code({ ...base, SUPABASE_URL: "not a url" })).toBe("url_unparseable");
    expect(code({ ...base, SUPABASE_URL: "supabase.co" })).toBe("url_unparseable");
    // Allowlisted ref but no key: still cannot write.
    expect(code({ ...base, SUPABASE_URL: STAGING_URL, SUPABASE_SERVICE_ROLE_KEY: "" })).toBe("service_key_unbound");
  });

  it("non-supabase origins must be allowlisted by host:port, never by default", () => {
    const env = {
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: "http://127.0.0.1:55331",
      SUPABASE_SERVICE_ROLE_KEY: KEY,
    };
    expect(code(env)).toBe("allowlist_unset");
    expect(code({ ...env, ALLOWED_SUPABASE_PROJECT_REFS: "127.0.0.1" })).toBe("allowlist_denied");
    expect(decidePersistence({ ...env, ALLOWED_SUPABASE_PROJECT_REFS: "127.0.0.1:55331" }).enabled).toBe(true);
    expect(hostIdentity("http://127.0.0.1:55331")).toEqual({ kind: "origin", id: "127.0.0.1:55331" });
    expect(hostIdentity("https://x.supabase.global")).toEqual({ kind: "supabase", id: "x" });
    expect(hostIdentity("https://db.internal")).toEqual({ kind: "origin", id: "db.internal:443" });
  });

  it("no secret material leaks into a decision, a sink reason, or a log line (requirement 6)", () => {
    const url = `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`;
    const d = decidePersistence({
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: url,
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      ALLOWED_SUPABASE_PROJECT_REFS: PRODUCTION_SUPABASE_PROJECT_REF,
    });
    const blob = JSON.stringify(d);
    expect(blob).not.toContain(KEY);
    expect(blob).not.toContain(url);
    expect(blob).not.toContain(PRODUCTION_SUPABASE_PROJECT_REF); // only the fingerprint appears
    expect(d.hostFingerprint).toMatch(/^[0-9a-f]{8}$/);

    // And the same through the real sink, including what it logs.
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    const sink = createPersistenceSink(
      {
        ENVIRONMENT: "staging",
        PERSIST_TO_SUPABASE: "on",
        SUPABASE_URL: url,
        SUPABASE_SERVICE_ROLE_KEY: KEY,
        ALLOWED_SUPABASE_PROJECT_REFS: PRODUCTION_SUPABASE_PROJECT_REF,
      },
      { source: "greenhouse-cloudflare" },
      (msg, extra) => logged.push([msg, extra]),
    );
    expect(sink.enabled).toBe(false);
    expect(sink.reason).toContain("forbidden_ref");
    const dump = JSON.stringify(logged) + sink.reason;
    expect(dump).not.toContain(KEY);
    expect(dump).not.toContain(url);
    expect(dump).not.toContain(PRODUCTION_SUPABASE_PROJECT_REF);
    expect(logged[0][0]).toBe("persistence refused");
    expect(logged[0][1]).toEqual({ code: "forbidden_ref", host: d.hostFingerprint, kind: "supabase" });
  });

  it("fingerprint is stable, distinguishable, and not the value", () => {
    expect(fingerprint("abc")).toBe(fingerprint("abc"));
    expect(fingerprint("abc")).not.toBe(fingerprint("abd"));
    expect(fingerprint("abc")).toHaveLength(8);
  });

  it("the incident configuration: deployed staging shape now refuses instead of writing", () => {
    // flag=on from a leftover --var, both secrets bound, allowlist never configured, and a
    // production URL pasted into the staging secret. Every escape hatch closed at once:
    const d = decidePersistence({
      ENVIRONMENT: "staging",
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: KEY,
    });
    expect(d.enabled).toBe(false);
    expect(d.reason).toBe("forbidden_ref");
  });
});
