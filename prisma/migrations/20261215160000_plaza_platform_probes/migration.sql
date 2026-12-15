BEGIN;
SET LOCAL lock_timeout = '5s';
-- Dedicated probe leases have no benchmark configuration. Their ID is the durable request identity.
ALTER TABLE model_quality_round_keys ALTER COLUMN config_id DROP NOT NULL;
CREATE TABLE model_platform_probes (
  id UUID PRIMARY KEY REFERENCES model_quality_round_keys(id) ON DELETE CASCADE ON UPDATE CASCADE,
  group_id UUID NOT NULL,
  model_id UUID NOT NULL,
  group_key TEXT NOT NULL,
  model_slug TEXT NOT NULL,
  protocol TEXT NOT NULL CHECK (protocol IN ('responses','messages','chat','images','embeddings')),
  slot TIMESTAMP(3) NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt IN (0,1)),
  state TEXT NOT NULL CHECK (state IN ('preparing','sending','passed','failed','unknown','skipped')),
  started_at TIMESTAMP(3) NOT NULL,
  sent_at TIMESTAMP(3),
  finished_at TIMESTAMP(3),
  ttft_ms INTEGER,
  duration_ms INTEGER,
  tps DOUBLE PRECISION,
  request_id TEXT,
  proxy_retried BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT,
  reservation_cny DECIMAL(16,6) NOT NULL CHECK (reservation_cny >= 0),
  actual_cny DECIMAL(16,6) CHECK (actual_cny >= 0),
  last_reconcile_at TIMESTAMP(3),
  CONSTRAINT model_platform_probes_group_id_model_id_slot_attempt_key UNIQUE (group_id,model_id,slot,attempt)
);
CREATE INDEX model_platform_probes_started_at_idx ON model_platform_probes(started_at);
CREATE INDEX model_platform_probes_state_finished_at_idx ON model_platform_probes(state,finished_at);
CREATE INDEX model_platform_probes_unsettled ON model_platform_probes(last_reconcile_at) WHERE actual_cny IS NULL;
COMMIT;
