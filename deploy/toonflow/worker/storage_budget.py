#!/usr/bin/env python3
"""Account for every immutable COS object before uploading it.

The first deployment uses one durable ledger and one writer for the dedicated
bucket. A create-only remote owner marker prevents independent ledgers from
claiming the same managed prefix. Initialization and deletion reconciliation
run with the worker stopped. Observations can run alongside the worker because
they never release reservations based on inventory omissions.
"""

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import tempfile
from uuid import uuid4

from gateway import file_name, uuid
from object_store import CosBackend, StorageError, bounded_read, canonical_json, require

MAX_BYTES = 10**15
MAX_OBJECTS = 1_000_000
OWNER_NAME = '_budget-owner.json'


def now():
    return datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')


def utc_timestamp(value):
    try:
        timestamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
        require(timestamp.tzinfo is not None, 'storage_budget_invalid_timestamp')
        return timestamp.astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
    except (AttributeError, ValueError, TypeError):
        raise StorageError('storage_budget_invalid_timestamp') from None


def byte_limit(value):
    require(isinstance(value, str) and re.fullmatch(r'[1-9][0-9]{0,14}', value), 'storage_budget_invalid_limit')
    return int(value)


def private_file(path):
    info = Path(path).lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_mode & 0o777 == 0o600,
            'storage_budget_unsafe_file')


def validate_item(key, size):
    require(isinstance(key, str) and 0 < len(key.encode('utf-8')) <= 1024 and '\x00' not in key
            and type(size) is int and 0 <= size <= MAX_BYTES, 'storage_budget_invalid_object')


