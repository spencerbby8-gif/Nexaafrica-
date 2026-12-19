import json
import tempfile
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

import validate_local_supabase as validator


class ReplayTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.artifact = self.root / 'result.json'
        config = patch.multiple(validator, MIGRATIONS_DIR=temp.name, ANON_KEY='local',
                                ARTIFACT_DIR=temp.name, ARTIFACT=str(self.artifact),
                                results=[], findings=[], evidence={}, wait_for_stack=lambda: True)
        config.start()
        self.addCleanup(config.stop)

    def blocked(self, name):
        self.assertEqual(validator.run(), 1)
        report = json.loads(self.artifact.read_text())
        self.assertEqual(report['failed'], 1)
        self.assertIn(name, report['results'][-1]['name'])
        return report['evidence']

    def test_failed_sql_exits_nonzero_even_if_later_sql_passes(self):
        for name in ['2_good.sql', '1_bad.sql']:
            (self.root / name).touch()
        with patch('subprocess.run', side_effect=[CompletedProcess([], 1, '', 'SQL error'),
                                                  CompletedProcess([], 0, '', '')]) as run:
            evidence = self.blocked('clean nonempty')
            self.assertEqual(evidence['migration_apply_failures'], ['1_bad.sql: SQL error'])
            self.assertIn('--single-transaction', run.call_args.args[0])

    def test_duplicate_versions(self):
        for name in ['1_a.sql', '1_b.sql']:
            (self.root / name).touch()
        self.blocked('unique migration')

    def test_empty_replay(self):
        self.blocked('clean nonempty')

    def test_missing_objects_after_successful_sql(self):
        with patch.object(validator, 'apply_all_migrations', return_value=(60, [])), \
             patch.object(validator, 'psql', return_value='f'):
            self.blocked('telemetry')
