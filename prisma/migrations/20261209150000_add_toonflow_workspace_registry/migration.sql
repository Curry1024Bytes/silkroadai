-- AlterTable
ALTER TABLE "tenants" ALTER COLUMN "toonflow_enabled" SET DEFAULT true;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "toonflow_disabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "toonflow_grants" ADD COLUMN     "shell_expires_at" TIMESTAMP(3),
ADD COLUMN     "shell_session_hash" TEXT;

-- CreateTable
CREATE TABLE "toonflow_launch_tickets" (
    "ticket_hash" TEXT NOT NULL,
    "portal_session_hash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "toonflow_launch_tickets_pkey" PRIMARY KEY ("ticket_hash")
);

-- CreateTable
CREATE TABLE "toonflow_workspaces" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "host" TEXT NOT NULL,
    "instance_key" TEXT NOT NULL,
    "node_id" UUID,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "generation" INTEGER NOT NULL DEFAULT 0,
    "storage_quota_bytes" BIGINT NOT NULL,
    "storage_used_bytes" BIGINT NOT NULL DEFAULT 0,
    "cpu_millis" INTEGER NOT NULL,
    "memory_bytes" BIGINT NOT NULL,
    "last_activity_at" TIMESTAMP(3),
    "active_operations" INTEGER NOT NULL DEFAULT 0,
    "active_tasks" INTEGER NOT NULL DEFAULT 0,
    "runtime_active_operations" INTEGER NOT NULL DEFAULT 0,
    "runtime_active_tasks" INTEGER NOT NULL DEFAULT 0,
    "runtime_reported_at" TIMESTAMP(3),
    "last_error_code" TEXT,
    "legacy_import_sha256" TEXT,
    "legacy_imported_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "toonflow_workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "toonflow_worker_nodes" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'disabled',
    "private_origin" TEXT NOT NULL,
    "credential_hash" TEXT NOT NULL,
    "image_revision" TEXT NOT NULL,
    "cpu_millis" INTEGER NOT NULL,
    "memory_bytes" BIGINT NOT NULL,
    "disk_bytes" BIGINT NOT NULL,
    "max_running" INTEGER NOT NULL,
    "available_cpu_millis" INTEGER NOT NULL DEFAULT 0,
    "available_memory_bytes" BIGINT NOT NULL DEFAULT 0,
    "available_disk_bytes" BIGINT NOT NULL DEFAULT 0,
    "heartbeat_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "toonflow_worker_nodes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "toonflow_resource_policies" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "storage_quota_bytes" BIGINT NOT NULL,
    "cpu_millis" INTEGER NOT NULL,
    "memory_bytes" BIGINT NOT NULL,
    "max_running" INTEGER NOT NULL,
    "disk_reserve_bytes" BIGINT NOT NULL,
    "idle_timeout_seconds" INTEGER NOT NULL,
    "heartbeat_timeout_seconds" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "toonflow_resource_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "toonflow_workspace_operations" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "node_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "generation" INTEGER NOT NULL,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "claim_token_hash" TEXT,
    "lease_until" TIMESTAMP(3),
    "error_code" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "toonflow_workspace_operations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "toonflow_launch_tickets_portal_session_hash_kind_idx" ON "toonflow_launch_tickets"("portal_session_hash", "kind");

-- CreateIndex
CREATE INDEX "toonflow_launch_tickets_expires_at_idx" ON "toonflow_launch_tickets"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "toonflow_workspaces_host_key" ON "toonflow_workspaces"("host");

-- CreateIndex
CREATE UNIQUE INDEX "toonflow_workspaces_instance_key_key" ON "toonflow_workspaces"("instance_key");

-- CreateIndex
CREATE INDEX "toonflow_workspaces_node_id_state_idx" ON "toonflow_workspaces"("node_id", "state");

-- CreateIndex
CREATE INDEX "toonflow_workspaces_state_last_activity_at_idx" ON "toonflow_workspaces"("state", "last_activity_at");

-- CreateIndex
CREATE UNIQUE INDEX "toonflow_workspaces_tenant_id_user_id_key" ON "toonflow_workspaces"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "toonflow_worker_nodes_name_key" ON "toonflow_worker_nodes"("name");

-- CreateIndex
CREATE UNIQUE INDEX "toonflow_worker_nodes_private_origin_key" ON "toonflow_worker_nodes"("private_origin");

-- CreateIndex
CREATE INDEX "toonflow_worker_nodes_state_heartbeat_at_idx" ON "toonflow_worker_nodes"("state", "heartbeat_at");

