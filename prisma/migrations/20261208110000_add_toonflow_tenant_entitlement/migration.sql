ALTER TABLE "tenants"
    ADD COLUMN "toonflow_enabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "toonflow_customer_enabled" BOOLEAN NOT NULL DEFAULT true;

-- All pre-existing Studio grants were issued exclusively to platform users.
ALTER TABLE "toonflow_grants"
    ADD COLUMN "tenant_id" UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    ADD COLUMN "portal_origin" TEXT;
