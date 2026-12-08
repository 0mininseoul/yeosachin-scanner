-- Drop the database leftovers of the self-hosted Instagram crawlers that #1063 (selfhosted_auth) and
-- #1064 (anonymous selfhosted / web_profile_info) removed from the analysis code on 2026-12-07.
-- Only objects that nothing references any more: no application code, script, worker, test,
-- database function, view, trigger or foreign key (pg_cron is not installed). The gate table holds
-- its one singleton row; the last reservation was 2026-12-07 13:40 KST, before the reader was
-- removed. No CASCADE: if anything still depends on an object, the migration fails.
--
-- Kept on purpose, because live functions still reference them. They go with the per-order
-- function cleanup (phase 2), which rewrites those functions anyway:
--   analysis_v2_selfhosted_auth_runs (cost rollup view and trigger, relationship/target evidence
--     checkpoints through the evidence-source loader, three per-order earlybird functions)
--   analysis_v2_load_selfhosted_auth_evidence_source, analysis_v2_valid_selfhosted_auth_evidence_source
--   checkpoint_analysis_v2_profile_primary, load_analysis_v2_reusable_target_profile_run
--     (no code caller since #1064, but pglite tests still use them as setup)
--
-- Rollback: re-run 20260716130001_add_selfhosted_profile_global_gate.sql in full, and from
-- 20260803140000_add_authenticated_selfhosted_scraper_receipts.sql only the JSON helper (lines 53-75),
-- the checkpoint (86-235) and the loader (237-327); its receipt table still exists. Current code has no
-- caller. Code from before #1063/#1064 still calls the gate, so restore these objects before rolling
-- a worker or Vercel deployment back past those PRs.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $guard$
DECLARE
    v_referrers text;
BEGIN
    SELECT pg_catalog.string_agg(p.oid::regprocedure::text, ', ')
      INTO v_referrers
      FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname NOT IN (
           'reserve_selfhosted_profile_request_start',
           'checkpoint_analysis_v2_selfhosted_auth_run',
           'load_analysis_v2_selfhosted_auth_run',
           'analysis_v2_selfhosted_auth_run_json'
       )
       AND p.prosrc ~ ('\m(reserve_selfhosted_profile_request_start|selfhosted_profile_request_start_gate'
           '|checkpoint_analysis_v2_selfhosted_auth_run|load_analysis_v2_selfhosted_auth_run'
           '|analysis_v2_selfhosted_auth_run_json)\M');
    IF v_referrers IS NOT NULL THEN
        RAISE EXCEPTION USING
            MESSAGE = 'SELFHOSTED_CRAWLER_LEFTOVER_STILL_REFERENCED',
            DETAIL = v_referrers,
            ERRCODE = '2BP01';
    END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.reserve_selfhosted_profile_request_start(integer, integer, integer);
DROP TABLE IF EXISTS public.selfhosted_profile_request_start_gate;
DROP FUNCTION IF EXISTS public.checkpoint_analysis_v2_selfhosted_auth_run(
    uuid, text, uuid, text, text, text, text, text, jsonb
);
DROP FUNCTION IF EXISTS public.load_analysis_v2_selfhosted_auth_run(uuid, text, uuid, text, text, text);
DROP FUNCTION IF EXISTS public.analysis_v2_selfhosted_auth_run_json(public.analysis_v2_selfhosted_auth_runs);

DO $verify$
BEGIN
    IF to_regclass('public.selfhosted_profile_request_start_gate') IS NOT NULL
       OR EXISTS (
           SELECT 1
             FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN (
                  'reserve_selfhosted_profile_request_start',
                  'checkpoint_analysis_v2_selfhosted_auth_run',
                  'load_analysis_v2_selfhosted_auth_run',
                  'analysis_v2_selfhosted_auth_run_json'
              )
       ) THEN
        RAISE EXCEPTION 'SELFHOSTED_CRAWLER_LEFTOVER_DROP_INCOMPLETE';
    END IF;
END
$verify$;

COMMIT;
