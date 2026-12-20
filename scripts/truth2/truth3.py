"""Private V3 policy. No credentials, model calls, publication or queue access."""
import json, re, html
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, quote_plus
from xml.etree import ElementTree as ET
from collect import boards, clean, digest

# Hints only: an outbound URL or an aggregator's JSON-LD is not authority.
PROVIDERS = {
    'greenhouse': ('hosted ATS', r'apply for this job|application'),
    'himalayas': ('aggregator', r'apply now|apply for|apply on|/apply'),
    'remoteok': ('aggregator', r'apply|/l/|/remote-jobs/.+/apply'),
    'remotive': ('aggregator', r'apply|/apply|/out/'),
    'weworkremotely': ('publisher', r'apply|/apply|/external')}


def host(u):
    try:
        p = urlsplit(u)
        if p.scheme == 'https' and p.username is None and p.port in (443, None):
            return p.hostname or ''
    except ValueError:
        pass
    return ''


class Links(HTMLParser):
    def __init__(self, base, raw):
        super().__init__()
        self.base, self.links, self.active = base, [], None
        self.feed(raw)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        href = a.get('href') if tag == 'a' else a.get('data-apply-url')
        if href:
            try:
                dest = urljoin(self.base, href).split('#')[0]
            except ValueError:
                return
            if host(dest):
                self.links.append([dest, ' '.join(filter(None, [a.get('aria-label'), a.get('class'), a.get('title')]))])
                self.active = self.links[-1] if tag == 'a' else None

    def handle_data(self, text):
        if self.active:
            self.active[1] += ' ' + text.strip()

    def handle_endtag(self, tag):
        if tag == 'a':
            self.active = None


def leads(job, final, raw):
    source = job['source']
    if host(job['apply_url']) != boards[source]:
        raise ValueError('source mismatch')
    if source == 'greenhouse':
        m = re.fullmatch(r'greenhouse:([a-z0-9_-]+):(\d+)', job['source_id'])
        if m and urlsplit(job['apply_url']).path == f'/{m[1]}/jobs/{m[2]}':
            return [f'https://boards-api.greenhouse.io/v1/boards/{m[1]}/jobs/{m[2]}']
        return []
    if host(final) != boards[source]:
        return [final] if host(final) else []
    candidates = [u for u, label in Links(final, raw).links
                  if re.search(PROVIDERS[source][1], label + ' ' + urlsplit(u).path, re.I)]
    candidates += re.findall(r'"(?:applyUrl|applicationUrl|apply_url)"\s*:\s*"(https://[^" ]+)"', raw.replace('\\/', '/'))
    return list(dict.fromkeys(u for u in candidates if host(u) and u != final))[:2]


def resolve(j, listing, primary, raw, pages, domain):
    from engine import norm, overlap
    origin = j['apply_url']
    result = dict(provider=j['source'], distribution=PROVIDERS[j['source']][0],
                  listing=origin, originalPublisher=None, employer=j['company'], destination=None,
                  requisition=None, proof=[], role='', reason='no controlled requisition')
    if not listing or listing['status'] != 'read' or listing['requested'] != html.unescape(origin) or listing['owner'] != j['company']:
        return result
    if host(listing['url']) == boards[j['source']] and (
            norm(j['title']) not in norm(listing['text'][:450]) or norm(j['company']) not in norm(listing['text'][:450])):
        result['reason'] = 'listing identity unresolved'
        return result
    hints = leads(j, listing['url'], raw(listing))
    linked = [p for p in pages if p['requested'] in hints and p['status'] == 'read' and p['owner']==j['company']]
    destinations = {p['url'] for p in linked if host(p['url']) not in boards.values()}
    if listing['url'] in hints and host(listing['url']) not in boards.values():
        destinations.add(listing['url'])
    if j['source'] != 'greenhouse' and len(destinations) == 1:
        result['destination'] = next(iter(destinations))
    name, title = norm(j['company']), norm(j['title'])
    if not (primary and primary['status'] == 'read' and domain and host(primary['url']) == domain
            and primary['owner'] == j['company'] and name and title and (' '+name+' ') in (' '+norm(primary['text'][:550])+' ')):
        return result
    links = {u for u, _ in Links(primary['url'], raw(primary)).links}
    matches = {}
    for p in pages:
        if p['status'] != 'read' or p['owner'] != j['company']:
            continue
        dest = p['url']
        if j['source'] == 'greenhouse':
            if dest not in hints or host(listing['url']) not in ('boards.greenhouse.io', 'job-boards.greenhouse.io'):
                continue
            try:
                data = json.loads(raw(p))
            except ValueError:
                continue
            path = urlsplit(origin).path
            tenant = path.split('/')[1]
            if not (isinstance(data, dict) and path == urlsplit(listing['url']).path
                    and str(data.get('id')) == path.split('/')[-1] and data.get('absolute_url') == origin
                    and data.get('company_name') == j['company'] and data.get('title') == j['title']
                    and any(host(u) in ('boards.greenhouse.io','job-boards.greenhouse.io')
                            and urlsplit(u).path.rstrip('/') in ('/'+tenant, path) for u in links)):
                continue
            role = clean(html.unescape(data.get('content') or ''))
            dest = listing['url']
        else:
            if dest not in links or host(dest) not in (domain, 'job-boards.greenhouse.io', 'boards.greenhouse.io', 'jobs.lever.co', 'jobs.ashbyhq.com','apply.workable.com'):
                continue
            if (hints and not destinations) or (destinations and destinations != {dest}):
                result['reason'] = 'conflicting destination'
                continue
            headings = [norm(clean(h)) for h in re.findall(r'(?is)<h1\b[^>]*>(.*?)</h1>', raw(p))]
            if headings != [title] or (' '+name+' ') not in (' '+norm(p['text'][:450])+' '):
                continue
            role = p['text']
        if not role or not overlap(j['description_md'], role) or re.search(r'(?i)no longer accepting|position (?:is )?closed|job has expired', role):
            continue
        matches[dest] = (role, [primary['seq'], listing['seq'], p['seq']])
    if len(matches) == 1:
        dest, (role, proof) = next(iter(matches.items()))
        result.update(requisition=dest, originalPublisher=('employer ATS' if j['source']=='greenhouse' else None), role=role, proof=proof, reason='controlled role match; application not tested')
    elif matches:
        result['reason'] = 'ambiguous requisitions'
    return result


