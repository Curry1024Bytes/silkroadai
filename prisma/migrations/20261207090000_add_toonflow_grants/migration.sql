CREATE TABLE "toonflow_grants" (
    "portal_session_hash" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "token_version" INTEGER NOT NULL,
    "portal_expires_at" TIMESTAMP(3) NOT NULL,
    "ticket_hash" TEXT,
    "ticket_expires_at" TIMESTAMP(3),
    "studio_session_hash" TEXT,
    "studio_expires_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "toonflow_grants_pkey" PRIMARY KEY ("portal_session_hash"),
    CONSTRAINT "toonflow_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "toonflow_grants_ticket_hash_key" ON "toonflow_grants"("ticket_hash");
CREATE UNIQUE INDEX "toonflow_grants_studio_session_hash_key" ON "toonflow_grants"("studio_session_hash");
CREATE INDEX "toonflow_grants_user_id_idx" ON "toonflow_grants"("user_id");
CREATE INDEX "toonflow_grants_portal_expires_at_idx" ON "toonflow_grants"("portal_expires_at");
