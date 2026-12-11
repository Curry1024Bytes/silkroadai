CREATE TABLE "platform_media_pricing_rules" (
    "model_id" UUID NOT NULL REFERENCES "catalog_models"("id") ON DELETE CASCADE,
    "tier" VARCHAR(80) NOT NULL,
    "condition" VARCHAR(80) NOT NULL,
    "channel_id" INTEGER NOT NULL,
    "upstream_model" TEXT NOT NULL,
    "purchase_fixed_cny" DECIMAL(20,8),
    "retail_fixed_cny" DECIMAL(20,8),
    "unit" VARCHAR(16) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    PRIMARY KEY ("model_id", "tier", "condition"),
    CHECK ("unit" IN ('million_tokens', 'second', 'image', 'call')),
    CHECK ("purchase_fixed_cny" IS NULL OR "purchase_fixed_cny" > 0),
    CHECK ("retail_fixed_cny" IS NULL OR "retail_fixed_cny" > 0),
    CHECK ("purchase_fixed_cny" IS NOT NULL OR "retail_fixed_cny" IS NOT NULL)
);

CREATE TABLE "platform_media_pricing_group_rules" (
    "tier" VARCHAR(80) NOT NULL,
    "unit" VARCHAR(16) NOT NULL,
    "markup_percent" DECIMAL(8,4) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    PRIMARY KEY ("tier", "unit"),
    CHECK ("unit" IN ('million_tokens', 'second', 'image', 'call')),
    CHECK ("markup_percent" >= 0 AND "markup_percent" <= 1000)
);
