#!/usr/bin/env python3
"""Recover the observed Wine updater failure; run on the host, never bypass egress isolation."""
from pathlib import Path
import concurrent.futures
import ctypes
import ctypes.util
import fcntl
import json
import os
import shutil
import signal
import shlex
import sqlite3
import struct
import subprocess
import threading
import time

import blake3
import zstandard
from riotManifest import load

ROOT = Path(__file__).resolve().parents[1]
LAB = Path(os.environ.get('ROTATIONS_LAB_ROOT', ROOT.parent.parent)).resolve()
META = LAB / 'wine/prefix/drive_c/ProgramData/Riot Games/Metadata/Riot Client'
INSTALL = LAB / 'wine/prefix/drive_c/Riot Games/Riot Client'
CONTAINER = 'rotations-ingestion-production'


def path_id(name):
    """Riot's path IDs are signed XXH64 of the case-preserved UTF-8 path."""
    library = ctypes.util.find_library('xxhash')
    if library is None:
        raise ValueError('Adding Riot files requires the system libxxhash library')
    xxhash = ctypes.CDLL(library)
    xxhash.XXH64.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint64]
    xxhash.XXH64.restype = ctypes.c_uint64
    data = name.encode('utf-8')
    value = xxhash.XXH64(data, len(data), 0)
    return value if value < (1 << 63) else value - (1 << 64)


def database_plan(files):
    names = {name for name, _, _ in files}
    if len(names) != len(files):
        raise ValueError('Duplicate manifest paths')
    with sqlite3.connect(f'file:{META / "Riot Client.db"}?mode=ro', uri=True) as db:
        rows = dict(db.execute('SELECT path, path_id FROM files'))
        # Additive releases are supported. Removals still require manual review.
        if not rows or set(rows) - names:
            raise ValueError('Unsupported patch database file-set change')
        additions = names - rows.keys()
        template = None
        if additions:
            if any(path_id(name) != ident for name, ident in rows.items()):
                raise ValueError('Unsupported patch database path identity')
            templates = db.execute('SELECT DISTINCT permissions, symlink, chunking_version, '
                                   'min_chunk_size, chunk_size, max_chunk_size, type FROM files').fetchall()
            if templates != [(0, '', 4, 65536, 262144, 8388608, 0)]:
                raise ValueError('Unsupported patch database file metadata')
            template = templates[0]
            added_ids = {name: path_id(name) for name in additions}
            if (0 in added_ids.values() or len(set(added_ids.values())) != len(added_ids)
                    or set(added_ids.values()) & set(rows.values())):
                raise ValueError('Patch database path identity collision')
        return rows, template


def docker(*args, check=True):
    return subprocess.run(['sg', 'docker', '-c', shlex.join(['docker', *args])],
                          check=check, capture_output=True, text=True, timeout=110)


def download_range(bid, start, end, cache, cancelled=None):
    """Keep bounded partial CDN transfers across retries and recovery attempts."""
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    dest = cache / f'{bid:016X}-{start}-{end}.range'
    if dest.exists() and dest.stat().st_size > end - start:
        dest.unlink()
    domains = ['ks-foundation.secure.dyn.riotcdn.net', 'lol.dyn.riotcdn.net', 'lol.secure.dyn.riotcdn.net']
    domain_index = 0
    for attempt in range(18):
        if cancelled is not None and cancelled.is_set():
            raise RuntimeError('Patch download cancelled; partial progress retained')
        have = dest.stat().st_size if dest.exists() else 0
        if have == end - start:
            return dest.read_bytes()
        fragment = dest.with_suffix('.part')
        fragment.unlink(missing_ok=True)
        domain = domains[domain_index % len(domains)]
        result = docker('exec', '--user', '1000:1000', CONTAINER, 'curl',
                        '--silent', '--show-error', '--fail', '--proto', '=https',
                        '--connect-timeout', '10', '--max-time', '15',
                        '--range', f'{start + have}-{end - 1}', '--output', str(fragment),
                        '--write-out', '%{http_code}',
                        f'https://{domain}/channels/public/bundles/{bid:016X}.bundle', check=False)
        # Only append a real partial-content response. CDN error pages and
        # servers ignoring Range must never contaminate a resumable transfer.
        appended = False
        if result.returncode in (0, 28) and result.stdout.strip() == '206' and fragment.exists():
            size = fragment.stat().st_size
            if 0 < size <= end - start - have:
                with dest.open('ab') as target, fragment.open('rb') as source:
                    shutil.copyfileobj(source, target)
                appended = True
        fragment.unlink(missing_ok=True)
        if not appended:
            domain_index += 1
    if dest.exists() and dest.stat().st_size == end - start:
        return dest.read_bytes()
    raise RuntimeError(f'Official patch download failed: {bid:016X}; partial progress retained')


