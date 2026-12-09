-- Last authenticated storage node budget report. Byte counters are decimal strings.
ALTER TABLE "toonflow_worker_nodes" ADD COLUMN "object_budget" JSONB;
ALTER TABLE "toonflow_worker_nodes" ADD CONSTRAINT "toonflow_worker_object_budget_check"
    CHECK ("object_budget" IS NULL OR ("storage_mode" = 'object' AND jsonb_typeof("object_budget") = 'object'));
