ALTER TABLE "toonflow_workspace_operations"
    DROP CONSTRAINT "toonflow_workspace_operations_state_check",
    ADD CONSTRAINT "toonflow_workspace_operations_state_check" CHECK (
        "kind" IN ('start', 'stop', 'inspect', 'resize', 'backup', 'restore', 'migrate', 'checkpoint')
        AND "state" IN ('pending', 'claimed', 'succeeded', 'failed', 'cancelled')
        AND "generation" > 0 AND jsonb_typeof("payload") = 'object'
        AND ("state" <> 'claimed' OR ("claim_token_hash" ~ '^[0-9a-f]{64}$' AND "claim_token_hash" IS NOT NULL AND "lease_until" IS NOT NULL))
    );
