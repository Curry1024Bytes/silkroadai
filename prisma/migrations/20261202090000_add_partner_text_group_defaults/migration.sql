CREATE TABLE "partner_model_group_defaults" (
    "tenant_id" UUID NOT NULL,
    "group_key" VARCHAR(80) NOT NULL,
    "wholesale_ratio" DECIMAL(12,6),
    "retail_ratio" DECIMAL(12,6),
    "owner_ratio" DECIMAL(12,6),
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "partner_model_group_defaults_pkey" PRIMARY KEY ("tenant_id", "group_key"),
    CONSTRAINT "partner_model_group_defaults_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "partner_model_group_defaults_rates_check" CHECK (
        ("wholesale_ratio" IS NOT NULL OR "retail_ratio" IS NOT NULL OR "owner_ratio" IS NOT NULL) AND
        ("wholesale_ratio" IS NULL OR "wholesale_ratio" BETWEEN 0.000001 AND 100) AND
        ("retail_ratio" IS NULL OR "retail_ratio" BETWEEN 0.000001 AND 100) AND
        ("owner_ratio" IS NULL OR "owner_ratio" BETWEEN 0.000001 AND 100) AND
        ("wholesale_ratio" IS NULL OR "retail_ratio" IS NULL OR "retail_ratio" >= "wholesale_ratio")
    )
);
