ALTER TABLE "partner_wholesale_tier_model_prices"
    ADD COLUMN "wholesale_fixed_cny" DECIMAL(20,8),
    ADD COLUMN "wholesale_fixed_unit" VARCHAR(16),
    ALTER COLUMN "wholesale_ratio" DROP NOT NULL,
    ADD CONSTRAINT "partner_wholesale_tier_model_prices_value_check" CHECK (
        ("wholesale_ratio" IS NOT NULL AND "wholesale_fixed_cny" IS NULL AND "wholesale_fixed_unit" IS NULL)
        OR ("wholesale_ratio" IS NULL AND "wholesale_fixed_cny" IS NOT NULL
            AND "wholesale_fixed_cny" > 0 AND "wholesale_fixed_unit" IS NOT NULL
            AND "wholesale_fixed_unit" IN ('million_tokens', 'second', 'call', 'image'))
    );

ALTER TABLE "partner_requests"
    ALTER COLUMN "wholesale_ratio" TYPE DECIMAL(18,12),
    ALTER COLUMN "retail_ratio" TYPE DECIMAL(18,12);
