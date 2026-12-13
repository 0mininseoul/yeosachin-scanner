-- Accept a relationship list that the paid follow-up Actor reports as the whole list Instagram
-- serves, when it is still short of the allow_missing_10_v1 floor (order d4c2de66, 2026-12-14).
--
-- Instagram served 95 of 112 followers and 99 of 116 following for the target: the profile
-- counters include deactivated and restricted accounts that no list returns. The primary and
-- official Actors returned the same 94 and 98 accounts, and Coregent returned those plus one
-- more on each side and reported coverageStatus FULL_AVAILABLE_SET with stopReason end. The
-- policy needs 102 and 106, so track:relationships:collect failed with SCRAPING_INCOMPLETE_ERROR
-- after all six relationship runs had succeeded.
--
-- The worker now accepts the Coregent list when Coregent itself says it read the whole list
-- (FULL_AVAILABLE_SET, stopReason end, the declared count and every row it returned), the
-- earlier Actors' lists for that side are part of it, and it holds at least 80% of the declared
-- count. Below 80% the order still stops for review.
--
-- 1. analysis_v2_provider_full_available_set_side checks what the database can see: a
--    production allow_missing_10_v1 request, a succeeded secondary Coregent run in the
--    relationships job with that side's key and run, another Actor's succeeded run for the same
--    side, and a count between 80% and the policy.
-- 2. analysis_v2_relationship_sides.coverage_waiver records the waiver on the side; the
--    checkpoint writes it only when that check passes and compares it on a replayed checkpoint.
--    The side JSON returns providerFullAvailableSet for it.
-- 3. analysis_v2_result_summaries.{followers,following}_coverage_waiver copy it into the report,
--    whose JSON returns coverageWaiver provider_full_available_set for that side. The result
--    finalizer and the admin order list accept the waived side.
-- 4. Both relationship-count CHECKs accept a waived side between 80% and the policy.
-- 5. resume_failed_paid_analysis_v1 also resumes SCRAPING_INCOMPLETE_ERROR when the failed job is
--    track:relationships:collect, it is the only job to rerun, and every Apify run of that job
--    succeeded. That job never saved its relationship manifest, so it is not required; the rerun
--    may start after up to five attempts (the job has seven).
-- Every routine is patched in place from its production body; each patch must match exactly once.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.analysis_v2_provider_full_available_set_side(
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
        AND p_collected::bigint * 5 >= p_declared::bigint * 4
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
        )
        AND EXISTS (
            SELECT FROM public.analysis_v2_provider_runs witness
            WHERE (witness.request_id, witness.job_key, witness.logical_provider, witness.status)
                  = (p_request_id, 'track:relationships:collect', 'apify', 'succeeded')
              AND pg_catalog.split_part(witness.operation_key, ':', 1) = 'relationship-' || p_side
              AND witness.actor_id <> 'coregent/instagram-followers-following-scraper'
        ),
        false
    );
