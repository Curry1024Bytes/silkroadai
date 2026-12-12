ALTER TABLE "channel_groups"
ADD COLUMN "billing_unit" VARCHAR(16);

ALTER TABLE "channel_groups"
ADD CONSTRAINT "channel_groups_billing_unit_check"
CHECK ("billing_unit" IS NULL OR "billing_unit" IN ('token', 'image', 'second', 'call'));

-- Backfill only groups whose current catalog prices all have one clear billing unit.
-- Mixed or unpriced groups remain NULL and must be explicitly configured by an admin.
WITH current_prices AS (
    SELECT DISTINCT ON (price."model_id", price."tier")
        price."model_id",
        price."tier",
        price."input_cny_per_1m",
        price."output_cny_per_1m",
        price."per_image_cny",
        price."billing_details",
        COALESCE(model."tenant_id", '00000000-0000-0000-0000-000000000001') AS "tenant_id"
    FROM "catalog_prices" AS price
    JOIN "catalog_models" AS model ON model."id" = price."model_id"
    WHERE price."effective_from" <= CURRENT_TIMESTAMP
    ORDER BY price."model_id", price."tier", price."effective_from" DESC, price."id" DESC
), classified AS (
    SELECT
        "tenant_id",
        "tier",
        CASE
            WHEN "billing_details"->>'unit' = 'cny_per_second' THEN 'second'
            WHEN "billing_details"->>'unit' = 'cny_per_image' THEN 'image'
            WHEN "billing_details"->>'unit' = 'cny_per_request' THEN 'call'
            WHEN "billing_details"->>'unit' = 'cny_per_million_tokens' THEN 'token'
            WHEN "per_image_cny" IS NULL AND ("input_cny_per_1m" IS NOT NULL OR "output_cny_per_1m" IS NOT NULL)
                THEN 'token'
            -- Legacy per_image_cny is shared storage for image/request prices, so without a
            -- structured unit it is ambiguous and must be set by an administrator.
            ELSE NULL
        END AS unit
    FROM current_prices
), consensus AS (
    SELECT "tenant_id", "tier", MIN(unit) AS unit
    FROM classified
    GROUP BY "tenant_id", "tier"
    HAVING COUNT(*) = COUNT(unit) AND COUNT(DISTINCT unit) = 1
)
UPDATE "channel_groups" AS group_row
SET "billing_unit" = consensus.unit
FROM consensus
WHERE group_row."key" = consensus."tier"
  AND COALESCE(group_row."tenant_id", '00000000-0000-0000-0000-000000000001') = consensus."tenant_id";
