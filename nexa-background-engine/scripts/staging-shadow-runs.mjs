#!/usr/bin/env node
/**
 * Run the shadow-ingest workflow on Cloudflare STAGING, version-consistently, and print the
 * comparison table the acceptance criteria need.
 *
 *   CLOUDFLARE_API_TOKEN=... node scripts/staging-shadow-runs.mjs --sources wwr-sales,greenhouse-cloudflare
 *   CLOUDFLARE_API_TOKEN=... node scripts/staging-shadow-runs.mjs --deploy --sources himalayas
 *
 * WHY THE BUILD_ID DISCIPLINE MATTERS (the reason this script exists):
 * Cloudflare Workflows do not pin a running instance to a code version — an instance that
 * resumes after a deploy runs the NEW code. That produced an earlier `totalItems 445` against
 * `recordsCap 400` reading: the run started before the cap deploy and finished after it, so
 * the number proved nothing. Two defences: the expected BUILD_ID is READ BACK from the live
 * Worker's bindings (never assumed from what we asked for), and any instance whose reported
 * buildId differs, or whose codeChangedMidRun is true, is marked INVALID and excluded.
 *
 * WHAT WAS WRONG HERE BEFORE (all four were found by reading the live account, not by
 * reading this file, which is the usual failure mode for helper scripts — they are written
 * against an imagined API and then never executed successfully):
 *
 *   1. `SCRIPT` defaulted to `nexa-background-engine`. The account has exactly one script,
 *      `nexa-background-engine-staging` (GET /accounts/{id}/workers/scripts, and both
 *      workflows report script_name=nexa-background-engine-staging). Every call using the
 *      wrong name would 404, so the script could never have worked.
 *   2. Trigger used `POST /workflows/{name}/create`. There is no such endpoint; the real one
 *      is `POST /workflows/{workflow}/instances` and it returns `{ instance_id, status }`,
 *      not `{ id }`. So `started.id` was undefined and the poll loop could not have run.
 *   3. `deployedBuildId()` returned `versions[0].created_on` from
 *      `/workflows/{name}/versions` and labelled it a BUILD_ID. A timestamp is not a build
 *      identifier; the comparison it fed was meaningless.
 *   4. `deploy()` shelled out to `wrangler deploy --env staging --var BUILD_ID:<new>`.
 *      `--var` is the mechanism that caused the 2026-12-16 configuration drift: CLI vars are
 *      baked permanently into the uploaded version's bindings, so an override intended to
 *      stamp one run silently becomes the live configuration for every later invocation
 *      (that is how PERSIST_TO_SUPABASE ended up "on" in staging while wrangler.toml said
 *      "off"). This script therefore no longer passes --var at all: it deploys the repository
 *      configuration and reads the resulting BUILD_ID back from the platform. If a stamped
 *      build id is genuinely wanted, wrangler.toml's vars are the place that change is
 *      reviewable.
 *
 * SAFETY: refuses any environment other than staging/dev; refuses to run without a token;
 * refuses to trigger while the live Worker reports persistence enabled unless the caller
 * passes --allow-persistence explicitly; prints no credential material; importing this
 * module has NO side effects so test/unit/staging-shadow-runs.test.ts can exercise it.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const API = "https://api.cloudflare.com/client/v4";
export const DEFAULT_ACCOUNT = "8e44f6301bfbbddd4070922ded95239b";
export const ALL_SOURCES = ["remotive", "remoteok", "himalayas", "wwr-sales", "greenhouse-cloudflare"];
const PRODUCTION_SUPABASE_PROJECT_REF = "ydjnobnddcevbwytdvyw";

/**
 * The one script per environment, matching `[env.X].name` in wrangler.toml. A missing
 * per-environment `name` makes wrangler fall back to the top-level name, which would create
 * a SECOND Worker rather than update this one — and the workflows are registered against the
 * qualified script_name, so they would be orphaned.
 */
export function scriptNameFor(envName) {
  return { staging: "nexa-background-engine-staging", dev: "nexa-background-engine-dev" }[envName] ?? null;
}

