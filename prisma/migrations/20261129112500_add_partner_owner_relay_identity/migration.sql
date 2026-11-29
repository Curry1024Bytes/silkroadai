CREATE TABLE "partner_owner_relay_identities" (
    "tenant_id" UUID NOT NULL,
    "username" VARCHAR(20) NOT NULL,
    "password_ciphertext" TEXT NOT NULL,
    "newapi_user_id" INTEGER,
    "access_token_ciphertext" TEXT,
    "pat_creation_started" BOOLEAN NOT NULL DEFAULT FALSE,
    "verified_at" TIMESTAMP(3),
    CONSTRAINT "partner_owner_relay_identities_pkey" PRIMARY KEY ("tenant_id"),
    CONSTRAINT "partner_owner_relay_identities_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "partner_owner_relay_identities_username_key" ON "partner_owner_relay_identities" ("username");
CREATE UNIQUE INDEX "partner_owner_relay_identities_newapi_user_id_key" ON "partner_owner_relay_identities" ("newapi_user_id");
