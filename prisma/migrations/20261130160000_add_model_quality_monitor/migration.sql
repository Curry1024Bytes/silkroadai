BEGIN;

CREATE TABLE "model_quality_configs" (
    "id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "model_id" UUID NOT NULL,
    "token_id" UUID NOT NULL,
    "protocol" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "daily_budget_cny" DECIMAL(16, 6) NOT NULL,
    "reserve_per_check_cny" DECIMAL(16, 6) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "model_quality_configs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "model_quality_configs_protocol_check" CHECK ("protocol" IN ('responses', 'messages')),
    CONSTRAINT "model_quality_configs_budget_check" CHECK (
        "reserve_per_check_cny" > 0 AND "daily_budget_cny" >= 2 * "reserve_per_check_cny"
    )
);

CREATE TABLE "model_quality_checks" (
    "id" UUID NOT NULL,
    "config_id" UUID NOT NULL,
    "scheduled_at" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "prompt" TEXT NOT NULL DEFAULT '',
    "expected" TEXT NOT NULL DEFAULT '',
    "answer" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL DEFAULT '',
    "frames" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "duration_ms" INTEGER,
    "request_id" TEXT,
    "response_id" TEXT,
    "proxy_retried" BOOLEAN NOT NULL DEFAULT false,
    "newapi_group" TEXT,
    "reservation_cny" DECIMAL(16, 6) NOT NULL DEFAULT 0,
    "actual_cny" DECIMAL(16, 6),
    "billed_at" TIMESTAMP(3),
    "last_reconcile_at" TIMESTAMP(3),
    "newapi_user_id" INTEGER,
    "newapi_token_id" INTEGER,
    CONSTRAINT "model_quality_checks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "model_quality_checks_config_id_fkey" FOREIGN KEY ("config_id")
        REFERENCES "model_quality_configs"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "model_quality_checks_kind_check" CHECK ("kind" IN ('reasoning', 'animation', 'tool')),
    CONSTRAINT "model_quality_checks_state_check" CHECK ("state" IN ('queued', 'running', 'passed', 'anomaly', 'incomplete', 'skipped')),
    CONSTRAINT "model_quality_checks_reservation_check" CHECK ("reservation_cny" >= 0 AND ("actual_cny" IS NULL OR "actual_cny" >= 0))
);

CREATE UNIQUE INDEX "model_quality_configs_group_id_model_id_key"
    ON "model_quality_configs"("group_id", "model_id");
CREATE UNIQUE INDEX "model_quality_checks_config_id_scheduled_at_kind_key"
    ON "model_quality_checks"("config_id", "scheduled_at", "kind");
CREATE INDEX "model_quality_checks_state_scheduled_at_idx"
    ON "model_quality_checks"("state", "scheduled_at");
CREATE INDEX "model_quality_checks_billed_at_last_reconcile_at_idx"
    ON "model_quality_checks"("billed_at", "last_reconcile_at");

COMMIT;
