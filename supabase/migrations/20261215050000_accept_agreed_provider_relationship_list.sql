-- Accept a short paid relationship list when every paid Actor returned exactly the same accounts
-- and it holds at least 95% of the declared count (order 43d0d51a, 2026-12-15).
--
-- The target of order 43d0d51a declares 376 followers and 372 following. The primary
-- (scraping_solutions), official Apify and Coregent Actors, then two Coregent re-reads, returned
-- the same 361 followers and 355 following, account for account; two more reads an hour later
-- returned them again. allow_missing_10_v1 needs 366 and 362, so track:relationships:collect
-- failed with SCRAPING_INCOMPLETE_ERROR after every relationship run had succeeded.
--
-- The worker now keeps the Coregent list without re-reading it when the primary, official and
-- Coregent lists for that side hold the same accounts (no account ID disagrees) and the list
-- holds at least 95% of the declared count. Otherwise it re-reads as before (#1170), and a list
-- below 95% still stops for review. The owner approved this rule on 2026-12-15.
--
-- 1. analysis_v2_agreed_provider_list_side checks what the database can see: a production
--    allow_missing_10_v1 request, a succeeded and settled secondary Coregent run in the
--    relationships job with that side's key and run that is the side's first Coregent run,
--    succeeded and settled secondary runs of the primary and official Actors for the same side,
--    and a count between 95% and the policy. The side CHECK keeps the waiver off a merged or
--    supplemented list (primary_provider_run_id set).
-- 2. analysis_v2_relationship_sides.coverage_waiver records the waiver on the side; the
--    checkpoint writes it only when that check passes and compares it on a replayed checkpoint.
--    The side JSON returns agreedProviderList for it.
-- 3. analysis_v2_result_summaries.{followers,following}_coverage_waiver copy it into the report,
--    whose JSON returns coverageWaiver agreed_provider_list for that side. The result finalizer
--    and the admin order list accept the waived side.
-- 4. Both relationship-count CHECKs accept a waived side between 95% and the policy.
-- 5. resume_failed_paid_analysis_v1 no longer refuses a relationships job that already re-read a
--    side: its replay reads the saved lists again, and an agreed list now passes.
-- Every routine is patched in place from its production body; each patch must match exactly once.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.analysis_v2_agreed_provider_list_side(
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
              AND (run.logical_provider, run.actor_id, run.credential_slot, run.status)
                  = ('apify', 'coregent/instagram-followers-following-scraper', 'secondary', 'succeeded')
              AND run.actual_usage_usd IS NOT NULL
              AND run.usage_reconciled_at IS NOT NULL
              -- The agreed list is the side's first Coregent read, never a later re-read.
              AND NOT EXISTS (
                  SELECT FROM public.analysis_v2_provider_runs earlier
                  WHERE (earlier.request_id, earlier.job_key, earlier.actor_id)
                        = (run.request_id, run.job_key, run.actor_id)
                    AND pg_catalog.split_part(earlier.operation_key, ':', 1) = 'relationship-' || p_side
                    AND earlier.reserved_at < run.reserved_at
              )
        )
        AND (
            SELECT count(DISTINCT witness.actor_id)
            FROM public.analysis_v2_provider_runs witness
            WHERE (witness.request_id, witness.job_key, witness.logical_provider, witness.credential_slot, witness.status)
                  = (p_request_id, 'track:relationships:collect', 'apify', 'secondary', 'succeeded')
              AND pg_catalog.split_part(witness.operation_key, ':', 1) = 'relationship-' || p_side
              AND witness.actor_id IN (
                  'scraping_solutions/instagram-scraper-followers-following-no-cookies',
                  'apify/instagram-followers-following-scraper')
              AND witness.actual_usage_usd IS NOT NULL
              AND witness.usage_reconciled_at IS NOT NULL
        ) = 2,
        false
    );
$function$;
REVOKE ALL ON FUNCTION public.analysis_v2_agreed_provider_list_side(uuid,text,text,text,text,integer,integer)
    FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.analysis_v2_relationship_sides
    ADD COLUMN coverage_waiver text,
    ADD CONSTRAINT analysis_v2_relationship_sides_coverage_waiver_check CHECK (
        coverage_waiver IS NULL OR COALESCE(
            coverage_waiver = 'agreed_provider_list'
            AND source_status = 'collected'
            AND provider = 'apify'
            -- A merged or supplemented list never carries it.
            AND primary_provider_run_id IS NULL
            AND relationship_coverage_policy = 'allow_missing_10_v1'
            AND declared_count > 0
            AND collected_count < declared_count
            AND collected_count::integer * 20 >= declared_count::integer * 19
            AND NOT public.analysis_v2_relationship_coverage_met(
                relationship_coverage_policy, declared_count::integer, collected_count::integer),
            false
        )
    );

