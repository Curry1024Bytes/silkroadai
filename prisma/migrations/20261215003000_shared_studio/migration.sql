-- NULL marks a legacy volume. A committed revision always belongs to a shared node.
ALTER TABLE toonflow_worker_nodes ADD COLUMN shared_runtime BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE toonflow_workspaces ADD COLUMN shared_revision INTEGER,
    ADD CONSTRAINT toonflow_shared_revision_check CHECK (shared_revision IS NULL OR
        (shared_revision >= 0 AND storage_mode = 'object' AND state = 'ready' AND node_id IS NOT NULL));

CREATE TABLE toonflow_shared_entries (
    workspace_id UUID NOT NULL,
    tenant_id UUID NOT NULL,
    user_id UUID NOT NULL,
    path_hash TEXT NOT NULL CHECK (path_hash ~ '^[a-f0-9]{64}$'),
    path TEXT NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 4096),
    kind TEXT NOT NULL,
    size BIGINT NOT NULL CHECK (size >= 0),
    sha256 TEXT CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    content BYTEA,
    mtime_ms BIGINT NOT NULL,
    PRIMARY KEY (workspace_id, path_hash),
    FOREIGN KEY (workspace_id, tenant_id, user_id) REFERENCES toonflow_workspaces(id, tenant_id, user_id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CHECK ((kind = 'directory' AND size = 0 AND content IS NULL AND sha256 IS NULL)
        OR (kind = 'document' AND content IS NOT NULL AND size = octet_length(content) AND sha256 IS NOT NULL)
        OR (kind = 'media' AND content IS NULL AND sha256 IS NOT NULL))
);