def main():
    if (META / 'Riot Client.ok').exists():
        return
    wine_user = os.environ.get('WINE_USER') or os.environ.get('USER', '')
    logs = LAB / 'wine/prefix/drive_c/users' / wine_user / 'AppData/Local/Riot Games/Riot Client/Logs/Launcher'
    newest = max(logs.glob('*.log'), key=lambda p: p.stat().st_mtime, default=None)
    # Do not interfere with a normal updater or a different failure.
    if newest is None or time.time() - newest.stat().st_mtime > 600:
        return
    text = newest.read_text(errors='replace')
    if 'Failed getting path to current executable' not in text or 'File path could not be found in a mapped drive' not in text:
        return
    state = ROOT / 'data/run'
    state.mkdir(parents=True, exist_ok=True)
    with (state / 'riot-repair.lock').open('w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        if (META / 'Riot Client.ok').exists():
            return
        # Bound attempts if a CDN or manifest remains broken.
        last = state / 'riot-repair-attempt'
        if last.exists() and time.time() - last.stat().st_mtime < 1800:
            return
        last.touch()
        print('Recovering interrupted Riot update after verified Wine updater path failure.', flush=True)
        # Freeze only the Riot supervisor; keep the isolated tunnel available.
        docker('exec', CONTAINER, 'pkill', '-STOP', '-u', '1000', '-x', 'bash')
        try:
            docker('exec', '--user', '1000:1000', CONTAINER, 'env',
                   f'WINEPREFIX={LAB}/wine/prefix',
                   f'{LAB}/tools/wine-11.18-staging-amd64-wow64/bin/wineserver', '-k', check=False)
            repair(state)
        finally:
            # Restore process supervision on both success and failure.
            docker('restart', CONTAINER)


def repair(state):
    stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    stage = LAB / 'tmp' / f'riot-recovery-{stamp}'
    stage.mkdir(mode=0o700, parents=True)
    manifest = (META / 'Riot Client.manifest').read_bytes()
    marker = (META / 'Update/keystone.ok').read_bytes()
    if not marker.decode().strip().startswith('https://ks-foundation.secure.dyn.riotcdn.net/channels/public/releases/'):
        raise ValueError('Unexpected Riot completion marker')
    (stage / 'manifest').write_bytes(manifest)
    files, chunks = load(stage / 'manifest')
    if not files:
        raise ValueError('Empty Riot manifest')
    original_rows, added_template = database_plan(files)
    blocks, bad = {}, []

    def valid(cid, blob):
        return len(blob) == chunks[cid][3] and int.from_bytes(blake3.blake3(blob).digest()[:8], 'little') == cid

    for name, size, ids in files:
        if Path(name).is_absolute() or '..' in Path(name).parts or (INSTALL / name).is_symlink():
            raise ValueError('Unsafe manifest path')
        if sum(chunks[c][3] for c in ids) != size:
            raise ValueError('Invalid manifest file length')
        p = INSTALL / name
        data = p.read_bytes() if p.exists() else b''
        off, ok = 0, len(data) == size
        for cid in ids:
            length = chunks[cid][3]
            part = data[off:off + length]
            off += length
            if valid(cid, part):
                blocks[cid] = part
            else:
                ok = False
        if not ok:
            bad.append(name)
    needed = {cid for name, size, ids in files if name in bad for cid in ids}
    decoder = zstandard.ZstdDecompressor()
    # Riot's own bundle index can contain chunks under a different bundle ID.
    for p in (META / 'Update').glob('*.bundle'):
        data = p.read_bytes()
        if len(data) < 20:
            continue
        _, count, _, magic = struct.unpack('<QII4s', data[-20:])
        if magic != b'RBUN' or count * 16 + 20 > len(data):
            continue
        table, off = data[-20 - count * 16:-20], 0
        for i in range(count):
            cid, length, compressed = struct.unpack_from('<QII', table, i * 16)
            if cid in needed and cid not in blocks:
                try:
                    part = decoder.decompress(data[off:off + compressed], max_output_size=length)
                except zstandard.ZstdError:
                    part = b''
                if valid(cid, part):
                    blocks[cid] = part
            off += compressed
    groups = {}
    for cid in needed - blocks.keys():
        groups.setdefault(chunks[cid][0], []).append(cid)
    print(f'Repair plan: {len(bad)} files, {len(files) - len(original_rows)} additions, '
          f'{len(groups)} official bundle downloads after cached chunk verification.', flush=True)

    cancelled = threading.Event()

    def fetch(item):
        bid, ids = item
        start = min(chunks[c][1] for c in ids)
        end = max(chunks[c][1] + chunks[c][2] for c in ids)
        cache = LAB / 'tmp/riot-download-cache' / blake3.blake3(manifest).hexdigest()
        data = download_range(bid, start, end, cache, cancelled)
        if len(data) != end - start:
            raise ValueError('Truncated patch download')
        zstd = zstandard.ZstdDecompressor()
        for cid in ids:
            _, off, compressed, length = chunks[cid]
            part = zstd.decompress(data[off - start:off - start + compressed], max_output_size=length)
            if not valid(cid, part):
                (cache / f'{bid:016X}-{start}-{end}.range').unlink(missing_ok=True)
                raise ValueError('Patch checksum mismatch')
            blocks[cid] = part
        print(f'Official bundle {bid:016X}: {len(ids)} chunks verified.', flush=True)

    pool = concurrent.futures.ThreadPoolExecutor(max_workers=3)
    try:
        list(pool.map(fetch, groups.items()))
    except BaseException:
        cancelled.set()
        raise
    finally:
        # Let bounded active transfers finish, cancel queued work, and return
        # control to main() so its finally block always restarts supervision.
        pool.shutdown(wait=True, cancel_futures=True)
    print('All required chunks verified; staging replacements before backup.', flush=True)
    for name, size, ids in files:
        if name not in bad:
            continue
        data = b''.join(blocks[c] for c in ids)
        if len(data) != size:
            raise ValueError('Incorrect repaired file size')
        dest = stage / 'verified' / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
    if (META / 'Riot Client.manifest').read_bytes() != manifest or (META / 'Update/keystone.ok').read_bytes() != marker:
        raise ValueError('Update metadata changed during repair')
    backup = LAB / 'production/backups' / f'riot-recovery-{stamp}'
    backup.mkdir(mode=0o700, parents=True)
    shutil.copytree(META, backup / 'metadata')
    for name in bad:
        installed = INSTALL / name
        if installed.exists():
            saved = backup / 'client' / name
            saved.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(installed, saved)
        installed.parent.mkdir(parents=True, exist_ok=True)
        tmp = installed.with_name(installed.name + '.repair')
        shutil.copy2(stage / 'verified' / name, tmp)
        with tmp.open('rb') as f:
            os.fsync(f.fileno())
        os.replace(tmp, installed)
    # Verify every installed file again before publishing the completion marker.
    for name, size, ids in files:
        data, off = (INSTALL / name).read_bytes(), 0
        if len(data) != size:
            raise ValueError('Installed file size mismatch')
        for cid in ids:
            length = chunks[cid][3]
            if not valid(cid, data[off:off + length]):
                raise ValueError('Installed file checksum mismatch')
            off += length
    # Riot validates the installation against its SQLite chunk map as well as
    # the manifest. The interrupted updater leaves that map at the old release.
    with sqlite3.connect(META / 'Riot Client.db') as db:
        db.execute('PRAGMA foreign_keys = ON')
        rows = dict(db.execute('SELECT path, path_id FROM files'))
        if rows != original_rows:
            raise ValueError('Patch database changed during repair')
        for name, size, ids in files:
            ident = rows.get(name)
            timestamp = (INSTALL / name).stat().st_mtime_ns // 100 + 116444736000000000
            if ident is None:
                ident = path_id(name)
                db.execute('INSERT INTO files(path_id,path,size,timestamp,permissions,symlink,chunking_version,'
                           'min_chunk_size,chunk_size,max_chunk_size,type) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                           (ident, name, size, timestamp, *added_template))
            else:
                db.execute('UPDATE files SET size=?, timestamp=? WHERE path_id=?', (size, timestamp, ident))
            db.execute('DELETE FROM chunks WHERE path_id=?', (ident,))
            off = 0
            for cid in ids:
                length = chunks[cid][3]
                signed_id = cid if cid < (1 << 63) else cid - (1 << 64)
                db.execute('INSERT INTO chunks(path_id, offset, id, size) VALUES (?, ?, ?, ?)',
                           (ident, off, signed_id, length))
                off += length
    tmp = META / 'Riot Client.ok.repair' 
    with tmp.open('wb') as f:
        f.write(marker)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, META / 'Riot Client.ok')
    (stage / 'result.json').write_text(json.dumps({'repaired': bad, 'backup': str(backup)}, indent=2))
    print(f'Riot update verified; repaired {len(bad)} files. Backup: {backup}', flush=True)


if __name__ == '__main__':
    def terminate(signum, frame):
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, terminate)
    main()
