CREATE TABLE "display_price_feeds" (
    "tenant_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "usd_cny" DECIMAL(14,8),
    "automatic" BOOLEAN NOT NULL DEFAULT true,
    "checked_at" TIMESTAMP(3),
    "fetched_at" TIMESTAMP(3),
    "error" TEXT,
    "snapshot" JSONB NOT NULL DEFAULT '[]',
    CONSTRAINT "display_price_feeds_pkey" PRIMARY KEY ("tenant_id"),
    CONSTRAINT "valid_display_fx" CHECK ("usd_cny" > 0 AND "usd_cny" <= 1000)
);
CREATE TABLE "display_price_editions" (
    "tenant_id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL,
    "content" JSONB NOT NULL,
    "action" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "display_price_editions_pkey" PRIMARY KEY ("tenant_id", "slug", "revision")
);
