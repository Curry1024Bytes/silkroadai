"""Shared studio integration. Use only a disposable, migrated PostgreSQL database."""
import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from gateway import render
from object_store import StorageError, WorkspaceStorage
from runtime import WorkerError, verified_image_revision
from shared_service import check_container
from shared_import import import_workspace
from shared_store import SharedStore, digest, document_path
from test_object_store import MemoryBackend, PREFIX
from test_worker import configuration


class SharedGatewayTests(unittest.TestCase):
    def test_shared_gateway(self):
        config = dict(configuration(), sharedRuntime=True)
        rendered = render(config, 'x' * 43, [])
        self.assertIn('proxy_set_header X-Llmroute-Workspace $toonflow_shared_key;', rendered)
        self.assertIn('/shared/studio.sock:', rendered)
        self.assertIn('/shared/model-api.sock;', rendered)
        self.assertIn('/models/$studio_scope/$studio_resource$is_args$args', rendered)
        self.assertNotIn('toonflow_worker', rendered)
        with self.assertRaisesRegex(ValueError, 'shared_node_cannot_host_volumes'):
            render(config, 'x' * 43, ['w' + 'a' * 32])

    def test_shared_container_must_match_verified_image_and_mounts(self):
        revision = 'f' * 40
        config = dict(configuration(), image='llmroute/toonflow:v2.0.12-hosted-' + revision,
                      imageId='sha256:' + 'c' * 64)
        image = {'Id': config['imageId'], 'Os': 'linux', 'Architecture': 'amd64',
                 'Config': {'Labels': {'org.llmroute.integration.revision': revision}}}
        with patch('runtime.run', return_value=json.dumps([image])):
            self.assertEqual(verified_image_revision(config), revision)
        with patch('runtime.run', return_value=json.dumps([dict(image, Architecture='arm64')])):
            with self.assertRaisesRegex(WorkerError, 'image_architecture'):
                verified_image_revision(config)
        container = {'State': {'Running': True}, 'Image': config['imageId'],
                     'Config': {'User': '1000:1000', 'Env': ['TOONFLOW_SHARED_RUNTIME=true']},
                     'HostConfig': {'NetworkMode': 'none', 'ReadonlyRootfs': True},
                     'Mounts': [{'Type': 'bind', 'Source': '/data/toonflow/cache', 'Destination': '/app/data'},
                                {'Type': 'bind', 'Source': '/data/toonflow/shared', 'Destination': '/run/toonflow'}]}
        with patch('shared_service.run', return_value=json.dumps([container])):
            check_container(config)
        for changed in [dict(container, Image='old'), dict(container, Mounts=[])]:
            with patch('shared_service.run', return_value=json.dumps([changed])):
                with self.assertRaises(StorageError):
                    check_container(config)

    def test_document_roots_and_quota(self):
        for path in ['../workspaces', 'workspaces/../example', '/workspaces', 'plugins/evil', 'settings.json.tmp']:
            with self.assertRaises(StorageError):
                document_path(path)
        with self.assertRaisesRegex(StorageError, 'missing_parent'):
            SharedStore.check_tree({'storage_quota_bytes': 10}, {'assets/x': {'size': 1}})
        with self.assertRaisesRegex(StorageError, 'quota_exceeded'):
            SharedStore.check_tree({'storage_quota_bytes': 10}, {'assets': {'size': 11}})


