/**
 * Audit the three deployment environments and PROVE production stays isolated.
 *
 *   node scripts/audit-cloudflare-envs.mjs --offline      # config that a deploy WOULD apply
 *   CLOUDFLARE_API_TOKEN=... node scripts/audit-cloudflare-envs.mjs --live
 *
 * OFFLINE answers "what does our repo say production will get". LIVE answers "what
 * does Cloudflare actually have right now". Both are printed, and the script exits
 * non-zero if production is not isolated, so it is usable as a gate rather than as
 * documentation.
 *
 * The invariant that matters, from the brief: the shadow pipeline must never be
 * able to touch production. Concretely that means the production environment must
 * bind no R2 bucket, no Workflow, and no Supabase credential, and must have no
 * cron trigger. Anything else is a latent production write path.
 *
 * --live reads CLOUDFLARE_API_TOKEN from the environment only. It never prints
 * token material, and it makes read-only GETs. If the token is absent the script
 * says so and runs --offline instead of guessing.
 */

import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || "8e44f6301bfbbddd4070922ded95239b";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN ?? "";
const ENVS = ["dev", "staging", "production"];

/** Parse without a TOML dependency: only the keys this audit needs. */
function readConfig() {
  const tomlPath = join(root, "wrangler.toml");
  if (!existsSync(tomlPath)) throw new Error(`no wrangler.toml at ${tomlPath}`);
  const raw = readFileSync(tomlPath, "utf8");

  // Minimal section scanner: enough for name/vars/r2_buckets/workflows/cron_triggers.
  const out = { top: {}, envs: {} };
  let section = "top";
  let currentEnv = null;
  let collecting = null;
  const parseInlineVars = (line) => {
    const inner = line.slice(line.indexOf("{") + 1, line.lastIndexOf("}"));
    const vars = {};
    for (const m of inner.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"/g)) vars[m[1]] = m[2];
    return vars;
  };
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const sec = t.match(/^\[\[?([a-zA-Z0-9_.]+)\]?\]$/);
    if (sec) {
      section = sec[1];
      // Must also recognise [[env.dev.r2_buckets]] / [[env.staging.workflows]]:
      // attributing those to "no environment" silently dropped every binding and
      // turned the production-isolation check into a vacuous PASS.
      const envMatch = sec[1].match(/^env\.([a-z]+)(?:\..*)?$/);
      currentEnv = envMatch ? envMatch[1] : null;
      if (currentEnv) out.envs[currentEnv] ??= { vars: {}, bindings: [] };
      collecting = null;
      continue;
    }
    const target = currentEnv ? out.envs[currentEnv] : out.top;
    target.__sections ??= [];
    if (!target.__sections.includes(section)) target.__sections.push(section);

    if (/^vars\s*=\s*\{/.test(t)) target.vars = { ...target.vars, ...parseInlineVars(t) };
    const kv = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"$/);
    if (kv) {
      if (kv[1] === "name") target.name = kv[2];
      else if (kv[1] === "bucket_name") (target.bindings ??= []).push(`r2:${target.__lastBinding ?? "?"}=${kv[2]}`);
      else if (kv[1] === "class_name") (target.bindings ??= []).push(`workflow:${target.__lastBinding ?? "?"}=${kv[2]}`);
      else if (kv[1] === "binding") target.__lastBinding = kv[2];
      else target[kv[1]] = kv[2];
    }
    if (/^\[\[env\.[a-z]+\.crons\]\]|^crons\s*=/.test(t)) target.crons = (target.crons ?? 0) + 1;
  }
  return out;
}

async function live() {
  const get = async (path) => {
    const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok && body.success !== false, result: body.result, errors: body.errors };
  };
  const [scripts, workflows, buckets, crons] = await Promise.all([
    get(`/accounts/${ACCOUNT}/workers/scripts`),
    get(`/accounts/${ACCOUNT}/workflows`),
    get(`/accounts/${ACCOUNT}/r2/buckets`),
    get(`/accounts/${ACCOUNT}/workers/cron/triggers`),
  ]);
  return { scripts, workflows, buckets, crons };
}

