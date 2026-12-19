from collect import (
    anchors,
    boards,
    clean,
    html,
    re,
    sys,
    url,
    json,
    sql,
    pathlib,
    val,
)
from stage import js
from datetime import timedelta, datetime
from collections import Counter

VERSION = "truth-2.0-staging"
COUNTRIES = "Algeria|Angola|Benin|Botswana|Burkina Faso|Burundi|Cabo Verde|Cameroon|Central African Republic|Chad|Comoros|Congo|DRC|Côte d’Ivoire|Djibouti|Egypt|Equatorial Guinea|Eritrea|Eswatini|Ethiopia|Gabon|Gambia|Ghana|Guinea-Bissau|Guinea|Kenya|Lesotho|Liberia|Libya|Madagascar|Malawi|Mali|Mauritania|Mauritius|Morocco|Mozambique|Namibia|Niger|Nigeria|Rwanda|São Tomé and Príncipe|Senegal|Seychelles|Sierra Leone|Somalia|South Africa|South Sudan|Sudan|Tanzania|Togo|Tunisia|Uganda|Zambia|Zimbabwe"


def norm(t):
    return " ".join(re.findall(r"\w+", t.casefold()))


def overlap(a, b):
    def phrases(t):
        tokens = norm(t).split()
        return {" ".join(tokens[i : i + 9]) for i in range(len(tokens) - 8)}

    return len(phrases(a) & phrases(b)) >= 35


def screen(text, verified, location):
    text = " ".join(text.split())
    signals = {}
    for key, rx in {
        "residence": r"\bmust (?:be based|reside|live|be located) in\b",
        "authorization": r"\bauthorized to work (?:in|for)\b|work authorization (?:in|required)",
        "hours": r"(?:Eastern|Pacific|Central|Mountain) Time\b|(?:overlap|work).{0,28}(?:UTC|GMT)[+-]?\d",
        "exclusion": r"\b(?:cannot hire in|not hiring in|not available to applicants in|cannot accept applicants from|excluding candidates from|unable to hire in)\b",
    }.items():
        match = re.search(rx, text, re.I)
        if match:
            signals[key] = text[max(0, match.start() - 34) : match.end() + 92]
    yes = re.search(
        r"(?i)(?:^|[.!?]\s+)(?:work remotely from|this role is open to applicants (?:in|from)|we are hiring in) ("
        + COUNTRIES
        + r")(?=[,.!]|$)",
        text,
    )
    if yes:
        signals["country"] = yes.group()
    conflict = (
        location.lower() == "worldwide"
        and ("residence" in signals or "exclusion" in signals)
    ) or bool(
        yes
        and (
            "exclusion" in signals
            or "residence" in signals
            or "authorization" in signals
        )
    )
    if conflict:
        return "conflict", signals
    if (
        verified
        and yes
        and not re.search(
            r"(?i)\b(?:except|excluding|cannot hire|not eligible|not available in|not hiring|only applicants|must be resident)\b",
            text,
        )
    ):
        return "explicit: " + yes[1], signals
    if "exclusion" in signals:
        return "exclusion stated; review scope", signals
    return ("conditions" if signals else "unknown"), signals


