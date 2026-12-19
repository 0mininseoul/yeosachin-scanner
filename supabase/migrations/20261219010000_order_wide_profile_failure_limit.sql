-- Count unreadable profiles against the whole order, and resume an order this limit stopped
-- (order 6e61e33f, 2026-12-18).
--
-- A paid order reads the public mutual profiles in batches of 30. Up to 10% of them may be
-- unreadable ('incomplete' or 'schema'), but the 10% was counted per batch. Order 6e61e33f read
-- 221 of 223 profiles; both unreadable ones fell in the last batch of 13, which allows one, so the
-- whole order stopped. The limit is now 10% of every profile of the order. When each batch is
-- within its own 10% the order is too, so nothing that passed before is stopped now.
--
-- 1. analysis_v2_profile_order_failures_within_limit counts the saved final outcomes of all profile
--    batches. The worker asks it after a batch checkpoint is saved, so the last batch to finish sees
--    every failure.
-- 2. The profile consumer and the retry loader accept a batch within its own 10% or the order's.
--    The target's own profile keeps its one-account batch limit.
-- 3. resume_failed_paid_analysis_v1 also resumes ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE when the
--    failed job is a profile batch whose saved outcomes now pass. For every resumable error it also
--    accepts a cancelled job that was waiting for AI capacity: cancelling keeps the code of the wait
--    instead of REQUEST_TERMINATED.
-- 4. An AI call still running when the order stops is answered and billed, but its result is not
--    saved because its job was cancelled. When that was the operation's first and only attempt, this
--    resume lets it run once more through the path that already reopens usage-less 403 calls: the
--    attempt is 'success', nothing was saved, and it started before the resume. An answer that came
--    after a rate-limited attempt is not repeated; that account stays undetermined.
-- Every patched routine is patched in place from its production body; each patch must match once.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.analysis_v2_profile_order_failures_within_limit(p_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce((
        -- A repair outranks a fallback, and both outrank the first read of the same account.
        SELECT count(*)
        FROM public.analysis_v2_profile_fetch_outcomes o
        WHERE o.request_id = p_request_id
          AND o.job_key ~ '^track:profiles:batch:[0-9]+$'
          AND o.status = 'failed'
          AND NOT EXISTS (
              SELECT FROM public.analysis_v2_profile_fetch_outcomes later
              WHERE (later.request_id, later.job_key, later.username) = (o.request_id, o.job_key, o.username)
                AND (later.attempt = 'repair' AND o.attempt <> 'repair'
                     OR later.attempt = 'fallback' AND o.attempt NOT IN ('repair', 'fallback')))
    ) <= (
        SELECT sum(t.item_count) - ceil(sum(t.item_count) * 0.9)
        FROM public.analysis_v2_dag_batch_topology t
        WHERE (t.request_id, t.topology_kind) = (p_request_id, 'profile')
    ), false);
$$;
REVOKE ALL ON FUNCTION public.analysis_v2_profile_order_failures_within_limit(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.analysis_v2_profile_order_failures_within_limit(uuid) TO service_role;

DO $routines$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.analysis_v2_profile_fetch_bounded_direct_fresh_apify_ready(uuid,text,integer)',
         $old$       AND (
            SELECT pg_catalog.count(*)
            FROM public.analysis_v2_profile_fetch_outcomes AS outcome
            WHERE outcome.request_id = batch.request_id
              AND outcome.job_key = batch.job_key
              AND outcome.status = 'failed'
       ) <= (
            p_expected_item_count
            - pg_catalog.ceil(p_expected_item_count * 0.9)::INTEGER
       )
$old$,
         $new$       AND ((
            SELECT pg_catalog.count(*)
            FROM public.analysis_v2_profile_fetch_outcomes AS outcome
            WHERE outcome.request_id = batch.request_id
              AND outcome.job_key = batch.job_key
              AND outcome.status = 'failed'
       ) <= (
            p_expected_item_count
            - pg_catalog.ceil(p_expected_item_count * 0.9)::INTEGER
       ) OR (
            batch.job_key ~ '^track:profiles:batch:[0-9]+$'
            AND public.analysis_v2_profile_order_failures_within_limit(batch.request_id)
       ))
$new$),
        ('public.load_analysis_v2_profile_fetch_checkpoint_for_retry(uuid,text,uuid,text,text,text)',
         $old$       OR v_failed_count > (
            pg_catalog.cardinality(v_batch.requested_usernames)
            - pg_catalog.ceil(
                pg_catalog.cardinality(v_batch.requested_usernames) * 0.9
              )::INTEGER
       )
$old$,
         $new$       OR (v_failed_count > (
            pg_catalog.cardinality(v_batch.requested_usernames)
            - pg_catalog.ceil(
                pg_catalog.cardinality(v_batch.requested_usernames) * 0.9
              )::INTEGER
       ) AND NOT (
            p_job_key ~ '^track:profiles:batch:[0-9]+$'
            AND public.analysis_v2_profile_order_failures_within_limit(p_request_id)
       ))
$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$               AND NOT (p_attempt = 2 AND v_previous.status = 'response_rejected'
$old$,
         $new$               AND NOT (p_attempt = 2 AND v_previous.status = 'success'
                   AND public.can_retry_resumed_forbidden_ai_v1(p_request_id, p_operation_key))
               AND NOT (p_attempt = 2 AND v_previous.status = 'response_rejected'
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$    relationship_incomplete_error constant text := 'SCRAPING_INCOMPLETE_ERROR';
$old$,
         $new$    relationship_incomplete_error constant text := 'SCRAPING_INCOMPLETE_ERROR';
    profile_incomplete_error constant text := 'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE';
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$      AND r.error_message IN (coverage_error, forbidden_error, target_scraping_error, relationship_incomplete_error)
$old$,
         $new$      AND r.error_message IN (coverage_error, forbidden_error, target_scraping_error, relationship_incomplete_error,
          profile_incomplete_error)
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$               WHERE (r.request_id, r.job_key) = (request_row.id, 'track:relationships:collect')
                 AND r.status <> 'succeeded')))
    THEN RETURN 'blocked'; END IF;
$old$,
         $new$               WHERE (r.request_id, r.job_key) = (request_row.id, 'track:relationships:collect')
                 AND r.status <> 'succeeded')))
       -- A profile shortfall is resumable only on a profile batch whose saved outcomes pass the
       -- order-wide limit: the rerun reads that checkpoint back and starts no new Apify run.
       OR (failure.error_code = profile_incomplete_error AND (
           failed_job.job_key !~ '^track:profiles:batch:[0-9]{1,3}$'
           OR NOT public.analysis_v2_profile_order_failures_within_limit(request_row.id)
           OR public.analysis_v2_profile_fetch_bounded_direct_fresh_apify_ready(
               request_row.id, failed_job.job_key, (SELECT t.item_count FROM public.analysis_v2_dag_batch_topology t
                   WHERE (t.request_id, t.topology_kind, t.batch) = (request_row.id, 'profile', failed_job.batch))
           ) IS NOT TRUE))
    THEN RETURN 'blocked'; END IF;
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$                 OR (j.job_key <> failed_job.job_key AND (j.status, j.last_error_code) = ('cancelled', 'REQUEST_TERMINATED')))
$old$,
         $new$                 -- A job cancelled while it waited for AI capacity keeps the code of that wait.
                 OR (j.job_key <> failed_job.job_key AND j.status = 'cancelled'
                     AND j.last_error_code IN ('REQUEST_TERMINATED', 'ANALYSIS_V2_AI_CAPACITY_PENDING',
                         'ANALYSIS_V2_AI_DEADLINE_TOO_SHORT', 'ANALYSIS_V2_AI_QUARANTINE_ACTIVE')))
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$    IF failure.error_code = forbidden_error THEN
        -- Reopen only scheduler slots whose single attempt was a usage-less 403 with no result.
        WITH reopened_operations AS (
$old$,
         $new$    IF failure.error_code IN (forbidden_error, profile_incomplete_error) THEN
        -- Reopen only scheduler slots whose single attempt left no result and may be called once
        -- more: a usage-less 403, or a call answered after the failure had cancelled its job.
        WITH reopened_operations AS (
$new$),
        ('public.resume_failed_paid_analysis_v1(uuid,text,text,boolean)',
         $old$                    AND (a.status, a.finish_reason, a.usage_metadata_status) = ('rejected', 'REQUEST_HTTP_403', 'missing')
                    AND a.terminalized_at IS NOT NULL AND a.created_at < timestamptz '2026-12-06 06:00:00+09')
            RETURNING to_jsonb(s) AS saved
$old$,
         $new$                    AND a.terminalized_at IS NOT NULL
                    AND ((failure.error_code = profile_incomplete_error AND a.status = 'success')
                         OR (failure.error_code = forbidden_error
                             AND (a.status, a.finish_reason, a.usage_metadata_status) = ('rejected', 'REQUEST_HTTP_403', 'missing')
                             AND a.created_at < timestamptz '2026-12-06 06:00:00+09')))
            RETURNING to_jsonb(s) AS saved
