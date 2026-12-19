"""Private operator only; no separate V3 allowance, reuse V2 daily reservation."""
import json, html, pathlib, sys, time, uuid
from collect import Collector, boards, sql, val
from pilot3 import candidates
from truth3 import Links, discover, host, leads
from engine import norm
from collections import Counter


def collect(folder, jobs, roots):
    c = Collector(folder)
    def fetch(u, kind, name):
        if len(c.log)>196:
            return None, ''
        return c.get(u,kind,name)
    listings = []
    for j in jobs:
        listing, raw = fetch(html.unescape(j['apply_url']),'listing',j['company'])
        listings.append((j, listing, raw))
    employers = {}
    for name in dict.fromkeys(j['company'] for j in jobs):
        if name not in roots:
            continue
        link = 'https://'+roots[name]
        p, raw = fetch(link,'employer',name)
        if p and p['status']=='read' and host(p['url'])==host(link):
            employers[name] = Links(p['url'],raw).links
    for j,listing,raw in listings:
        if not listing or listing['status']!='read':
            continue
        owner = j['company']
        for u in leads(j,listing['url'],raw):
            if u != listing['url']:
                fetch(u,'ats' if j['source']=='greenhouse' else 'application',owner)
        targets = [u for u,label in employers.get(owner,[]) if norm(j['title']) in norm(label)]
        for u in list(dict.fromkeys(targets))[:2]:
            fetch(u,'application',owner)
    for name in employers:
        if len(c.log)>196:
            break
        fetch('https://'+host('https://'+roots[name])+'/', 'background', name)
        discover(c,name)
    (folder/'followed').write_text(str(time.monotonic()-c.start))


if __name__=='__main__':
    _, anchors, scratch = sys.argv
    jobs = candidates()
    roots = json.loads(pathlib.Path(anchors).read_text())
    if (Counter(j['source'] for j in jobs)!=Counter({k:4 for k in boards}) or
        any(host(j['apply_url'])!=boards[j['source']] for j in jobs) or
        any(not host('https://'+v) or host('https://'+v) in boards.values() for v in roots.values())):
        raise ValueError('review sample and career domains')
    folder = pathlib.Path(scratch)
    folder.mkdir(mode=0o700)
    run = str(uuid.uuid4())
    rows = sql(f"""insert into truth2_runs(id) select {val(run)} where not exists
        (select from truth2_runs where closed is null and expires>now()) and not exists
        (select from ai_pilot_runs where status='active') on conflict do nothing returning id""",True)
    if not rows:
        raise RuntimeError('daily reservation unavailable')
    (folder/'run').write_text(run)
    (folder/'jobs').write_text(json.dumps(jobs))
    (folder/'v3-anchors').write_text(json.dumps(roots))
    collect(folder,jobs,roots)
