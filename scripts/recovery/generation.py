"""Run on a trusted encrypted host against a quiesced source. Never accepts a restore DSN.
pack NEW_DIR OBJECT_EXPORT CONFIG_EXPORT (object paths: bucket/owner/...)
verify DIR OFFLINE_IDENTITY [REVIEWED_LOCAL_PREREQUISITES_SQL]
Exports must be complete; configuration is a private offline export, never executed.
"""
from pathlib import Path
import os
import json
import hashlib
import subprocess
import sys
import tempfile
from objects import run, inventory

ROOT = Path(__file__).resolve().parent


def require(ok):
    if not ok:
        raise ValueError('recovery contract failed')


def query(sql):
    return json.loads(subprocess.check_output(['psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-c', sql],
                                             stderr=subprocess.DEVNULL))


def measure(files):
    names = inventory(files)
    rows = query("""select coalesce(json_agg(t order by path),'[]') from (
      select o.bucket_id||'/'||o.name path, o.owner_id owner, o.metadata,
      b.public exposed, u.id is not null linked
      from storage.objects o join storage.buckets b on b.id=o.bucket_id
      left join auth.users u on u.id::text=o.owner_id::text where not b.public
    ) t""")
    require(len(rows) == len(names) and {r['path'] for r in rows} == set(names))
    for r in rows:
        require(r['linked'] and not r['exposed'])
        if r['path'].startswith('cvs/'):
            require(r['path'].split('/')[1] == str(r['owner']))
        size = (r['metadata'] or {}).get('size')
        if size is not None:
            require(int(size) == (files / r['path']).stat().st_size)
    counts = query("""select json_build_object('users',(select count(*) from auth.users),
        'identities',(select count(*) from auth.identities),
        'orphans',(select count(*) from auth.identities i left join auth.users u on i.user_id=u.id where u.id is null),
        'profiles',(select count(*) from public.profiles), 'jobs',(select count(*) from public.jobs),
        'versions',(select count(*) from supabase_migrations.schema_migrations))""")
    require(counts['orphans'] == 0 and counts['versions'] > 0)
    return dict(counts=counts, storage=rows, checksums=names)


def pack(target, objects, config):
    require(not target.exists() and not target.is_symlink())
    for source in (objects, config):
        require(not target.is_relative_to(source) and not source.is_symlink())
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        out = Path(temp)
        proof = measure(objects)
        proof['configuration'] = inventory(config)
        folder = subprocess.check_output(['bash', ROOT/'backup.sh', out], text=True).strip()
        (out/folder).rename(out/'postgres')
        run('pack', objects, out/'objects')
        run('pack', config, out/'config')
        require(measure(objects) == {k:v for k,v in proof.items() if k != 'configuration'})
        require(inventory(config) == proof['configuration'])
        proof['sealed'] = inventory(out)
        subprocess.run(['age','-r',os.environ['AGE_RECIPIENT'],'-o',out/'generation.age'],
                       input=json.dumps(proof).encode(),check=True)
        out.rename(target)


def verify(source, identity, *setup):
    require(len(setup) <= 1)
    proof = json.loads(subprocess.check_output(['age','-d','-i',identity,source/'generation.age']))
    actual = inventory(source)
    del actual['generation.age']
    require(actual == proof['sealed'])
    with tempfile.TemporaryDirectory() as temp:
        out = Path(temp)
        run('restore',source/'objects',out/'objects',identity)
        run('restore',source/'config',out/'config',identity)
        require(inventory(out/'config') == proof['configuration'])
        env = dict(os.environ, NEXA_VERIFY_OBJECTS=str(out/'objects'), NEXA_VERIFY_RESULT=str(out/'result'))
        subprocess.run(['bash',ROOT/'restore-test.sh',source/'postgres',identity,*setup],env=env,check=True)
        require(json.loads((out/'result').read_text()) == {k:proof[k] for k in ('storage','counts','checksums')})
        print('Integrated generation matched: database, identities, ownership, metadata, bytes and configuration')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        op, *paths = sys.argv[1:]
        if op == 'inspect':
            require(os.environ['PGHOST'].startswith('/tmp/nexa-restore.'))
            Path(os.environ['NEXA_VERIFY_RESULT']).write_text(json.dumps(measure(Path(os.environ['NEXA_VERIFY_OBJECTS']))))
        else:
            {'pack':pack, 'verify':verify}[op](*(Path(p).absolute() for p in paths))
    except Exception:
        sys.exit('Generation incomplete or inconsistent; do not release')
