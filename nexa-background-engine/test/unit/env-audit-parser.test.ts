/**
 * The production-isolation gate is only worth anything if its TOML parser cannot
 * silently read zero bindings. These tests pin both halves of that risk: it must
 * see the staging/dev bindings, and it must not see any for production.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

type Audit = {
  envs: Record<string, { vars: string[]; bindings: string[] }>;
  seenBindings: number;
  verdict: string;
};

function runAudit(): { out: string; code: number } {
  try {
    const out = execFileSync("node", [join(root, "scripts", "audit-cloudflare-envs.mjs"), "--offline"], {
      cwd: root, encoding: "utf8", env: { ...process.env, CLOUDFLARE_API_TOKEN: "" },
    });
    return { out, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; status?: number };
    return { out: err.stdout ?? "", code: err.status ?? 1 };
  }
}

describe("environment audit gate", () => {
  const { out, code } = runAudit();

  it("executes and reports PASS", () => {
    expect(out).toContain("=== CONFIG AUDIT");
    expect(code).toBe(0);
    expect(out).toContain("VERDICT");
    expect(out).toMatch(/PASS: production binds no R2/);
  });

  it("sees the R2 + Workflow bindings for dev and staging (parser is working)", () => {
    // Without these lines the production 'NONE' would be a vacuous pass.
    expect(out).toMatch(/\[dev\][\s\S]*r2:NEXA_OBJECTS=/);
    expect(out).toMatch(/\[dev\][\s\S]*workflow:NEXA_SHADOW_WORKFLOW=/);
    expect(out).toMatch(/\[staging\][\s\S]*r2:NEXA_OBJECTS=/);
    expect(out).toMatch(/\[staging\][\s\S]*workflow:NEXA_SHADOW_WORKFLOW=/);
  });

  it("reports production with no R2, no workflow and no Supabase variable", () => {
    const prod = out.slice(out.indexOf("[production]"), out.indexOf("top-level binding sections"));
    expect(prod).toContain("bindings: NONE");
    expect(prod).not.toMatch(/SUPABASE|PERSIST_TO_SUPABASE/);
  });

  it("counts the declared variables per environment", () => {
    // Pinned from wrangler.toml as read by tomllib: dev 8, staging 11, production 6.
    expect(out).toMatch(/\[dev\]\n  vars \(8\)/);
    expect(out).toMatch(/\[staging\]\n  vars \(11\)/);
    expect(out).toMatch(/\[production\]\n  vars \(6\)/);
  });
});