def make(folder):
    v3 = (folder / 'v3-anchors').exists()
    roots = json.loads((folder / 'v3-anchors').read_text()) if v3 else anchors
    if v3:
        from truth3 import resolve, dossier, geography
    read = lambda n: (folder / str(n)).read_text()
    logs = json.loads(read("log"))
    jobs = json.loads(read("jobs"))
    run = read("run")
    profiles = {}
    packets = []
    for name in dict.fromkeys(j["company"] for j in jobs):
        owner = [r for r in logs if r["owner"] == name]
        host = roots.get(name, "").split("/")[0]
        identity = norm(name) + "@" + host
        primary = next(
            (
                r
                for r in owner
                if r["kind"] == "employer"
                and r["status"] == "read"
                and url.urlsplit(r["url"]).hostname == host
                and norm(name) in norm(r["text"][:550])
            ),
            None,
        )
        timeline = []
        publishers = set()
        hashes = set()
        for r in owner:
            h = url.urlsplit(r["url"]).hostname
            if (
                h
                not in (
                    "techcrunch.com",
                    "www.theverge.com",
                    "www.theguardian.com",
                    "www.reuters.com",
                    "www.wired.com",
                    "www.bbc.com",
                    "www.aippi.org",
                )
                or r["status"] != "read"
                or norm(name) not in norm(r["text"][:200])
                or r["sha256"] in hashes
            ):
                continue
            title = re.search(r"(?is)<title[^>]*>(.*?)</title>", read(r["seq"]))
            if not title or norm(name) not in norm(clean(title[1])):
                continue
            timeline.append(
                dict(
                    id=r["seq"],
                    headline=clean(title[1])[:190],
                    date=r["published"],
                    publisher=h,
                    quality="external reporting; not an adjudication",
                )
            )
            publishers.add(h)
            hashes.add(r["sha256"])
        profile = dict(
            version=VERSION,
            identity=identity,
            primary=primary and primary["seq"],
            resolution="name + anchored domain" if primary else "unresolved",
            timeline=timeline,
            publishers=sorted(publishers),
            records=[
                x["seq"]
                for x in owner
                if x["kind"] not in ["ats", "listing", "application"]
            ],
            refreshAfter=(
                datetime.fromisoformat(owner[0]["at"])
                + timedelta(hours=24 if not primary else 168)
            ).isoformat(),
            refreshOn="identity/domain change, new adverse event or conflicting evidence; recheck role every run",
        )
        if v3:
            profile.update(version='truth-3-private', leads=dossier(name, owner))
        profiles[name] = profile
    for j in jobs:
        name = j["company"]
        title = j["title"]
        pr = profiles[name]
        refs = []
        profile = pr["identity"]
        desc = " ".join(j["description_md"].split())
        loc = j["location"]
        origin = j["apply_url"]

        def cite(text, *ids):
            refs.append({"text": text, "sources": list(ids)})
            return len(refs)

        def raw(r):
            return read(r["seq"])

        def page(kind):
            return [
                r
                for r in logs
                if r["owner"] == name and r["kind"] == kind and r["status"] == "read"
            ]

        board = next(
            r
            for r in reversed(logs)
            if r["kind"] == "listing" and r["requested"] == html.unescape(origin)
        )
        ids = [
            cite(
                f"{title} — {name}; {j['source']} / {j['source_id'][:100]}; board location: {loc[:72]}. Posted field {j['posted_at']}; first seen by NEXA {j['first_seen_at']}.",
                "snapshot",
            )
        ]
        live = (
            board["status"] == "read"
            and norm(title) in norm(board["text"][:250])
            and norm(name) in norm(board["text"][:250])
            and url.urlsplit(board["url"]).hostname
            in (boards[j["source"]], "job-boards.greenhouse.io")
        )
        ids.append(
            cite(
                f"Board retrieval {board['status']} {board.get('http', '')}; heading {'matches' if live else 'not confirmed'}. A board alone is not employer confirmation.",
                board["seq"],
            )
        )
        primary = logs[pr["primary"] - 1] if pr["primary"] else None
        proof = []
        auth = None
        role = None
        published = None
        if v3:
            channel = resolve(j, board, primary, raw, page('application') + page('ats'), roots.get(name, '').split('/')[0])
            auth, role, proof = channel['requisition'], channel['role'], channel['proof']
            ids.append(cite('Reviewed domain: ' + (pr['identity'] if primary else 'unresolved'), *( [primary['seq']] if primary else ['snapshot'])))
        if primary and not v3:
            ids.append(
                cite(
                    "Name appears on reviewed employer domain "
                    + pr["identity"]
                    + ". Not proof of legal registration.",
                    primary["seq"],
                )
            )
            root = html.unescape(raw(primary)).replace("\\/", "/")
            host = url.urlsplit(primary["url"]).hostname.removeprefix("www.")
            for a in page("employer-index"):
                slug = host.split(".")[0]
                data = json.loads(raw(a))
                roles = [x for x in data["jobs"] if x["title"] == title]
                if (
                    len(roles) != 1
                    or data["name"] != name
                    or 'href="https://apply.workable.com/' + slug + "/" not in root
                    or url.urlsplit(a["url"]).hostname != "apply.workable.com"
                ):
                    continue
                x = roles[0]
                dest = f"https://apply.workable.com/{slug}/j/{x['shortcode']}/"
                content = clean(x["description"])
                for r in page("application"):
                    if (
                        r["url"] == dest
                        and norm(r["text"]) == norm(title + " " + name)
                        and x["url"].endswith("/j/" + x["shortcode"])
                        and overlap(desc, content)
                    ):
                        auth = dest
                        role = content
                        published = x["published_on"]
                        proof = [primary["seq"], a["seq"], r["seq"]]
                        a["matchedRecord"] = {**x, "description": content}
            for a in page("ats"):
                x = json.loads(raw(a))
                slug = norm(name).replace(" ", "")
                path = f"/{slug}/jobs/{x['id']}"
                if (
                    live
                    and f'href="https://boards.greenhouse.io/{slug}"' in root
                    and j["source_id"] == f"greenhouse:{slug}:{x['id']}"
                    and x["company_name"] == name
                    and x["title"] == title
                    and x["absolute_url"] == origin
                    and url.urlsplit(board["url"]).path == path
                    and a["url"] == "https://boards-api.greenhouse.io/v1/boards" + path
                ):
                    auth = board["url"]
                    role = board["text"].split("Apply for this job")[0]
                    published = x.get("first_published")
                    proof = [primary["seq"], board["seq"], a["seq"]]
            # Source-neutral channel: require exact first-party link, corroborated heading and distinctive description.
            for r in page("application"):
                dest = r["url"]
                h = url.urlsplit(dest).hostname
                if (
                    not auth
                    and h
                    in (
                        host,
                        "www." + host,
                        "app.testedrecruits.com",
                        "job-boards.greenhouse.io",
                        "jobs.lever.co",
                        "jobs.ashbyhq.com",
                    )
                    and 'href="' + dest + '"' in root
                    and norm(title) in norm(r["text"][:300])
                    and norm(name) in norm(r["text"][:300])
                    and overlap(desc, r["text"])
                ):
                    auth = dest
                    role = r["text"]
                    proof = [primary["seq"], r["seq"]]
        if auth:
            ids.append(
                cite(
                    f"Matched employer-linked requisition {url.urlsplit(auth).path}, {title}. Employer publication field: {published}. Not proof an application will succeed.",
                    *proof,
                )
            )
        else:
            ids.append(
                cite(
                    "No matching employer requisition established; application destination unconfirmed.",
                    board["seq"],
                    *pr["records"][:2],
                )
            )
        geo, signals = screen(role or desc, bool(auth), loc)
        old, prior = screen(desc, False, loc)
        if role and (
            old == "conflict"
            or any(
                k in prior and k not in signals
                for k in ["exclusion", "residence", "authorization"]
            )
        ):
            geo = "conflict"
            signals.update(prior)
        if v3:
            geo, signals = geography(j, role or '')
        geoIds = [
            cite(
                "Geography: "
                + geo
                + ". Worldwide, a market mention or a country menu is not permission.",
                "snapshot",
                *proof,
            )
        ]
        for key, q in signals.items():
            geoIds.append(cite(key + ": " + q, "snapshot", *proof))
        bg = []
        if primary and not v3:
            for r in page("background"):
                if url.urlsplit(r["url"]).hostname.removeprefix(
                    "www."
                ) == host and norm(name) in norm(r["text"][:360]):
                    bg.append(
                        cite(
                            "Company description (self-reported): "
                            + r["text"][:280].split("<")[0],
                            r["seq"],
                        )
                    )
                    break
        for r in ([] if v3 else page("history")):
            m = re.search(r"In [A-Z][a-z]+ \d{4} , [^.]{20,200}\.", r["text"])
            if m and name in m[0]:
                bg.append(cite("Employer history: " + m[0], r["seq"]))
        for r in ([] if v3 else page("directory")):
            if name in r["text"][:90] and host in r["text"].lower():
                bg.append(
                    cite(
                        "External directory lists the same name and domain; company-authored profile, not independent validation.",
                        r["seq"],
                    )
                )
        for x in sorted([] if v3 else pr["timeline"], key=lambda z: z["date"] or "", reverse=True)[
            :3
        ]:
            bg.append(
                cite(
                    f"{x['publisher']} ({x['date'] or 'undated'}), headline only, not a finding about hiring or final legal status: {x['headline']}",
                    x["id"],
                )
            )
        external = len(pr["publishers"]) if primary and not v3 else 0
        if v3:
            bg = []
            if primary:
                for record in page('background'):
                    if url.urlsplit(record['url']).hostname == roots[name].split('/')[0] and norm(name) in norm(record['text'][:200]):
                        bg.append(cite('Company description (self-reported): '+record['text'][:240],record['seq']))
                        break
            for lead in pr['leads'][:5]:
                label = 'Disputed / compare accounts' if lead['possibleConflict'] else 'Unverified ' + lead['kind']
                bg.append(cite(f"{label} · {lead['topic']} · {lead['publisher']} · {lead['date'] or 'undated'} · independence unconfirmed; inspect source, not a finding.", lead['source'], *lead['compare']))
            bg.append(cite('Distribution: '+channel['distribution']+' via '+j['source']+'. Application destination '+('observed, not tested' if channel['destination'] else 'unknown')+'. '+channel['reason'], board['seq'], *[p['seq'] for p in page('application') if p['url']==channel['destination']]))
        bg.append(
            cite(
                f"{external} credited press domains. Recruitment outcomes, sanctions clearance and litigation status not established. Do not infer safety or wrongdoing.",
                *pr["records"],
            )
        )

        def axis(score, why, links):
            return dict(points=score, reason=why, citations=links)

        risk = (
            (40 if geo.startswith("conflict") else 0)
            + (20 if not auth else 0)
            + (10 if not live else 0)
        )
        scores = {
            "authenticity": axis(
                90 if auth and live else 80 if auth else 35 if live else None,
                "80 matched channel + 10 matching listing; board alone 35; neither unknown",
                ids,
            ),
            "employer": axis(
                45 + min(40, external * 20) if primary else None,
                "45 name/domain + 20 per distinct matched press domain (max 40); not financial solvency",
                ids + bg,
            ),
            "recruitment": axis(
                60 if auth else None,
                "60 for corroborated application route only; no measured interview outcomes",
                ids,
            ),
            "geography": axis(
                90 if geo.startswith("explicit:") else None,
                geo
                + "; 90 requires named role permission and linked employer, no conflicting requirement",
                geoIds,
            ),
            "reviewRisk": axis(
                risk,
                "Review priority only: conflict +40, unresolved channel +20, missing live match +10. Not a fraud score.",
                geoIds + ids,
            ),
            "confidence": axis(
                10
                + 15 * live
                + 15 * bool(primary)
                + 40 * bool(auth)
                + 10 * min(2, external),
                "10 retained record +15 board +15 domain +40 role +10 per credited publisher (max 20)",
                ids + bg,
            ),
        }
        if v3:
            scores['recruitment'] = axis(None, 'Application submission not tested', ids)
        brief = [[i + 1, x['text']] for i, x in enumerate(refs)]
        packets.append(
            dict(
                version='truth-3-private' if v3 else VERSION,
                resolution={k:v for k,v in channel.items() if k!='role'} if v3 else None,
                origin=origin,
                snapshot=j,
                profile=profile,
                channel=auth,
                geography=geo,
                signals=signals,
                refs=refs,
                scores=scores,
                brief=brief,
                review="private; requires semantic review before use",
            )
        )
    return logs, profiles, packets