TOPICS = {'identity': 'registration|registered|incorporated|company number',
          'ownership': 'owned by|subsidiary|acquired|parent company',
          'history': 'founded|established|launched', 'regulatory': 'regulator|enforcement|penalty',
          'litigation': 'lawsuit|litigation|judgment|sued', 'sanctions': 'sanction|designated',
          'workplace': 'employee reviews|workplace|working conditions',
          'recruitment': 'recruitment|hiring complaint|interview experience'}
SOURCES = {'sec.gov':'record','find-and-update.company-information.service.gov.uk':'record',
           'justice.gov':'record','ftc.gov':'record','ofac.treasury.gov':'record',
           'reuters.com':'reporting','theguardian.com':'reporting','bbc.com':'reporting',
           'techcrunch.com':'reporting','trustpilot.com':'complaint','glassdoor.com':'complaint'}


def discover(collector, owner, limit=6):
    """Shared V2 collector only. Never treat RSS text as evidence."""
    for terms in ('registration ownership subsidiary founded', 'regulatory litigation sanctions',
                  'workplace reputation recruitment complaints'):
        if len(collector.log) + 4 > 200 or limit <= 0:
            return
        _, raw = collector.get('https://www.bing.com/search?format=rss&q='+quote_plus('"'+owner+'" '+terms), 'search:v3', owner)
        limit -= 1
        if '<!DOCTYPE' in raw.upper():
            continue
        try:
            items = ET.fromstring(raw).findall('./channel/item')
        except ET.ParseError:
            continue
        for item in items:
            link = item.findtext('link','')
            if host(link).removeprefix('www.') in SOURCES and owner.casefold() in item.findtext('title','').casefold():
                if limit and len(collector.log) <= 196:
                    collector.get(link, 'research:v3', owner)
                    limit -= 1
                break


def dossier(owner, rows):
    ledger, seen = [], set()
    for p in rows:
        h = host(p['url']).removeprefix('www.')
        if (p['owner'] != owner or p['status'] != 'read' or h not in SOURCES
                or p['kind'].startswith('search') or owner.casefold() not in p['text'][:500].casefold()):
            continue
        key = digest(' '.join(p['text'].casefold().split()))
        if key in seen:
            continue
        seen.add(key)
        for topic, rx in TOPICS.items():
            line = next((s for s in re.split(r'(?<=[.!?])\s+', p['text']) if len(s)<600 and owner.casefold() in s.casefold() and re.search(rx,s,re.I)), None)
            if line:
                ledger.append(dict(topic=topic, publisher=h, kind=SOURCES[h], date=p['published'],
                                   source=p['seq'], passage=line, independence='unconfirmed', status='lead only'))
    for x in ledger:
        peers = [y for y in ledger if y['topic']==x['topic'] and y['publisher']!=x['publisher']]
        years = lambda y: set(re.findall(r'\b(?:19|20)\d\d\b', y['passage']))
        x['compare'] = [y['source'] for y in peers]
        x['possibleConflict'] = any((years(x) and years(y) and years(x)!=years(y)) or
            bool(re.search(r'(?i)\b(denies|not|never|disputed)\b', y['passage'])) != bool(re.search(r'(?i)\b(denies|not|never|disputed)\b', x['passage'])) for y in peers)
    return ledger


