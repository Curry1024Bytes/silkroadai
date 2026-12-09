-- Existing workspaces keep their local persistent volumes. Object storage is opt-in.
ALTER TABLE "toonflow_workspaces"
    ADD COLUMN "storage_mode" TEXT NOT NULL DEFAULT 'local',
    ADD COLUMN "cache_present" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "cache_used_bytes" BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN "object_snapshot" TEXT,
    ADD COLUMN "object_stored_bytes" BIGINT;

UPDATE "toonflow_workspaces" SET "cache_used_bytes" = "storage_used_bytes";

ALTER TABLE "toonflow_workspaces"
    ADD CONSTRAINT "toonflow_workspace_storage_mode_check" CHECK (
        "storage_mode" IN ('local', 'object') AND "cache_used_bytes" >= 0
        AND (
            ("object_snapshot" IS NULL AND "object_stored_bytes" IS NULL)
            OR ("storage_mode" = 'object' AND "object_snapshot" ~ '^[0-9a-f]{64}$'
                AND "object_snapshot" IS NOT NULL AND "object_stored_bytes" IS NOT NULL
                AND "object_stored_bytes" BETWEEN 0 AND "storage_quota_bytes")
        )
        AND ("cache_present" OR (
            "storage_mode" = 'object' AND "object_snapshot" IS NOT NULL AND "cache_used_bytes" = 0
        ))
    );

ALTER TABLE "toonflow_worker_nodes"
    ADD COLUMN "storage_mode" TEXT NOT NULL DEFAULT 'local',
    ADD CONSTRAINT "toonflow_node_storage_mode_check" CHECK ("storage_mode" IN ('local', 'object'));

ALTER TABLE "toonflow_resource_policies"
    ADD COLUMN "storage_mode" TEXT NOT NULL DEFAULT 'local',
    ADD COLUMN "object_storage_budget_bytes" BIGINT NOT NULL DEFAULT 0,
    ADD CONSTRAINT "toonflow_policy_storage_mode_check" CHECK (
        "storage_mode" IN ('local', 'object') AND "object_storage_budget_bytes" >= 0
        AND ("storage_mode" = 'local' OR "object_storage_budget_bytes" >= "storage_quota_bytes")
    );
