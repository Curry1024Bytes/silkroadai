BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "partner_model_prices" ADD COLUMN "owner_ratio" DECIMAL(12, 6);

COMMIT;
