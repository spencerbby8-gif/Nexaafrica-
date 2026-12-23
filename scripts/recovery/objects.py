"""Offline companion to database.age. Use a quiesced, trusted export on encrypted disk.
Never put the age identity on the backup host. Restore only to a new local directory.
Usage: objects.py pack DIRECTORY NEW_ARCHIVE  (AGE_RECIPIENT in environment)
       objects.py restore ARCHIVE NEW_DIRECTORY OFFLINE_IDENTITY
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def inventory(root):
    result = {}
    for path in sorted(root.rglob('*')):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError('Unsupported object type')
        if path.is_file():
            with path.open('rb') as stream:
                result[path.relative_to(root).as_posix()] = hashlib.file_digest(stream, 'sha256').hexdigest()
    if not result:
        raise ValueError('Refusing empty inventory')
    return result


def run(mode, src, dst, *args):
    os.umask(0o077)
    src, dst = Path(src).resolve(strict=True), Path(dst).absolute()
    if dst.exists() or dst.is_symlink() or dst.resolve().is_relative_to(src):
        raise ValueError('Target must be new and separate')
    with tempfile.TemporaryDirectory(dir=dst.parent) as tmp:
        out = Path(tmp)
        if mode == 'pack':
            recipient = os.environ['AGE_RECIPIENT']
            if not recipient.startswith('age1'):
                raise ValueError('Expected age recipient')
            index = inventory(src)
            for n, name in enumerate(index):
                subprocess.run(['age', '-r', recipient, '-o', out/f'{n}.age', src/name], check=True)
            subprocess.run(['age', '-r', recipient, '-o', out/'inventory.age'], input=json.dumps(index).encode(), check=True)
            if inventory(src) != index:
                raise ValueError('Source changed during backup')
        elif mode == 'restore':
            cmd = ['age', '-d', '-i', args[0]]
            index = json.loads(subprocess.check_output(cmd+[src/'inventory.age']))
            if not index or len(list(src.iterdir())) != len(index)+1:
                raise ValueError('Incomplete archive')
            for n, name in enumerate(index):
                path = out/name
                if Path(name).is_absolute() or '..' in Path(name).parts or path.exists():
                    raise ValueError('Invalid name')
                path.parent.mkdir(parents=True, exist_ok=True)
                subprocess.run(cmd+['-o', path, src/f'{n}.age'], check=True)
            if inventory(out) != index:
                raise ValueError('Restored objects differ')
        else:
            raise ValueError('Unknown operation')
        out.rename(dst)
        print(mode, len(index), 'objects')


if __name__ == '__main__':
    run(*sys.argv[1:])