RULES = {'residence': r'\b(?:must|need to|required to|only candidates|applicants must) (?:currently )?(?:be (?:based|located|resident)|reside|live) in\b|\bresidents of\b',
         'authorization': r'work authori[sz]ation|authori[sz]ed to work|right to work|visa sponsorship|work permit',
         'hours': r'\b(?:UTC|GMT|EST|PST|CET|EDT|PDT|EAT|SAST)\b|(?:based in|local|preferred|within) [^.!?]{0,27}time ?zones?|(?:Eastern|Pacific|Central) time|hours? (?:of )?overlap',
         'exclusion': r'cannot hire|unable to hire|not hiring|not eligible (?:to (?:work|be hired)|in|from)|not available (?:in|to)|except(?:ing)?\b|excluding|restricted to|only (?:open|available) to|not accept(?:ing)? (?:applications|applicants)'}


def geography(job, role=''):
    from engine import COUNTRIES
    text = ' '.join((role+' '+job['description_md']+' '+(job['location'] or '')).split())
    signals = {}
    for k,rx in RULES.items():
        m = re.search(rx, text, re.I)
        if m:
            signals[k] = text[max(0,m.start()-35):m.end()+95]
    yes = re.findall(r'(?:^|[.!?]\s+)(?:this role is open to applicants (?:in|from)|we are hiring in|work remotely from) ('+COUNTRIES+r')(?=[.!](?:\s|$)|$)', role, re.I)
    loc = (job['location'] or '').casefold().strip()
    if yes:
        signals['country'] = yes[0]
        if len(set(yes)) != 1 or loc != yes[0].casefold() or len(signals)>1 or re.search(r'(?i)\b(no|not|unless|only|limited|excluding|however|must|if|previously|until|before|after|expired|closed|requires?)\b|\b(?:19|20)\d{2}\b',text):
            return 'conflict or condition — review', signals
        return 'explicit: '+yes[0], signals
    if loc == 'worldwide' and ('residence' in signals or 'exclusion' in signals or 'authorization' in signals):
        return 'conflict — review', signals
    return ('conditions — review' if signals else 'unknown'), signals


def check_claims(packet, draft):
    """Closed-world entailment: allow only exact independently regenerated facts.
    Neither a headline, a date nor an employer quote licenses a paraphrase.
    """
    j = packet['snapshot']
    allowed = {f"Listing title: {j['title']}.": 1, f"Listed company: {j['company']}.": 1}
    if packet.get('version') == 'truth-3-private' and packet.get('channel'):
        allowed['Employer-linked requisition matched.'] = 4
    out = []
    claims = draft.get('claims') if isinstance(draft,dict) else None
    if not isinstance(claims,list) or not claims:
        return [{'decision':'withhold','reason':'no structured claims'}]
    for index, c in enumerate(claims):
        refs = c.get('refs') if isinstance(c,dict) else None
        t = c.get('text') if isinstance(c,dict) else None
        reason = 'unsupported inference or paraphrase'
        if not isinstance(t,str) or not isinstance(refs,list) or not refs or not all(type(n) is int and 1<=n<=len(packet['refs']) for n in refs):
            reason = 'invalid citation or claim'
        elif t in allowed and refs == [allowed[t]]:
            ref = packet['refs'][refs[0]-1]
            if (refs == [1] and ref['sources']==['snapshot'] and ref['text'].startswith(j['title']+' — '+j['company']+';')) or (refs == [4] and ref['text'].startswith('Matched employer-linked requisition ') and len(ref['sources'])>=3):
                out.append(dict(index=index,decision='supported',text=t,refs=refs))
                continue
            reason = 'authority mismatch'
        elif re.search(r'(?i)fraud|scam|illegal|sanction|lawsuit|criminal|litigation|guilty|convict|sued',t):
            reason = 'requires adjudicated primary record and human review'
        elif re.search(r'(?i)hiring|eligible|work|visa|resid|applicants|country|remote',t):
            reason = 'geographic and legal scope not entailed'
        elif re.search(r'\d|founded|acquired|history',t,re.I):
            reason = 'chronology or quantity not established'
        out.append(dict(index=index,decision='withhold',reason=reason))
    return out
