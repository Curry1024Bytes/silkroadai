ALTER TABLE "partner_model_group_defaults"
    ADD COLUMN "retail_markup_percent" DECIMAL(8,4),
    DROP CONSTRAINT "partner_model_group_defaults_rates_check",
    ADD CONSTRAINT "partner_model_group_defaults_rates_check" CHECK (
        ("wholesale_ratio" IS NOT NULL OR "retail_ratio" IS NOT NULL OR "owner_ratio" IS NOT NULL OR
         "purchase_markup_percent" IS NOT NULL OR "retail_markup_percent" IS NOT NULL) AND
        ("wholesale_ratio" IS NULL OR "wholesale_ratio" BETWEEN 0.000001 AND 100) AND
        ("retail_ratio" IS NULL OR "retail_ratio" BETWEEN 0.000001 AND 100) AND
        ("owner_ratio" IS NULL OR "owner_ratio" BETWEEN 0.000001 AND 100) AND
        ("purchase_markup_percent" IS NULL OR "purchase_markup_percent" BETWEEN 0 AND 1000) AND
        ("retail_markup_percent" IS NULL OR "retail_markup_percent" BETWEEN 0 AND 1000) AND
        (("purchase_markup_percent" IS NULL AND "purchase_markup_ratios" IS NULL) OR
         ("purchase_markup_percent" IS NOT NULL AND "purchase_markup_ratios" IS NOT NULL AND jsonb_typeof("purchase_markup_ratios") = 'array')) AND
        ("wholesale_ratio" IS NULL OR "retail_ratio" IS NULL OR "retail_ratio" >= "wholesale_ratio")
    );