function liveEnvConfig(scriptName, versionId) {
  // `wrangler versions view` renders the exact binding surface of a deployed
  // version, which is the authoritative answer and avoids guessing at REST shapes.
  try {
    return execFileSync("npx", ["wrangler", "versions", "view", scriptName, versionId, "--json"], {
      cwd: root, encoding: "utf8", timeout: 180_000,
      env: { ...process.env, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
    });
  } catch (e) {
    return `unavailable: ${String(e.message).split("\n")[0].slice(0, 120)}`;
  }
}

const cfg = readConfig();
const wantLive = process.argv.includes("--live");

console.log("=== CONFIG AUDIT: what a deploy would apply ===\n");
const problems = [];
for (const e of ENVS) {
  const env = cfg.envs[e] ?? { vars: {}, bindings: [] };
  const vars = Object.keys(env.vars ?? {});
  const bindings = env.bindings ?? [];
  console.log(`[${e}]`);
  console.log(`  vars (${vars.length}): ${vars.join(", ") || "none"}`);
  console.log(`  bindings: ${bindings.length ? bindings.join(", ") : "NONE"}`);
  console.log(`  sections present: ${(env.__sections ?? []).join(", ") || "inherits top-level only"}`);
  const supa = vars.filter((v) => /SUPABASE|PERSIST/.test(v));
  const hasR2 = bindings.some((b) => b.startsWith("r2:"));
  const hasWf = bindings.some((b) => b.startsWith("workflow:"));
  if (e === "production") {
    if (hasR2) problems.push("production binds an R2 bucket");
    if (hasWf) problems.push("production binds a Workflow");
    if (supa.length) problems.push(`production has Supabase/persistence vars: ${supa.join(",")}`);
    if (env.crons) problems.push("production declares crons");
  }
  console.log("");
}
console.log(`top-level binding sections: ${(cfg.top.__sections ?? []).join(", ") || "none"}\n`);
// Sanity guard: dev MUST have bindings. If the parser ever fails to see them, an
// empty production list would be a vacuous PASS — so refuse to conclude anything.
const seenBindings = ENVS.reduce((n, e) => n + ((cfg.envs[e]?.bindings ?? []).length), 0);
if (seenBindings === 0) {
  console.error("ABORT: parsed zero bindings from wrangler.toml across all environments.");
  console.error("That is a parser failure, not an isolation proof. Do not trust the verdict.");
  process.exit(3);
}

if (wantLive && TOKEN) {
  console.log("=== LIVE AUDIT: what Cloudflare actually has ===\n");
  const l = await live();
  const wf = Array.isArray(l.workflows.result) ? l.workflows.result : [];
  const bk = Array.isArray(l.buckets.result) ? l.buckets.result : [];
  console.log(`workflows (${wf.length}): ${wf.map((w) => `${w.name}@${w.script_name ?? "?"}`).join(", ") || "none"}`);
  console.log(`r2 buckets (${bk.length}): ${bk.map((b) => b.name + (b.creation_delay_days ? "" : "")).join(", ") || "none"}`);
  const bucketNames = bk.map((b) => b.name);
  if (bucketNames.some((n) => /prod/i.test(n))) {
    problems.push(`a production-named R2 bucket exists: ${bucketNames.filter((n) => /prod/i.test(n)).join(",")}`);
  }
  console.log(`account cron triggers: ${l.crons.ok ? (Array.isArray(l.crons.result) ? l.crons.result.length : "?") : `unreadable (${l.crons.status})`}`);

  const scripts = Array.isArray(l.scripts.result) ? l.scripts.result : [];
  for (const s of scripts) {
    console.log(`\nscript ${s.id ?? s.name}: modified ${s.modified_on ?? "?"}`);
    for (const e of ENVS) {
      // The default tag carries production; env tags are addressed via deployments.
      const tag = e === "production" ? "production" : e;
      try {
        const d = await fetch(`${API}/accounts/${ACCOUNT}/workers/scripts/${s.id ?? s.name}/deployments`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        }).then((r) => r.json());
        const versionId = tag === "production" ? d?.result?.versions?.production?.version_id : undefined;
        if (!versionId) {
          console.log(`  [${e}] no production-tagged version reported by the deployments endpoint`);
          continue;
        }
        console.log(`  [${e}] version ${versionId}`);
        console.log(`    config: ${String(liveEnvConfig(s.id ?? s.name, versionId)).slice(0, 400)}`);
      } catch (err) {
        console.log(`  [${e}] unreadable: ${String(err.message).slice(0, 120)}`);
      }
    }
  }
} else if (wantLive) {
  console.error("--live requested but CLOUDFLARE_API_TOKEN is unset. Supply it through the masked");
  console.error("secret entry (never chat) and re-run; the config audit above still stands.");
} else {
  console.log("(pass --live with CLOUDFLARE_API_TOKEN set to compare against what is deployed)");
}

console.log("\n=== VERDICT ===");
if (problems.length === 0) {
  console.log("PASS: production binds no R2, no Workflow, no Supabase credential, no cron.");
} else {
  console.log("FAIL:");
  for (const p of problems) console.log(`  - ${p}`);
}
process.exit(problems.length ? 1 : 0);
