"""Serial, HTTPS-only discovery. No redirects to private addresses, cookies, auth or paid search."""

import re, html, hashlib, time, ssl, socket, ipaddress, http.client, urllib.parse as url, xml.etree.ElementTree as ET
from datetime import datetime, timezone
from stage import cohort, sql, val, selection
import pathlib, json
import uuid, sys

# Company-domain anchors, not search result URLs or new job ingestion sources.
anchors = {
    "Cloudflare": "www.cloudflare.com/careers/jobs/",
    "ReWorks Solutions": "reworkssolutions.com/jobs",
    "GitLab": "about.gitlab.com/jobs/all-jobs/",
    "Mercor": "mercor.com",
    "Empower": "www.empower.com",
    "Cloudbeds": "www.cloudbeds.com/careers/",
    "ClickHouse": "clickhouse.com/careers",
    "SP Data Digital": "www.spdatadigital.com/careers",
    "Coalition Technologies": "coalitiontechnologies.com/jobs",
    "YNAB": "www.ynab.com/careers",
    "TELUS Digital": "www.telusdigital.com/careers",
    "Tailscale": "tailscale.com/careers",
}
boards = dict(
    zip(
        selection,
        [
            "boards.greenhouse.io",
            "himalayas.app",
            "weworkremotely.com",
            "remoteok.com",
            "remotive.com",
        ],
    )
)


def utc():
    return datetime.now(timezone.utc).isoformat()


def clean(s):
    return " ".join(
        html.unescape(
            re.sub(
                "<[^>]{1,5000}>",
                " ",
                re.sub(
                    r"(?is)<(script|style|svg|noscript|nav|footer)\b.*?</\1>", " ", s
                ),
            )
        ).split()
    )


def digest(s):
    return hashlib.sha256(s.encode()).hexdigest()


def request(u):
    p = url.urlsplit(u)
    if (
        p.scheme != "https"
        or p.username != None
        or p.port not in (443, None)
        or not p.hostname
        or not re.fullmatch("[a-z0-9.-]+", p.hostname)
    ):
        raise ValueError("unsafe")
    ips = [
        x[4][0] for x in socket.getaddrinfo(p.hostname, 443, type=socket.SOCK_STREAM)
    ]
    if not ips or not all(
        ipaddress.ip_address(i).is_global and not ipaddress.ip_address(i).is_multicast
        for i in ips
    ):
        raise ValueError("private")
    c = http.client.HTTPSConnection(
        p.hostname, timeout=7, context=ssl.create_default_context()
    )
    c._create_connection = lambda *a, **kw: socket.create_connection((ips[0], 443), 7)
    try:
        c.request(
            "GET",
            url.urlunsplit(("", "", p.path or "/", p.query, "")),
            headers={
                "User-Agent": "NexaResearch/2.0 public-source verification",
                "Accept-Encoding": "identity",
            },
        )
        r = c.getresponse()
        b = r.read(2000001)
        if len(b) > 2000000:
            raise ValueError("size")
        return r.status, r.getheader("location"), b.decode("utf8", "replace")
    finally:
        c.close()


