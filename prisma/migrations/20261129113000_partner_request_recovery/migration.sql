ALTER TABLE "partner_requests" ADD COLUMN "newapi_token_name" VARCHAR(191);

CREATE INDEX "partner_requests_newapi_user_id_newapi_token_id_status_idx"
    ON "partner_requests"("newapi_user_id", "newapi_token_id", "status");
