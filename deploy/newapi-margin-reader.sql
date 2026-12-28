-- Run in the new-api database as the view owner with SELECT on logs, tasks and channels.
-- Give the Portal's dedicated login membership in portal_margin_reader.
BEGIN;

DO $roles$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portal_margin_reader') THEN
        CREATE ROLE portal_margin_reader NOLOGIN;
    END IF;
END
$roles$;

CREATE SCHEMA IF NOT EXISTS portal_margin;
REVOKE ALL ON SCHEMA portal_margin FROM PUBLIC;
GRANT USAGE ON SCHEMA portal_margin TO portal_margin_reader;

-- Stored metadata is text. Unparseable historical rows still contribute their quota.
-- The exception block opens a subtransaction, so this helper must run outside parallel workers.
CREATE OR REPLACE FUNCTION portal_margin.log_meta(value text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE PARALLEL UNSAFE STRICT
SET search_path TO pg_catalog
AS $function$
BEGIN
    RETURN value::jsonb;
EXCEPTION WHEN data_exception THEN
    RETURN NULL;
END
$function$;

REVOKE ALL ON FUNCTION portal_margin.log_meta(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION portal_margin.log_meta(text) TO portal_margin_reader;

CREATE OR REPLACE VIEW portal_margin.charge_events WITH (security_barrier = true) AS
SELECT id, user_id, created_at, type, channel_id, channel_name, "group" AS group_name, model_name,
       quota, request_id, upstream_request_id,
       nullif(meta->>'task_id','') AS task_id,
       coalesce(meta->>'is_task' = 'true', false) AS is_task,
       prompt_tokens, completion_tokens,
       jsonb_strip_nulls(jsonb_build_object(
           'model_ratio', meta->'model_ratio', 'completion_ratio', meta->'completion_ratio',
           'cache_ratio', meta->'cache_ratio', 'cache_creation_ratio', meta->'cache_creation_ratio',
           'model_price', meta->'model_price',
           'tool_surcharges', CASE WHEN jsonb_typeof(meta->'tool_surcharges') = 'array' THEN
               (SELECT jsonb_agg(jsonb_build_object('count', item->'count', 'price', item->'price'))
                FROM jsonb_array_elements(meta->'tool_surcharges') item) END,
           'group_ratio', meta->'group_ratio', 'user_group_ratio', meta->'user_group_ratio',
           'expr_b64', meta->'expr_b64', 'billing_mode', meta->'billing_mode',
           'billing_unit', meta->'billing_unit', 'matched_tier', meta->'matched_tier',
           'cache_tokens', meta->'cache_tokens', 'cache_creation_tokens', meta->'cache_creation_tokens',
           'cache_creation_tokens_5m', meta->'cache_creation_tokens_5m',
           'cache_creation_tokens_1h', meta->'cache_creation_tokens_1h',
           'cache_creation_tokens_12h', meta->'cache_creation_tokens_12h',
           'usage_semantic', meta->'usage_semantic', 'audio_input_token_count', meta->'audio_input_token_count',
           'audio_input', meta->'audio_input', 'image_count', meta->'image_count'
       )) AS billing,
       coalesce(token_name ~ '^quality-round-[0-9a-f]{32}$', false) AS is_quality_round
FROM public.logs
CROSS JOIN LATERAL (SELECT portal_margin.log_meta(other) AS meta OFFSET 0) parsed
WHERE type IN (2, 5, 6);

CREATE OR REPLACE VIEW portal_margin.task_refs WITH (security_barrier = true) AS
SELECT task_id, user_id, channel_id, submit_time, finish_time, status,
       coalesce(nullif(private_data->>'upstream_task_id',''),nullif(data->>'id','')) AS upstream_task_id,
       properties->>'origin_model_name' AS origin_model,
       properties->>'upstream_model_name' AS upstream_model,
       data->>'model' AS delivered_model,
       data#>>'{usage,total_tokens}' AS final_tokens,
       data->>'resolution' AS final_resolution,
       coalesce(data->>'seconds', data->>'duration') AS final_seconds,
       private_data#>>'{billing_context,tiered_snapshot,usage_facts,resolution}' AS resolution,
       private_data#>>'{billing_context,tiered_snapshot,usage_facts,video_input}' AS video_input,
       private_data#>>'{billing_context,tiered_snapshot,usage_facts,seconds}' AS seconds,
       private_data#>>'{billing_context,tiered_snapshot,usage_facts,calls}' AS calls,
       (SELECT CASE lower(rtrim(c.base_url, '/'))
                   WHEN 'https://token.xinhankr.com' THEN 'kemei'
                   WHEN 'https://www.aigasapi.com' THEN 'aigas'
               END FROM public.channels c WHERE c.id = tasks.channel_id
                 AND nullif(tasks.private_data->>'upstream_task_id','') IS NOT NULL) AS supplier
FROM public.tasks;

REVOKE ALL ON portal_margin.charge_events, portal_margin.task_refs FROM PUBLIC;
GRANT SELECT ON portal_margin.charge_events, portal_margin.task_refs TO portal_margin_reader;

COMMIT;
