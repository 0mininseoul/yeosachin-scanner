-- Resume a failed paid analysis whose profile batch ran out of attempts because its Apify
-- profile run timed out without producing data or a charge (2026-12-09, order 6cbe2b79).
--
-- The worker keeps one provider run per (request, job, operation) and re-adopts it on every
-- attempt. A run that ended TIMED-OUT is never replaced, and the fresh-Apify checkpoint only
-- accepts a succeeded run, so each attempt stops with a fence and the job exhausts its
-- attempts without ever starting a new run.
--
-- The operator runs resume_paid_profile_batch_after_unbilled_timeout_v1 once per order after
-- checking that the failed job's Cloud Tasks delivery is NOT_FOUND. It archives the timed-out
-- run and its released admission lease, reopens the request exactly where it stopped, and
-- rearms only the failed batch, so the next attempt reserves and starts a new Apify run.
-- Every other job must already be completed. Nothing completed is rerun.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.paid_profile_batch_timeout_resumes (
    request_id uuid PRIMARY KEY REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    order_id uuid NOT NULL UNIQUE REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    job_key text NOT NULL CHECK (job_key ~ '^track:profiles:batch:[0-9]{1,3}$'),
    attempt_count_before integer NOT NULL CHECK (attempt_count_before BETWEEN 1 AND 100),
    absent_tasks_sha256 text NOT NULL CHECK (absent_tasks_sha256 ~ '^[a-f0-9]{64}$'),
    failure jsonb NOT NULL CHECK (jsonb_typeof(failure) = 'object'),
    cleanup jsonb NOT NULL CHECK (jsonb_typeof(cleanup) = 'object'),
    provider_run jsonb NOT NULL CHECK (jsonb_typeof(provider_run) = 'object'),
    admission_lease jsonb NOT NULL CHECK (jsonb_typeof(admission_lease) = 'object'),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 200),
    resumed_at timestamptz NOT NULL
);
ALTER TABLE public.paid_profile_batch_timeout_resumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_profile_batch_timeout_resumes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_profile_batch_timeout_resumes FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.resume_paid_profile_batch_after_unbilled_timeout_v1(
    p_order_id uuid, p_absent_tasks_sha text, p_reason text
)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
SET lock_timeout = '1s'
SET "TimeZone" = 'UTC'
AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    failed_job public.analysis_pipeline_jobs%ROWTYPE;
    timed_out_run public.analysis_v2_provider_runs%ROWTYPE;
    released_lease public.analysis_provider_admission_leases%ROWTYPE;
    capacity integer;
    stored_tasks_sha text;
    track text;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    exhausted constant text := 'JOB_ATTEMPTS_EXHAUSTED';
    profile_actor constant text := 'apify/instagram-profile-scraper';
