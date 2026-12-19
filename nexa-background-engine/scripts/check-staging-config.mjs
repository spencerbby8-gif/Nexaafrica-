#!/usr/bin/env node
/**
 * Live-vs-repository configuration drift check for the NEXA Cloudflare Workers.
 *
 * WHY: on 2026-12-16 the deployed `nexa-background-engine-staging` Worker reported
 * PERSIST_TO_SUPABASE="on" while `[env.staging].vars` in wrangler.toml says "off", and it
 * carried SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY secret bindings. Cause: a manual deploy
 * passed `--var PERSIST_TO_SUPABASE:on --var BUILD_ID:staging-20261216-a1`. `--var` is not an
 * ephemeral per-invocation flag — wrangler bakes CLI vars into the uploaded version's
 * bindings, so the override survived the command and silently became the live configuration.
 * Nothing in CI or in the repo could see it, because nothing compared the two.
 *
 * WHAT IT DOES: GETs the script settings and compares the plain_text bindings against the
 * bindings wrangler derives from wrangler.toml (via `wrangler deploy --dry-run --json`, no
 * network, no upload). It then asserts the safety invariants independently of that diff:
 *
 *   - Staging persistence requires the dedicated staging project and both secrets
 *   - if it is, ALLOWED_SUPABASE_PROJECT_REFS must be non-empty and must not contain a ref
 *     that resolves to the production project (guard.ts is the enforcement; this is the alarm)
 *
 * SECRETS: the Workers API does not return secret_text values, only names, so this script
 * physically cannot print one. It prints binding NAMES for secrets and never a value, and it
 * refuses to print plain_text values for names matching /TOKEN|KEY|SECRET|PASSWORD/ in case
 * a secret was ever mis-bound as plain_text.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... [CLOUDFLARE_ACCOUNT_ID=...] node scripts/check-staging-config.mjs
 *   node scripts/check-staging-config.mjs --script nexa-background-engine-staging --json
 *
 * Exit 0 = live config agrees with the repository. Exit 1 = drift or invariant violation.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const engineRoot = join(here, "..");
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || safeReadTokenFile();
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || "8e44f6301bfbbddd4070922ded95239b";
const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const SCRIPT = arg("--script") || "nexa-background-engine-staging";
const ENV_NAME = arg("--env") || "staging";
const asJson = argv.includes("--json");

function safeReadTokenFile() {
  // The sandbox keeps the token outside the repository; /tmp is not snapshotted.
  try { return readFileSync("/tmp/.cf_token", "utf8").trim(); } catch { return ""; }
}

const SECRET_NAMED = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL/i;
const PRODUCTION_REF = "ydjnobnddcevbwytdvyw";

if (!TOKEN) {
  console.error("FATAL: CLOUDFLARE_API_TOKEN is required (read-only Workers Scripts scope is enough).");
  process.exit(2);
}

const api = async (path) => {
  const r = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const j = await r.json().catch(() => ({}));
  if (!j.success) throw new Error(`${path} -> ${JSON.stringify(j.errors ?? {}).slice(0, 200)} (HTTP ${r.status})`);
  return j.result;
};

// ── live side ───────────────────────────────────────────────────────────────
const settings = await api(`/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/settings`);
const liveBindings = settings.bindings ?? [];
const live = {};
const liveSecretNames = [];
const liveOther = [];
for (const b of liveBindings) {
  if (b.type === "plain_text") live[b.name] = SECRET_NAMED.test(b.name) ? "<present, not printed>" : b.text;
  else if (b.type === "secret_text") liveSecretNames.push(b.name);
  else liveOther.push(`${b.name}<${b.type}${b.bucket_name ? ":" + b.bucket_name : ""}${b.workflow_name ? ":" + b.workflow_name : ""}>`);
}

// ── repository side ─────────────────────────────────────────────────────────
// Parsed straight out of wrangler.toml rather than shelling out to
// `wrangler deploy --dry-run --json`: wrangler 4.173 has no --json on deploy, and the
// human-readable dry-run table is not a stable parse target. This file uses only inline
// `vars = { … }` tables and [[env.X.r2_buckets]] / [[env.X.workflows]] arrays, which a
// 20-line scanner reads exactly — and it needs no network and no upload.
function readWrangler(path, envName) {
  const lines = readFileSync(path, "utf8").split("\n");
  const root = { vars: {}, r2: [], wf: [] };
  const envs = {};
  let scope = root;
  let current = null;
  let pending = null; // array-of-tables accumulation
  const pick = (name) => {
    if (name === "DEFAULT" || name === "") return root;
    const m = /^env\.([^.]+)$/.exec(name);
    if (m) return (envs[m[1]] ??= { vars: {}, r2: [], wf: [] });
    const ACC = { r2_buckets: "r2", workflows: "wf" };
    const sub = /^env\.([^.]+)\.(r2_buckets|workflows)$/.exec(name);
    if (sub) {
      envs[sub[1]] ??= { vars: {}, r2: [], wf: [] };
      return { __arr: ACC[sub[2]], owner: envs[sub[1]] };
    }
    const plain = /^(r2_buckets|workflows)$/.exec(name);
    if (plain) return { __arr: ACC[plain[1]], owner: root };
    return null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const sec = /^\[\[?([^\]]+)\]?\]$/.exec(line);
    if (sec) {
      const t = pick(sec[1]);
      if (t && t.__arr) {
        pending = t;
        current = {};
        t.owner[t.__arr].push(current);
      } else {
        pending = null; current = null; scope = t ?? root;
      }
      continue;
    }
    const arr = pending ? pending.owner[pending.__arr] : null;
    void arr;
    // An array-of-tables header opens a NEW element; its key/value lines must land in that
    // element, not in the array itself. First draft did `target.push({})` and then wrote the
    // keys onto the array, producing `undefined<r2_bucket:undefined>` for every binding —
    // which read as "the repository declares nine phantom bindings".
    // `current` was already created and appended by the array-of-tables header; writing
    // its keys here is the whole point. (An earlier draft re-created an orphan object on
    // every key line, which is why the report showed undefined bindings.)
    const target = pending ? current : scope;
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, k, vraw] = kv;
    const v = vraw.trim();
    if (k === "vars" && v.startsWith("{")) {
      const body = v.slice(1, v.lastIndexOf("}"));
      for (const pair of body.split(/,(?=\s*[A-Za-z_][A-Za-z0-9_]*\s*=)/)) {
        const m2 = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(pair);
        if (!m2) continue;
        scope.vars[m2[1]] = unquote(m2[2]);
      }
      continue;
    }
    if (pending) target[k] = unquote(v);
  }
  const e = envs[envName] ?? { vars: {}, r2: [], wf: [] };
  return {
    vars: { ...root.vars, ...e.vars },
    resources: [
      ...root.r2.map((b) => `${b.binding}<r2_bucket:${b.bucket_name}>`),
      ...root.wf.map((b) => `${b.binding}<workflow:${b.name}>`),
      ...e.r2.map((b) => `${b.binding}<r2_bucket:${b.bucket_name}>`),
      ...e.wf.map((b) => `${b.binding}<workflow:${b.name}>`),
    ].sort(),
  };
}
const unquote = (v) => {
  const t = v.trim();
  if (/^".*"$/.test(t) || /^'.*'$/.test(t)) return t.slice(1, -1);
  if (/^(true|false)$/.test(t)) return t;
  if (/^-?\d+$/.test(t)) return t;
  if (t.includes("{")) return t; // inline table we do not model: keep raw
  return t;
};

let repo;
try {
  repo = readWrangler(join(engineRoot, "wrangler.toml"), ENV_NAME);
} catch (e) {
  console.error("FATAL: could not read wrangler.toml:", String(e.message).slice(0, 300));
  process.exit(2);
}
const repoVars = repo.vars;
const declaredOther = repo.resources;

// ── diff ────────────────────────────────────────────────────────────────────
const names = [...new Set([...Object.keys(live), ...Object.keys(repoVars)])].sort();
const drift = [];
for (const n of names) {
  const l = live[n], r = repoVars[n];
  if (l === r) continue;
  if (n === "BUILD_ID") { drift.push({ name: n, live: l, repo: r, kind: "expected-difference" }); continue; }
  const kind = l === undefined ? "ONLY-IN-REPO (deploy would add it)"
    : r === undefined ? "ONLY-IN-LIVE (undeployed var, e.g. a --var override)"
    : "VALUE-MISMATCH";
  drift.push({ name: n, live: l, repo: r, kind });
}

// ── safety invariants, independent of the diff ─────────────────────────────
const problems = [];
const persistOn = String(live.PERSIST_TO_SUPABASE ?? "").trim().toLowerCase();
if (persistOn === "on" || persistOn === "1" || persistOn === "true" || persistOn === "yes") {
  if (ENV_NAME !== "staging" || live.ENVIRONMENT !== "staging" || live.ALLOWED_SUPABASE_PROJECT_REFS !== "kvqldixbjdtrdfsxbdgz") {
    problems.push("Persistence is permitted only on the pinned staging project");
  }
  for (const name of ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "INTERNAL_API_TOKEN"]) {
    if (!liveSecretNames.includes(name)) problems.push(`missing staging secret binding: ${name}`);
  }
  const allow = String(live.ALLOWED_SUPABASE_PROJECT_REFS ?? "").trim();
  if (!allow) problems.push("allowlist is empty, so guard.ts will refuse every write even with the flag on (fail-closed OK, but the flag should still be off)");
  if (allow.split(/[,\s]+/).filter(Boolean).includes(PRODUCTION_REF)) {
    problems.push(`ALLOWED_SUPABASE_PROJECT_REFS contains the PRODUCTION ref ${PRODUCTION_REF} on a ${ENV_NAME} Worker`);
  }
}
for (const want of declaredOther) {
  const name = want.split("<")[0];
  if (!liveOther.some((x) => x === want) && !liveSecretNames.includes(name)) {
    problems.push(`binding present in wrangler.toml but NOT live: ${want}`);
  }
}
// Secrets must never be silently dropped by a deploy.
if (liveSecretNames.length === 0 && ENV_NAME === "staging") {
  problems.push("no secret_text bindings present at all (INTERNAL_API_TOKEN is expected)");
}

const report = {
  script: SCRIPT, env: ENV_NAME, account: ACCOUNT,
  checked_at: new Date().toISOString(),
  live_plain_text: live,
  live_secret_names: liveSecretNames.sort(),
  live_resource_bindings: liveOther.sort(),
  repo_plain_text: repoVars,
  repo_resource_bindings: declaredOther,
  drift, problems,
  verdict: drift.filter((d) => d.kind !== "expected-difference").length === 0 && problems.length === 0 ? "AGREES" : "DRIFT",
};

if (asJson) console.log(JSON.stringify(report, null, 1));
else {
  console.log(`script: ${SCRIPT}  env: ${ENV_NAME}  account: ${ACCOUNT}`);
  console.log(`live plain_text (${Object.keys(live).length}): ` + names.map((n) => `${n}=${JSON.stringify(live[n])}`).filter((x) => !x.endsWith("undefined")).join("  "));
  console.log(`live secrets (names only): ${liveSecretNames.join(", ") || "(none)"}`);
  console.log(`live resource bindings: ${liveOther.join("  ") || "(none)"}`);
  console.log(`\nvar drift (live vs wrangler.toml):`);
  for (const d of drift) console.log(`  ${d.kind.padEnd(22)} ${d.name}: live=${JSON.stringify(d.live)} repo=${JSON.stringify(d.repo)}`);
  if (!drift.length) console.log("  (none)");
  console.log(`\nproblems:`);
  for (const p of problems) console.log("  ✗ " + p);
  if (!problems.length) console.log("  (none)");
  console.log(`\nVERDICT: ${report.verdict}`);
}
process.exit(report.verdict === "AGREES" ? 0 : 1);
