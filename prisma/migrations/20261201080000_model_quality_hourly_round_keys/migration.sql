BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "model_quality_configs" ALTER COLUMN "token_id" DROP NOT NULL;

CREATE TABLE "model_quality_round_keys" (
    "id" UUID NOT NULL,
    "config_id" UUID NOT NULL,
    "scheduled_at" TIMESTAMP(3) NOT NULL,
    "portal_user_id" UUID NOT NULL,
    "newapi_user_id" INTEGER NOT NULL,
    "newapi_group" TEXT NOT NULL,
    "group_key" TEXT NOT NULL,
    "model_slug" TEXT NOT NULL,
    "token_name" TEXT NOT NULL,
    "quota" INTEGER NOT NULL CHECK ("quota" > 0),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "create_attempted_at" TIMESTAMP(3),
    "newapi_token_id" INTEGER,
    "deleted_at" TIMESTAMP(3),
    "last_cleanup_at" TIMESTAMP(3),
    CONSTRAINT "model_quality_round_keys_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "model_quality_round_keys_config_id_fkey" FOREIGN KEY ("config_id")
        REFERENCES "model_quality_configs"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "model_quality_round_keys_config_id_scheduled_at_key"
    ON "model_quality_round_keys"("config_id", "scheduled_at");
CREATE UNIQUE INDEX "model_quality_round_keys_token_name_key"
    ON "model_quality_round_keys"("token_name");
CREATE UNIQUE INDEX "model_quality_round_keys_newapi_token_id_key"
    ON "model_quality_round_keys"("newapi_token_id");
CREATE INDEX "model_quality_round_keys_deleted_at_last_cleanup_at_idx"
    ON "model_quality_round_keys"("deleted_at", "last_cleanup_at");

COMMIT;
