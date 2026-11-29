BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "partner_requests" ADD COLUMN "original_newapi_token_id" INTEGER;

CREATE INDEX "partner_requests_original_token_idx"
    ON "partner_requests"("tenant_id", "user_id", "original_newapi_token_id");

COMMIT;
