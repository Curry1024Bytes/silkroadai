CREATE TABLE "pending_customer_registrations" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "password_hash" TEXT NOT NULL,
    "nickname" VARCHAR(64),
    "tenant_id" UUID NOT NULL,
    "signup_ip" TEXT,
    "signup_ua" VARCHAR(500),
    "invite_code" TEXT,
    "inviter_code_id" UUID,
    "inviter_reseller_id" UUID,
    "attribution_expires_at" TIMESTAMP(3),
    "token_hash" VARCHAR(64) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "verification_sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "pending_customer_registrations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "pending_customer_registrations_email_key"
    ON "pending_customer_registrations"("email");
CREATE UNIQUE INDEX "pending_customer_registrations_token_hash_key"
    ON "pending_customer_registrations"("token_hash");
CREATE INDEX "pending_customer_registrations_expires_at_idx"
    ON "pending_customer_registrations"("expires_at");

CREATE TABLE "verification_mail_events" (
    "id" UUID NOT NULL,
    "ip_hash" VARCHAR(64) NOT NULL,
    "email_hash" VARCHAR(64) NOT NULL,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "verification_mail_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "verification_mail_events_ip_hash_sent_at_idx"
    ON "verification_mail_events"("ip_hash", "sent_at");
CREATE INDEX "verification_mail_events_email_hash_sent_at_idx"
    ON "verification_mail_events"("email_hash", "sent_at");
CREATE INDEX "verification_mail_events_sent_at_idx"
    ON "verification_mail_events"("sent_at");