export function instancesPath(account, workflow) {
  return `/accounts/${account}/workflows/${workflow}/instances`;
}
export function instancePath(account, workflow, id) {
  return `/accounts/${account}/workflows/${workflow}/instances/${id}`;
}

/** Body for a trigger. Shape verified against the live Workflows API. */
export function triggerBody(source) {
  const params = { source };
  if (source === "greenhouse-cloudflare") Object.assign(params, { boardSlug: "cloudflare", companyName: "Cloudflare" });
  if (source === "wwr-sales") Object.assign(params, { wwrCategory: "sales-and-marketing" });
  return { params };
}

/** Read the plain_text bindings out of a /settings response, secrets never included. */
export function plainTextBindings(settingsResult) {
  const out = {};
  for (const b of settingsResult?.bindings ?? []) {
    if (b.type === "plain_text") out[b.name] = b.text;
  }
  return out;
}

/**
 * Refuse to trigger a run that would write to a database this tool has not been told about.
 * Returns null when the live configuration is safe to trigger against.
 */
export function persistenceHazard(vars) {
  const flag = String(vars.PERSIST_TO_SUPABASE ?? "").trim().toLowerCase();
  if (!["on", "1", "true", "yes"].includes(flag)) return null;
  const allow = String(vars.ALLOWED_SUPABASE_PROJECT_REFS ?? "").trim();
  if (!allow) return null; // guard.ts refuses every write: fail-closed, nothing to warn about
  const refs = allow.split(/[,\s]+/).filter(Boolean);
  if (refs.includes(PRODUCTION_SUPABASE_PROJECT_REF)) {
    return `live Worker allowlists the PRODUCTION Supabase ref (${PRODUCTION_SUPABASE_PROJECT_REF}) — refusing to trigger`;
  }
  return null;
}

export function verdict(run) {
  const out = run.output ?? {};
  if (run.status !== "complete") return `INCONCLUSIVE (${run.status}${run.error ? `: ${run.error}` : ""})`;
  if (out.codeChangedMidRun === true) return "INVALID — code changed mid-run";
  if (run.expectedBuildId && out.buildId && out.buildId !== run.expectedBuildId) {
    return `INVALID — buildId ${out.buildId} != deployed ${run.expectedBuildId}`;
  }
  if (out.recordsCap != null && out.totalItems > out.recordsCap) {
    return `FAIL — totalItems ${out.totalItems} exceeds cap ${out.recordsCap}`;
  }
  return "VALID";
}

