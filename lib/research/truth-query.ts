import "server-only";
import { getDeploymentEnv } from "@/lib/nexa-env";
import { createServiceClient } from "@/lib/supabase/service";
// Replaces the Vercel-only `VERCEL_ENV !== "production"` guard: stagingTruth is
// true only when this deployment targets the staging Supabase project AND is
// not the production Worker (lib/nexa-env.ts). Fail-closed on any mismatch.
export const stagingTruth =
  process.env.NEXT_PUBLIC_SUPABASE_URL ===
    "https://kvqldixbjdtrdfsxbdgz.supabase.co" &&
  getDeploymentEnv() !== "production";
// A pilot can only veto verified placement; it can never make a job public.
export async function truthVeto(ids: string[]) {
  const blocked = new Set<string>();
  if (!stagingTruth || !ids.length) return blocked;
  const { data, error } = await createServiceClient()
    .from("company_investigations")
    .select(
      "job_id,status,report->geo,report->assessments,completed_at,scope->hash,jobs!inner(content_hash)",
    )
    .eq("scope->>method", "truth-v1")
    .in("job_id", ids)
    .order("created_at", { ascending: false })
    .overrideTypes<
      Array<{
        job_id: string;
        status: string;
        geo: { outcome: string } | null;
        assessments: Record<string, string[]> | null;
        completed_at: string;
        hash: string;
        jobs: { content_hash: string }[];
      }>,
      { merge: false }
    >();
  if (error) throw Error("Staging truth check unavailable");
  const seen = new Set<string>();
  for (const row of data || []) {
    if (seen.has(row.job_id)) continue;
    seen.add(row.job_id);
    const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
    if (
      row.status !== "reviewed" ||
      row.geo?.outcome !== "eligible" ||
      row.assessments?.["Overall risk"]?.[0] === "manual review" ||
      !row.hash ||
      job?.content_hash !== row.hash ||
      !(Date.parse(row.completed_at) > Date.now() - 86400000)
    )
      blocked.add(row.job_id);
  }
  return blocked;
}
