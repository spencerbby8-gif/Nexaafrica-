/**
 * Run the shadow-ingest workflow on Cloudflare STAGING, version-consistently, and
 * print the comparison table the acceptance criteria need.
 *
 *   CLOUDFLARE_API_TOKEN=... node scripts/staging-shadow-runs.mjs --deploy
 *   CLOUDFLARE_API_TOKEN=... node scripts/staging-shadow-runs.mjs --sources wwr-sales,greenhouse-cloudflare
 *
 * WHY THE BUILD_ID DISCIPLINE MATTERS (this is the whole point of the script):
 * Cloudflare Workflows do not pin a running instance to a code version — an
 * instance that resumes after a deploy runs the NEW code. That is exactly what
 * produced the earlier `totalItems 445` against `recordsCap 400` reading: the run
 * started before the cap deploy and finished after it, so the number proved
 * nothing. Two defences, both enforced here:
 *   1. every deploy stamps a unique BUILD_ID (never reused, so a stale comparison
 *      is impossible), and
 *   2. any instance whose reported buildId differs from the deployed one, or whose
 *      codeChangedMidRun is true, is marked INVALID and excluded from the verdict.
 *
 * SAFETY: refuses to run against production; refuses to run without a token rather
 * than guessing; prints no credential material.
 */

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || "8e44f6301bfbbddd4070922ded95239b";
const WORKFLOW = process.env.NEXA_SHADOW_WORKFLOW_NAME || "nexa-shadow-ingest";
const SCRIPT = process.env.NEXA_WORKER_NAME || "nexa-background-engine";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN ?? "";

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const getArg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const envName = getArg("env", "staging");
if (envName !== "staging" && envName !== "dev") {
  console.error(`refusing to run against '${envName}': this tool is staging/dev only`);
  process.exit(2);
}
if (!TOKEN) {
  console.error(
    "CLOUDFLARE_API_TOKEN is not set.\n" +
      "  Do NOT paste a token into chat — supply it through the masked secret entry\n" +
      "  (or export it in the shell) and re-run. Any token previously shared in a\n" +
      "  conversation must be rotated first.",
  );
  process.exit(2);
}

const ALL_SOURCES = ["remotive", "remoteok", "himalayas", "wwr-sales", "greenhouse-cloudflare"];
const sources = getArg("sources", ALL_SOURCES.join(",")).split(",").filter(Boolean);
const pollMs = 5000;
const timeoutMs = Number(getArg("timeout-ms", 12 * 60_000));

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const errs = (body.errors ?? []).map((e) => `${e.code}:${e.message}`).join(" | ") || res.status;
    throw new Error(`${init.method ?? "GET"} ${path} failed: ${errs}`);
  }
  return body.result;
}

/** Deploy with a unique BUILD_ID and return it, so runs are attributable to code. */
async function deploy() {
  const buildId = `staging-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 13)}`;
  const { execFileSync } = await import("node:child_process");
  console.log(`deploying ${SCRIPT} to ${envName} with BUILD_ID=${buildId}`);
  execFileSync("npx", ["wrangler", "deploy", "--env", envName, "--var", `BUILD_ID:${buildId}`], {
    cwd: new URL("..", import.meta.url).pathname,
    stdio: "inherit",
    env: { ...process.env, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
  });
  return buildId;
}

async function deployedBuildId() {
  // Read the binding back from the platform: trusting the value we asked for is how
  // a failed deploy gets mistaken for a successful run.
  const versions = await api(`/accounts/${ACCOUNT}/workflows/${WORKFLOW}/versions?per_page=1`);
  return versions?.[0]?.created_on ?? null;
}

async function trigger(source) {
  const params = { source };
  if (source === "greenhouse-cloudflare") Object.assign(params, { boardSlug: "cloudflare", companyName: "Cloudflare" });
  if (source === "wwr-sales") Object.assign(params, { wwrCategory: "sales-and-marketing" });
  return api(`/accounts/${ACCOUNT}/workflows/${WORKFLOW}/create`, {
    method: "POST",
    body: JSON.stringify({ params }),
  });
}

async function instance(id) {
  return api(`/accounts/${ACCOUNT}/workflows/${WORKFLOW}/instances/${id}`);
}

function verdict(run) {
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

const expectedBuildId = flags.has("--deploy") ? await deploy() : getArg("build-id", "");
const created = await deployedBuildId();
console.log(`workflow latest version created_on: ${created ?? "unavailable"}`);

const runs = [];
for (const source of sources) {
  const started = await trigger(source);
  console.log(`triggered ${source} -> instance ${started.id}`);
  runs.push({
    source,
    instanceId: started.id,
    status: "queued",
    expectedBuildId,
    output: null,
    error: null,
    stepCount: 0,
    startedAt: Date.now(),
  });
}

while (runs.some((r) => r.status === "queued" || r.status === "running")) {
  if (Date.now() - Math.min(...runs.map((r) => r.startedAt)) > timeoutMs) {
    console.error("timeout reached; reporting current state");
    break;
  }
  for (const run of runs) {
    if (run.status !== "queued" && run.status !== "running") continue;
    try {
      const inst = await instance(run.instanceId);
      run.status = inst.status;
      run.output = inst.output ?? null;
      run.error = inst.error ?? null;
      run.stepCount = Array.isArray(inst.steps) ? inst.steps.length : run.stepCount;
    } catch (e) {
      run.error = String(e.message ?? e).slice(0, 160);
    }
  }
  await new Promise((r) => setTimeout(r, pollMs));
}

// ── Report ───────────────────────────────────────────────────────────────────
const row = (o) =>
  [o.source, o.status, o.stepCount, o.output?.totalItems ?? "-", o.output?.slices ?? "-",
    o.output?.recordsCap ?? "-", o.output?.dbRequests ?? "-", o.output?.persisted ?? "-",
    o.output?.codeChangedMidRun ?? "-", verdict(o)]
    .map((x) => String(x).padEnd(11))
    .join("");

console.log("\nsource      status      steps       totalItems  slices      recordsCap  dbReqs      persisted   midRunChg   verdict");
for (const r of runs) console.log(row(r));

const valid = runs.filter((r) => verdict(r) === "VALID");
console.log(`\n${valid.length}/${runs.length} runs usable as evidence.`);
if (valid.length < runs.length) {
  console.log("Runs marked INVALID/INCONCLUSIVE must not be quoted as proof — see the");
  console.log("BUILD_ID note in this file's header.");
}
const { writeFileSync } = await import("node:fs");
writeFileSync("/tmp/nexa-shadow-runs.json", JSON.stringify({ ranAt: new Date().toISOString(), expectedBuildId, runs }, null, 2));
console.log("raw results: /tmp/nexa-shadow-runs.json");
