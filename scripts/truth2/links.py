from collect import Collector, anchors, re, time, sys, url, json, pathlib
from engine import norm

if __name__ == "__main__":
    folder = pathlib.Path(sys.argv[1])
    c = Collector(folder)
    c.log = json.loads((folder / "log").read_text())
    start = float((folder / "followed").read_text())
    jobs = json.loads((folder / "jobs").read_text())
    for name, kind, u in [
        (
            "GitLab",
            "policy",
            "https://handbook.gitlab.com/handbook/people-group/relocation/",
        ),
        (
            "ReWorks Solutions",
            "directory",
            "https://www.linkedin.com/company/reworks-solutions/",
        ),
        (
            "ReWorks Solutions",
            "directory",
            "https://www.crunchbase.com/organization/reworks-solutions",
        ),
        (
            "ReWorks Solutions",
            "directory",
            "https://clutch.co/profile/reworks-solutions",
        ),
        ("Cloudflare", "history", "https://www.cloudflare.com/our-story/"),
    ]:
        c.get(u, kind, name)
    for owner in [
        "Coalition Technologies",
        "GitLab",
        "Tailscale",
        "ClickHouse",
        "YNAB",
        "Cloudbeds",
        "SP Data Digital",
        "TELUS Digital",
    ]:
        if len(c.log) > 183:
            break
        host = anchors[owner].split("/")[0]
        d, s = c.get("https://" + host + "/sitemap.xml", "sitemap", owner)
        for link in re.findall("<loc>(https://[^<]+)</loc>", s):
            if (
                url.urlsplit(link).hostname != host
                or not any(
                    norm(j["title"]) in norm(link)
                    for j in jobs
                    if j["company"] == owner
                )
                or len(c.log) > 186
            ):
                continue
            c.get(link, "application", owner)
    (folder / "followed").write_text(str(start + time.monotonic() - c.start))