class StorageBudget:
    """Persistent pessimistic byte accounting; interrupted uploads stay charged."""

    def __init__(self, path, bucket, prefix, node_id, limit, warning_percent=80):
        self.path = Path(file_name(str(path)))
        self.bucket = bucket
        self.prefix = prefix
        self.node_id = uuid(node_id)
        self.limit = byte_limit(limit)
        require(type(warning_percent) is int and 1 <= warning_percent <= 100, 'storage_budget_invalid_warning')
        self.warning_percent = warning_percent
        try:
            private_file(self.path)
            with self.connection() as db:
                row = db.execute('SELECT bucket, prefix, node_id, ledger_id FROM identity WHERE id = 1').fetchone()
                require(row is not None and row[:3] == (bucket, prefix, self.node_id), 'storage_budget_identity_mismatch')
                self.ledger_id = uuid(row[3])
                require(db.execute('SELECT count(*) FROM inventory WHERE id = 1').fetchone()[0] == 1,
                        'storage_budget_inventory_missing')
        except (OSError, sqlite3.Error, ValueError):
            raise StorageError('storage_budget_unavailable') from None

    @contextmanager
    def connection(self, write=False):
        db = None
        try:
            private_file(self.path)
            db = sqlite3.connect(self.path.as_uri() + '?mode=rw', uri=True, timeout=15, isolation_level=None)
            db.execute('PRAGMA synchronous = FULL')
            db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            yield db
            db.execute('COMMIT')
        except (OSError, sqlite3.Error):
            raise StorageError('storage_budget_unavailable') from None
        finally:
            if db is not None:
                db.close()

    @classmethod
    def initialize(cls, path, bucket, prefix, node_id, limit, warning_percent, inventory):
        """Initialize only once, after a quiescent, checked provider inventory."""
        path = Path(file_name(str(path)))
        require(not path.exists() and not path.is_symlink(), 'storage_budget_exists')
        require(f'{prefix}/{OWNER_NAME}' not in inventory, 'storage_budget_owner_exists')
        require(len(inventory) <= MAX_OBJECTS, 'storage_budget_too_many_objects')
        for key, size in inventory.items():
            validate_item(key, size)
            require(key.startswith(prefix + '/'), 'storage_budget_prefix_mismatch')
        total = sum(inventory.values())
        require(total <= MAX_BYTES, 'storage_budget_invalid_inventory')
        ledger_id = str(uuid4())
        descriptor, temporary_name = tempfile.mkstemp(prefix='budget-init-', dir=path.parent)
        temporary = Path(temporary_name)
        os.close(descriptor)
        db = sqlite3.connect(temporary)
        try:
            db.execute('PRAGMA synchronous = FULL')
            db.executescript('''
                CREATE TABLE identity (
                    id INTEGER PRIMARY KEY CHECK(id = 1),
                    bucket TEXT NOT NULL, prefix TEXT NOT NULL,
                    node_id TEXT NOT NULL, ledger_id TEXT NOT NULL
                );
                CREATE TABLE objects (
                    key TEXT PRIMARY KEY,
                    size INTEGER NOT NULL CHECK(size >= 0),
                    confirmed INTEGER NOT NULL CHECK(confirmed IN (0, 1)),
                    reserved_at TEXT NOT NULL
                );
                CREATE TABLE inventory (
                    id INTEGER PRIMARY KEY CHECK(id = 1),
                    bytes INTEGER NOT NULL CHECK(bytes >= 0),
                    checked_at TEXT NOT NULL
                );
            ''')
            with db:
                timestamp = now()
                db.execute('INSERT INTO identity VALUES (1, ?, ?, ?, ?)', (bucket, prefix, node_id, ledger_id))
                db.executemany('INSERT INTO objects VALUES (?, ?, 1, ?)',
                               ((key, size, timestamp) for key, size in inventory.items()))
                db.execute('INSERT INTO inventory VALUES (1, ?, ?)', (total, timestamp))
            db.close()
            # The complete, committed database becomes visible atomically. A
            # partial initialization cannot replace an existing ledger.
            os.link(temporary, path)
        finally:
            db.close()
            temporary.unlink()
        directory = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return cls(path, bucket, prefix, node_id, limit, warning_percent)

    @property
    def owner_key(self):
        return self.prefix + '/' + OWNER_NAME

    @property
    def owner_bytes(self):
        return canonical_json({'version': 1, 'bucket': self.bucket, 'prefix': self.prefix,
                               'nodeId': self.node_id, 'ledgerId': self.ledger_id})

    def verify_owner(self, backend, initialize=False):
        expected = self.owner_bytes

        def read_owner():
            with backend.read(self.owner_key) as stream:
                if stream is None:
                    return None
                content = io.BytesIO()
                bounded_read(stream, len(expected), content)
                return content.getvalue()

        existing = read_owner()
        if existing is None and initialize:
            self.reserve(self.owner_key, len(expected))
            backend.create(self.owner_key, expected)
            existing = read_owner()
        require(existing == expected, 'storage_budget_owner_mismatch')
        self.observe(self.owner_key, len(expected))

    def reserve(self, key, size):
        validate_item(key, size)
        require(key.startswith(self.prefix + '/'), 'storage_budget_prefix_mismatch')
        with self.connection(write=True) as db:
            existing = db.execute('SELECT size FROM objects WHERE key = ?', (key,)).fetchone()
            if existing is not None:
                require(existing[0] == size, 'storage_budget_size_mismatch')
                # A previous cleanup receipt must never release this upload's
                # renewed reservation, even if the immutable key is identical.
                db.execute('UPDATE objects SET confirmed = 0, reserved_at = ? WHERE key = ?', (now(), key))
                return
            total, count = db.execute('SELECT COALESCE(SUM(size), 0), count(*) FROM objects').fetchone()
            require(total + size <= self.limit, 'storage_budget_exceeded')
            require(count < MAX_OBJECTS, 'storage_budget_too_many_objects')
            db.execute('INSERT INTO objects VALUES (?, ?, 0, ?)', (key, size, now()))

    def observe(self, key, size):
        """An existing, positively verified object counts even if it exceeds budget."""
        validate_item(key, size)
        require(key.startswith(self.prefix + '/'), 'storage_budget_prefix_mismatch')
        with self.connection(write=True) as db:
            existing = db.execute('SELECT size FROM objects WHERE key = ?', (key,)).fetchone()
            if existing is not None:
                require(existing[0] == size, 'storage_budget_size_mismatch')
                db.execute('UPDATE objects SET confirmed = 1 WHERE key = ?', (key,))
            else:
                db.execute('INSERT INTO objects VALUES (?, ?, 1, ?)', (key, size, now()))

    def reconcile(self, inventory, deletions=()):
        """Add discovered objects. Only verified offline deletion receipts free bytes."""
        require(len(inventory) <= MAX_OBJECTS, 'storage_budget_too_many_objects')
        for key, size in inventory.items():
            validate_item(key, size)
            require(key.startswith(self.prefix + '/'), 'storage_budget_prefix_mismatch')
        total = sum(inventory.values())
        require(total <= MAX_BYTES, 'storage_budget_invalid_inventory')
        with self.connection(write=True) as db:
            for key, size in inventory.items():
                db.execute('''INSERT INTO objects VALUES (?, ?, 1, ?)
                    ON CONFLICT(key) DO UPDATE SET size = MAX(size, excluded.size), confirmed = 1''', (key, size, now()))
            scope = self.prefix + '/'
            db.execute('UPDATE objects SET confirmed = 0 WHERE substr(key, 1, ?) != ?',
                       (len(scope), scope))
            for key, size, deleted_at in deletions:
                require(key.startswith(self.prefix + '/') and key != self.owner_key and key not in inventory,
                        'storage_budget_invalid_deletion')
                db.execute('DELETE FROM objects WHERE key = ? AND size = ? AND reserved_at < ?',
                           (key, size, utc_timestamp(deleted_at)))
            db.execute('UPDATE inventory SET bytes = ?, checked_at = ? WHERE id = 1', (total, now()))

    def status(self):
        with self.connection() as db:
            observed, pending = db.execute('''SELECT
                COALESCE(SUM(CASE WHEN confirmed = 1 THEN size ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN confirmed = 0 THEN size ELSE 0 END), 0)
                FROM objects''').fetchone()
            inventory_bytes, inventory_at = db.execute('SELECT bytes, checked_at FROM inventory WHERE id = 1').fetchone()
        try:
            inventory_time = datetime.fromisoformat(inventory_at.replace('Z', '+00:00'))
        except (ValueError, TypeError):
            raise StorageError('storage_budget_invalid_inventory') from None
        accounted = observed + pending
        warning = (accounted * 100 >= self.limit * self.warning_percent
                   or datetime.now(timezone.utc) - inventory_time > timedelta(days=1))
        return {'accountedBytes': str(accounted), 'observedBytes': str(observed), 'pendingBytes': str(pending),
                'inventoryBytes': str(inventory_bytes), 'budgetBytes': str(self.limit),
                'inventoryAt': inventory_at, 'warning': warning}