class SharedMediaSigningTests(unittest.TestCase):
    def make_store(self, *, entry=None, workspace=True):
        workspace_id, tenant_id, user_id = uuid4(), uuid4(), uuid4()
        row = {'id': workspace_id, 'tenant_id': tenant_id, 'user_id': user_id}
        self.entry_parameters = None

        class Result:
            def __init__(self, value):
                self.value = value

            def fetchone(self):
                return self.value

        class Database:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def execute(inner, query, parameters):
                if 'SELECT w.*' in query:
                    return Result(row if workspace else None)
                self.entry_parameters = parameters
                return Result(entry)

        backend = MemoryBackend()
        storage = type('Storage', (), {'prefix': PREFIX, 'backend': backend})()
        return SharedStore(Database, storage, str(uuid4())), row, backend

    def test_signs_only_a_current_workspace_media_record(self):
        content = b'GIF image bytes'
        sha = digest(content)
        entry = {'kind': 'media', 'size': len(content), 'sha256': sha}
        store, row, backend = self.make_store(entry=entry)

        signed = store.sign_media('w' + uuid4().hex, 'workspaces/story/frame.gif', sha)

        expected_key = f'{PREFIX}/shared/{row["id"].hex}/{sha}'
        self.assertIn(expected_key, signed['url'])
        self.assertIn('expires=900', signed['url'])
        self.assertEqual(self.entry_parameters, (row['id'], row['tenant_id'], row['user_id'], 'workspaces/story/frame.gif'))
        self.assertEqual(backend.created, [])

    def test_rejects_untrusted_or_unavailable_media_without_signing(self):
        sha = digest(b'image')
        store, _, backend = self.make_store(entry={'kind': 'media', 'size': 5, 'sha256': sha}, workspace=False)
        with self.assertRaisesRegex(StorageError, 'unknown_workspace'):
            store.sign_media('w' + uuid4().hex, 'workspaces/story/frame.png', sha)
        self.assertEqual(backend.created, [])

        store, _, backend = self.make_store(entry={'kind': 'document', 'size': 5, 'sha256': sha})
        with self.assertRaisesRegex(StorageError, 'invalid_media_reference'):
            store.sign_media('w' + uuid4().hex, 'settings.json', sha)
        with self.assertRaisesRegex(StorageError, 'invalid_digest'):
            store.sign_media('w' + uuid4().hex, 'workspaces/story/frame.png', 'invalid')
        with self.assertRaisesRegex(StorageError, 'unknown_media'):
            store.sign_media('w' + uuid4().hex, 'workspaces/story/frame.png', digest(b'foreign'))
        self.assertEqual(backend.created, [])


