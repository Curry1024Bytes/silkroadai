CREATE TABLE "partner_model_prices" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "group_key" VARCHAR(80) NOT NULL,
    "model" VARCHAR(180) NOT NULL,
    "condition" VARCHAR(32) NOT NULL DEFAULT '',
    "wholesale_ratio" DECIMAL(12,6),
    "retail_ratio" DECIMAL(12,6),
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "partner_model_prices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "partner_model_prices_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "partner_model_prices_rates_check" CHECK (
        ("wholesale_ratio" IS NOT NULL OR "retail_ratio" IS NOT NULL) AND
        ("wholesale_ratio" IS NULL OR "wholesale_ratio" BETWEEN 0.000001 AND 100) AND
        ("retail_ratio" IS NULL OR "retail_ratio" BETWEEN 0.000001 AND 100)
    )
);

CREATE UNIQUE INDEX "partner_model_prices_tenant_id_group_key_model_condition_key" ON "partner_model_prices"("tenant_id", "group_key", "model", "condition");
CREATE INDEX "partner_model_prices_tenant_id_model_idx" ON "partner_model_prices"("tenant_id", "model");