$new$),
        ('public.resumed_forbidden_ai_attempt_v1(uuid,text)',
         $old$        WHERE x.request_id = p_request_id AND x.error_code = 'AI_GENERATION_REQUEST_ERROR'
$old$,
         $new$        WHERE x.request_id = p_request_id
$new$),
        ('public.resumed_forbidden_ai_attempt_v1(uuid,text)',
         $old$          AND (a.status, a.finish_reason, a.usage_metadata_status) = ('rejected', 'REQUEST_HTTP_403', 'missing')
          AND a.terminalized_at IS NOT NULL AND a.created_at < x.resumed_at
          AND a.created_at < timestamptz '2026-12-06 06:00:00+09'
$old$,
         $new$          AND a.terminalized_at IS NOT NULL AND a.created_at < x.resumed_at
          AND ((x.error_code = 'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE' AND a.status = 'success')
               OR (x.error_code = 'AI_GENERATION_REQUEST_ERROR'
                   AND (a.status, a.finish_reason, a.usage_metadata_status) = ('rejected', 'REQUEST_HTTP_403', 'missing')
                   AND a.created_at < timestamptz '2026-12-06 06:00:00+09'))
$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'PROFILE_ORDER_LIMIT_ROUTINE_DRIFT %', patch.signature;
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
        'SCRAPING_INCOMPLETE_ERROR'::text,
        'ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE'::text
    ]));

COMMIT;
