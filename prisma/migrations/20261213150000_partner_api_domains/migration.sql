CREATE TABLE "partner_api_claims" (
    "tenant_id" UUID PRIMARY KEY REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "domain" VARCHAR(253) NOT NULL,
    "token" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "partner_api_domains" (
    "domain" VARCHAR(253) PRIMARY KEY CHECK (domain = lower(domain)),
    "tenant_id" UUID NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "state" VARCHAR(16) NOT NULL CHECK (state IN ('verified','active','retiring')),
    "valid_until" TIMESTAMP(3),
    CHECK (state = 'active' OR valid_until IS NOT NULL)
);
CREATE UNIQUE INDEX "partner_api_domains_tenant_id_state_key" ON "partner_api_domains"("tenant_id", "state");
