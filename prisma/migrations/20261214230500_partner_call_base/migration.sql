-- Optional frozen reference for partner ratios on a dedicated per-call audio group.
-- The operator captures it under the pricing lock before changing the native formula.
ALTER TABLE "channel_groups" ADD COLUMN "partner_call_base_cny" DECIMAL(20,8);
