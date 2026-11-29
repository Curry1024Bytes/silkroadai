ALTER TABLE "tenants"
    ALTER COLUMN "prepaid_balance_cny" SET DATA TYPE DECIMAL(24,8),
    ADD COLUMN "partner_reserved_cny" DECIMAL(24,8) NOT NULL DEFAULT 0,
    ADD COLUMN "price_revision" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "partner_price_sync_pending" BOOLEAN NOT NULL DEFAULT false,
    ADD CONSTRAINT "tenants_partner_reserved_cny_nonnegative" CHECK ("partner_reserved_cny" >= 0);

CREATE TABLE "partner_requests" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "user_label" TEXT NOT NULL,
    "newapi_user_id" INTEGER NOT NULL,
    "newapi_username" TEXT NOT NULL,
    "newapi_token_id" INTEGER NOT NULL,
    "newapi_request_id" VARCHAR(64),
    "task_id" VARCHAR(191),
    "group_key" VARCHAR(80) NOT NULL,
    "billing_group" VARCHAR(80) NOT NULL,
    "model" VARCHAR(180) NOT NULL,
    "condition" VARCHAR(32) NOT NULL,
    "owner_call" BOOLEAN NOT NULL,
    "wholesale_ratio" DECIMAL(12,6) NOT NULL,
    "retail_ratio" DECIMAL(12,6) NOT NULL,
    "native_retail_ratio" DECIMAL(16,8) NOT NULL,
    "quota_per_cny" DECIMAL(24,8) NOT NULL,
    "reserved_cny" DECIMAL(24,8) NOT NULL,
    "net_quota" BIGINT NOT NULL DEFAULT 0,
    "wholesale_cny" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "retail_cny" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "next_check_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "partner_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "partner_requests_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "partner_requests_newapi_request_id_key" ON "partner_requests"("newapi_request_id");
CREATE UNIQUE INDEX "partner_requests_newapi_user_id_task_id_key" ON "partner_requests"("newapi_user_id", "task_id");
CREATE INDEX "partner_requests_tenant_id_created_at_idx" ON "partner_requests"("tenant_id", "created_at" DESC);
CREATE INDEX "partner_requests_tenant_id_user_id_created_at_idx" ON "partner_requests"("tenant_id", "user_id", "created_at" DESC);
CREATE INDEX "partner_requests_next_check_at_idx" ON "partner_requests"("next_check_at");

CREATE TABLE "partner_request_events" (
    "newapi_log_id" INTEGER NOT NULL,
    "request_id" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "quota_delta" BIGINT NOT NULL,
    "wholesale_cny" DECIMAL(24,8) NOT NULL,
    "retail_cny" DECIMAL(24,8) NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "partner_request_events_pkey" PRIMARY KEY ("newapi_log_id"),
    CONSTRAINT "partner_request_events_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "partner_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "partner_request_events_request_id_idx" ON "partner_request_events"("request_id");
CREATE INDEX "partner_request_events_occurred_at_idx" ON "partner_request_events"("occurred_at");
