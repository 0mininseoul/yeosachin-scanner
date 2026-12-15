-- The agreed-list waiver (20261215050000) accepts two agreeing paid Actors instead of three
-- (owner, 2026-12-15): when two different Actors among the primary, official and Coregent
-- collectors read the same accounts and the list holds at least 95% of the declared count,
-- the list is kept below the allow_missing_10_v1 policy.
-- The worker names the earlier read of the agreeing pair, which is the first read of its Actor
-- for the side. analysis_v2_agreed_provider_list_side therefore checks:
-- 1. the named run is a succeeded, settled, secondary run of one of the three Actors in the
--    relationships job, with that side's key and run, and no earlier run of the same Actor for
--    the side (a re-read is never named);
-- 2. a succeeded, settled, secondary run of a different one of the three Actors exists for the
--    same side (the witness; a Coregent re-read may be it);
-- 3. everything else as before: production allow_missing_10_v1 request, 1..1200 declared, a
--    count from 95% up to below the policy.
-- The function keeps its signature, owner and privileges (EXECUTE revoked from every API role).
-- Rollback: the 20261215050000 body (Coregent named run, primary and official witnesses).
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.analysis_v2_agreed_provider_list_side(
    p_request_id uuid,
    p_side text,
    p_provider text,
    p_provider_run_id text,
    p_provider_operation_key text,
    p_declared integer,
    p_collected integer
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $function$
    SELECT coalesce(
        p_side IN ('followers', 'following')
        AND p_provider = 'apify'
        AND p_declared BETWEEN 1 AND 1200
        AND p_collected BETWEEN 0 AND p_declared - 1
        AND p_collected::bigint * 20 >= p_declared::bigint * 19
        AND NOT public.analysis_v2_relationship_coverage_met('allow_missing_10_v1', p_declared, p_collected)
        AND p_provider_operation_key ~ ('^relationship-' || p_side || ':[0-9a-f]{64}$')
        AND EXISTS (
            SELECT FROM public.analysis_requests r
            WHERE r.id = p_request_id
              AND r.pipeline_version = 'v2'
              AND r.plan_access_mode_snapshot = 'production'
              AND r.relationship_coverage_policy = 'allow_missing_10_v1'
        )
        AND EXISTS (
            SELECT FROM public.analysis_v2_provider_runs run
            WHERE (run.request_id, run.job_key, run.operation_key, run.run_id)
                  = (p_request_id, 'track:relationships:collect', p_provider_operation_key, p_provider_run_id)
              AND (run.logical_provider, run.credential_slot, run.status) = ('apify', 'secondary', 'succeeded')
              AND run.actor_id IN (
                  'scraping_solutions/instagram-scraper-followers-following-no-cookies',
                  'apify/instagram-followers-following-scraper',
                  'coregent/instagram-followers-following-scraper')
              AND run.actual_usage_usd IS NOT NULL
              AND run.usage_reconciled_at IS NOT NULL
              -- The named run is the side's first read of its Actor, never a later re-read.
              AND NOT EXISTS (
                  SELECT FROM public.analysis_v2_provider_runs earlier
                  WHERE (earlier.request_id, earlier.job_key, earlier.actor_id)
                        = (run.request_id, run.job_key, run.actor_id)
                    AND pg_catalog.split_part(earlier.operation_key, ':', 1) = 'relationship-' || p_side
                    AND earlier.reserved_at < run.reserved_at
              )
              -- A different one of the three Actors read the same side.
              AND EXISTS (
                  SELECT FROM public.analysis_v2_provider_runs witness
                  WHERE (witness.request_id, witness.job_key, witness.logical_provider, witness.credential_slot, witness.status)
                        = (run.request_id, run.job_key, 'apify', 'secondary', 'succeeded')
                    AND pg_catalog.split_part(witness.operation_key, ':', 1) = 'relationship-' || p_side
                    AND witness.actor_id IN (
                        'scraping_solutions/instagram-scraper-followers-following-no-cookies',
                        'apify/instagram-followers-following-scraper',
                        'coregent/instagram-followers-following-scraper')
                    AND witness.actor_id <> run.actor_id
                    AND witness.actual_usage_usd IS NOT NULL
                    AND witness.usage_reconciled_at IS NOT NULL
              )
        ),
        false
    );
$function$;

COMMIT;