// ── CLI ─────────────────────────────────────────────────────────────────────
// Compare canonical paths, not basenames: a basename match would run the CLI inside any test
// file that happened to share the name.
const invokedDirectly = !!process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (!invokedDirectly) {
  // Imported by a test: exports only, no process.exit, no network, no token requirement.
} else {
  await main();
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const getArg = (name, dflt) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
  };
  const envName = getArg("env", "staging");
  if (envName !== "staging" && envName !== "dev") {
    console.error(`refusing to run against '${envName}': this tool is staging/dev only`);
    process.exit(2);
  }
  const TOKEN = process.env.CLOUDFLARE_API_TOKEN || readTokenFile();
  const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || DEFAULT_ACCOUNT;
  if (!TOKEN) {
    console.error(
      "CLOUDFLARE_API_TOKEN is not set.\n" +
        "  Do NOT paste a token into chat — supply it through the masked secret entry\n" +
        "  (or export it in the shell). Any token previously shared in a conversation\n" +
        "  must be rotated first.",
    );
    process.exit(2);
  }
  const WORKFLOW = process.env.NEXA_SHADOW_WORKFLOW_NAME || "nexa-shadow-ingest";
  const SCRIPT = getArg("script", scriptNameFor(envName));
  if (!SCRIPT) {
    console.error(`no script name mapping for env '${envName}'`);
    process.exit(2);
  }
  const sources = getArg("sources", ALL_SOURCES.join(",")).split(",").filter(Boolean);
  const timeoutMs = Number(getArg("timeout-ms", 12 * 60_000));

  const api = async (path, init = {}) => {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.success === false) {
      const errs = (body.errors ?? []).map((e) => `${e.code}:${e.message}`).join(" | ") || res.status;
      throw new Error(`${init.method ?? "GET"} ${path} failed: ${errs}`);
    }
    return body.result;
  };

  // 1. Verify the exact script and account before touching anything.
  const scripts = await api(`/accounts/${ACCOUNT}/workers/scripts`);
  const names = (scripts ?? []).map((s) => s.id ?? s.scriptName ?? s.name);
  if (!names.includes(SCRIPT)) {
    console.error(`FATAL: '${SCRIPT}' is not in account ${ACCOUNT}. Present: ${names.join(", ") || "(none)"}`);
    process.exit(2);
  }
  console.log(`script confirmed on account ${ACCOUNT}: ${SCRIPT}`);

  // 2. Confirm the workflow really belongs to that script.
  const wfs = await api(`/accounts/${ACCOUNT}/workflows`);
  const wf = (wfs ?? []).find((w) => w.name === WORKFLOW);
  if (!wf) {
    console.error(`FATAL: workflow '${WORKFLOW}' not found. Present: ${(wfs ?? []).map((w) => w.name).join(", ")}`);
    process.exit(2);
  }
  if (wf.script_name && wf.script_name !== SCRIPT) {
    console.error(`FATAL: workflow '${WORKFLOW}' is registered to script '${wf.script_name}', not '${SCRIPT}'`);
    process.exit(2);
  }
  console.log(`workflow confirmed: ${WORKFLOW} (${wf.id}) on ${wf.script_name}`);

  // 3. Deploy only if asked — from the repository configuration, with no --var overrides.
  if (flags.has("--deploy")) {
    const { execFileSync } = await import("node:child_process");
    console.log(`deploying ${SCRIPT} from wrangler.toml (no --var overrides)`);
    execFileSync("npx", ["wrangler", "deploy", "--env", envName], {
      cwd: new URL("..", import.meta.url).pathname,
      stdio: "inherit",
      env: { ...process.env, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
    });
  }

  // 4. Read the LIVE configuration back. Never trust what we asked for.
  const settings = await api(`/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/settings`);
  const vars = plainTextBindings(settings);
  const hazard = persistenceHazard(vars);
  if (hazard && !flags.has("--allow-persistence")) {
    console.error(`FATAL: ${hazard}`);
    process.exit(2);
  }
  const expectedBuildId = vars.BUILD_ID ?? getArg("build-id", "");
  console.log(`live BUILD_ID=${expectedBuildId || "(unset)"} PERSIST_TO_SUPABASE=${vars.PERSIST_TO_SUPABASE ?? "(unset)"} allowlist=${(vars.ALLOWED_SUPABASE_PROJECT_REFS ?? "").trim() ? "set" : "empty"}`);

  const runs = [];
  for (const source of sources) {
    const created = await api(instancesPath(ACCOUNT, WORKFLOW), { method: "POST", body: JSON.stringify(triggerBody(source)) });
    const instanceId = created?.instance_id ?? created?.id;
    if (!instanceId) throw new Error(`trigger for ${source} returned no instance_id: ${JSON.stringify(created).slice(0, 200)}`);
    console.log(`triggered ${source} -> instance ${instanceId}`);
    const run = { source, instanceId, status: created?.status ?? "queued", output: null, expectedBuildId };
    runs.push(run);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const st = await api(instancePath(ACCOUNT, WORKFLOW, instanceId));
      run.status = st?.status ?? run.status;
      run.output = st?.output ?? null;
      if (["complete", "errored", "terminated"].includes(run.status)) break;
      await new Promise((r) => setTimeout(r, 5000));
    }
    console.log(`  ${source}: ${verdict(run)} (totalItems=${run.output?.totalItems ?? "?"} persisted=${run.output?.db?.persisted ?? "?"})`);
  }

  const table = runs.map((r) => `${r.source.padEnd(24)} ${String(r.status).padEnd(10)} ${verdict(r).padEnd(46)} ${r.instanceId}`);
  console.log("\n" + table.join("\n"));
}

function readTokenFile() {
  try { return readFileSync("/tmp/.cf_token", "utf8").trim(); } catch { return ""; }
}
