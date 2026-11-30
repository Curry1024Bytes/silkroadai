BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE "partner_owner_balance_transfers" (
    "tenant_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "newapi_user_id" INTEGER,
    "source_quota" BIGINT,
    "amount_cny" DECIMAL(24, 8) NOT NULL,
    "operating_balance_after_cny" DECIMAL(24, 8),
    "status" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    CONSTRAINT "partner_owner_balance_transfers_pkey" PRIMARY KEY ("tenant_id"),
    CONSTRAINT "partner_owner_balance_transfers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "partner_owner_balance_transfers_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "partner_owner_balance_transfers_status_check" CHECK ("status" IN ('debit_pending', 'debited', 'completed')),
    CONSTRAINT "partner_owner_balance_transfers_amount_check" CHECK ("amount_cny" >= 0 AND ("source_quota" IS NULL OR "source_quota" >= 0)),
    CONSTRAINT "partner_owner_balance_transfers_completion_check" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL AND "operating_balance_after_cny" IS NOT NULL)),
    CONSTRAINT "partner_owner_balance_transfers_debit_check" CHECK ("status" = 'completed' OR ("newapi_user_id" IS NOT NULL AND "source_quota" IS NOT NULL AND "source_quota" > 0 AND "amount_cny" > 0))
);

CREATE UNIQUE INDEX "partner_owner_balance_transfers_owner_id_key" ON "partner_owner_balance_transfers"("owner_id");
CREATE UNIQUE INDEX "partner_owner_balance_transfers_newapi_user_id_key" ON "partner_owner_balance_transfers"("newapi_user_id");

COMMIT;
