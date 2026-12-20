from collect import Collector, html, re, time, sys, url, json, pathlib

# Optional external leads: must be retrieved, never promote search snippets.
manual = [
    (
        "ReWorks Solutions",
        "interview-lead",
        "https://www.glassdoor.com/Interview/ReWorks-Solutions-Interview-Questions-E11000386.htm",
    ),
    (
        "GitLab",
        "policy",
        "https://handbook.gitlab.com/handbook/people-group/employment-solutions/",
    ),
    ("GitLab", "policy", "https://handbook.gitlab.com/handbook/hiring/"),
    (
        "GitLab",
        "policy",
        "https://handbook.gitlab.com/handbook/people-group/people-operations/country-hiring-guidelines/",
    ),
    (
        "Coalition Technologies",
        "application",
        "https://app.testedrecruits.com/posting/16885",
    ),
]
if __name__ == "__main__":
    folder = pathlib.Path(sys.argv[1])
    c = Collector(folder)
    c.log = json.loads((folder / "log").read_text())
    start = float((folder / "done").read_text())
    prior = {i["url"] for i in c.log}
    for o, k, u in manual:
        c.get(u, k, o)
    for d in list(c.log):
        if d["kind"] != "reference" or d["status"] != "read":
            continue
        raw = (folder / str(d["seq"])).read_text()
        seen = set()
        for link in re.findall('href="(https://[^" ]+)"', raw):
            u = html.unescape(link)
            h = url.urlsplit(u).hostname or ""
            if h in seen or u in prior or len(seen) >= 4:
                continue
            kind = (
                "filing"
                if h == "www.sec.gov"
                else "adverse-lead"
                if re.search(
                    r"(?i)(?:lawsuit|litigation|lawsuits|sanction|controvers|court-|fine-|regulator|penalty|complaint|settlement|sued-|ban-|sues-)",
                    u,
                )
                else "news"
                if h
                in (
                    "www.theguardian.com",
                    "www.reuters.com",
                    "www.bbc.com",
                    "www.wired.com",
                )
                else None
            )
            if kind and len(u) < 400 and len(c.log) < 191:
                seen.add(h)
                c.get(u, kind, d["owner"])
    (folder / "followed").write_text(str(start + time.monotonic() - c.start))
