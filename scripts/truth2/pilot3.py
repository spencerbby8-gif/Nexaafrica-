"""Read-only holdout or post-model review. Writes private files only."""
import json, sys, uuid, pathlib, time
from collections import Counter
from stage import sql
from collect import boards
from truth3 import resolve, geography, check_claims, host


def candidates(validation=False):
    # Purposive stress sample; remove past jobs and identical content across feeds.
    query = """with prior as (
        select j.id,j.content_hash,j.apply_url from jobs j where j.id in
        (select job from truth2_items union select job_id from company_investigations where scope->>'method'='truth-v1')
    ), eligible as (
        select distinct on (content_hash) id,source,source_id,company,title,description_md,location,apply_url,content_hash,first_seen_at,last_seen_at,posted_at
        from jobs j where is_active and not is_flagged and duplicate_of is null and content_hash is not null
        and source in ('greenhouse','himalayas','remoteok','remotive','weworkremotely') and description_md is not null
        and not exists(select from prior where id=j.id or content_hash=j.content_hash or apply_url=j.apply_url)
        order by content_hash,last_seen_at desc,id
    ), ranked as (
        select *,row_number() over(partition by source order by
          coalesce(location ~* '^(kenya|ghana|nigeria|south africa|morocco|egypt|uganda|rwanda|tunisia)$',false) desc,
          (description_md ~* 'cannot hire|not eligible|not available in|not accepting applications|only open to|must (reside|live|be based)|authorized to work|work authorization|time zone|overlap') desc,
          last_seen_at desc,id) n from eligible
    ) select * from ranked where n<=4 order by source,n"""
    if validation:
        query = query.replace('where n<=4', "where n>4 and n<=case source when 'remotive' then 7 when 'himalayas' then 9 else 8 end")
    return sql(query)


def holdout(validation=False):
    start = time.monotonic()
    rows = candidates(validation)
    expected = Counter({k:4 for k in boards})
    if validation:
        expected.update(himalayas=1,remotive=-1)
    if Counter(r['source'] for r in rows) != expected:
        raise RuntimeError('incomplete sample')
    for j in rows:
        if host(j['apply_url']) != boards[j['source']]:
            raise ValueError('unrecognized publisher')
        channel = resolve(j,None,None,None,[],None)
        geo, flags = geography(j)
        yield dict(job=j,channel=channel,geo=geo,flags=flags)
    print('elapsed seconds',round(time.monotonic()-start,3))


def review(run):
    key = str(uuid.UUID(run))
    rows = sql(f"""select i.slot,i.packet,i.result,j.is_active and not j.is_flagged and j.duplicate_of is null and j.content_hash=i.fingerprint and j.apply_url=i.packet->>'origin' and r.started>now()-interval '24 hours' fresh
        from truth2_items i join truth2_runs r on r.id=i.run join jobs j on j.id=i.job
        where i.run='{key}' and i.packet->>'version'='truth-3-private' order by i.slot""")
    if len(rows)!=20:
        raise ValueError('need full V3 cohort')
    for row in rows:
        draft = row['result'] or {}
        yield dict(slot=row['slot'], decisions=check_claims(row['packet'],draft)
                   if row['fresh'] and draft.get('status')=='private_draft' else [{'decision':'withhold','reason':'stale or missing'}])


if __name__ == '__main__':
    _, mode, output = sys.argv
    rows = list(holdout(mode=='validation') if mode in ('holdout','validation') else review(mode))
    folder = pathlib.Path(output)
    folder.mkdir(mode=0o700)
    (folder/'private.json').write_text(json.dumps(rows))
    print('rows',len(rows))
