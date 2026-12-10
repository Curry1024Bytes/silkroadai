-- Preflight legacy wholesale values before DDL. Unconfigured prices inherit
-- the tier template; existing effective prices must agree with the template.
DO $$
DECLARE
    conflicts TEXT;
    invalid_snapshots TEXT;
BEGIN
    WITH model_conflicts AS (
        SELECT format(
            'model (%s, %s, %s): %s',
            price.group_key,
            price.model,
            price.condition,
            string_agg(format('tenant %s = %s', tenant.id, price.wholesale_ratio), ', ' ORDER BY tenant.id)
        ) AS conflict
        FROM partner_model_prices AS price
        JOIN tenants AS tenant ON tenant.id = price.tenant_id
        WHERE tenant.partner_owner_id IS NOT NULL
          AND price.wholesale_ratio IS NOT NULL
        GROUP BY price.group_key, price.model, price.condition
        HAVING COUNT(DISTINCT price.wholesale_ratio) > 1
    ), group_conflicts AS (
        SELECT format(
            'group wholesale (%s): %s',
            price.group_key,
            string_agg(format('tenant %s = %s', tenant.id, price.wholesale_ratio), ', ' ORDER BY tenant.id)
        ) AS conflict
        FROM partner_model_group_defaults AS price
        JOIN tenants AS tenant ON tenant.id = price.tenant_id
        WHERE tenant.partner_owner_id IS NOT NULL
          AND price.wholesale_ratio IS NOT NULL
        GROUP BY price.group_key
        HAVING COUNT(DISTINCT price.wholesale_ratio) > 1
        UNION ALL
        SELECT format(
            'purchase markup percent (%s): %s',
            price.group_key,
            string_agg(format('tenant %s = %s', tenant.id, price.purchase_markup_percent), ', ' ORDER BY tenant.id)
        ) AS conflict
        FROM partner_model_group_defaults AS price
        JOIN tenants AS tenant ON tenant.id = price.tenant_id
        WHERE tenant.partner_owner_id IS NOT NULL
          AND price.purchase_markup_percent IS NOT NULL
        GROUP BY price.group_key
        HAVING COUNT(DISTINCT price.purchase_markup_percent) > 1
        UNION ALL
        SELECT format(
            'purchase markup snapshot (%s): %s',
            price.group_key,
            string_agg(format('tenant %s = %s', tenant.id, price.purchase_markup_ratios), ', ' ORDER BY tenant.id)
        ) AS conflict
        FROM partner_model_group_defaults AS price
        JOIN tenants AS tenant ON tenant.id = price.tenant_id
        WHERE tenant.partner_owner_id IS NOT NULL
          AND price.purchase_markup_percent IS NOT NULL
        GROUP BY price.group_key
        HAVING COUNT(DISTINCT price.purchase_markup_ratios) > 1
    ), all_conflicts AS (
        SELECT conflict FROM model_conflicts
        UNION ALL
        SELECT conflict FROM group_conflicts
    )
    SELECT string_agg(conflict, '; ' ORDER BY conflict)
    INTO conflicts
    FROM all_conflicts;

    IF conflicts IS NOT NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            MESSAGE = 'Partner wholesale tier migration stopped because the same wholesale key has conflicting configured values.',
            DETAIL = conflicts,
            HINT = 'Review the listed keys, align their values across partners, then retry the migration.';
    END IF;

    SELECT string_agg(format('tenant %s, group %s', tenant.id, price.group_key), '; ' ORDER BY tenant.id, price.group_key)
    INTO invalid_snapshots
    FROM partner_model_group_defaults AS price
    JOIN tenants AS tenant ON tenant.id = price.tenant_id
    WHERE tenant.partner_owner_id IS NOT NULL
      AND price.purchase_markup_percent IS NOT NULL
      AND (
          price.purchase_markup_percent NOT BETWEEN 0 AND 1000 OR
          jsonb_typeof(price.purchase_markup_ratios) IS DISTINCT FROM 'array' OR
          EXISTS (
              SELECT 1
              FROM jsonb_array_elements(CASE
                  WHEN jsonb_typeof(price.purchase_markup_ratios) = 'array' THEN price.purchase_markup_ratios
                  ELSE '[]'::JSONB
              END) AS item(value)
              WHERE jsonb_typeof(item.value) <> 'object' OR
                    NOT (item.value ?& ARRAY['model', 'condition', 'ratio']) OR
                    (item.value - ARRAY['model', 'condition', 'ratio']) <> '{}'::JSONB OR
                    NOT COALESCE(jsonb_typeof(item.value -> 'model') = 'string', FALSE) OR
                    length(item.value ->> 'model') NOT BETWEEN 1 AND 180 OR
                    NOT COALESCE(jsonb_typeof(item.value -> 'condition') = 'string', FALSE) OR
                    length(item.value ->> 'condition') > 32 OR
                    NOT CASE
                        WHEN jsonb_typeof(item.value -> 'ratio') = 'number' THEN
                            (item.value ->> 'ratio')::NUMERIC BETWEEN 0.000001 AND 100 AND
                            (item.value ->> 'ratio')::NUMERIC = round((item.value ->> 'ratio')::NUMERIC, 6)
                        ELSE FALSE
                    END
          ) OR
          EXISTS (
              SELECT 1
              FROM jsonb_array_elements(CASE
                  WHEN jsonb_typeof(price.purchase_markup_ratios) = 'array' THEN price.purchase_markup_ratios
                  ELSE '[]'::JSONB
              END) AS item(value)
              GROUP BY item.value ->> 'model', item.value ->> 'condition'
              HAVING COUNT(*) > 1
          )
      );

    IF invalid_snapshots IS NOT NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            MESSAGE = 'Partner wholesale tier migration stopped because a purchase markup snapshot is invalid.',
            DETAIL = invalid_snapshots,
            HINT = 'Repair the purchase markup percentage and its model/condition/ratio snapshot, then retry the migration.';
    END IF;

    -- Follow cellRates' condition > model > purchase markup > group default
    -- precedence. Check group defaults conservatively because the eligibility
    -- of a model for a group default also depends on live new-api pricing.
    WITH partners AS (
        SELECT id FROM tenants WHERE partner_owner_id IS NOT NULL
    ), model_prices AS (
        SELECT price.* FROM partner_model_prices AS price JOIN partners ON partners.id = price.tenant_id
    ), group_prices AS (
        SELECT price.* FROM partner_model_group_defaults AS price JOIN partners ON partners.id = price.tenant_id
    ), markup_cells AS (
        SELECT price.tenant_id, price.group_key, item.value ->> 'model' AS model,
               item.value ->> 'condition' AS condition, (item.value ->> 'ratio')::NUMERIC AS ratio
        FROM group_prices AS price
        CROSS JOIN LATERAL jsonb_array_elements(price.purchase_markup_ratios) AS item(value)
        WHERE price.purchase_markup_percent IS NOT NULL
    ), template_models AS (
        SELECT group_key, model, condition, MAX(wholesale_ratio) AS ratio
        FROM model_prices
        GROUP BY group_key, model, condition
    ), template_groups AS (
        SELECT group_key, MAX(wholesale_ratio) AS ratio, MAX(purchase_markup_percent) AS markup_percent
        FROM group_prices
        GROUP BY group_key
    ), template_markup_cells AS (
        SELECT group_key, model, condition, MAX(ratio) AS ratio
        FROM markup_cells
        GROUP BY group_key, model, condition
    ), model_cells AS (
        SELECT group_key, model, condition FROM model_prices
        UNION
        SELECT group_key, model, condition FROM markup_cells
    ), cells AS (
        SELECT group_key, model, condition FROM model_cells
        UNION
        SELECT group_key, model, '' FROM model_cells
        UNION
        -- Include the group's fallback for models without any explicit cells.
        SELECT group_key, NULL::TEXT, '' FROM group_prices
    ), effective_rates AS (
        SELECT partner.id AS tenant_id, cell.group_key, cell.model, cell.condition,
               old_group.purchase_markup_percent IS NOT NULL AS has_old_markup,
               COALESCE(old_exact.wholesale_ratio, old_model.wholesale_ratio,
                   CASE WHEN old_group.purchase_markup_percent IS NOT NULL
                        THEN old_markup.ratio ELSE old_group.wholesale_ratio END) AS old_wholesale,
               COALESCE(new_exact.ratio, new_model.ratio,
                   CASE WHEN new_group.markup_percent IS NOT NULL
                        THEN new_markup.ratio ELSE new_group.ratio END) AS new_wholesale,
               COALESCE(old_exact.retail_ratio, old_model.retail_ratio,
                   CASE WHEN old_group.retail_markup_percent IS NULL THEN old_group.retail_ratio END) AS old_retail
        FROM partners AS partner CROSS JOIN cells AS cell
        LEFT JOIN model_prices AS old_exact ON
            (old_exact.tenant_id, old_exact.group_key, old_exact.model, old_exact.condition) =
            (partner.id, cell.group_key, cell.model, cell.condition)
        LEFT JOIN model_prices AS old_model ON
            (old_model.tenant_id, old_model.group_key, old_model.model, old_model.condition) =
            (partner.id, cell.group_key, cell.model, '')
        LEFT JOIN group_prices AS old_group ON
            (old_group.tenant_id, old_group.group_key) = (partner.id, cell.group_key)
        LEFT JOIN markup_cells AS old_markup ON
            (old_markup.tenant_id, old_markup.group_key, old_markup.model, old_markup.condition) =
            (partner.id, cell.group_key, cell.model, cell.condition)
        LEFT JOIN template_models AS new_exact ON
            (new_exact.group_key, new_exact.model, new_exact.condition) = (cell.group_key, cell.model, cell.condition)
        LEFT JOIN template_models AS new_model ON
            (new_model.group_key, new_model.model, new_model.condition) = (cell.group_key, cell.model, '')
        LEFT JOIN template_groups AS new_group ON new_group.group_key = cell.group_key
        LEFT JOIN template_markup_cells AS new_markup ON
            (new_markup.group_key, new_markup.model, new_markup.condition) = (cell.group_key, cell.model, cell.condition)
    )
    SELECT string_agg(format('tenant %s, price (%s, %s, %s): old wholesale %s, template wholesale %s, explicit retail %s',
               tenant_id, group_key, COALESCE(model, '<group fallback>'), condition,
               COALESCE(old_wholesale::TEXT, '<unpriced>'), COALESCE(new_wholesale::TEXT, '<unpriced>'),
               COALESCE(old_retail::TEXT, '<unpriced>')), '; ' ORDER BY tenant_id, group_key, model, condition)
    INTO conflicts
    FROM effective_rates
    WHERE ((old_wholesale IS NOT NULL OR has_old_markup) AND old_wholesale IS DISTINCT FROM new_wholesale)
       OR (new_wholesale IS NOT NULL AND old_retail < new_wholesale);

    IF conflicts IS NOT NULL THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            MESSAGE = 'Partner wholesale tier migration stopped because the shared template changes effective legacy pricing or exceeds retail.',
            DETAIL = conflicts,
            HINT = 'Review the listed partners and price cells, align their wholesale and retail values, then retry the migration.';
    END IF;