def inventory_once(backend, prefix):
    """Read a managed-prefix inventory with a bounded, advancing marker."""
    require(isinstance(prefix, str) and len(prefix) <= 128
            and re.fullmatch(r'[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*', prefix),
            'storage_budget_invalid_prefix')
    scope = prefix + '/'
    objects = {}
    marker = None
    while True:
        try:
            params = {'Bucket': backend.bucket, 'MaxKeys': 1000, 'Prefix': scope}
            if marker is not None:
                params['Marker'] = marker
            response = backend.client.list_objects(**params)
            entries = response.get('Contents', [])
            require(isinstance(entries, list), 'storage_budget_invalid_inventory')
            last_key = None
            for item in entries:
                key, size = item['Key'], int(item['Size'])
                validate_item(key, size)
                require(key.startswith(scope), 'storage_budget_inventory_scope')
                require(key not in objects and (marker is None or key > marker)
                        and (last_key is None or key > last_key),
                        'storage_budget_inventory_changed')
                objects[key] = size
                require(len(objects) <= MAX_OBJECTS, 'storage_budget_too_many_objects')
                last_key = key
            truncated = str(response['IsTruncated']).lower()
            require(truncated in ('true', 'false'), 'storage_budget_invalid_inventory')
            if truncated == 'false':
                return objects
            next_marker = response.get('NextMarker')
            require(last_key is not None and isinstance(next_marker, str) and next_marker == last_key
                    and (marker is None or next_marker > marker),
                    'storage_budget_invalid_marker')
            marker = next_marker
        except StorageError:
            raise
        except Exception:
            raise StorageError('storage_budget_inventory_failed') from None


def stable_inventory(backend, prefix):
    first = inventory_once(backend, prefix)
    require(inventory_once(backend, prefix) == first, 'storage_budget_inventory_changed')
    return first


def verified_deletions(path, backend, inventory, prefix):
    if path is None:
        return []
    private_file(path)
    output = []
    with open(path, encoding='utf-8') as file:
        for line in file:
            require(len(line) <= 8192, 'storage_budget_invalid_deletion')
            receipt = json.loads(line)
            key, size = receipt['key'], receipt['sizeBytes']
            deleted_at = utc_timestamp(receipt['deletedAt'])
            validate_item(key, size)
            require(key.startswith(prefix + '/') and key != prefix + '/' + OWNER_NAME, 'storage_budget_invalid_deletion')
            if key not in inventory:
                with backend.read(key) as stream:
                    if stream is None:
                        output.append((key, size, deleted_at))
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--inventory-credentials', required=True)
    parser.add_argument('--deletion-receipts')
    parser.add_argument('action', choices=('initialize', 'reconcile', 'observe'))
    arguments = parser.parse_args()
    os.umask(0o077)
    require(os.geteuid() == 0, 'root_worker_required')
    from worker import load_config
    config, _ = load_config(arguments.config)
    settings = config['objectStorage']
    state_root = Path(file_name(config['stateRoot']))
    state_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    maintenance = CosBackend({**settings, 'credentialsFile': arguments.inventory_credentials})
    args = (settings['budgetFile'], settings['bucket'], settings['prefix'], config['nodeId'],
            settings['budgetBytes'], settings.get('warningPercent', 80))
    runtime = CosBackend(settings)
    if arguments.action == 'observe':
        require(arguments.deletion_receipts is None, 'storage_budget_offline_deletion_required')
        budget = StorageBudget(*args)
        budget.verify_owner(runtime)
        # A paginated observation may omit new objects during concurrent writes.
        # Reservations already cover those bytes. Reconciliation only adds or
        # confirms observed objects, and never removes absent keys in this mode.
        inventory = inventory_once(maintenance, settings['prefix'])
        budget.verify_owner(runtime)
        budget.reconcile(inventory)
        print(json.dumps(budget.status(), ensure_ascii=False))
        return
    with (state_root / 'worker.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        inventory = stable_inventory(maintenance, settings['prefix'])
        if arguments.action == 'initialize':
            if Path(settings['budgetFile']).exists():
                budget = StorageBudget(*args)
            else:
                budget = StorageBudget.initialize(*args, inventory)
            budget.verify_owner(runtime, initialize=True)
        else:
            budget = StorageBudget(*args)
            budget.verify_owner(runtime)
        deletions = verified_deletions(arguments.deletion_receipts, maintenance, inventory, settings['prefix'])
        budget.reconcile(inventory, deletions)
        print(json.dumps(budget.status(), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (StorageError, OSError, ValueError, TypeError, KeyError):
        print('COS budget operation failed; verify configuration, ownership, inventory and ledger state.', file=__import__('sys').stderr)
        raise SystemExit(1) from None