BEGIN
    IF p_order_id IS NULL OR (p_absent_tasks_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE
       OR (char_length(btrim(p_reason)) BETWEEN 1 AND 200) IS NOT TRUE THEN
        RETURN 'blocked';
    END IF;
    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p WHERE p.singleton FOR UPDATE NOWAIT;
    IF coalesce(capacity, 0) <= 0 THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order_id::text, 0)) THEN RETURN 'retry'; END IF;

    SELECT o.* INTO paid FROM public.earlybird_orders o
    WHERE o.id = p_order_id AND o.status = 'analysis_in_progress' AND o.result_request_id IS NOT NULL
      AND o.actual_amount_krw > 0 AND o.actual_amount_krw <= o.expected_amount_krw
      AND NOT o.operator_paid_checkout_pilot AND o.seller_reference_confirmed_at IS NOT NULL
      AND o.actual_groble_product_id = o.expected_groble_product_id
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF EXISTS (SELECT FROM public.paid_profile_batch_timeout_resumes x
               WHERE x.request_id = paid.result_request_id OR x.order_id = paid.id) THEN
        RETURN 'already_resumed';
    END IF;
    SELECT f.* INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id, f.request_id, f.status) = (paid.id, paid.result_request_id, 'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND f.next_attempt_at < timestamptz '2099-01-01 00:00:00+00'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    -- The review eligibility check proves an accepted unrefunded payment, an active buyer,
    -- a failed production v2 request, and no published result or result email.
    IF NOT public.admin_paid_gender_review_eligible_v1(paid.result_request_id)
       OR public.paid_result_email_recipient(paid.id, paid.user_id) IS NULL
       OR public.analysis_v2_recovery_retention_until(paid.result_request_id) IS NULL
    THEN RETURN 'blocked'; END IF;
    -- New paid orders keep priority: a failed original sorts behind every due order.
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id, coalesce(fulfillment.capacity_queued_at, paid.paid_at), capacity) THEN
        RETURN 'waiting';
    END IF;

    PERFORM FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id, p.admission_status)
          = (paid.preflight_id, paid.user_id, paid.result_request_id, 'ready')
      AND p.pii_scrubbed_at IS NULL
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.pipeline_version, r.plan_access_mode_snapshot, r.error_message)
          = (paid.result_request_id, paid.user_id, paid.preflight_id, 'failed', 'v2', 'production', exhausted)
      AND r.idempotency_key ~ ('^earlybird:' || paid.id::text || '(\.r[0-9]{1,2})?$')
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.error_code) = (request_row.id, exhausted)
      AND f.failed_job_key ~ '^track:profiles:batch:[0-9]{1,3}$'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT j.* INTO failed_job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.input_hash, j.status, j.last_error_code, j.kind, j.track)
          = (request_row.id, failure.failed_job_key, failure.failed_job_input_hash, 'failed', exhausted,
             'profile_fetch', 'profiles')
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count >= 1
      AND j.first_started_at IS NOT NULL
      AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
      AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
      AND j.dispatch_task_name IS NOT NULL AND j.dispatch_reservation_token IS NOT NULL;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    -- Only the failed batch stopped; every other job and every prerequisite already completed.
    IF EXISTS (SELECT FROM public.analysis_pipeline_jobs j
               WHERE j.request_id = request_row.id AND j.job_key <> failed_job.job_key AND j.status <> 'completed')
       OR EXISTS (SELECT FROM unnest(failed_job.required_job_keys) k(key) WHERE NOT EXISTS (
            SELECT FROM public.analysis_pipeline_jobs d
            WHERE (d.request_id, d.job_key, d.status) = (request_row.id, k.key, 'completed')))
    THEN RETURN 'blocked'; END IF;
    stored_tasks_sha := encode(sha256(convert_to(failed_job.dispatch_task_name, 'UTF8')), 'hex');
    IF stored_tasks_sha IS DISTINCT FROM p_absent_tasks_sha THEN RETURN 'blocked'; END IF;

    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE c.request_id = request_row.id FOR UPDATE NOWAIT;
    IF NOT FOUND OR cleanup.completed_at IS NULL
       OR (cleanup.failed_job_key, cleanup.failed_job_input_hash, cleanup.failed_claim_token, cleanup.error_code)
          IS DISTINCT FROM (failure.failed_job_key, failure.failed_job_input_hash, failure.failed_claim_token, failure.error_code)
    THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO progress FROM public.analysis_progress_state p
    WHERE p.request_id = request_row.id AND p.status = 'failed' FOR UPDATE NOWAIT;
    IF NOT FOUND OR jsonb_typeof(progress.tracks) IS DISTINCT FROM 'object'
       OR NOT (progress.tracks ?& ARRAY['relationshipAi', 'interactions', 'finalization'])
    THEN RETURN 'blocked'; END IF;

    -- The batch's only provider run is an unbilled, reconciled TIMED-OUT profile run, and
    -- the batch never checkpointed a single profile.
    SELECT r.* INTO timed_out_run FROM public.analysis_v2_provider_runs r
    WHERE (r.request_id, r.job_key) = (request_row.id, failed_job.job_key) FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR (SELECT count(*) FROM public.analysis_v2_provider_runs r
           WHERE (r.request_id, r.job_key) = (request_row.id, failed_job.job_key)) <> 1
       OR (timed_out_run.logical_provider, timed_out_run.actor_id, timed_out_run.status)
          IS DISTINCT FROM ('apify', profile_actor, 'timed_out')
       OR timed_out_run.operation_key !~ '^profile-fallback:[a-f0-9]{64}$'
       OR timed_out_run.run_id IS NULL OR timed_out_run.run_started_at IS NULL
       OR timed_out_run.terminalized_at IS NULL OR timed_out_run.usage_reconciled_at IS NULL
       OR timed_out_run.actual_usage_usd IS DISTINCT FROM 0::numeric
       OR timed_out_run.manual_resolution_kind IS NOT NULL
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b
                  WHERE (b.request_id, b.job_key) = (request_row.id, failed_job.job_key))
       OR EXISTS (SELECT FROM public.analysis_v2_unconfirmed_start_resolutions u
                  WHERE u.reservation_token = timed_out_run.reservation_token)
       OR EXISTS (SELECT FROM public.analysis_v2_recovery_provider_run_adoptions a
                  WHERE (a.source_request_id, a.source_job_key, a.source_operation_key)
                        = (request_row.id, failed_job.job_key, timed_out_run.operation_key))
    THEN RETURN 'blocked'; END IF;
    -- A terminal release is never reacquired, so the next attempt needs the row gone.
    SELECT l.* INTO released_lease FROM public.analysis_provider_admission_leases l
    WHERE (l.request_id, l.job_key, l.operation_key, l.logical_provider, l.state, l.release_reason)
          = (request_row.id, failed_job.job_key, timed_out_run.operation_key, 'apify', 'released', 'terminal')
    FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR (SELECT count(*) FROM public.analysis_provider_admission_leases l
           WHERE (l.request_id, l.job_key) = (request_row.id, failed_job.job_key)) <> 1
    THEN RETURN 'blocked'; END IF;

    -- The saved evidence must still be there: retention purges manifests and checkpoints.
    IF NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
           WHERE (m.request_id, m.job_key) = (request_row.id, 'track:relationships:collect'))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m
           WHERE (m.request_id, m.job_key) = (request_row.id, 'track:target-evidence:collect'))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id
           AND j.status = 'completed' AND j.job_key ~ '^track:profiles:batch:[0-9]+$'
           AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b
               WHERE (b.request_id, b.job_key) = (j.request_id, j.job_key)))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id
           AND j.status = 'completed' AND j.job_key ~ '^track:profile-ai:batch:[0-9]+$'
           AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints c
               WHERE (c.request_id, c.stage_kind, c.batch_key) = (j.request_id, 'profile_ai_batch', j.batch)))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints c
           WHERE c.request_id = request_row.id AND c.stage_kind = 'primary_join')
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id AND r.status IN ('pending', 'processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = request_row.id
           AND l.state IN ('leased', 'quarantined') AND l.expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = request_row.id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = request_row.id
           AND s.status = 'claimed' AND s.lease_expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id = request_row.id AND r.status IN ('starting', 'running'))
    THEN RETURN 'blocked'; END IF;

    INSERT INTO public.paid_profile_batch_timeout_resumes(request_id, order_id, job_key, attempt_count_before,
        absent_tasks_sha256, failure, cleanup, provider_run, admission_lease, reason, resumed_at)
    VALUES (request_row.id, paid.id, failed_job.job_key, failed_job.attempt_count, p_absent_tasks_sha,
        to_jsonb(failure), to_jsonb(cleanup), to_jsonb(timed_out_run), to_jsonb(released_lease),
        btrim(p_reason), now_at);

    DELETE FROM public.analysis_provider_admission_leases l WHERE l.admission_id = released_lease.admission_id;
    DELETE FROM public.analysis_v2_provider_runs r
    WHERE (r.request_id, r.job_key, r.operation_key) = (request_row.id, failed_job.job_key, timed_out_run.operation_key);

    UPDATE public.earlybird_fulfillments SET status = 'analysis_in_progress',
        capacity_queued_at = coalesce(fulfillment.capacity_queued_at, paid.paid_at),
        capacity_acquired_at = now_at, capacity_waited = true, manual_review_at = NULL,
        last_error_code = NULL, last_error_at = NULL, next_attempt_at = now_at, updated_at = now_at
    WHERE order_id = paid.id;
    UPDATE public.analysis_requests SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'relationshipAi', progress_step = 'V2 analysis processing'
    WHERE id = request_row.id;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c = cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f = failure;

    next_tracks := progress.tracks;
    FOREACH track IN ARRAY ARRAY['relationshipAi', 'interactions', 'finalization'] LOOP
        next_tracks := jsonb_set(next_tracks, ARRAY[track, 'state'], to_jsonb(CASE
            WHEN (next_tracks->track->>'done')::integer > 0
                 AND (next_tracks->track->>'done')::integer = (next_tracks->track->>'total')::integer THEN 'completed'
            WHEN (next_tracks->track->>'done')::integer > 0 THEN 'running' ELSE 'pending' END::text));
    END LOOP;
    UPDATE public.analysis_progress_state SET status = 'processing', background_processing = true,
        revision = progress.revision + 1,
        progress_bp = public.analysis_v2_calculate_progress_bp(next_tracks, 'processing'),
        tracks = next_tracks, active_profile = NULL, eta_range = NULL,
        snapshot_fingerprint = public.analysis_v2_progress_snapshot_fingerprint('processing', true, next_tracks, NULL, NULL),
        updated_at = now_at
    WHERE request_id = request_row.id;

    -- One attempt stays on record (first_started_at is kept), so the batch gets fresh retries.
    UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
        completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL, attempt_count = 1,
        recovery_not_before = now_at, updated_at = now_at
    WHERE (j.request_id, j.job_key) = (request_row.id, failed_job.job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
        request_row.id, failed_job.job_key, failed_job.dispatch_generation, failed_job.dispatch_reservation_token,
        gen_random_uuid(), 'paid', 2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation = failed_job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
    THEN RAISE EXCEPTION 'PAID_PROFILE_BATCH_RESUME_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;
REVOKE ALL ON FUNCTION public.resume_paid_profile_batch_after_unbilled_timeout_v1(uuid, text, text)
    FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.resume_paid_profile_batch_after_unbilled_timeout_v1(uuid, text, text) IS
    'Operator-only: reopen a failed paid analysis whose profile batch exhausted its attempts on an unbilled TIMED-OUT Apify profile run.';

COMMIT;
