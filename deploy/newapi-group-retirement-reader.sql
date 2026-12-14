-- Run after newapi-margin-reader.sql on the new-api PostgreSQL database.
-- Token ownership, account membership and routing inventory only. No credentials,
-- customer names, request bodies, IP lists, balances or write grants.
BEGIN;
SET LOCAL lock_timeout='3s';
CREATE SCHEMA IF NOT EXISTS portal_retirement;
REVOKE ALL ON SCHEMA portal_retirement FROM PUBLIC;
CREATE OR REPLACE VIEW portal_retirement.tokens WITH (security_barrier=true) AS
SELECT id,user_id,"group" AS group_name,status,unlimited_quota,
       CASE WHEN "group"='auto' AND deleted_at IS NULL THEN nullif(auto_groups,'')::jsonb END AS automatic,
       deleted_at IS NOT NULL AS deleted,
       encode(sha256(convert_to(regexp_replace(key,'^sk-',''),'UTF8')),'hex') AS fingerprint,
       model_limits_enabled, cross_group_retry, expired_time
FROM public.tokens;
CREATE OR REPLACE VIEW portal_retirement.accounts WITH (security_barrier=true) AS
SELECT id,role,"group" AS group_name FROM public.users WHERE deleted_at IS NULL;
CREATE OR REPLACE VIEW portal_retirement.channels WITH (security_barrier=true) AS
SELECT id,btrim(unnest(string_to_array("group",','))) AS group_name FROM public.channels;
CREATE OR REPLACE VIEW portal_retirement.routes WITH (security_barrier=true) AS
SELECT "group" AS group_name,model,channel_id,enabled FROM public.abilities;
CREATE OR REPLACE VIEW portal_retirement.settings WITH (security_barrier=true) AS
SELECT key,value FROM public.options WHERE key IN ('UserUsableGroups','GroupRatio','GroupGroupRatio',
 'group_ratio_setting.group_ratio','group_ratio_setting.group_group_ratio',
 'group_ratio_setting.group_special_usable_group','TopupGroupRatio','AutoGroups');
REVOKE ALL ON portal_retirement.tokens,portal_retirement.accounts,portal_retirement.channels,
 portal_retirement.routes,portal_retirement.settings FROM PUBLIC;
GRANT USAGE ON SCHEMA portal_retirement TO portal_margin_reader;
GRANT SELECT ON portal_retirement.tokens,portal_retirement.accounts,portal_retirement.channels,
 portal_retirement.routes,portal_retirement.settings TO portal_margin_reader;
COMMIT;
