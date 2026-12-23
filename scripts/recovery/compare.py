"""Compare catalog.sql JSON arrays. Never infer DDL from a ledger mismatch."""
import json, sys

def load(path):
    with open(path, encoding='utf-8') as stream:
        rows = json.load(stream)
    result = {(r['kind'], r['key']): r['fingerprint'] for r in rows}
    if not rows or len(result) != len(rows):
        raise ValueError('Incomplete or ambiguous catalog')
    return result

left, right = map(load, sys.argv[1:])
drift = False
for k in sorted(left.keys() | right.keys()):
    if left.get(k) != right.get(k):
        drift = True
        print('right-only' if k not in left else 'left-only' if k not in right else 'changed', *k)
sys.exit(int(drift))
