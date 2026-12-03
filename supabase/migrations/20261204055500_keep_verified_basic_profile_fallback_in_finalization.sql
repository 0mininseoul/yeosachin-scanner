BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- A scoped profile recovery preserved the successful fallback for a member of
-- the original frozen set. Use that same evidence when checking finalization.
DO $migration$
DECLARE
    selector regprocedure := 'public.analysis_v2_profile_terminal_attempt(uuid,text,text,text[])'::regprocedure;
    definition text := pg_get_functiondef(selector);
    anchor constant text := $anchor$) THEN 'repair'
        WHEN EXISTS ($anchor$;
BEGIN
    IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROFILE_FALLBACK_SELECTOR_DRIFT';
    END IF;

    EXECUTE replace(definition, anchor, $scoped$) THEN 'repair'
        WHEN p_job_key = 'track:profiles:batch:2'
          AND p_username = p_frozen[2]
          AND EXISTS (
              SELECT
              FROM public.earlybird_basic_final_profile_repairs AS scope
              JOIN public.earlybird_orders AS paid
                ON (paid.id, paid.result_request_id) = (scope.order_id, scope.request_id)
              JOIN public.analysis_pipeline_jobs AS job
                ON (job.request_id, job.job_key, job.input_hash) =
                   (scope.request_id, p_job_key, scope.job_input_hash)
              JOIN public.analysis_v2_profile_fetch_batches AS batch
                ON (batch.request_id, batch.job_key, batch.primary_payload_hash, batch.fallback_payload_hash) =
                   (scope.request_id, p_job_key, scope.primary_payload_hash, scope.fallback_payload_hash)
              JOIN public.analysis_v2_profile_fetch_outcomes AS saved
                ON (saved.request_id, saved.job_key, saved.username, saved.attempt) =
                   (batch.request_id, batch.job_key, p_username, 'fallback')
              JOIN public.analysis_v2_profile_fetch_outcomes AS fresh
                ON (fresh.request_id, fresh.job_key, fresh.username, fresh.attempt) =
                   (batch.request_id, batch.job_key, p_username, 'fresh_apify')
              WHERE scope.request_id = p_request_id
                AND paid.paid_at >= timestamptz '2026-12-02 23:34:00+09'
                AND paid.paid_at < timestamptz '2026-12-02 23:34:01+09'
                AND (paid.plan_id, paid.actual_amount_krw) = ('basic', 3900)
                AND cardinality(batch.requested_usernames) = 4
                AND batch.frozen_unresolved_usernames = p_frozen
                AND batch.frozen_unresolved_usernames = batch.requested_usernames[1:2]
                AND batch.fallback_completed_at IS NOT NULL
                AND batch.repair_completed_at IS NOT NULL
                AND job.dispatch_generation >= 4
                AND job.status = 'completed'
                AND (saved.ordinal, saved.source, saved.status) = (2, 'apify', 'success')
                AND saved.profile_snapshot->'isPrivate' = 'false'::jsonb
                AND (fresh.ordinal, fresh.source, fresh.status, fresh.failure_category) =
                    (2, 'apify', 'failed', 'incomplete')
                AND fresh.profile_snapshot IS NULL
          ) THEN 'fallback'
        WHEN EXISTS ($scoped$);
END;
$migration$;

COMMIT;
