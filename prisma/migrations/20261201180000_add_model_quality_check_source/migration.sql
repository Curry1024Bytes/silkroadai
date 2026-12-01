ALTER TABLE "model_quality_checks"
    ADD COLUMN "source" TEXT NOT NULL DEFAULT 'automatic',
    ADD CONSTRAINT "model_quality_checks_source_check" CHECK ("source" IN ('automatic', 'manual'));
