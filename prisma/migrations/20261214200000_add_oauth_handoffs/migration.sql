-- Additive: the previous Portal version does not read or write this table.
CREATE TABLE "oauth_handoffs" (
    "digest" VARCHAR(64) NOT NULL,
    "proof" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "oauth_handoffs_pkey" PRIMARY KEY ("digest")
);
CREATE INDEX "oauth_handoffs_expires_at_idx" ON "oauth_handoffs"("expires_at");
