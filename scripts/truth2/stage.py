"""Explicit staging operator. No dynamically selectable database, no queue writes."""

import json, os, urllib.request

REF = "kvqldixbjdtrdfsxbdgz"


def sql(query, write=False):
    url = f"https://api.supabase.com/v1/projects/{REF}/database/query" + (
        "" if write else "/read-only"
    )
    req = urllib.request.Request(
        url,
        json.dumps({"query": query}).encode(),
        {
            "Authorization": "Bearer " + os.environ["SUPABASE_PAT"].strip(),
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=35) as res:
        return json.load(res)


def val(x):
    return "'" + str(x).replace("'", "''") + "'"


def js(x):
    return val(json.dumps(x, ensure_ascii=False).replace("\\u0000", "")) + "::jsonb"


selection = {
    "greenhouse": [
        "Cloudflare:Data Center Architect",
        "Cloudflare:Model Operations Lead",
        "Cloudflare:Events Manager",
        "Cloudflare:Business Development Representative",
    ],
    "himalayas": [
        "ReWorks Solutions:B2B Appointment Setter",
        "GitLab:Strategic Account Executive",
        "Mercor:Fundraising Specialist",
        "Empower:Senior Manager Brokerage",
    ],
    "weworkremotely": [
        "SP Data Digital:Remote Outbound Sales Associate",
        "GitLab:Enterprise Account Executive - Singapore",
        "Tailscale:GTM Engineer",
        "ClickHouse:Enterprise Account Executive - Spain",
    ],
    "remoteok": [
        "GitLab:Strategic Account Executive",
        "ClickHouse:Senior Deal Desk",
        "Cloudbeds:SMB Onboarding",
        "ClickHouse:Solutions Architect - Sweden",
    ],
    "remotive": [
        "Coalition Technologies:Remote Office Assistant",
        "Coalition Technologies:Freelance Copywriter",
        "YNAB:Relentlessly Curious",
        "TELUS Digital:Content Reviewer",
    ],
}


def cohort():
    wants = ",".join(
        "(" + val(s) + "," + val(k) + ")" for s, v in selection.items() for k in v
    )
    rows = sql(
        f"""with w(s,k) as (values {wants}) select distinct on (s,k) id,source,source_id,title,company,apply_url,content_hash,posted_at,first_seen_at,last_seen_at,location,description_md from w join jobs on source=s and company||':'||title like k||'%' where is_active and not is_flagged and duplicate_of is null and content_hash is not null and (title!='Business Development Representative' or source_id like '%:8288902') order by s,k,last_seen_at desc,id"""
    )
    if len(rows) != 20 or len({i["id"] for i in rows}) != 20:
        raise ValueError("selection changed")
    return sorted(rows, key=lambda j: j["company"] != "ReWorks Solutions")


if __name__ == "__main__":
    print([(i["source"], i["company"], i["source_id"][-12:]) for i in cohort()])