ALTER TABLE public.analysis_v2_result_summaries
    ADD COLUMN followers_coverage_waiver text,
    ADD COLUMN following_coverage_waiver text,
    ADD CONSTRAINT analysis_v2_result_summaries_followers_waiver_check CHECK (
        followers_coverage_waiver IS NULL OR COALESCE(
            followers_coverage_waiver = 'agreed_provider_list'
            AND relationship_coverage_policy = 'allow_missing_10_v1'
            AND followers_declared > 0
            AND followers_collected < followers_declared
            AND followers_collected::integer * 20 >= followers_declared::integer * 19,
            false
        )
    ),
    ADD CONSTRAINT analysis_v2_result_summaries_following_waiver_check CHECK (
        following_coverage_waiver IS NULL OR COALESCE(
            following_coverage_waiver = 'agreed_provider_list'
            AND relationship_coverage_policy = 'allow_missing_10_v1'
            AND following_declared > 0
            AND following_collected < following_declared
            AND following_collected::integer * 20 >= following_declared::integer * 19,
            false
        )
    );

-- The relationship-count CHECKs stay NOT VALID; they gain one accepted case per side.
DO $constraints$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.analysis_v2_relationship_sides', 'analysis_v2_relationship_sides_count_check',
         $old$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (declared_count)::integer, (collected_count)::integer) OR $old$,
         $new$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (declared_count)::integer, (collected_count)::integer) OR COALESCE(((coverage_waiver = 'agreed_provider_list'::text) AND (relationship_coverage_policy = 'allow_missing_10_v1'::text) AND (((collected_count)::integer * 20) >= ((declared_count)::integer * 19))), false) OR $new$),
        ('public.analysis_v2_result_summaries', 'analysis_v2_result_summary_coverage_check',
         $old$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (followers_declared)::integer, (followers_collected)::integer) OR $old$,
         $new$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (followers_declared)::integer, (followers_collected)::integer) OR COALESCE(((followers_coverage_waiver = 'agreed_provider_list'::text) AND (relationship_coverage_policy = 'allow_missing_10_v1'::text) AND (((followers_collected)::integer * 20) >= ((followers_declared)::integer * 19))), false) OR $new$),
        ('public.analysis_v2_result_summaries', 'analysis_v2_result_summary_coverage_check',
         $old$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (following_declared)::integer, (following_collected)::integer) OR $old$,
         $new$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (following_declared)::integer, (following_collected)::integer) OR COALESCE(((following_coverage_waiver = 'agreed_provider_list'::text) AND (relationship_coverage_policy = 'allow_missing_10_v1'::text) AND (((following_collected)::integer * 20) >= ((following_declared)::integer * 19))), false) OR $new$)
    ) AS patches(relation, constraint_name, original, replacement) LOOP
        SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO STRICT definition
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = patch.relation::regclass AND c.conname = patch.constraint_name;
        IF cardinality(string_to_array(definition, patch.original)) <> 2
           OR right(definition, 10) <> ' NOT VALID' THEN
            RAISE EXCEPTION 'AGREED_PROVIDER_LIST_CONSTRAINT_DRIFT %', patch.constraint_name;
        END IF;
        EXECUTE pg_catalog.format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
            patch.relation, patch.constraint_name, patch.constraint_name,
            replace(definition, patch.original, patch.replacement));
    END LOOP;
END;
$constraints$;

DO $routines$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        -- Checkpoint: decide the waiver from the database's own evidence, gate on it, store it,
        -- and compare it on a replayed checkpoint.
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$    v_computed_hash TEXT;
$old$,
         $new$    v_computed_hash TEXT;
    v_coverage_waiver TEXT;
$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$    IF v_collected_count > p_declared_count
       OR (
           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)
$old$,
         $new$    v_coverage_waiver := CASE WHEN public.analysis_v2_agreed_provider_list_side(
        p_request_id,p_side,p_provider,p_provider_run_id,p_provider_operation_key,p_declared_count,v_collected_count)
        THEN 'agreed_provider_list' END;
    IF v_collected_count > p_declared_count
       OR (
           NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,p_declared_count,v_collected_count)
           AND v_coverage_waiver IS NULL
