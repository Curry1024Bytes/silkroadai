"""Authoritative studio documents in PostgreSQL, immutable media in private COS."""

import base64
import hashlib
from pathlib import PurePosixPath

from gateway import instance_key
from object_store import MAX_ENTRIES, SHA256, require, validate_relative_path


MEDIA = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif', '.heic', '.tiff',
         '.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.mp3', '.wav', '.ogg', '.m4a',
         '.flac', '.aac', '.opus', '.bin', '.zip'}


def digest(content):
    return hashlib.sha256(content).hexdigest()


def document_path(value):
    path = validate_relative_path(value)
    require(path.parts[0] in ('workspaces', 'mediaTasks', 'assets', 'memories') or value in ('settings.json', 'AGENTS.md'), 'invalid_root')
    return path


def identity(row):
    return row['id'], row['tenant_id'], row['user_id']


class SharedStore:
    def __init__(self, connect, storage, node):
        self.connect = connect
        self.storage = storage
        self.node = node

    def workspace(self, db, key, lock=False):
        row = db.execute('''
            SELECT w.* FROM toonflow_workspaces w JOIN toonflow_worker_nodes n ON w.node_id=n.id
            WHERE w.instance_key=%s AND w.node_id=%s AND w.state='ready' AND w.shared_revision IS NOT NULL
                AND n.shared_runtime AND n.state IN ('active', 'draining')
            ''' + (' FOR UPDATE OF w' if lock else ''), (instance_key(key), self.node)).fetchone()
        require(row is not None, 'unknown_workspace')
        return row

    def open(self, key):
        with self.connect() as db:
            db.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
            row = self.workspace(db, key)
            entries = db.execute('''
                SELECT path, kind, size, sha256, content, mtime_ms FROM toonflow_shared_entries
                WHERE workspace_id=%s AND tenant_id=%s AND user_id=%s ORDER BY path
                ''', identity(row)).fetchall()
            for entry in entries:
                if entry['content'] is not None:
                    entry['content'] = base64.b64encode(entry['content']).decode('ascii')
            return {'revision': row['shared_revision'], 'quota': row['storage_quota_bytes'], 'entries': entries}

    def media_key(self, row, sha):
        # Outside the old snapshot GC namespace, still under the worker's bounded CAM prefix.
        require(SHA256.fullmatch(sha), 'invalid_digest')
        return f"{self.storage.prefix}/shared/{row['id'].hex}/{sha}"

    def read(self, key, sha):
        with self.connect() as db:
            row = self.workspace(db, key)
            entry = db.execute('''SELECT size FROM toonflow_shared_entries
                WHERE workspace_id=%s AND tenant_id=%s AND user_id=%s AND kind='media' AND sha256=%s LIMIT 1''',
                               (*identity(row), sha)).fetchone()
            require(entry is not None, 'unknown_media')
        value = self.storage.get_bytes(self.media_key(row, sha), entry['size'])
        require(value is not None and len(value) == entry['size'] and digest(value) == sha, 'corrupt_media')
        return value

    def sign_media(self, key, path, sha):
        path = str(document_path(path))
        require(SHA256.fullmatch(sha), 'invalid_digest')
        require(
            PurePosixPath(path).suffix.lower()
            in {
                '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif', '.heic', '.tiff',
                '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus', '.webm',
            },
            'invalid_media_reference',
        )
        with self.connect() as db:
            row = self.workspace(db, key)
            entry = db.execute('''SELECT kind, size, sha256 FROM toonflow_shared_entries
                WHERE workspace_id=%s AND tenant_id=%s AND user_id=%s AND path=%s''',
                               (*identity(row), path)).fetchone()
            require(entry is not None and entry['kind'] == 'media' and entry['sha256'] == sha,
                    'unknown_media')
            require(0 < entry['size'] <= 100 * 1024**2, 'invalid_media_reference')
            object_key = self.media_key(row, entry['sha256'])
        url = self.storage.backend.presign_get(object_key)
        require(isinstance(url, str) and url.startswith('https://') and len(url) <= 8192,
                'storage_sign_failed')
        return {'url': url}

    def prepare(self, row, item, media=None):
        path = document_path(item['path'])
        modified = item['mtime_ms']
        require(type(modified) is int, 'invalid_time')
        body = item.get('content')
        if item.get('kind') == 'media':
            # A digest is a reference only within this workspace's current revision.
            sha = item['sha256']
            require(body is None and len(path.parts) > 1 and media is not None and sha in media, 'unknown_media')
            kind, size = 'media', media[sha]
            require(path.suffix.lower() in MEDIA or size > 16 * 1024**2, 'invalid_media_reference')
        elif body is None:
            require(item.get('kind') == 'directory' and str(path) not in ('settings.json', 'AGENTS.md'), 'invalid_directory')
            kind, size, sha = 'directory', 0, None
        else:
            require(len(path.parts) > 1 or path.name in ('settings.json', 'AGENTS.md'), 'invalid_file')
            if isinstance(body, str):
                body = base64.b64decode(body, validate=True)
            size, sha = len(body), digest(body)
            kind = 'media' if path.suffix.lower() in MEDIA or size > 16 * 1024**2 else 'document'
            require(size <= row['storage_quota_bytes'], 'quota_exceeded')
        return {'path': str(path), 'kind': kind, 'sha256': sha, 'size': size, 'mtime_ms': modified, 'content': body}

    def publish_media(self, row, entries):
        for entry in entries:
            if entry['kind'] == 'media' and entry['content'] is not None:
                self.storage.create_bytes(self.media_key(row, entry['sha256']), entry['content'], entry['size'])
                entry['content'] = None

    def index(self, db, row):
        return {item['path']: item for item in db.execute('''SELECT path, kind, size, sha256 FROM toonflow_shared_entries
            WHERE workspace_id=%s AND tenant_id=%s AND user_id=%s''', identity(row))}

    @staticmethod
    def check_tree(row, index):
        require(len(index) <= MAX_ENTRIES, 'too_many_files')
        used = sum(entry['size'] for entry in index.values())
        require(used <= row['storage_quota_bytes'], 'quota_exceeded')
        for name in index:
            parent = PurePosixPath(name).parent
            require(str(parent) == '.' or index.get(str(parent), {}).get('kind') == 'directory', 'missing_parent')
        return used

    @staticmethod
    def save(db, row, changes, removed, used):
        with db.cursor() as cursor:
            cursor.executemany('''DELETE FROM toonflow_shared_entries
                WHERE workspace_id=%s AND tenant_id=%s AND user_id=%s AND path_hash=%s AND path=%s''',
                [(*identity(row), digest(path.encode()), path) for path in removed])
            cursor.executemany('''INSERT INTO toonflow_shared_entries AS e
                (workspace_id,tenant_id,user_id,path_hash,path,kind,size,sha256,content,mtime_ms)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (workspace_id,path_hash) DO UPDATE SET kind=excluded.kind, size=excluded.size,
                    sha256=excluded.sha256,content=excluded.content,mtime_ms=excluded.mtime_ms
                WHERE e.tenant_id=excluded.tenant_id AND e.user_id=excluded.user_id AND e.path=excluded.path''',
                [(*identity(row), digest(item['path'].encode()), item['path'], item['kind'], item['size'],
                  item['sha256'], item['content'], item['mtime_ms']) for item in changes])
        return db.execute('''UPDATE toonflow_workspaces SET shared_revision=shared_revision+1,
            storage_used_bytes=%s, last_activity_at=now(), updated_at=now()
            WHERE id=%s AND tenant_id=%s AND user_id=%s RETURNING shared_revision''',
            (used, *identity(row))).fetchone()['shared_revision']

    def commit(self, key, revision, changes, removed):
        with self.connect() as db:
            row = self.workspace(db, key)
            require(row['shared_revision'] == revision, 'stale_revision')
            index = self.index(db, row)
        media = {item['sha256']: item['size'] for item in index.values() if item['kind'] == 'media'}
        for path in removed:
            require(index.pop(str(document_path(path)), None) is not None, 'unknown_file')
        prepared = [self.prepare(row, entry, media) for entry in changes]
        require(len({entry['path'] for entry in prepared}) == len(prepared), 'duplicate_path')
        index.update((entry['path'], entry) for entry in prepared)
        used = self.check_tree(row, index)
        # COS has no transaction with PostgreSQL. Only publish verified hashes, never
        # hold a DB row lock while uploading, and recheck the fence at commit time.
        self.publish_media(row, prepared)
        with self.connect() as db:
            current = self.workspace(db, key, lock=True)
            require(identity(current) == identity(row) and current['shared_revision'] == revision, 'stale_revision')
            require(used <= current['storage_quota_bytes'], 'quota_exceeded')
            return {'revision': self.save(db, current, prepared, removed, used),
                    'media': [(path, entry['sha256']) for path, entry in index.items() if entry['kind'] == 'media']}
