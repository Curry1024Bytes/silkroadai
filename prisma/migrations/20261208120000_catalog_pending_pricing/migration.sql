ALTER TABLE "catalog_models"
    ADD COLUMN "pending_upstream_map" JSONB NOT NULL DEFAULT '{}',
    ADD COLUMN "pricing_draft" BOOLEAN NOT NULL DEFAULT false;