def save(folder):
    logs, profiles, packets = make(folder)
    run = val((folder / "run").read_text())
    stats = dict(
        ready=True,
        version=packets[0]["version"],
        retrievals=len(logs),
        outcomes=Counter(i["status"] for i in logs),
        seconds=float((folder / "followed").read_text()),
        retries=0,
        r2Bytes=0,
        r2Operations=0,
    )
    print(stats)
    for i, p in enumerate(packets):
        print(
            i + 1,
            p["profile"],
            p["geography"],
            bool(p["channel"]),
            len(json.dumps(p["brief"]).encode()),
        )
    if "--store" not in sys.argv:
        return
    if (
        len(packets) != 20
        or len(logs) > 200
        or any(len(json.dumps(p["brief"]).encode()) > 4500 for p in packets)
    ):
        raise ValueError("budget")
    for i in range(0, len(logs), 12):
        sql(
            "insert into truth2_sources values "
            + ",".join(f"({run},{d['seq']},{js(d)})" for d in logs[i : i + 12]),
            True,
        )
    commands = [
        "insert into truth2_profiles values "
        + ",".join(f"({run},{val(p['identity'])},{js(p)})" for p in profiles.values()),
        "insert into truth2_items(run,slot,job,fingerprint,packet) values "
        + ",".join(
            f"({run},{i + 1},{val(p['snapshot']['id'])},{val(p['snapshot']['content_hash'])},{js(p)})"
            for i, p in enumerate(packets)
        ),
        f"update truth2_runs set stats={js(stats)} where id={run} and closed is null",
    ]
    sql(";".join(commands), True)


if __name__ == "__main__":
    save(pathlib.Path(sys.argv[1]))
