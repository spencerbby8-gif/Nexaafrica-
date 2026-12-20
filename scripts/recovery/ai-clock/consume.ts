import { createServiceClient } from "../../../lib/supabase/service";
import { withPilotBudget } from "../../../lib/ai/request-budget";
import { processAIQueue } from "../../../lib/ai/engine";
import assert from "node:assert/strict";

// Run privately with tsx; no public route. One bounded listener, never a global drain.
async function run() {
  const {
    NEXT_PUBLIC_SUPABASE_URL: url,
    SUPABASE_SERVICE_ROLE_KEY: key,
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: token,
    PILOT: pilot,
  } = process.env;
  assert(
    url === "https://kvqldixbjdtrdfsxbdgz.supabase.co" &&
      key &&
      token &&
      pilot &&
      /^[a-f0-9-]{36}$/.test(pilot),
  );
  assert(account && /^[a-f0-9]{32}$/.test(account));
  const claims = JSON.parse(
    Buffer.from(key.split(".")[1], "base64url").toString(),
  );
  assert(
    claims.role === "service_role" && claims.ref === "kvqldixbjdtrdfsxbdgz",
  );
  const sb = createServiceClient();
  const { data: plan } = await sb
    .from("ai_pilot_runs")
    .select("job_ids,created_at")
    .eq("id", pilot)
    .eq("label", "staging-clock-armed")
    .eq("status", "active")
    .eq("requests_reserved", 0)
    .lte("max_requests", 2)
    .single();
  assert(plan?.job_ids?.length === 1);
  const created = Date.parse(plan.created_at);
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/nexa-dev-objects/objects/${encodeURIComponent(`recovery/ai-clock/${pilot}.json`)}`;
  while (Date.now() - created < 900000) {
    const res = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      continue;
    }
    assert(res.ok);
    const tick = await res.json();
    assert(
      tick.pilot === pilot &&
        tick.cron === "* * * * *" &&
        Number.isSafeInteger(tick.scheduledTime),
    );
    const age = Date.now() - tick.scheduledTime;
    assert(tick.scheduledTime >= created && age >= 0 && age < 180000);
    const { data: lease } = await sb
      .from("ai_pilot_runs")
      .update({ label: `staging-clock-${tick.scheduledTime}` })
      .eq("id", pilot)
      .eq("status", "active")
      .eq("label", "staging-clock-armed")
      .eq("requests_reserved", 0)
      .lte("max_requests", 2)
      .select("job_ids")
      .single();
    assert(lease);
    try {
      assert.deepEqual(lease.job_ids, plan.job_ids);
      const result = await withPilotBudget(pilot, () =>
        processAIQueue(1, {
          jobIds: lease.job_ids,
          maintenance: false,
          fresh: true,
        }),
      );
      console.log(
        JSON.stringify({
          scheduledTime: tick.scheduledTime,
          claimed: result.claimed,
          processed: result.processed,
          failed: result.failed,
        }),
      );
      assert(
        result.claimed === 1 && result.processed === 1 && result.failed === 0,
      );
    } finally {
      const { data } = await sb
        .from("ai_pilot_runs")
        .update({ status: "closed" })
        .eq("id", pilot)
        .select("requests_reserved")
        .single();
      assert(data && data.requests_reserved > 0 && data.requests_reserved <= 2);
    }
    return;
  }
  throw Error("No fresh ticket");
}
run().catch(() => {
  console.error(
    "Staging pilot did not verify; inspect ledger and close any unclaimed plan",
  );
  process.exitCode = 1;
});
