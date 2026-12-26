"""Local-only storage broker and health reporter for the shared Bun service."""

import argparse
import grp
import hashlib
import json
import os
import socket
import socketserver
import stat
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

from gateway import file_name, render
from object_store import StorageError, WorkspaceStorage, require
from shared_store import SharedStore
from worker import load_config, load_private_json
from runtime import DOCKER, atomic_write, run, verified_image_revision


class StorageHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            _, key, action = self.path.split('/')
            count = int(self.headers['Content-Length'])
            require(0 < count <= 192 * 1024**2, 'too_large')
            body = json.loads(self.rfile.read(count))
            store = self.server.store
            if action == 'open':
                data = store.open(key)
            elif action == 'read':
                data = store.read(key, body['sha256'])
            elif action == 'sign':
                data = store.sign_media(key, body['path'], body['sha256'])
            elif action == 'commit':
                data = store.commit(key, body['revision'], body['changes'], body['removed'])
            else:
                raise ValueError()
            payload = data if isinstance(data, bytes) else json.dumps(data, separators=(',', ':')).encode()
        except StorageError as exc:
            self.send_error({'quota_exceeded': 413, 'stale_revision': 409, 'unknown_workspace': 403,
                             'too_large': 413, 'unknown_media': 404, 'storage_invalid_path': 400, 'invalid_digest': 400,
                             'invalid_media_reference': 400, 'invalid_root': 400}.get(str(exc), 503))
            return
        except (TypeError, ValueError, KeyError):
            self.send_error(400)
            return
        except Exception:
            self.send_error(503)
            return
        self.send_response(200)
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class Broker(socketserver.ThreadingUnixStreamServer):
    slots = threading.BoundedSemaphore(8)

    def process_request(self, request, client_address):
        self.slots.acquire()
        request.settimeout(120)
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def check_container(config):
    # The service is bound to this exact container and its dedicated mounts.
    info = json.loads(run(*DOCKER, 'container', 'inspect', 'llmroute-studio-shared', timeout=4))[0]
    require(info['State']['Running'] and info['Image'] == config['imageId'], 'wrong_container_image')
    require(info['Config']['User'] == '1000:1000' and info['HostConfig']['NetworkMode'] == 'none'
            and info['HostConfig']['ReadonlyRootfs'] and 'TOONFLOW_SHARED_RUNTIME=true' in info['Config']['Env'],
            'wrong_container_mode')
    mounts = {item['Destination']: item['Source'] for item in info['Mounts'] if item['Type'] == 'bind'}
    root = Path(config['dataRoot'])
    require(mounts == {'/app/data': str(root / 'cache'), '/run/toonflow': str(root / 'shared')},
            'wrong_container_mounts')


def health(store, directory, config, revision, token_hash):
    while True:
        try:
            check_container(config)
            require(stat.S_ISSOCK((directory / 'model-api.sock').lstat().st_mode), 'model_socket_missing')
            with socket.socket(socket.AF_UNIX) as probe:
                probe.settimeout(3)
                probe.connect(str(directory / 'studio.sock'))
                probe.sendall(b'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
                require(probe.recv(100).startswith(b'HTTP/1.1 200 '), 'not_ready')
            budget = store.storage.budget_status()
            with store.connect() as db:
                db.execute('SELECT 1 FROM toonflow_shared_entries LIMIT 1')
                updated = db.execute('''UPDATE toonflow_worker_nodes SET heartbeat_at=now(), updated_at=now(),
                    object_budget=%s::jsonb WHERE id=%s AND shared_runtime AND image_revision=%s
                    AND credential_hash=%s AND storage_mode='object' AND state IN ('active','draining')''',
                    (json.dumps(budget), store.node, revision, token_hash))
                require(updated.rowcount == 1, 'node_unavailable')
        except Exception:
            print('Shared studio health check failed', flush=True)
        time.sleep(5)


def main():
    import psycopg
    from psycopg.rows import dict_row
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--import-workspace')
    parser.add_argument('--render', action='store_true')
    args = parser.parse_args()
    config, token = load_config(args.config)
    require(config.get('sharedRuntime') is True, 'shared_config_required')
    revision = verified_image_revision(config)
    if args.render:
        atomic_write(Path(config['nginxGeneratedConfig']), render(config, token, []).encode())
        return
    dsn = load_private_json(file_name(config['sharedDatabaseFile']), 8192)['dsn']
    storage = WorkspaceStorage.from_config(config)
    require(storage is not None, 'object_storage_required')
    storage.budget.verify_owner(storage.backend)
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    store = SharedStore(lambda: psycopg.connect(dsn, connect_timeout=5, row_factory=dict_row), storage, config['nodeId'])
    if args.import_workspace:
        from shared_import import import_workspace
        import_workspace(store, args.import_workspace)
        return
    directory = Path(config['dataRoot']) / 'shared'
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o3770
            and info.st_gid == grp.getgrnam(config['gatewayGroup']).gr_gid, 'invalid_socket_directory')
    path = directory / 'storage.sock'
    os.umask(0o117)
    path.unlink(missing_ok=True)
    with Broker(str(path), StorageHandler) as broker:
        os.chown(path, 0, 1000)
        os.chmod(path, 0o660)
        broker.store = store
        threading.Thread(target=health, args=(store, directory, config, revision, token_hash), daemon=True).start()
        broker.serve_forever()


if __name__ == '__main__':
    main()