$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$           OR v_side.result_hash IS DISTINCT FROM p_result_hash THEN
$old$,
         $new$           OR v_side.result_hash IS DISTINCT FROM p_result_hash
           OR v_side.coverage_waiver IS DISTINCT FROM v_coverage_waiver THEN
$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$        input_hash,
        result_hash,
        completed_at,
$old$,
         $new$        input_hash,
        result_hash,
        coverage_waiver,
        completed_at,
$new$),
        ('public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
         $old$        p_input_hash,
        p_result_hash,
        v_now,
$old$,
         $new$        p_input_hash,
        p_result_hash,
        v_coverage_waiver,
        v_now,
$new$),
        -- Side manifest.
        ('public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)',
         $old$                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
$old$,
         $new$                 WHEN p_side.coverage_waiver = 'agreed_provider_list'
                    AND p_side.relationship_coverage_policy = 'allow_missing_10_v1'
                 THEN '{"agreedProviderList":true}'::jsonb
                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
$new$),
        -- Result finalizer: accept a waived side, and copy each side's waiver into the report.
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
            AND v_followers.coverage_waiver IS DISTINCT FROM 'agreed_provider_list'
$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_following.declared_count,v_following.collected_count)
$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_following.declared_count,v_following.collected_count)
            AND v_following.coverage_waiver IS DISTINCT FROM 'agreed_provider_list'
$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$        relationship_coverage_policy,
        detected_mutuals, public_mutuals, private_mutuals, screened_mutuals,
$old$,
         $new$        relationship_coverage_policy, followers_coverage_waiver, following_coverage_waiver,
        detected_mutuals, public_mutuals, private_mutuals, screened_mutuals,
$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$        v_request.relationship_coverage_policy,
        v_relationship.mutual_count, v_relationship.public_count,
$old$,
         $new$        v_request.relationship_coverage_policy, v_followers.coverage_waiver, v_following.coverage_waiver,
        v_relationship.mutual_count, v_relationship.public_count,
$new$),
        -- Report JSON.
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$                 WHEN p_summary.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
$old$,
         $new$                 WHEN p_summary.followers_coverage_waiver = 'agreed_provider_list'
                    AND p_summary.relationship_coverage_policy = 'allow_missing_10_v1'
                 THEN '{"coverageWaiver":"agreed_provider_list"}'::jsonb
                 WHEN p_summary.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$                 THEN '{"coverageWaiver":"approved_following_shortfall"}'::jsonb ELSE '{}'::jsonb END,
$old$,
         $new$                 THEN '{"coverageWaiver":"approved_following_shortfall"}'::jsonb
                 WHEN p_summary.following_coverage_waiver = 'agreed_provider_list'
                    AND p_summary.relationship_coverage_policy = 'allow_missing_10_v1'
                 THEN '{"coverageWaiver":"agreed_provider_list"}'::jsonb ELSE '{}'::jsonb END,
$new$),
        -- Admin order list: a published report with a waived side is not a relationship gap.
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
                         OR (published_summary.followers_coverage_waiver = 'agreed_provider_list'
                             AND (bundle.followers_declared,bundle.followers_collected)
                                 = (published_summary.followers_declared,published_summary.followers_collected))
$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.following_declared,bundle.following_collected)
$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.following_declared,bundle.following_collected)
                         OR (published_summary.following_coverage_waiver = 'agreed_provider_list'
                             AND (bundle.following_declared,bundle.following_collected)
                                 = (published_summary.following_declared,published_summary.following_collected))
$new$),
        -- Operator resume: a relationships job that already re-read a side may now pass on replay,
        -- because an agreed list no longer needs another read. The resume stays one per order.
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$                 AND r.status <> 'succeeded')
           -- Re-reads are keyed per round, so a job that already re-read a side would only
           -- replay the same lists.
           OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r
               WHERE (r.request_id, r.job_key, r.actor_id)
                     = (request_row.id, 'track:relationships:collect', 'coregent/instagram-followers-following-scraper')
               GROUP BY split_part(r.operation_key, ':', 1) HAVING count(*) > 1)))
$old$,
         $new$                 AND r.status <> 'succeeded')))
$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'AGREED_PROVIDER_LIST_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$routines$;

COMMIT;
