CREATE TABLE "toonflow_model_tasks" (
    "kind" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "group" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "toonflow_model_tasks_pkey" PRIMARY KEY ("kind", "task_id", "user_id", "tenant_id")
);

CREATE INDEX "toonflow_model_tasks_user_id_tenant_id_created_at_idx" ON "toonflow_model_tasks"("user_id", "tenant_id", "created_at");
