BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE "partner_operating_balance_adjustments" (
    "tenant_id" UUID NOT NULL,
    "id" UUID NOT NULL,
    "direction" TEXT NOT NULL,
    "amount_cny" DECIMAL(24, 8) NOT NULL,
    "before_cny" DECIMAL(24, 8) NOT NULL,
    "after_cny" DECIMAL(24, 8) NOT NULL,
    "reason" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "partner_operating_balance_adjustments_pkey" PRIMARY KEY ("tenant_id", "id"),
    CONSTRAINT "partner_operating_balance_adjustments_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "partner_operating_balance_adjustments_amount_check" CHECK (
        "amount_cny" > 0 AND (
            ("direction" = 'credit' AND "after_cny" = "before_cny" + "amount_cny") OR
            ("direction" = 'debit' AND "after_cny" = "before_cny" - "amount_cny" AND "after_cny" >= 0)
        )
    )
);

CREATE INDEX "partner_operating_balance_adjustments_history_idx"
    ON "partner_operating_balance_adjustments"("tenant_id", "created_at" DESC, "id" DESC);

COMMIT;