@unittest.skipUnless(os.getenv('STUDIO_STORAGE_TEST_DATABASE_URL'), 'requires an isolated PostgreSQL database')
class SharedStorageTests(unittest.TestCase):
    def connect(self):
        import psycopg
        from psycopg.rows import dict_row
        return psycopg.connect(os.environ['STUDIO_STORAGE_TEST_DATABASE_URL'], row_factory=dict_row)

    def setUp(self):
        self.node, self.legacy = str(uuid4()), str(uuid4())
        self.workspace = uuid4()
        self.key = 'w' + self.workspace.hex
        self.backend = MemoryBackend()
        self.storage = WorkspaceStorage(self.backend, PREFIX, self.legacy, owner=(os.getuid(), os.getgid()))
        self.store = SharedStore(self.connect, WorkspaceStorage(self.backend, PREFIX, self.node), self.node)
        self.record = {'workspaceId': str(self.workspace), 'instanceKey': self.key, 'generation': 1}
        self.quota = 1024 * 1024
        self.cwd = '/app/data/workspaces/中文项目'
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            project = root / 'workspaces' / '中文项目'
            project.mkdir(parents=True)
            (project / '画布.json').write_bytes(b'{}')
            (project / 'frame.png').write_bytes(b'image')
            task = root / 'mediaTasks' / ('workspace' + digest(self.cwd.encode()))
            task.mkdir(parents=True)
            (task / ('task' + 'b' * 32 + '.json')).write_text(json.dumps({'cwd': self.cwd}))
            settings = {'settings': {'ui': {'last': self.cwd}, 'customProviders': ['omitted']}}
            (root / 'settings.json').write_text(json.dumps(settings))
            snapshot = self.storage.snapshot(self.record, root, self.quota)
        self.tenant, self.user = uuid4(), uuid4()
        with self.connect() as db:
            db.execute('''INSERT INTO toonflow_resource_policies (id,enabled,storage_quota_bytes,cpu_millis,
                memory_bytes,max_running,disk_reserve_bytes,idle_timeout_seconds,heartbeat_timeout_seconds,updated_at)
                VALUES ('global',true,1073741824,500,1073741824,3,1073741824,900,60,now()) ON CONFLICT DO NOTHING''')
            for node in [self.node, self.legacy]:
                db.execute('''INSERT INTO toonflow_worker_nodes (id,name,private_origin,credential_hash,image_revision,
                    cpu_millis,disk_bytes,memory_bytes,max_running,updated_at,shared_runtime,storage_mode,state,heartbeat_at)
                    VALUES (%s,%s,%s,%s,repeat('a',40),2000,8589934592,2147483648,1,now(),%s,'object','active',now())''',
                    (node, node, 'https://' + node + '.test', digest(node.encode()), node == self.node))
            db.execute('INSERT INTO tenants(id,slug,brand_name,updated_at) VALUES (%s,%s,%s,now())',
                       (self.tenant, self.key, self.key))
            db.execute('INSERT INTO users(id,tenant_id,email,updated_at) VALUES (%s,%s,%s,now())',
                       (self.user, self.tenant, self.key + '@example.test'))
            db.execute('''INSERT INTO toonflow_workspaces(id,node_id,tenant_id,user_id,host,instance_key,
                storage_quota_bytes,cpu_millis,memory_bytes,updated_at,state,storage_mode,generation,cache_present,object_snapshot,object_stored_bytes)
                VALUES (%s,%s,%s,%s,%s,%s,%s,1000,1073741824,now(),'stopped','object',1,false,%s,%s)''',
                (self.workspace, self.legacy, self.tenant, self.user, self.key + '.test', self.key, self.quota, snapshot['sha256'], snapshot['usedBytes']))

    def test_offline_conversion_and_atomic_writes(self):
        import_workspace(self.store, self.key)
        import_workspace(self.store, self.key)
        data = self.store.open(self.key)
        self.assertEqual(data['revision'], 1)
        entries = {entry['path']: entry for entry in data['entries']}
        new_cwd = self.cwd.replace('/app/data/', '/app/data/shared/' + self.key + '/')
        from base64 import b64decode
        settings = json.loads(b64decode(entries['settings.json']['content']))
        self.assertEqual(settings, {'ui': {'last': new_cwd}})
        self.assertIn('workspaces/中文项目/画布.json', entries)
        self.assertIn('mediaTasks/workspace' + digest(new_cwd.encode()), entries)
        self.assertIsNone(entries['workspaces/中文项目/frame.png']['content'])
        self.assertEqual(self.store.read(self.key, digest(b'image')), b'image')
        with self.assertRaisesRegex(StorageError, 'unknown_media'):
            self.store.read(self.key, digest(b'{}'))
        with self.assertRaisesRegex(StorageError, 'unknown_workspace'):
            self.store.open('w' + uuid4().hex)
        item = {'path': 'workspaces/other.png', 'mtime_ms': 1, 'content': b'new'}
        with patch.object(self.backend, 'create', side_effect=StorageError('failed')):
            with self.assertRaisesRegex(StorageError, 'failed'):
                self.store.commit(self.key, 1, [item], ['settings.json'])
        self.assertEqual(self.store.open(self.key), data)
        with self.assertRaisesRegex(StorageError, 'quota_exceeded'):
            self.store.commit(self.key, 1, [dict(item, content=bytes(self.quota))], [])

        def commit(value):
            try:
                return self.store.commit(self.key, 1, [dict(item, content=value)], [])['revision']
            except StorageError as error:
                return str(error)
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertCountEqual(pool.map(commit, [b'one', b'two']), [2, 'stale_revision'])
        self.assertEqual(self.store.open(self.key)['revision'], 2)

    def test_media_reference_is_scoped_and_charged_even_when_source_is_removed(self):
        import_workspace(self.store, self.key)
        source = 'workspaces/中文项目/frame.png'
        change = {'path': 'workspaces/复制.png', 'kind': 'media', 'mtime_ms': 123, 'sha256': digest(b'image')}
        with self.assertRaisesRegex(StorageError, 'unknown_media'):
            self.store.commit(self.key, 1, [dict(change, sha256=digest(b'foreign'))], [])
        with self.assertRaisesRegex(StorageError, 'invalid_media_reference'):
            self.store.commit(self.key, 1, [dict(change, path='workspaces/test.json')], [])
        with self.connect() as db:
            db.execute('UPDATE toonflow_workspaces SET storage_quota_bytes=storage_used_bytes WHERE id=%s',
                       (self.workspace,))
        with self.assertRaisesRegex(StorageError, 'quota_exceeded'):
            self.store.commit(self.key, 1, [change], [])
        with patch.object(self.store.storage, 'create_bytes', side_effect=AssertionError('re-upload')):
            self.assertEqual(self.store.commit(self.key, 1, [change], [source])['media'],
                             [(change['path'], change['sha256'])])
        self.assertEqual(self.store.read(self.key, change['sha256']), b'image')
        entries = {entry['path']: entry for entry in self.store.open(self.key)['entries']}
        self.assertNotIn(source, entries)
        self.assertEqual(entries[change['path']]['size'], 5)

    def test_sign_media_requires_current_workspace_owned_media(self):
        import_workspace(self.store, self.key)
        sha = digest(b'image')
        signed = self.store.sign_media(self.key, 'workspaces/中文项目/frame.png', sha)
        self.assertIn('expires=900', signed['url'])
        audio_sha = digest(b'audio')
        audio = {'path': 'workspaces/中文项目/reference.wav', 'kind': 'media', 'size': 5, 'sha256': audio_sha,
                 'mtime_ms': 123}
        self.store.commit(self.key, 1, [audio], [])
        signed_audio = self.store.sign_media(self.key, audio['path'], audio_sha)
        self.assertIn('expires=900', signed_audio['url'])
        with self.assertRaisesRegex(StorageError, 'unknown_media'):
            self.store.sign_media(self.key, 'workspaces/中文项目/frame.png', digest(b'foreign'))
        with self.assertRaisesRegex(StorageError, 'invalid_media_reference'):
            self.store.sign_media(self.key, 'workspaces/中文项目/分镜.json', sha)
        with self.assertRaisesRegex(StorageError, 'unknown_workspace'):
            self.store.sign_media('w' + uuid4().hex, 'workspaces/中文项目/frame.png', sha)

    def test_reject_changed_or_corrupt_snapshot(self):
        blob = self.storage.base_key(self.record) + '/blobs/' + digest(b'image')
        self.backend.objects[blob] = b'xxxxx'
        with self.assertRaisesRegex(StorageError, 'storage_blob_checksum'):
            import_workspace(self.store, self.key)
        self.backend.objects[blob] = b'image'
        publish = self.store.publish_media

        def change_source(row, entries):
            with self.connect() as db:
                db.execute('UPDATE toonflow_workspaces SET generation=generation+1 WHERE id=%s', (self.workspace,))
            publish(row, entries)
        with patch.object(self.store, 'publish_media', side_effect=change_source):
            with self.assertRaisesRegex(StorageError, 'source_changed'):
                import_workspace(self.store, self.key)
        with self.connect() as db:
            row = db.execute('SELECT * FROM toonflow_workspaces WHERE id=%s', (self.workspace,)).fetchone()
            self.assertIsNone(row['shared_revision'])
            self.assertEqual(str(row['node_id']), self.legacy)
            self.assertFalse(self.store.index(db, row))
