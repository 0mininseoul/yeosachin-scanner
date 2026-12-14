-- Merge a short paid relationship list with a later Coregent read (order d4c2de66, 2026-12-14).
--
-- Instagram truncates each followers/following read differently. For the target of order
-- d4c2de66 (112 followers, 116 following) the primary, official and Coregent Actors read within
-- eleven minutes of each other and all got about the same 94-95 and 98-99 accounts, short of the
-- 102 and 106 that allow_missing_10_v1 needs. Later Coregent reads returned 85 followers, and 28
-- and then 111 following; the union of all reads holds 111 followers and 116 following.
--
-- When the paid chain is still short, the worker now reads the list with Coregent up to two more
-- times and merges each read with an earlier list of the same side, largest first: account IDs
-- must agree, the two reads share at least 80% of the smaller one, and the union stays within the
-- declared count and meets the unchanged policy (a later read that meets it alone is kept alone
-- when the union exceeds the declared count). Both charges are settled before the list is kept.
--
-- 1. checkpoint_analysis_v2_merged_relationship_side checks both runs from the ledger: a
--    production request, this relationships job and claim, a succeeded and settled secondary
--    Coregent run for the read, and a succeeded and settled secondary relationship run of the
--    same side for the earlier list. It then checkpoints the side as usual (coverage, count and
--    hash checks unchanged) and records the earlier run in primary_provider_run_id / _key.
-- 2. analysis_v2_supplemented_followers_proof_check also admits that pair on the following side.
-- 3. resume_failed_paid_analysis_v1 also resumes SCRAPING_INCOMPLETE_ERROR when the failed job is
--    track:relationships:collect, it is the only job to rerun, and every Apify run of that job
--    succeeded and no side was already re-read. That job never saved its relationship manifest,
--    so it is not required. The rerun may start after up to five attempts and restarts the
--    job's attempt count at one, as resume_paid_profile_batch_after_unbilled_timeout_v1 does.
-- Every patched routine is patched in place from its production body; each patch must match once.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.analysis_v2_relationship_sides
    DROP CONSTRAINT analysis_v2_supplemented_followers_proof_check,
    ADD CONSTRAINT analysis_v2_supplemented_followers_proof_check CHECK (
        (primary_provider_run_id IS NULL AND primary_provider_operation_key IS NULL)
        OR (
            side IN ('followers', 'following')
            AND provider = 'apify'
            AND primary_provider_run_id IS NOT NULL
            AND primary_provider_run_id ~ '^[A-Za-z0-9]{8,64}$'
            AND primary_provider_run_id <> provider_run_id
            AND primary_provider_operation_key IS NOT NULL
            AND primary_provider_operation_key ~ ('^relationship-' || side || ':[0-9a-f]{64}$')
            AND primary_provider_operation_key <> provider_operation_key
        )
    );

CREATE FUNCTION public.checkpoint_analysis_v2_merged_relationship_side(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_job_input_hash text,
    p_side text, p_declared_count integer, p_input_hash text, p_result_hash text,
    p_provider text, p_provider_run_id text, p_provider_operation_key text, p_rows jsonb,
    p_merged_run_id text, p_merged_operation_key text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_result jsonb;
BEGIN
    IF p_side IS NULL OR p_side NOT IN ('followers', 'following')
       OR p_provider IS DISTINCT FROM 'apify'
       OR p_merged_operation_key IS NULL
       OR p_merged_operation_key !~ ('^relationship-' || p_side || ':[0-9a-f]{64}$')
       OR p_merged_operation_key IS NOT DISTINCT FROM p_provider_operation_key
       OR p_merged_run_id IS NULL
       OR p_merged_run_id IS NOT DISTINCT FROM p_provider_run_id
       OR NOT EXISTS (
           SELECT 1
           FROM public.analysis_v2_provider_runs earlier
           JOIN public.analysis_v2_provider_runs reread
             ON reread.request_id = earlier.request_id
            AND reread.job_key = earlier.job_key
           JOIN public.analysis_preflights preflight
             ON preflight.consumed_request_id = earlier.request_id
           WHERE earlier.request_id = p_request_id
             AND earlier.job_key = p_job_key
             AND p_job_key = 'track:relationships:collect'
             AND preflight.access_mode = 'production'
             AND earlier.operation_key = p_merged_operation_key
             AND earlier.run_id = p_merged_run_id
             AND earlier.job_claim_token = p_claim_token
             AND earlier.logical_provider = 'apify'
             AND earlier.actor_id IN (
                 'scraping_solutions/instagram-scraper-followers-following-no-cookies',
                 'apify/instagram-followers-following-scraper',
                 'coregent/instagram-followers-following-scraper')
             AND earlier.credential_slot = 'secondary'
             AND earlier.status = 'succeeded'
             AND earlier.actual_usage_usd IS NOT NULL
             AND earlier.usage_reconciled_at IS NOT NULL
             AND reread.operation_key = p_provider_operation_key
             AND reread.run_id = p_provider_run_id
             AND reread.job_claim_token = p_claim_token
             AND reread.logical_provider = 'apify'
             AND reread.actor_id = 'coregent/instagram-followers-following-scraper'
             AND reread.credential_slot = 'secondary'
             AND reread.status = 'succeeded'
             AND reread.actual_usage_usd IS NOT NULL
             AND reread.usage_reconciled_at IS NOT NULL
       ) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_EVIDENCE_INVALID', ERRCODE = 'P0001';
    END IF;

    v_result := public.checkpoint_analysis_v2_relationship_side(
        p_request_id, p_job_key, p_claim_token, p_job_input_hash, p_side, p_declared_count,
        p_input_hash, p_result_hash, p_provider, p_provider_run_id, p_provider_operation_key, p_rows
    );
    UPDATE public.analysis_v2_relationship_sides
    SET primary_provider_run_id = p_merged_run_id,
        primary_provider_operation_key = p_merged_operation_key
    WHERE request_id = p_request_id AND job_key = p_job_key AND side = p_side
      AND (
          primary_provider_run_id IS NULL
          OR (primary_provider_run_id = p_merged_run_id
              AND primary_provider_operation_key = p_merged_operation_key)
      );
    IF NOT FOUND THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_RELATIONSHIP_SIDE_CONFLICT', ERRCODE = 'P0001';
    END IF;
    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.checkpoint_analysis_v2_merged_relationship_side(
    uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb,text,text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.checkpoint_analysis_v2_merged_relationship_side(
    uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb,text,text
) TO service_role;

DO $routines$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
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
                 AND r.status <> 'succeeded')
           -- Re-reads are keyed per round, so a job that already re-read a side would only
           -- replay the same lists.
           OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r
               WHERE (r.request_id, r.job_key, r.actor_id)
                     = (request_row.id, 'track:relationships:collect', 'coregent/instagram-followers-following-scraper')
               GROUP BY split_part(r.operation_key, ':', 1) HAVING count(*) > 1)))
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
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$        UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
$old$,
         $new$        UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
            -- The rerun replays the chain and may re-read each side twice; give it fresh attempts.
            attempt_count = CASE WHEN failure.error_code = relationship_incomplete_error THEN 1 ELSE j.attempt_count END,
$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'MERGED_RELATIONSHIP_ROUTINE_DRIFT %', patch.signature;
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