END $$;

CREATE TYPE "PartnerWholesaleTier" AS ENUM ('A', 'B');

ALTER TABLE "tenants"
    ADD COLUMN "partner_wholesale_tier" "PartnerWholesaleTier" NOT NULL DEFAULT 'A';

CREATE TABLE "partner_wholesale_tier_model_prices" (
    "tier" "PartnerWholesaleTier" NOT NULL,
    "group_key" VARCHAR(80) NOT NULL,
    "model" VARCHAR(180) NOT NULL,
    "condition" VARCHAR(32) NOT NULL DEFAULT '',
    "wholesale_ratio" DECIMAL(12,6) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "partner_wholesale_tier_model_prices_pkey"
        PRIMARY KEY ("tier", "group_key", "model", "condition"),
    CONSTRAINT "partner_wholesale_tier_model_prices_ratio_check"
        CHECK ("wholesale_ratio" BETWEEN 0.000001 AND 100)
);

CREATE TABLE "partner_wholesale_tier_group_defaults" (
    "tier" "PartnerWholesaleTier" NOT NULL,
    "group_key" VARCHAR(80) NOT NULL,
    "wholesale_ratio" DECIMAL(12,6),
    "purchase_markup_percent" DECIMAL(8,4),
    "purchase_markup_ratios" JSONB,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "partner_wholesale_tier_group_defaults_pkey"
        PRIMARY KEY ("tier", "group_key"),
    CONSTRAINT "partner_wholesale_tier_group_defaults_rates_check" CHECK (
        ("wholesale_ratio" IS NOT NULL OR "purchase_markup_percent" IS NOT NULL) AND
        ("wholesale_ratio" IS NULL OR "wholesale_ratio" BETWEEN 0.000001 AND 100) AND
        ("purchase_markup_percent" IS NULL OR "purchase_markup_percent" BETWEEN 0 AND 1000) AND
        (("purchase_markup_percent" IS NULL AND "purchase_markup_ratios" IS NULL) OR
         ("purchase_markup_percent" IS NOT NULL AND "purchase_markup_ratios" IS NOT NULL AND
          jsonb_typeof("purchase_markup_ratios") = 'array'))
    )
);

