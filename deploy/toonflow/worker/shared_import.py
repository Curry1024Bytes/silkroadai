"""Offline, idempotent conversion of a pinned object workspace into shared storage."""
import json
import re
from pathlib import PurePosixPath

from gateway import instance_key
from object_store import require
from shared_store import identity, digest


def source(db, key, lock=False):
    row = db.execute('SELECT * FROM toonflow_workspaces WHERE instance_key=%s' + (' FOR UPDATE' if lock else ''),
                     (instance_key(key),)).fetchone()
    require(row is not None and not key.startswith('u'), 'invalid_workspace')
    if row['shared_revision'] is not None:
        return row
    require(row['state'] == 'stopped' and row['storage_mode'] == 'object' and row['object_snapshot']
            and not row['cache_present'] and not any(row[name] for name in (
                'active_operations', 'active_tasks', 'runtime_active_operations', 'runtime_active_tasks')),
            'workspace_not_stopped')
    require(not db.execute('''SELECT 1 FROM toonflow_workspace_operations WHERE workspace_id=%s
                AND state IN ('claimed','pending')''', (row['id'],)).fetchone(), 'operation_pending')
    return row


def import_workspace(store, key):
    with store.connect() as db:
        row = source(db, key)
        if row['shared_revision'] is not None:
            require(str(row['node_id']) == store.node, 'wrong_node')
            return
    record = {'workspaceId': str(row['id']), 'instanceKey': key, 'generation': row['generation']}
    storage = store.storage
    manifest = storage.load_manifest(record, row['storage_quota_bytes'], row['object_snapshot'])
    require(manifest and manifest['nodeId'] == str(row['node_id']), 'invalid_source')
    root = f'/app/data/shared/{key}/workspaces'
    entries = {}
    task_folders = {}
    directories = {entry['path']: entry['mtimeNs'] // 1000000 for entry in manifest['directories']}
    for entry in sorted(manifest['files'], key=lambda item: not item['path'].endswith('.json')):
        path = entry['path']
        if path.split('/')[0] not in ('workspaces', 'assets', 'mediaTasks', 'settings.json', 'memories', 'AGENTS.md'):
            continue  # Host plugins and binaries stay in the pinned snapshot.
        content = storage.get_bytes(f"{storage.base_key(record)}/blobs/{entry['sha256']}", entry['size'])
        require(content is not None and len(content) == entry['size'] and digest(content) == entry['sha256'],
                'storage_blob_checksum')
        if path == 'settings.json':
            settings = json.loads(content).get('settings', {})
            safe = {field: settings[field] for field in ('stores', 'ui', 'general', 'privacy', 'mediaCostReminders', 'helloCompleted') if field in settings}
            preferences = settings.get('personalization')
            if isinstance(preferences, dict) and preferences.get('memoryEnabled') is False:
                safe['personalization'] = {'memoryEnabled': False}
            content = json.dumps(safe, ensure_ascii=False).replace('/app/data/workspaces', root).encode()
        elif re.fullmatch(r'mediaTasks/workspace[a-f0-9]{64}/task[a-f0-9]{32}\.json', path):
            task = json.loads(content)
            cwd = task['cwd']
            folder = path.split('/')[1]
            require(PurePosixPath(cwd).is_relative_to('/app/data/workspaces') and '..' not in PurePosixPath(cwd).parts
                    and folder == 'workspace' + digest(cwd.encode()), 'invalid_task_owner')
            task['cwd'] = root + cwd[len('/app/data/workspaces'):]
            task_folders[folder] = 'workspace' + digest(task['cwd'].encode())
            content = json.dumps(task, ensure_ascii=False, separators=(',', ':')).encode()
        if path.startswith('mediaTasks/'):
            parts = path.split('/')
            require(parts[1] in task_folders, 'missing_task_owner')
            parts[1] = task_folders[parts[1]]
            path = '/'.join(parts)
        value = store.prepare(row, {'path': path, 'mtime_ms': entry['mtimeNs'] // 1000000, 'content': content})
        store.publish_media(row, [value])
        entries[path] = value
    for path in directories:
        if path.startswith(('workspaces/', 'assets/')) or path in ('workspaces', 'assets'):
            entries[path] = store.prepare(row, {'path': path, 'kind': 'directory', 'mtime_ms': directories[path]})
    for name in list(entries):
        for parent in PurePosixPath(name).parents:
            path = str(parent)
            if path != '.' and path not in entries:
                entries[path] = store.prepare(row, {'path': path, 'kind': 'directory', 'mtime_ms': 0})
    used = store.check_tree(row, entries)
    with store.connect() as db:
        policy = db.execute("SELECT * FROM toonflow_resource_policies WHERE id='global' FOR UPDATE").fetchone()
        current = source(db, key, lock=True)
        require(current == row and not store.index(db, row), 'source_changed')
        require(policy and db.execute('''SELECT 1 FROM toonflow_worker_nodes WHERE id=%s AND shared_runtime
                    AND state='active' AND storage_mode='object' AND heartbeat_at > now() - %s * interval '1 second' ''',
                    (store.node, policy['heartbeat_timeout_seconds'])).fetchone(), 'shared_node_unavailable')
        db.execute('''UPDATE toonflow_workspaces SET node_id=%s, state='ready', shared_revision=0,
                   cache_present=true, cache_used_bytes=0, runtime_reported_at=NULL, last_error_code=NULL
                   WHERE id=%s AND tenant_id=%s AND user_id=%s''', (store.node, *identity(row)))
        store.save(db, row, list(entries.values()), [], used)