$function$;
REVOKE ALL ON FUNCTION public.analysis_v2_provider_full_available_set_side(uuid,text,text,text,text,integer,integer)
    FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.analysis_v2_relationship_sides
    ADD COLUMN coverage_waiver text,
    ADD CONSTRAINT analysis_v2_relationship_sides_coverage_waiver_check CHECK (
        coverage_waiver IS NULL OR COALESCE(
            coverage_waiver = 'provider_full_available_set'
            AND source_status = 'collected'
            AND provider = 'apify'
            AND relationship_coverage_policy = 'allow_missing_10_v1'
            AND declared_count > 0
            AND collected_count < declared_count
            AND collected_count::integer * 5 >= declared_count::integer * 4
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
            followers_coverage_waiver = 'provider_full_available_set'
            AND relationship_coverage_policy = 'allow_missing_10_v1'
            AND followers_declared > 0
            AND followers_collected < followers_declared
            AND followers_collected::integer * 5 >= followers_declared::integer * 4,
            false
        )
    ),
    ADD CONSTRAINT analysis_v2_result_summaries_following_waiver_check CHECK (
        following_coverage_waiver IS NULL OR COALESCE(
            following_coverage_waiver = 'provider_full_available_set'
            AND relationship_coverage_policy = 'allow_missing_10_v1'
            AND following_declared > 0
            AND following_collected < following_declared
            AND following_collected::integer * 5 >= following_declared::integer * 4,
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
         $new$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (declared_count)::integer, (collected_count)::integer) OR COALESCE(((coverage_waiver = 'provider_full_available_set'::text) AND (relationship_coverage_policy = 'allow_missing_10_v1'::text) AND (((collected_count)::integer * 5) >= ((declared_count)::integer * 4))), false) OR $new$),
        ('public.analysis_v2_result_summaries', 'analysis_v2_result_summary_coverage_check',
         $old$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (followers_declared)::integer, (followers_collected)::integer) OR $old$,
         $new$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (followers_declared)::integer, (followers_collected)::integer) OR COALESCE(((followers_coverage_waiver = 'provider_full_available_set'::text) AND (relationship_coverage_policy = 'allow_missing_10_v1'::text) AND (((followers_collected)::integer * 5) >= ((followers_declared)::integer * 4))), false) OR $new$),
        ('public.analysis_v2_result_summaries', 'analysis_v2_result_summary_coverage_check',
         $old$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (following_declared)::integer, (following_collected)::integer) OR $old$,
         $new$(analysis_v2_relationship_coverage_met(relationship_coverage_policy, (following_declared)::integer, (following_collected)::integer) OR COALESCE(((following_coverage_waiver = 'provider_full_available_set'::text) AND (relationship_coverage_policy = 'allow_missing_10_v1'::text) AND (((following_collected)::integer * 5) >= ((following_declared)::integer * 4))), false) OR $new$)
    ) AS patches(relation, constraint_name, original, replacement) LOOP
        SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO STRICT definition
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = patch.relation::regclass AND c.conname = patch.constraint_name;
        IF cardinality(string_to_array(definition, patch.original)) <> 2
           OR right(definition, 10) <> ' NOT VALID' THEN
            RAISE EXCEPTION 'PROVIDER_FULL_AVAILABLE_SET_CONSTRAINT_DRIFT %', patch.constraint_name;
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
         $new$    v_coverage_waiver := CASE WHEN public.analysis_v2_provider_full_available_set_side(
        p_request_id,p_side,p_provider,p_provider_run_id,p_provider_operation_key,p_declared_count,v_collected_count)
        THEN 'provider_full_available_set' END;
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
         $new$                 WHEN p_side.coverage_waiver = 'provider_full_available_set'
                    AND p_side.relationship_coverage_policy = 'allow_missing_10_v1'
                 THEN '{"providerFullAvailableSet":true}'::jsonb
                 WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
$new$),
        -- Result finalizer: accept a waived side, and copy each side's waiver into the report.
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_followers.declared_count,v_followers.collected_count)
            AND v_followers.coverage_waiver IS DISTINCT FROM 'provider_full_available_set'
$new$),
        ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
         $old$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_following.declared_count,v_following.collected_count)
$old$,
         $new$       OR (NOT public.analysis_v2_relationship_coverage_met(v_request.relationship_coverage_policy,v_following.declared_count,v_following.collected_count)
            AND v_following.coverage_waiver IS DISTINCT FROM 'provider_full_available_set'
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
         $new$                 WHEN p_summary.followers_coverage_waiver = 'provider_full_available_set'
                    AND p_summary.relationship_coverage_policy = 'allow_missing_10_v1'
                 THEN '{"coverageWaiver":"provider_full_available_set"}'::jsonb
                 WHEN p_summary.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
$new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$                 THEN '{"coverageWaiver":"approved_following_shortfall"}'::jsonb ELSE '{}'::jsonb END,
$old$,
         $new$                 THEN '{"coverageWaiver":"approved_following_shortfall"}'::jsonb
                 WHEN p_summary.following_coverage_waiver = 'provider_full_available_set'
                    AND p_summary.relationship_coverage_policy = 'allow_missing_10_v1'
                 THEN '{"coverageWaiver":"provider_full_available_set"}'::jsonb ELSE '{}'::jsonb END,
$new$),
        -- Admin order list: a published report with a waived side is not a relationship gap.
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.followers_declared,bundle.followers_collected)
                         OR (published_summary.followers_coverage_waiver = 'provider_full_available_set'
                             AND (bundle.followers_declared,bundle.followers_collected)
                                 = (published_summary.followers_declared,published_summary.followers_collected))
