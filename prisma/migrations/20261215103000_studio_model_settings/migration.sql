BEGIN;
CREATE TABLE "studio_model_settings" (
    "slug" TEXT PRIMARY KEY,
    "policy" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMP(3) NOT NULL
);
ALTER TABLE "toonflow_model_submissions"
    DROP CONSTRAINT "toonflow_model_submissions_kind_check",
    ADD CONSTRAINT "toonflow_model_submissions_kind_check" CHECK ("kind" IN ('image', 'video', 'audio'));
COMMIT;