class Collector:
    def __init__(self, folder):
        self.folder = folder
        self.log = []
        self.start = time.monotonic()
        self.cache = {}

    def get(self, u, kind, owner):
        if u in self.cache:
            return self.cache[u]
        origin = u
        for _ in range(4):
            if len(self.log) >= 200 or time.monotonic() - self.start > 1800:
                raise RuntimeError("budget")
            time.sleep(0.4)
            t = time.monotonic()
            n = len(self.log) + 1
            d = dict(
                seq=n,
                owner=owner,
                kind=kind,
                url=u,
                requested=origin,
                at=utc(),
                status="failed",
                text="",
                published=None,
            )
            self.log.append(d)
            s = ""
            loc = None
            try:
                code, loc, s = request(u)
                d["http"] = code
                if code in [401, 403, 429] or re.search(
                    "(?i)<title> *(just a moment|access denied|attention required)", s
                ):
                    d["status"] = "blocked"
                elif code == 200 and len(s) > 70:
                    d["status"] = "read"
                    d["sha256"] = digest(s)
                    m = re.search(
                        r"""(?:article:published_time["'] content=["']|datePublished["']\s*:\s*["'])(\d{4}-\d\d-\d\d)""",
                        s,
                    )
                    if m:
                        d["published"] = m[1]
                    d["text"] = clean(s)[:60000]
                elif 300 <= code < 400 and loc:
                    d["status"] = "redirect"
            except Exception as e:
                d["error"] = type(e).__name__
            d["ms"] = round((time.monotonic() - t) * 1000)
            print(n, owner, kind, d["status"], u[:68], flush=True)
            if d["status"] != "read":
                s = ""
            (self.folder / str(n)).write_text(s)
            (self.folder / "log").write_text(json.dumps(self.log))
            if d["status"] != "redirect":
                break
            u = url.urljoin(u, loc)
        self.cache[origin] = (d, s)
        return d, s

    def discover(self, name):
        root = "https://" + anchors[name]
        domain = url.urlsplit(root).hostname.removeprefix("www.")
        host = domain.split(".")[-2]
        d, s = self.get(root, "employer", name)
        if "apply.workable.com/" in s:
            for slug in re.findall('href="https://apply.workable.com/([a-z0-9-]+)/', s)[
                :1
            ]:
                if slug != host:
                    continue
                a, raw = self.get(
                    "https://www.workable.com/api/accounts/" + slug + "?details=true",
                    "employer-index",
                    name,
                )
                if raw:
                    data = json.loads(raw)
                    for j in self.jobs:
                        if j["company"] != name:
                            continue
                        for role in data["jobs"]:
                            if (
                                role["title"] == j["title"]
                                and data["name"] == name
                                and re.fullmatch("[A-Z0-9]+", role["shortcode"])
                            ):
                                self.get(
                                    "https://apply.workable.com/"
                                    + slug
                                    + "/j/"
                                    + role["shortcode"]
                                    + "/",
                                    "application",
                                    name,
                                )
        for j in self.jobs:
            if j["company"] != name:
                continue
            for link in re.findall(
                '"title":"'
                + re.escape(j["title"])
                + '"[^}]{0,600}?"link":"(https://[^"]+)"',
                html.unescape(s).replace("\\/", "/"),
                re.I,
            )[:1]:
                self.get(link, "application", name)
        self.get("https://" + domain + "/", "background", name)
        wiki = "https://en.wikipedia.org/wiki/" + url.quote(name.replace(" ", "_"))
        w, raw = self.get(wiki, "reference", name)
        leads = []
        for link in re.findall(r'href="(https://[^" ]+)"', raw):
            if (
                re.search(
                    r"(?i)^https://(?:www\.)?(?:reuters.com|techcrunch.com|ft.com|theguardian.com|bbc.com|nytimes.com|sec.gov|justice.gov|theverge.com|wired.com|arstechnica.com)/",
                    link,
                )
                and host in link.lower()
            ):
                leads.append(html.unescape(link))
        for category, terms in [
            ("records", "company history corporate registration filings"),
            (
                "enforcement",
                "sanctions regulatory enforcement litigation lawsuit controversy",
            ),
            ("complaints", "recruitment complaints hiring reviews"),
        ]:
            query = url.quote_plus('"' + name + '" ' + terms)
            _, rss = self.get(
                "https://www.bing.com/search?format=rss&q=" + query,
                "search:" + category,
                name,
            )
            try:
                items = ET.fromstring(rss).findall("./channel/item")
            except ET.ParseError:
                items = []
            for item in items:
                link = item.findtext("link", "")
                title = item.findtext("title", "")
                if (
                    link.startswith("https://")
                    and name.lower() in title.lower()
                    and domain not in link
                ):
                    leads.append(link)
                    break
        self.get("https://www.trustpilot.com/review/" + domain, "complaint-lead", name)
        for link in list(dict.fromkeys(leads))[:3]:
            self.get(link, "discovered", name)

    def run(self, jobs):
        self.jobs = jobs
        for j in jobs:
            u = j["apply_url"]
            name = j["company"]
            if url.urlsplit(u).hostname != boards[j["source"]]:
                raise ValueError("outside five")
            self.get(html.unescape(u), "listing", name)
            if j["source"] == "greenhouse" and re.fullmatch(
                "greenhouse:cloudflare:[0-9]+", j["source_id"]
            ):
                self.get(
                    "https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs/"
                    + j["source_id"].split(":")[-1],
                    "ats",
                    name,
                )
        for name in dict.fromkeys(j["company"] for j in jobs):
            self.discover(name)
        (self.folder / "done").write_text(str(time.monotonic() - self.start))


if __name__ == "__main__":
    jobs = cohort()
    run = str(uuid.uuid4())
    folder = pathlib.Path(sys.argv[1])
    folder.mkdir(mode=0o700)
    sql(f"insert into truth2_runs(id) values ({val(run)})", True)
    (folder / "run").write_text(run)
    (folder / "jobs").write_text(json.dumps(jobs))
    Collector(folder).run(jobs)
