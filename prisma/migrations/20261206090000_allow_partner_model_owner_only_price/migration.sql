BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "partner_model_prices"
    DROP CONSTRAINT "partner_model_prices_rates_check",
    ADD CONSTRAINT "partner_model_prices_rates_check" CHECK (
        ("wholesale_ratio" IS NOT NULL OR "retail_ratio" IS NOT NULL OR "owner_ratio" IS NOT NULL) AND
        ("wholesale_ratio" IS NULL OR "wholesale_ratio" BETWEEN 0.000001 AND 100) AND
        ("retail_ratio" IS NULL OR "retail_ratio" BETWEEN 0.000001 AND 100) AND
        ("owner_ratio" IS NULL OR "owner_ratio" BETWEEN 0.000001 AND 100)
    );

COMMIT;
