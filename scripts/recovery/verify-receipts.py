"""Read-only staging proof. Supply CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, SUPABASE_PAT.
Run with Python 3.11+ (not -O). The exact fixture is two 3-row Greenhouse pages.
Current job hashes can legitimately drift later; do not rewrite historical receipts.
"""
import sys
from pathlib import Path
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
    body = request(url, 'CLOUDFLARE_API_TOKEN')
    key = f'shadow/{source}/{instance}/{leaf}'
    if pinned:
        assert hashlib.sha256(body).hexdigest() == pinned[key], key
        checked.add(key)
    return body


# Optional independent full-page proof: supply two instance IDs and the expected build.
pinned = {}
checked = set()
if sys.argv[1:] == ['--greenhouse-200']:
    pinned = json.loads(Path(__file__).with_name('greenhouse-200.json').read_text())
    sys.argv[1:] = ['cf_ac2e639d344e1d1271e47591334779bdd4912e7ee11a935a34f3d46151b4b11d', 'cf_35b4bebe2ab1a4fb7aae5f575f02b4e8b8ffbd0a11c04bfd14aca392be95c60c', '2fd40e6cafc2655e815c590ee1e8fb6582f9992d']
full = len(sys.argv) == 4
assert full or len(sys.argv) == 1
if full:
    instances = sys.argv[1:3]
    assert all(re.fullmatch('cf_[a-f0-9]{64}', value) for value in instances)
    assert re.fullmatch('[a-f0-9]{40}', sys.argv[3])
size = 100 if full else 3
build = sys.argv[3] if full else 'd13571ad49b236532a03e9144210236fe8f0c7b5'
rows = []
raw = read(instances[0], 'raw')
cursor = 0
for index, instance in enumerate(instances):
    summary = json.loads(read(instance, 'summary.json'))
    assert summary['instanceId'] == instance and summary['source'] == source
    assert summary['buildId'] == build and not summary['codeChangedMidRun']
    assert summary['rawR2Key'] == f'shadow/{source}/{instances[0]}/raw'
    assert summary['totalItems'] == summary['recordsCap'] == size and (full or summary['sliceCount'] == 1)
    assert summary['externalSubrequests'] == 1-index
    db = summary['supabase']
    assert db['runRecorded'] and not db['error'] and db['persisted'] == size and db['reconciliation']['status'] == 'accounted'
    page = summary['continuation']
    assert cursor < page['cursor'] < page['bytes'] == len(raw)
    cursor = page['cursor']
    if index == 0:
        fetched_at = page['fetchedAt']
    assert page['fetchedAt'] == fetched_at
    batch = []
    for part in range(1, summary['sliceCount'] + 1):
        body = read(instance, f'receipts-{part}.json')
        digest = hashlib.sha256(body).hexdigest()
        if not full:
            assert digest == expected[index]
        else:
            print(index, part, digest)
        receipt = json.loads(body)
        assert receipt['instanceId'] == instance and receipt['slice'] == part and not receipt['excluded']
        assert [x['ordinal'] for x in receipt['receipts']] == list(range(len(receipt['receipts'])))
        batch.extend(receipt['receipts'])
    assert len(batch) == size
    rows.extend(batch)
assert checked == set(pinned)
assert len({x['jobId'] for x in rows}) == size * 2
assert len({x['sourceId'] for x in rows}) == size * 2
assert [x['sourceId'] for x in rows] == ['greenhouse:cloudflare:'+str(job['id']) for job in json.loads(raw)['jobs'][:size * 2]]
ids = ','.join("'"+str(UUID(x['jobId']))+"'" for x in rows)
sql = f'SELECT j.id,j.source_id,j.content_hash,count(q.id) as queued FROM public.jobs j JOIN public.ai_processing_queue q ON q.job_id=j.id WHERE j.id IN ({ids}) GROUP BY j.id'
result = json.loads(request('https://api.supabase.com/v1/projects/kvqldixbjdtrdfsxbdgz/database/query/read-only', 'SUPABASE_PAT', json.dumps({'query':sql}).encode()))
assert len(result) == size * 2
for row in rows:
    assert row['state'] == 'read_back' and row['queueSubmitted']
    assert any(r['id'] == row['jobId'] and r['source_id'] == row['sourceId'] and r['content_hash'] == row['contentHash'] and r['queued'] == 1 for r in result)
print(f'{len(rows)}/{size * 2} source order, receipt hashes, job identities, content and queue cardinality matched')
