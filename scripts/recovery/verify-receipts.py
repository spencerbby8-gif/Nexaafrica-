"""Read-only staging proof. Supply CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, SUPABASE_PAT.
Run with Python 3.11+ (not -O). The exact fixture is two 3-row Greenhouse pages.
Current job hashes can legitimately drift later; do not rewrite historical receipts.
"""
import hashlib
import json
import os
import re
from urllib.request import Request, build_opener, HTTPRedirectHandler
from uuid import UUID

if not __debug__:
    raise RuntimeError('Verification requires assertions')
account = os.environ['CLOUDFLARE_ACCOUNT_ID']
assert re.fullmatch('[a-f0-9]{32}', account)
source = 'greenhouse-cloudflare'
instances = ['cf_d51447c2fc13b05318a4fd21143427bd239b043c498adc332ce49b0717e9902e',
             'cf_487ee4a9c5029ab23c8966eff058bbd2a128605d8219a57d21f7f58dda5f03cf']
expected = ['04baf9d4b27fbb162f8bc69f98daf1de979ff7cca6649080642f856f70845827',
            'f24b09a13af14005b75ba667188a9864d68abef75d4ce46e7eb10a85a3fd0735']


class Direct(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(url, token, body=None):
    with build_opener(Direct()).open(Request(url, data=body, headers={
        'Authorization': 'Bearer '+os.environ[token], 'Content-Type': 'application/json'
    }), timeout=35) as response:
        return response.read()


def read(instance, leaf):
    url = f'https://api.cloudflare.com/client/v4/accounts/{account}/r2/buckets/nexa-dev-objects/objects/shadow%2F{source}%2F{instance}%2F{leaf}'
    return request(url, 'CLOUDFLARE_API_TOKEN')


rows = []
raw = read(instances[0], 'raw')
cursor = 0
for index, instance in enumerate(instances):
    summary = json.loads(read(instance, 'summary.json'))
    assert summary['instanceId'] == instance and summary['source'] == source
    assert summary['buildId'] == 'd13571ad49b236532a03e9144210236fe8f0c7b5' and not summary['codeChangedMidRun']
    assert summary['rawR2Key'] == f'shadow/{source}/{instances[0]}/raw'
    assert summary['totalItems'] == summary['recordsCap'] == 3 and summary['sliceCount'] == 1
    assert summary['externalSubrequests'] == 1-index
    db = summary['supabase']
    assert db['runRecorded'] and not db['error'] and db['persisted'] == 3 and db['reconciliation']['status'] == 'accounted'
    page = summary['continuation']
    assert cursor < page['cursor'] < page['bytes'] == len(raw)
    cursor = page['cursor']
    body = read(instance, 'receipts-1.json')
    assert hashlib.sha256(body).hexdigest() == expected[index]
    receipt = json.loads(body)
    assert receipt['instanceId'] == instance and receipt['slice'] == 1 and not receipt['excluded']
    assert [x['ordinal'] for x in receipt['receipts']] == [0,1,2]
    rows.extend(receipt['receipts'])
assert len({x['sourceId'] for x in rows}) == 6
assert [x['sourceId'] for x in rows] == ['greenhouse:cloudflare:'+str(job['id']) for job in json.loads(raw)['jobs'][:6]]
ids = ','.join("'"+str(UUID(x['jobId']))+"'" for x in rows)
sql = f'SELECT j.id,j.source_id,j.content_hash,count(q.id) as queued FROM public.jobs j JOIN public.ai_processing_queue q ON q.job_id=j.id WHERE j.id IN ({ids}) GROUP BY j.id'
result = json.loads(request('https://api.supabase.com/v1/projects/kvqldixbjdtrdfsxbdgz/database/query', 'SUPABASE_PAT', json.dumps({'query':sql}).encode()))
assert len(result) == 6
for row in rows:
    assert row['state'] == 'read_back' and row['queueSubmitted']
    assert any(r['id'] == row['jobId'] and r['source_id'] == row['sourceId'] and r['content_hash'] == row['contentHash'] and r['queued'] == 1 for r in result)
print('6/6 source order, receipt hashes, job identities, content and queue cardinality matched')
