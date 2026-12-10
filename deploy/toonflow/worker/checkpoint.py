"""Store immutable copies staged by a trusted workspace capture mechanism."""

from uuid import UUID

from gateway import uuid
from object_store import SHA256, StorageError, WorkspaceStorage, require


def checkpoint_record(record, checkpoint_id):
    try:
        identity = UUID(uuid(checkpoint_id))
    except ValueError:
        raise StorageError("checkpoint_invalid_id") from None
    require(identity.version == 4, "checkpoint_invalid_id")
    # A UUID selects a create-only marker in the checkpoint namespace without
    # using or advancing the workspace's scheduler generation.
    return {**record, "generation": identity.int}


class _CheckpointWorkspaceStorage(WorkspaceStorage):
    def base_key(self, record):
        workspace_key = super().base_key(record).rsplit("/", 1)[1]
        return f"{self.prefix}/_checkpoints/{workspace_key}"


class CheckpointStorage:
    """Upload and restore checkpoints independently of a workspace stop."""

    def __init__(self, store):
        self._storage = _CheckpointWorkspaceStorage(store.backend, store.prefix, store.node_id,
                                                     owner=store.owner, budget=store.budget)

    def capture(self, record, checkpoint_id, staged_dir, quota_bytes):
        """Publish a fixed staging tree under a trusted caller's UUIDv4.

        The caller must maintain a consistent, immutable staging tree for the
        upload and retries. The worker's live data directory is unsuitable.
        Persist the checkpoint ID and returned SHA-256 after this call succeeds.
        """
        checkpoint = checkpoint_record(record, checkpoint_id)
        manifest = self._storage.snapshot(checkpoint, staged_dir, quota_bytes)
        committed = self._storage.load_manifest(checkpoint, quota_bytes)
        require(committed == manifest, "checkpoint_commit_mismatch")
        return manifest

    def committed(self, record, checkpoint_id, quota_bytes):
        return self._storage.load_manifest(checkpoint_record(record, checkpoint_id), quota_bytes)

    def restore(self, record, checkpoint_id, expected_digest, empty_destination, quota_bytes):
        """Restore a pinned checkpoint to an empty, caller-owned destination."""
        require(isinstance(expected_digest, str) and SHA256.fullmatch(expected_digest),
                "checkpoint_invalid_digest")
        checkpoint = checkpoint_record(record, checkpoint_id)
        manifest = self._storage.load_manifest(checkpoint, quota_bytes)
        require(manifest is not None, "checkpoint_missing")
        require(manifest["sha256"] == expected_digest, "checkpoint_digest_mismatch")
        return self._storage.restore(checkpoint, empty_destination, quota_bytes, manifest)