-- CreateIndex
CREATE INDEX "toonflow_workspace_operations_node_id_state_created_at_idx" ON "toonflow_workspace_operations"("node_id", "state", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "toonflow_workspace_operations_workspace_id_generation_key" ON "toonflow_workspace_operations"("workspace_id", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "toonflow_grants_shell_session_hash_key" ON "toonflow_grants"("shell_session_hash");

-- AddForeignKey
ALTER TABLE "toonflow_launch_tickets" ADD CONSTRAINT "toonflow_launch_tickets_portal_session_hash_fkey" FOREIGN KEY ("portal_session_hash") REFERENCES "toonflow_grants"("portal_session_hash") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "toonflow_workspaces" ADD CONSTRAINT "toonflow_workspaces_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "toonflow_workspaces" ADD CONSTRAINT "toonflow_workspaces_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "toonflow_workspaces" ADD CONSTRAINT "toonflow_workspaces_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "toonflow_worker_nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "toonflow_workspace_operations" ADD CONSTRAINT "toonflow_workspace_operations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "toonflow_workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "toonflow_workspace_operations" ADD CONSTRAINT "toonflow_workspace_operations_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "toonflow_worker_nodes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Constrain lifecycle states, ownership bindings and capacity to their defined domains.
ALTER TABLE "toonflow_launch_tickets" ADD CONSTRAINT "toonflow_launch_tickets_kind_check" CHECK ("kind" IN ('shell', 'workspace'));
ALTER TABLE "toonflow_launch_tickets" ADD CONSTRAINT "toonflow_launch_tickets_expiry_check" CHECK ("expires_at" > "created_at");

ALTER TABLE "toonflow_workspaces" ADD CONSTRAINT "toonflow_workspaces_state_check" CHECK (
    "state" IN ('pending', 'waiting', 'starting', 'ready', 'stopping', 'stopped', 'failed', 'migrating')
    AND ("state" NOT IN ('starting', 'ready', 'stopping', 'stopped', 'migrating') OR "node_id" IS NOT NULL)
);
ALTER TABLE "toonflow_workspaces" ADD CONSTRAINT "toonflow_workspaces_instance_check" CHECK (
    "instance_key" ~ '^(u[0-9a-f]{32}|t[0-9a-f]{40}|w[0-9a-f]{32})$'
    AND length("host") <= 253
    AND "host" ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'
    AND (split_part("host", '.', 1) = "instance_key" OR split_part("host", '.', 1) = 'studio-' || "instance_key")
);
ALTER TABLE "toonflow_workspaces" ADD CONSTRAINT "toonflow_workspaces_capacity_check" CHECK (
    "generation" >= 0 AND "storage_quota_bytes" > 0 AND "storage_used_bytes" >= 0
    AND "cpu_millis" > 0 AND "memory_bytes" > 0
    AND "active_operations" >= 0 AND "active_tasks" >= 0
    AND "runtime_active_operations" >= 0 AND "runtime_active_tasks" >= 0
);
ALTER TABLE "toonflow_workspaces" ADD CONSTRAINT "toonflow_workspaces_import_check" CHECK (
    ("legacy_import_sha256" IS NULL AND "legacy_imported_at" IS NULL)
    OR ("legacy_import_sha256" IS NOT NULL AND "legacy_import_sha256" ~ '^[0-9a-f]{64}$' AND "legacy_imported_at" IS NOT NULL)
);

-- Validate the current owner when a workspace is registered. Historic workspace rows
-- remain bound to their original tenant if an administrator later moves an account.
CREATE FUNCTION "toonflow_verify_workspace_owner"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "users"
        WHERE "id" = NEW."user_id"
        AND COALESCE("tenant_id", '00000000-0000-0000-0000-000000000001'::uuid) = NEW."tenant_id"
    ) THEN
        RAISE EXCEPTION 'Workspace account does not belong to the requested tenant' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER "toonflow_workspace_owner_check"
BEFORE INSERT OR UPDATE OF "tenant_id", "user_id" ON "toonflow_workspaces"
FOR EACH ROW EXECUTE FUNCTION "toonflow_verify_workspace_owner"();

ALTER TABLE "toonflow_worker_nodes" ADD CONSTRAINT "toonflow_worker_nodes_state_check" CHECK (
    "state" IN ('disabled', 'active', 'draining', 'offline')
);
ALTER TABLE "toonflow_worker_nodes" ADD CONSTRAINT "toonflow_worker_nodes_identity_check" CHECK (
    "credential_hash" ~ '^[0-9a-f]{64}$' AND "image_revision" ~ '^[0-9a-f]{40}$'
    AND length("name") > 0 AND length("private_origin") > 0
);
ALTER TABLE "toonflow_worker_nodes" ADD CONSTRAINT "toonflow_worker_nodes_capacity_check" CHECK (
    "cpu_millis" > 0 AND "memory_bytes" > 0 AND "disk_bytes" > 0 AND "max_running" > 0
    AND "available_cpu_millis" BETWEEN 0 AND "cpu_millis"
    AND "available_memory_bytes" BETWEEN 0 AND "memory_bytes"
    AND "available_disk_bytes" BETWEEN 0 AND "disk_bytes"
);

ALTER TABLE "toonflow_resource_policies" ADD CONSTRAINT "toonflow_resource_policies_capacity_check" CHECK (
    "id" = 'global' AND "storage_quota_bytes" > 0 AND "cpu_millis" > 0 AND "memory_bytes" > 0
    AND "max_running" > 0 AND "disk_reserve_bytes" >= 0
    AND "idle_timeout_seconds" > 0 AND "heartbeat_timeout_seconds" > 0
);

ALTER TABLE "toonflow_workspace_operations" ADD CONSTRAINT "toonflow_workspace_operations_state_check" CHECK (
    "kind" IN ('start', 'stop', 'inspect', 'resize', 'backup', 'restore', 'migrate')
    AND "state" IN ('pending', 'claimed', 'succeeded', 'failed', 'cancelled')
    AND "generation" > 0 AND jsonb_typeof("payload") = 'object'
    AND ("state" <> 'claimed' OR ("claim_token_hash" ~ '^[0-9a-f]{64}$' AND "claim_token_hash" IS NOT NULL AND "lease_until" IS NOT NULL))
);
