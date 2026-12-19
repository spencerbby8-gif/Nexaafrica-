from stage import sql
import json, os
import time, sys, uuid, urllib.error, urllib.request

base = "https://api.cloudflare.com/client/v4/"


def cf(path, data=None):
    req = urllib.request.Request(
        base + path,
        json.dumps(data).encode() if data is not None else None,
        {
            "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"].strip(),
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        res = json.load(r)
    if res.get("errors"):
        raise RuntimeError("Cloudflare error")
    return res.get("result", res.get("data"))


def quota(account):
    plans = cf("accounts/" + account + "/subscriptions")
    if any(i["rate_plan"]["id"] != "r2_paid" for i in plans):
        raise ValueError("recheck free account")
    day = time.strftime("%Y-%m-%d", time.gmtime())
    rows = cf(
        "graphql",
        {
            "query": '{viewer{accounts(filter:{accountTag:"'
            + account
            + '"}){aiInferenceAdaptiveGroups(limit:1,filter:{date_geq:"'
            + day
            + '"}){count sum{totalNeurons}}}}}'
        },
    )["viewer"]["accounts"][0]["aiInferenceAdaptiveGroups"]
    if len(rows) != 1 or rows[0]["sum"]["totalNeurons"] > 4000:
        raise ValueError("no verified headroom")
    return rows[0]


if __name__ == "__main__":
    run = str(uuid.UUID(sys.argv[1]))
    (account,) = cf("accounts")
    a = account["id"]
    wf = "accounts/" + a + "/workflows/nexa-truth-staging/instances"
    print(quota(a), flush=True)
    failures = 0
    for slot in range(int(sys.argv[2]), int(sys.argv[3]) + 1):
        if not 1 <= slot <= 20:
            raise ValueError("slot")
        if slot > 1 and slot % 4 == 1:
            print(quota(a), flush=True)
        ident = f"v2-{run}-{slot}"
        r = sql(
            f"select count(*) n from truth2_items i join truth2_runs r on r.id=i.run where run='{run}' and slot={slot} and reserved is null and r.closed is null and r.expires>now() and stats->>'ready'='true'"
        )
        if r[0]["n"] != 1:
            raise ValueError("not ready")
        actual = cf(wf, {"instance_id": ident, "params": {"run": run, "slot": slot}})[
            "id"
        ]
        if actual != ident:
            raise RuntimeError("unexpected instance")
        print(slot, actual, flush=True)
        for wait in range(36):
            time.sleep(2)
            row = sql(
                f"select result->>'status' status,result->'usage' usage from truth2_items where run='{run}' and slot={slot}"
            )[0]
            if row["status"]:
                break
            if wait in (2, 7, 15) and cf(wf + "/" + ident)["status"] in [
                "errored",
                "terminated",
            ]:
                raise RuntimeError("inspect " + ident)
        if not row["status"]:
            raise TimeoutError(ident)
        failures = 0 if row["status"] == "private_draft" else failures + 1
        print(row, flush=True)
        if failures >= 2:
            raise RuntimeError("circuit open")
