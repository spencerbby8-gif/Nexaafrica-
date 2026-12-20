// Operator-only staging collector. No user-provided search URLs or credentials in the manifest.
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { fetchResearchSource } from "../lib/research/public-fetch";
import {
  normalized,
  report,
  type Source,
  type JobSnapshot,
} from "../lib/research/truth";
const stage = "https://kvqldixbjdtrdfsxbdgz.supabase.co";
const hash = (x: unknown) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
async function collect() {
  const [run, path] = process.argv.slice(2);
  const domains: Record<string, string[]> = JSON.parse(
    readFileSync(path, "utf8"),
  );
  const db = createClient(stage, process.env.NEXA_STAGING_SERVICE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: pilot } = await db
    .from("ai_pilot_runs")
    .select("*")
    .eq("id", run)
    .like("label", "truth-v1:%")
    .eq("status", "active")
    .single();
  if (
    !pilot ||
    pilot.max_requests > 20 ||
    pilot.job_ids.length !== pilot.max_requests
  )
    throw Error("Invalid pilot");
  const { data } = await db
    .from("jobs")
    .select(
      "id,title,company,apply_url,source,source_id,location,content_hash,posted_at,created_at",
    )
    .in("id", pilot.job_ids)
    .eq("is_active", true)
    .is("duplicate_of", null);
  if (!data || data.length !== pilot.job_ids.length)
    throw Error("Missing or duplicate jobs");
  const jobs = data as JobSnapshot[];
  const hosts: Record<string, string> = {
    greenhouse: "boards.greenhouse.io",
    remoteok: "remoteok.com",
    remotive: "remotive.com",
    himalayas: "himalayas.app",
    weworkremotely: "weworkremotely.com",
  };
  for (const j of jobs)
    if (
      !j.content_hash ||
      new URL(j.apply_url).hostname !== hosts[j.source] ||
      !Object.hasOwn(domains, j.company) ||
      domains[j.company].length > 4
    )
      throw Error("Unreviewed input");
  // The one active truth pilot owns the collector. A crash is recoverable
  // after expiry; compare-and-set release never clears another owner's lease.
  const until = new Date(Date.now() + 30 * 60000).toISOString();
  const { data: lease } = await db
    .from("ai_pilot_runs")
    .update({ truth_lease_until: until })
    .eq("id", run)
    .eq("status", "active")
    .or(
      `truth_lease_until.is.null,truth_lease_until.lt.${new Date().toISOString()}`,
    )
    .select("id")
    .maybeSingle()
    .throwOnError();
  if (!lease) throw Error("Pilot already collecting or closed");
  try {
    let calls = 0;
    async function read(url: string, kind: string): Promise<Source> {
      if (Date.now() + 60000 >= Date.parse(until) || ++calls > 100)
        throw Error("Source ceiling");
      await new Promise((r) => setTimeout(r, 750));
      const s = await fetchResearchSource({ url, kind });
      const date =
        kind === "ats"
          ? s.content.match(/"first_published":"([^"]+)"/)?.[1]
          : s.published_at;
      return {
        ...s,
        id: randomUUID(),
        published_at:
          date && Number.isFinite(Date.parse(date))
            ? new Date(date).toISOString()
            : null,
        fetched_at: new Date().toISOString(),
      };
    }
    const key = (j: JobSnapshot) =>
      normalized(j.company) + "/" + normalized(j.title);
    for (const j of jobs) {
      const plan = domains[j.company],
        profile = hash([j.company, plan]),
        version = hash([
          j.content_hash,
          j.apply_url,
          profile,
          Math.floor(Date.parse(pilot.created_at) / 86400000),
        ]);
      const { data: old, error } = await db
        .from("company_investigations")
        .select("id,scope,run_id")
        .eq("job_id", j.id)
        .eq("scope->>method", "truth-v1")
        .eq("scope->>version", version)
        .maybeSingle();
      if (error) throw error;
      if (old?.scope.ready) {
        if (old.run_id !== run) throw Error("Already investigated");
        continue;
      }
      const scope = {
        method: "truth-v1",
        hash: j.content_hash,
        version,
        profile,
        ready: false,
      };
      const id = old?.id || randomUUID();
      if (old && old.run_id !== run) throw Error("Existing investigation");
      if (!old)
        await db
          .from("company_investigations")
          .insert({ id, scope, job_id: j.id, company: j.company, run_id: run })
          .throwOnError();
      const { data: recent } = await db
        .from("company_investigations")
        .select("id")
        .eq("scope->>profile", profile)
        .eq("scope->>owner", "true")
        .eq("scope->>ready", "true")
        .gte("created_at", new Date(Date.now() - 86400000 * 7).toISOString())
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const { data: retained } = await db
        .from("company_research_sources")
        .select("*")
        .eq("investigation_id", recent?.id || id)
        .throwOnError();
      const company: Source[] = (retained || []).filter((s) =>
        ["official", "independent"].includes(s.source_kind),
      );
      const { data: saved } = await db
        .from("company_research_sources")
        .select("*")
        .eq("investigation_id", id)
        .in("source_kind", ["job_listing", "ats"])
        .throwOnError();
      const local: Source[] = saved || [];
      for (const [i, host] of plan.entries())
        if (!company.some((x) => x.url === "https://" + host)) {
          const s = await read(
            "https://" + host,
            i ? "independent" : "official",
          );
          local.push(s);
          company.push(s);
        }
      const page =
        local.find((x) => x.source_kind === "job_listing") ||
        (await read(j.apply_url, "job_listing"));
      if (!local.includes(page)) local.push(page);
      if (
        !local.some((x) => x.source_kind === "ats") &&
        /^greenhouse:cloudflare:\d+$/.test(j.source_id)
      )
        local.push(
          await read(
            "https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs/" +
              j.source_id.split(":").pop(),
            "ats",
          ),
        );
      const pending = local.filter((s) => !saved?.some((x) => x.id === s.id));
      if (pending.length)
        await db
          .from("company_research_sources")
          .insert(pending.map((s) => ({ ...s, investigation_id: id })))
          .throwOnError();
      const result = report(
        j,
        [
          ...local.filter(
            (s) => s.source_kind === "job_listing" || s.source_kind === "ats",
          ),
          ...company,
        ],
        jobs.filter((o) => o.id !== j.id && key(j) === key(o)).map((o) => o.id),
      );
      await db
        .from("company_investigations")
        .update({
          scope: { ...scope, owner: !recent, ready: true, report: result },
        })
        .eq("id", id)
        .eq("status", "researching")
        .throwOnError();
      console.log(
        j.company,
        page.status,
        result.geo.outcome,
        result.evidence.length,
      );
    }
    console.log({ calls });
  } finally {
    await db
      .from("ai_pilot_runs")
      .update({ truth_lease_until: null })
      .eq("id", run)
      .eq("truth_lease_until", until)
      .throwOnError();
  }
}
collect().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
