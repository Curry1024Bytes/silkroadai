CREATE TABLE "partner_demos" (
    "tenant_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "session" JSONB,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "partner_demos_pkey" PRIMARY KEY ("tenant_id"),
    CONSTRAINT "partner_demos_tenant_id_fkey" FOREIGN KEY ("tenant_id")
        REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
