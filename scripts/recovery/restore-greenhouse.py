"""Scoped online recovery exercise (staging only). No DSN, source writes or local data files.
The pinned manifest is the evidence baseline, not an all-platform backup.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, build_opener, HTTPRedirectHandler
from urllib.parse import quote
from uuid import UUID, uuid4
import hashlib, json, os, re, base64

if not __debug__:
    raise RuntimeError('checks required')
account = os.environ['CLOUDFLARE_ACCOUNT_ID']
assert re.fullmatch('[a-f0-9]{32}', account)
manifest = json.loads(Path(__file__).with_name('greenhouse-200.json').read_text())
name = 'rc_' + uuid4().hex
prefix = 'recovery/' + name + '/'
print('temporary schema and R2 prefix', name, prefix, flush=True)

class Direct(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

def request(url, env, method, body=None):
    req = Request(url, data=body, method=method, headers={
        'Authorization':'Bearer '+os.environ[env],
        'Content-Type':'application/json' if env=='SUPABASE_PAT' else 'application/octet-stream'})
    with build_opener(Direct()).open(req, timeout=60) as r:
        return r.read()

def db(query):
    return json.loads(request('https://api.supabase.com/v1/projects/kvqldixbjdtrdfsxbdgz/database/query',
        'SUPABASE_PAT','POST',json.dumps({'query':query}).encode()))

def r2(key,method='GET',data=None):
    if method!='GET':
        assert key.startswith(prefix) and key[len(prefix):] in manifest
    return request(f'https://api.cloudflare.com/client/v4/accounts/{account}/r2/buckets/nexa-dev-objects/objects/'+quote(key,safe=''),
        'CLOUDFLARE_API_TOKEN',method,data)

written=[]
def restore(k):
    assert re.fullmatch(r'shadow/greenhouse-cloudflare/cf_[a-f0-9]{64}/(raw|summary.json|receipts-\d+.json)',k)
    b=r2(k)
    assert hashlib.sha256(b).hexdigest()==manifest[k]
    written.append(prefix+k)
    r2(prefix+k,'PUT',b)
    b=r2(prefix+k)
    assert hashlib.sha256(b).hexdigest()==manifest[k]
    return k,json.loads(b)

def drop(key):
    r2(key,'DELETE')

db(f'''begin; create schema {name}; revoke all on schema {name} from public,anon,authenticated;
create table {name}.jobs (like public.jobs); alter table {name}.jobs add primary key(id);
create table {name}.queue (like public.ai_processing_queue); alter table {name}.queue add unique(job_id);
alter table {name}.queue add foreign key(job_id) references {name}.jobs(id);commit;''')
try:
    with ThreadPoolExecutor(4) as pool:
        objects=dict(pool.map(restore,manifest))
    rows=[]
    for key,obj in objects.items():
        if not key.endswith('/summary.json'): continue
        assert obj['rawR2Key'] in objects and obj['instanceId']==key.split('/')[2]
        for n in range(1,obj['sliceCount']+1):
            part=objects[key.replace('summary.json',f'receipts-{n}.json')]
            assert part['instanceId']==obj['instanceId'] and not part['excluded']
            rows.extend(part['receipts'])
    expected={str(UUID(x['jobId'])):(x['sourceId'],x['contentHash']) for x in rows}
    assert len(rows)==len(expected)==200
    raw=next(v for k,v in objects.items() if k.endswith('/raw'))
    assert {v[0] for v in expected.values()}=={'greenhouse:cloudflare:'+str(j['id']) for j in raw['jobs'][:200]}
    print('objects read back',len(objects),flush=True)
    def batch(offset):
        ids=','.join("'"+j+"'" for j in list(expected)[offset:offset+10])
        pack=db(f'''select jsonb_agg(j) jobs,jsonb_agg(q) queue from public.jobs j join public.ai_processing_queue q on q.job_id=j.id where j.id in ({ids})''')[0]
        inserts=[]
        for t in ('jobs','queue'):
            assert len(pack[t])==10
            blob=base64.b64encode(json.dumps(pack[t]).encode()).decode()
            inserts.append(f"insert into {name}.{t} select * from jsonb_populate_recordset(null::{name}.{t},convert_from(decode('{blob}','base64'),'UTF8')::jsonb);")
        db('begin;'+''.join(inserts)+'commit;')
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(batch,range(0,200,10)))
    restored=db(f'''select a.id,a.source_id,a.content_hash from {name}.jobs a join {name}.queue b on b.job_id=a.id
      join public.jobs j on j.id=a.id join public.ai_processing_queue q on q.job_id=j.id
      where to_jsonb(a)=to_jsonb(j) and to_jsonb(b)=to_jsonb(q) and a.source='greenhouse' ''')
    assert {v['id']:(v['source_id'],v['content_hash']) for v in restored}==expected
    print('200 jobs + 200 queue rows restored with full row equality and receipt references')
finally:
    try:
        db(f'drop table {name}.queue;drop table {name}.jobs;drop schema {name};')
    finally:
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(drop,written))
    print('temporary copies removed')
