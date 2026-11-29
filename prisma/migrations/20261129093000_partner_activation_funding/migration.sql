ALTER TABLE "tenants" ADD COLUMN "partner_owner_id" UUID;
ALTER TABLE "orders" ADD COLUMN "funding_provider" TEXT;

CREATE UNIQUE INDEX "tenants_partner_owner_id_key" ON "tenants" ("partner_owner_id");

ALTER TABLE "tenants" ADD CONSTRAINT "tenants_partner_owner_id_fkey"
    FOREIGN KEY ("partner_owner_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "orders_pending_partner_activation_user_key" ON "orders" ("user_id")
    WHERE "order_type" = 'partner_activation' AND "status" = 'PENDING';

CREATE UNIQUE INDEX "orders_partner_offline_payment_reference_key" ON "orders" ("payment_trade_no")
    WHERE "order_type" = 'partner_activation' AND "payment_type" = 'partner_offline' AND "paid_at" IS NOT NULL;