$new$),
        ('public.load_admin_orders_sorted(timestamptz,uuid,integer,text,timestamptz,timestamptz,uuid,uuid,text,timestamptz)',
         $old$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.following_declared,bundle.following_collected)
$old$,
         $new$                    AND (public.analysis_v2_relationship_coverage_met(published_summary.relationship_coverage_policy,bundle.following_declared,bundle.following_collected)
                         OR (published_summary.following_coverage_waiver = 'provider_full_available_set'
                             AND (bundle.following_declared,bundle.following_collected)
                                 = (published_summary.following_declared,published_summary.following_collected))
$new$),
        -- Operator resume of a relationship shortfall whose runs all succeeded.
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$    target_scraping_error constant text := 'SCRAPING_ERROR';
$old$,
         $new$    target_scraping_error constant text := 'SCRAPING_ERROR';
    relationship_incomplete_error constant text := 'SCRAPING_INCOMPLETE_ERROR';
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$      AND r.error_message IN (coverage_error, forbidden_error, target_scraping_error)
$old$,
         $new$      AND r.error_message IN (coverage_error, forbidden_error, target_scraping_error, relationship_incomplete_error)
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$                 AND r.status <> 'succeeded')))
    THEN RETURN 'blocked'; END IF;
$old$,
         $new$                 AND r.status <> 'succeeded')))
       -- A relationship shortfall is resumable only on the relationships job, and only when every
       -- Apify run of that job succeeded: the rerun re-reads the same lists under the current rules.
       OR (failure.error_code = relationship_incomplete_error AND (
           failed_job.job_key <> 'track:relationships:collect'
           OR NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs r
               WHERE (r.request_id, r.job_key, r.status) = (request_row.id, 'track:relationships:collect', 'succeeded'))
           OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r
               WHERE (r.request_id, r.job_key) = (request_row.id, 'track:relationships:collect')
                 AND r.status <> 'succeeded')))
    THEN RETURN 'blocked'; END IF;
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$            j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count <= 3
$old$,
         $new$            j.lease_token IS NULL AND j.lease_expires_at IS NULL
            AND j.attempt_count <= CASE WHEN failure.error_code = relationship_incomplete_error THEN 5 ELSE 3 END
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$       OR (failure.error_code = coverage_error AND cardinality(rearm_jobs) <> 1)
$old$,
         $new$       OR (failure.error_code IN (coverage_error, relationship_incomplete_error) AND cardinality(rearm_jobs) <> 1)
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$    IF NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
           WHERE (m.request_id, m.job_key) = (request_row.id, 'track:relationships:collect'))
$old$,
         $new$    -- A failed relationships job never saved its manifest either.
    IF (failed_job.job_key <> 'track:relationships:collect'
           AND NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
               WHERE (m.request_id, m.job_key) = (request_row.id, 'track:relationships:collect')))
$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PROVIDER_FULL_AVAILABLE_SET_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$routines$;

ALTER TABLE public.paid_analysis_resumes
    DROP CONSTRAINT paid_analysis_resumes_error_code_check,
    ADD CONSTRAINT paid_analysis_resumes_error_code_check CHECK (error_code = ANY (ARRAY[
        'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'::text,
        'AI_GENERATION_REQUEST_ERROR'::text,
        'SCRAPING_ERROR'::text,
        'SCRAPING_INCOMPLETE_ERROR'::text
    ]));

COMMIT;