WITH partner_model_prices AS (
    SELECT price.group_key, price.model, price.condition, MAX(price.wholesale_ratio) AS wholesale_ratio
    FROM partner_model_prices AS price
    JOIN tenants AS tenant ON tenant.id = price.tenant_id
    WHERE tenant.partner_owner_id IS NOT NULL
      AND price.wholesale_ratio IS NOT NULL
    GROUP BY price.group_key, price.model, price.condition
)
INSERT INTO "partner_wholesale_tier_model_prices" (
    "tier", "group_key", "model", "condition", "wholesale_ratio", "updated_at"
)
SELECT 'A', group_key, model, condition, wholesale_ratio, CURRENT_TIMESTAMP
FROM partner_model_prices;

WITH group_wholesale AS (
    SELECT price.group_key, MAX(price.wholesale_ratio) AS wholesale_ratio
    FROM partner_model_group_defaults AS price
    JOIN tenants AS tenant ON tenant.id = price.tenant_id
    WHERE tenant.partner_owner_id IS NOT NULL
      AND price.wholesale_ratio IS NOT NULL
    GROUP BY price.group_key
), purchase_markups AS (
    SELECT
        price.group_key,
        MAX(price.purchase_markup_percent) AS purchase_markup_percent,
        (array_agg(price.purchase_markup_ratios ORDER BY tenant.id))[1] AS purchase_markup_ratios
    FROM partner_model_group_defaults AS price
    JOIN tenants AS tenant ON tenant.id = price.tenant_id
    WHERE tenant.partner_owner_id IS NOT NULL
      AND price.purchase_markup_percent IS NOT NULL
    GROUP BY price.group_key
), group_keys AS (
    SELECT group_key FROM group_wholesale
    UNION
    SELECT group_key FROM purchase_markups
)
INSERT INTO "partner_wholesale_tier_group_defaults" (
    "tier", "group_key", "wholesale_ratio", "purchase_markup_percent",
    "purchase_markup_ratios", "updated_at"
)
SELECT
    'A', group_keys.group_key, group_wholesale.wholesale_ratio,
    purchase_markups.purchase_markup_percent, purchase_markups.purchase_markup_ratios,
    CURRENT_TIMESTAMP
FROM group_keys
LEFT JOIN group_wholesale USING (group_key)
LEFT JOIN purchase_markups USING (group_key);
