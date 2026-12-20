"""Build an isolated CLI workdir from the live ledger, never marking a file as run.

Use SUPABASE_PAT with read-only database access. Run `supabase db push --dry-run`
from the generated workdir with an explicit remote target. Never use --include-all.
"""
import json
import os
from pathlib import Path
import shutil
import sys
import urllib.request

# Original migration IDs absent in the inspected production ledger. These contain
# historical DML (including overwrites), not a safe production upgrade path.
REPLAY_ONLY = set('''20260801000000 20260803000000 20260804000000 20260804010000 20260804020000
20260804030000 20260805000000 20260812000000 20260819000000 20260819100000'''.split())


# Private truth pilot exists outside the production release. Refuse to
# silently add future migrations or skip anything beyond the reviewed list.
PILOT = '20261219040000'
FORWARD = ['20261220000000', '20261220010000', '20261220011040',
           '20261220020000', '20261220030000']


def main(destination):
    req = urllib.request.Request(
        'https://api.supabase.com/v1/projects/ydjnobnddcevbwytdvyw/database/query/read-only',
        headers={'Authorization': 'Bearer ' + os.environ['SUPABASE_PAT'], 'Content-Type': 'application/json'},
        data=json.dumps({'query': 'select version,name from supabase_migrations.schema_migrations'}).encode())
    with urllib.request.urlopen(req, timeout=20) as response:
        live = {row['version']: row['name'] for row in json.load(response)}
    files = sorted((Path(__file__).resolve().parents[2] / 'supabase/migrations').glob('*.sql'))
    local = dict(f.stem.split('_', 1) for f in files)
    if len(local) != len(files) or not live or any(local.get(v) != name for v, name in live.items()):
        raise SystemExit('Duplicate, unknown or conflicting production versions')
    gaps = {v for v in local if v <= max(live) and v not in live}
    if local.get(PILOT) != 'truth_pilot' or PILOT in live:
        raise SystemExit('Unexpected pilot state')
    gaps.discard(PILOT)
    if gaps != REPLAY_ONLY:
        raise SystemExit('Unexpected historical drift; refusing to prepare a release')
    pending = [v for v in local if v not in live and v not in gaps and v != PILOT]
    if pending != [v for v in FORWARD if v not in live]:
        raise SystemExit('Unexpected release delta; review the live catalog')
    destination.mkdir(exist_ok=False)
    folder = destination / 'supabase' / 'migrations'
    folder.mkdir(parents=True)
    for f in files:
        v = f.name.split('_', 1)[0]
        if v not in gaps and v != PILOT:
            shutil.copyfile(f, folder / f.name)
            if v not in live:
                print('Forward:', f.name)


if __name__ == '__main__':
    main(Path(sys.argv[1]))
