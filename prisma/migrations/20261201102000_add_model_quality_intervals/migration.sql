BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "model_quality_configs"
    ADD COLUMN "interval_minutes" INTEGER NOT NULL DEFAULT 60,
    ALTER COLUMN "daily_budget_cny" SET DEFAULT 2,
    ALTER COLUMN "reserve_per_check_cny" SET DEFAULT 1,
    ADD CONSTRAINT "model_quality_configs_interval_check"
        CHECK ("interval_minutes" IN (30, 60, 120, 240, 360, 720, 1440));

ALTER TABLE "model_quality_round_keys"
    ALTER COLUMN "quota" DROP NOT NULL,
    ADD COLUMN "created_at" TIMESTAMP(3);

UPDATE "model_quality_round_keys" SET "created_at" = "scheduled_at";

ALTER TABLE "model_quality_round_keys"
    ALTER COLUMN "created_at" SET NOT NULL,
    ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP;

COMMIT;
