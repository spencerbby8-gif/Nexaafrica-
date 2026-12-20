"""Read-only Cloudflare retained-history regressions. Missing history is not a pass."""
from concurrent.futures import ThreadPoolExecutor
from urllib.request import build_opener, Request, HTTPRedirectHandler
import json, os, re

if not __debug__:
    raise RuntimeError('checks required')
account=os.environ['CLOUDFLARE_ACCOUNT_ID']
assert re.fullmatch('[a-f0-9]{32}',account)
class Direct(HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None

def instance(pair):
    workflow,key=pair
    url=f'https://api.cloudflare.com/client/v4/accounts/{account}/workflows/nexa-{workflow}/instances/{key}'
    with build_opener(Direct()).open(Request(url,headers={'Authorization':'Bearer '+os.environ['CLOUDFLARE_API_TOKEN']}),timeout=30) as r:
        row=json.load(r)['result']
        assert r.geturl()==url and row['versionId'] and row['status'] in ('complete','errored')
        return key,row

failures={
 'shadow-validation-1797668954-gest':'wwr-sales',
 'shadow-check-himalayas-1797668977':'himalayas',
 'shadow-check-remotive-1797668977':'remotive',
 'shadow-check-remoteok-1797668978':'remoteok',
 'shadow-check-greenhouse-cloudflare-1797668978':'greenhouse-cloudflare',
 'shadow-persist2-wwr-sales':'wwr-sales',
 'shadow-pr70fenced-remoteok':'remoteok',
 'shadow-cron-499354-greenhouse-cloudflare':'greenhouse-cloudflare',
 'shadow-cron-499355-wwr-sales':'wwr-sales',
}
truth={
 'cf_8253624e11ccdd43fe3bff50cca0ee8c376f6a0e52aa3f7a83efcefb5b558230':'v2-0a8ee0a8-39ef-4a35-91dd-1e6e86ba861e-1',
 'cf_39ac7a10eb06ba5b113c0212bfdd0cdc6f2ad19dc2d2f4e33109332820b69146':'truth-61729cbc-df60-4883-bf2b-d9f7827641ce',
}
replays={s:'rc-one-'+s+'-7014a132' for s in failures.values()}
replays['greenhouse-cloudflare']='rc-replay-7014a132'
with ThreadPoolExecutor(4) as pool:
    rows=dict(pool.map(instance,[('shadow-ingest',i) for i in [*failures,*replays.values()]]+
        [('truth-staging',i) for i in [*truth,*['verify2-'+v for v in truth.values()]]]))
for key,source in failures.items():
    row=rows[key]
    assert row['status']=='errored'
    steps=row['steps']
    if key.startswith('shadow-cron'):
        first=next(s for s in steps if 'Too many subrequests' in str(s.get('output')))
        assert first['name']=='scan-slice-10-1' and not json.loads(steps[-1]['output'])['runRecorded']
    elif key.startswith('shadow-pr70'):
        assert not steps and isinstance(row['params'],str) and json.loads(row['params'])['source']==source
    else:
        assert steps[-1]['name']=='fetch-feed-1'
        assert ('429' if key.startswith('shadow-persist') else 'Invalid redirect value') in row['error']['message']
    current=rows[replays[source]]
    assert current['status']=='complete' and current['params']['source']==source
    counts=current['output']['supabase']
    assert counts['runRecorded'] and not counts['error'] and counts['persisted']==current['params']['sliceLimits']['maxRecordsPerSource']
    assert counts['reconciliation']['status']=='accounted' and counts['reconciliation']['unaccounted']==0
    print(key,'=>',replays[source],counts['persisted'])
for key,canonical in truth.items():
    old=rows[key]
    assert old['status']=='errored' and not old['steps'] and old['error']['message']=='pilot disabled'
    assert old['params']['run'] in canonical and key!=canonical
    new=rows['verify2-'+canonical]
    assert new['status']=='complete' and new['params']==dict(old['params'],reconcile=True)
    output=new['output']
    if canonical.startswith('v2-'):
        assert output['claims']==7 and output['slot']==1
    else:
        assert (output['records'],output['failed'],output['requests'])==(20,3,18)
    print(key,'=> closed run readback only',output)
