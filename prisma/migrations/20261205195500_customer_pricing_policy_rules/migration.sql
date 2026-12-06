ALTER TABLE "customer_official_price_rules" ADD COLUMN "condition" TEXT NOT NULL DEFAULT '';
DROP INDEX "customer_official_price_rules_user_id_tier_key_model_key_key";
CREATE UNIQUE INDEX "customer_official_price_rules_user_id_tier_key_model_key_co_key"
    ON "customer_official_price_rules"("user_id", "tier_key", "model_key", "condition");
ALTER TABLE "customer_pricing_bindings" ADD COLUMN "billing_mode" TEXT NOT NULL DEFAULT 'private_groups';
ALTER TABLE "customer_pricing_bindings" ADD COLUMN "policy_tier" JSONB;
