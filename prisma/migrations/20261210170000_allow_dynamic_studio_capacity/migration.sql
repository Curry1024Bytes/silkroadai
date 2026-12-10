ALTER TABLE "toonflow_worker_nodes"
    DROP CONSTRAINT "toonflow_worker_nodes_capacity_check",
    ADD CONSTRAINT "toonflow_worker_nodes_capacity_check" CHECK (
        "cpu_millis" > 0 AND "memory_bytes" > 0 AND "disk_bytes" > 0 AND "max_running" >= 0
        AND "available_cpu_millis" BETWEEN 0 AND "cpu_millis"
        AND "available_memory_bytes" BETWEEN 0 AND "memory_bytes"
        AND "available_disk_bytes" BETWEEN 0 AND "disk_bytes"
    );

ALTER TABLE "toonflow_resource_policies"
    DROP CONSTRAINT "toonflow_resource_policies_capacity_check",
    ADD CONSTRAINT "toonflow_resource_policies_capacity_check" CHECK (
        "id" = 'global' AND "storage_quota_bytes" > 0 AND "cpu_millis" > 0 AND "memory_bytes" > 0
        AND "max_running" >= 0 AND "disk_reserve_bytes" >= 0
        AND "idle_timeout_seconds" > 0 AND "heartbeat_timeout_seconds" > 0
    );
