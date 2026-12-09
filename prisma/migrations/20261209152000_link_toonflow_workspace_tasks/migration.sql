-- Preserve original task identity and billing group. Registered workspaces
-- gain an explicit link and pre-registry tasks remain queryable by owner.
ALTER TABLE "toonflow_model_tasks" ADD COLUMN "workspace_id" UUID;

CREATE UNIQUE INDEX "toonflow_workspaces_id_tenant_id_user_id_key" ON "toonflow_workspaces"("id", "tenant_id", "user_id");
CREATE INDEX "toonflow_model_tasks_workspace_id_idx" ON "toonflow_model_tasks"("workspace_id");

UPDATE "toonflow_model_tasks" AS task
SET "workspace_id" = workspace."id"
FROM "toonflow_workspaces" AS workspace
WHERE task."tenant_id" = workspace."tenant_id" AND task."user_id" = workspace."user_id";

ALTER TABLE "toonflow_model_tasks" ADD CONSTRAINT "toonflow_model_tasks_workspace_id_tenant_id_user_id_fkey"
FOREIGN KEY ("workspace_id", "tenant_id", "user_id") REFERENCES "toonflow_workspaces"("id", "tenant_id", "user_id")
ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "toonflow_model_submissions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "workspace_id" UUID,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('image', 'video')),
    "group" TEXT NOT NULL,
    "task_id" TEXT,
    "request_id" TEXT,
    "status_code" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "toonflow_model_submissions_pkey" PRIMARY KEY ("id", "user_id", "tenant_id"),
    CONSTRAINT "toonflow_model_submissions_workspace_id_tenant_id_user_id_fkey"
        FOREIGN KEY ("workspace_id", "tenant_id", "user_id") REFERENCES "toonflow_workspaces"("id", "tenant_id", "user_id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "toonflow_model_submissions_workspace_id_idx" ON "toonflow_model_submissions"("workspace_id");
