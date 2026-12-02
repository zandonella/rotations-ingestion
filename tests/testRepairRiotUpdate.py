"""Local fixtures only: no Riot processes, network, production DB, or mail."""
from pathlib import Path
import sqlite3
import struct
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import repairRiotUpdate as recovery
import blake3
import zstandard


class RepairTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.lab = Path(self.tmp.name)
        self.meta = self.lab / 'metadata'
        self.install = self.lab / 'install'
        (self.meta / 'Update').mkdir(parents=True)
        self.install.mkdir()
        self.new = b'verified official replacement'
        self.old = b'old version'
        self.cid = int.from_bytes(blake3.blake3(self.new).digest()[:8], 'little')
        self.compressed = zstandard.ZstdCompressor().compress(self.new)
        self.files = [('client.exe', len(self.new), [self.cid])]
        self.chunks = {self.cid: (1, 0, len(self.compressed), len(self.new))}
        self.marker = b'https://ks-foundation.secure.dyn.riotcdn.net/channels/public/releases/123.manifest\n'
        (self.meta / 'Update/keystone.ok').write_bytes(self.marker)
        (self.meta / 'Riot Client.manifest').write_bytes(b'fixture manifest')
        (self.install / 'client.exe').write_bytes(self.old)
        bundle = self.compressed + struct.pack('<QII', self.cid, len(self.new), len(self.compressed)) + struct.pack('<QII4s', 1, 1, 1, b'RBUN')
        (self.meta / 'Update/1.bundle').write_bytes(bundle)
        with sqlite3.connect(self.meta / 'Riot Client.db') as db:
            db.executescript('CREATE TABLE files(path_id INTEGER PRIMARY KEY,path TEXT,size INTEGER,timestamp INTEGER,'
                             'permissions INTEGER DEFAULT 0,symlink TEXT DEFAULT "",chunking_version INTEGER DEFAULT 4,'
                             'min_chunk_size INTEGER DEFAULT 65536,chunk_size INTEGER DEFAULT 262144,'
                             'max_chunk_size INTEGER DEFAULT 8388608,type INTEGER DEFAULT 0);'
                             'CREATE TABLE chunks(path_id INTEGER,offset INTEGER,id INTEGER,size INTEGER,'
                             'PRIMARY KEY(path_id,offset),FOREIGN KEY(path_id) REFERENCES files(path_id));')
            db.execute('INSERT INTO files(path_id,path,size,timestamp) VALUES (1,?,?,0)', ('client.exe', len(self.old)))
            db.execute('INSERT INTO chunks VALUES (1,0,1,?)', (len(self.old),))
        for name, value in [('LAB', self.lab), ('META', self.meta), ('INSTALL', self.install)]:
            ctx = patch.object(recovery, name, value)
            ctx.start()
            self.addCleanup(ctx.stop)
        ctx = patch.object(recovery, 'load', return_value=(self.files, self.chunks))
        ctx.start()
        self.addCleanup(ctx.stop)

    def test_cached_patch_repairs_files_database_and_marker(self):
        with patch.object(recovery, 'docker', side_effect=AssertionError('network not expected')):
            recovery.repair(self.lab)
        self.assertEqual((self.install / 'client.exe').read_bytes(), self.new)
        self.assertEqual((self.meta / 'Riot Client.ok').read_bytes(), self.marker)
        with sqlite3.connect(self.meta / 'Riot Client.db') as db:
            self.assertEqual(db.execute('SELECT size FROM files').fetchone()[0], len(self.new))
            self.assertEqual(db.execute('SELECT id FROM chunks').fetchone()[0] & ((1 << 64) - 1), self.cid)
        backups = list((self.lab / 'production/backups').glob('*/client/client.exe'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), self.old)

    def test_bad_checksum_and_unavailable_download_preserve_install(self):
        (self.meta / 'Update/1.bundle').write_bytes(b'invalid bundle')
        with patch.object(recovery, 'docker', side_effect=RuntimeError('offline')):
            with self.assertRaises(RuntimeError):
                recovery.repair(self.lab)
        self.assertEqual((self.install / 'client.exe').read_bytes(), self.old)
        self.assertFalse((self.meta / 'Riot Client.ok').exists())

    def test_unknown_database_layout_preserves_files_and_marker(self):
        with sqlite3.connect(self.meta / 'Riot Client.db') as db:
            db.execute("UPDATE files SET path='unexpected.exe'")
        with self.assertRaisesRegex(ValueError, 'file-set change'):
            recovery.repair(self.lab)
        self.assertEqual((self.install / 'client.exe').read_bytes(), self.old)
        self.assertFalse((self.meta / 'Riot Client.ok').exists())

    def prepare_addition(self):
        self.files.append(('new.dll', len(self.new), [self.cid]))
        with sqlite3.connect(self.meta / 'Riot Client.db') as db:
            ident = recovery.path_id('client.exe')
            db.execute('UPDATE files SET path_id=? WHERE path_id=1', (ident,))
            db.execute('UPDATE chunks SET path_id=? WHERE path_id=1', (ident,))

    def test_additive_release_repairs_new_file_and_database(self):
        self.prepare_addition()
        with patch.object(recovery, 'docker', side_effect=AssertionError('network not expected')):
            recovery.repair(self.lab)
        self.assertEqual((self.install / 'new.dll').read_bytes(), self.new)
        self.assertEqual((self.meta / 'Riot Client.ok').read_bytes(), self.marker)
        with sqlite3.connect(self.meta / 'Riot Client.db') as db:
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
            self.assertEqual(db.execute('SELECT path_id,size,chunking_version FROM files WHERE path=?',
                                        ('new.dll',)).fetchone(),
                             (recovery.path_id('new.dll'), len(self.new), 4))
            self.assertEqual(db.execute('SELECT id FROM chunks WHERE path_id=?',
                                        (recovery.path_id('new.dll'),)).fetchone()[0] & ((1 << 64) - 1), self.cid)
        backup = next((self.lab / 'production/backups').glob('*/metadata/Riot Client.db'))
        with sqlite3.connect(backup) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM files').fetchone()[0], 1)

    def test_addition_rejects_unrecognized_path_identity(self):
        self.files.append(('new.dll', len(self.new), [self.cid]))
        with self.assertRaisesRegex(ValueError, 'path identity'):
            recovery.repair(self.lab)
        self.assertEqual((self.install / 'client.exe').read_bytes(), self.old)
        self.assertFalse((self.install / 'new.dll').exists())
        self.assertFalse((self.meta / 'Riot Client.ok').exists())

    def test_addition_rejects_unrecognized_metadata(self):
        self.prepare_addition()
        with sqlite3.connect(self.meta / 'Riot Client.db') as db:
            db.execute('UPDATE files SET chunking_version=99')
        with self.assertRaisesRegex(ValueError, 'file metadata'):
            recovery.repair(self.lab)
        self.assertEqual((self.install / 'client.exe').read_bytes(), self.old)
        self.assertFalse((self.install / 'new.dll').exists())
        self.assertFalse((self.meta / 'Riot Client.ok').exists())

    def test_addition_failed_download_preserves_database_and_files(self):
        self.prepare_addition()
        (self.meta / 'Update/1.bundle').write_bytes(b'invalid bundle')
        with patch.object(recovery, 'docker', side_effect=RuntimeError('offline')):
            with self.assertRaises(RuntimeError):
                recovery.repair(self.lab)
        with sqlite3.connect(self.meta / 'Riot Client.db') as db:
            self.assertEqual(db.execute('SELECT count(*) FROM files').fetchone()[0], 1)
        self.assertEqual((self.install / 'client.exe').read_bytes(), self.old)
        self.assertFalse((self.install / 'new.dll').exists())
        self.assertFalse((self.meta / 'Riot Client.ok').exists())

    def test_other_startup_failures_do_not_trigger_repair(self):
        with patch.object(recovery, 'docker', side_effect=AssertionError('must not restart')):
            recovery.main()

    def test_completed_update_does_not_touch_runtime(self):
        (self.meta / 'Riot Client.ok').write_bytes(self.marker)
        with patch.object(recovery, 'docker', side_effect=AssertionError('must not restart')):
            recovery.main()

    def test_download_resumes_partial_206_without_repeating_bytes(self):
        ranges = []
        def transfer(*args, **kwargs):
            ranges.append(args[args.index('--range') + 1])
            dest = Path(args[args.index('--output') + 1])
            dest.write_bytes(b'abc' if len(ranges) == 1 else b'def')
            return SimpleNamespace(returncode=28 if len(ranges) == 1 else 0, stdout='206')
        with patch.object(recovery, 'docker', side_effect=transfer):
            self.assertEqual(recovery.download_range(1, 10, 16, self.lab / 'cache'), b'abcdef')
        self.assertEqual(ranges, ['10-15', '13-15'])
        with patch.object(recovery, 'docker', side_effect=AssertionError('already cached')):
            self.assertEqual(recovery.download_range(1, 10, 16, self.lab / 'cache'), b'abcdef')

    def test_download_rejects_server_ignoring_range(self):
        def transfer(*args, **kwargs):
            Path(args[args.index('--output') + 1]).write_bytes(b'abcdef')
            return SimpleNamespace(returncode=0, stdout='200')
        with patch.object(recovery, 'docker', side_effect=transfer):
            with self.assertRaisesRegex(RuntimeError, 'partial progress retained'):
                recovery.download_range(1, 10, 16, self.lab / 'cache')
        self.assertFalse(list((self.lab / 'cache').glob('*.range')))

    def test_cancelled_download_does_not_start_network_work(self):
        cancelled = threading.Event()
        cancelled.set()
        with patch.object(recovery, 'docker', side_effect=AssertionError('cancelled')):
            with self.assertRaisesRegex(RuntimeError, 'cancelled'):
                recovery.download_range(1, 10, 16, self.lab / 'cache', cancelled)


if __name__ == '__main__':
    unittest.main()
