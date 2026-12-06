-- A resumed paid analysis can fail at the narrative because its saved feature bundles lived
-- under the media bucket's one-day prefix and were deleted (GCS 404). The worker now refetches
-- those images, so the operator may rerun that one narrative job once per resumed order.
-- The operator checks that the job's recorded Cloud Tasks delivery is NOT_FOUND first.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.paid_analysis_resumes
    ADD COLUMN narrative_resumed_at timestamptz,
    ADD COLUMN narrative_failure jsonb CHECK (narrative_failure IS NULL OR jsonb_typeof(narrative_failure) = 'object'),
    ADD COLUMN narrative_cleanup jsonb CHECK (narrative_cleanup IS NULL OR jsonb_typeof(narrative_cleanup) = 'object'),
    ADD COLUMN narrative_absent_task_sha256 text CHECK (narrative_absent_task_sha256 ~ '^[a-f0-9]{64}$'),
    ADD CONSTRAINT paid_analysis_resumes_narrative_complete CHECK (
        (narrative_resumed_at IS NULL) = (narrative_failure IS NULL)
        AND (narrative_resumed_at IS NULL) = (narrative_absent_task_sha256 IS NULL));

CREATE FUNCTION public.resume_paid_narrative_after_aged_media_v1(
    p_order_id uuid, p_absent_task_sha text, p_reason text
) RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    resumed public.paid_analysis_resumes%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    receipt public.analysis_v2_failure_receipts%ROWTYPE;
    intent public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    has_cleanup boolean;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    capacity integer;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    media_error constant text := 'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR';
    narrative_job constant text := 'track:narratives:batch:0';
BEGIN
    IF p_order_id IS NULL OR (p_absent_task_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE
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
    SELECT x.* INTO resumed FROM public.paid_analysis_resumes x
    WHERE (x.order_id, x.request_id) = (paid.id, paid.result_request_id) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF resumed.narrative_resumed_at IS NOT NULL THEN RETURN 'already_resumed'; END IF;
    SELECT f.* INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id, f.request_id, f.status) = (paid.id, paid.result_request_id, 'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND f.next_attempt_at < timestamptz '2099-01-01 00:00:00+00'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(paid.result_request_id)
       OR public.paid_result_email_recipient(paid.id, paid.user_id) IS NULL
       OR public.analysis_v2_recovery_retention_until(paid.result_request_id) IS NULL
    THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id, coalesce(fulfillment.capacity_queued_at, paid.paid_at), capacity) THEN
        RETURN 'waiting';
    END IF;

    PERFORM FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id, p.admission_status)
          = (paid.preflight_id, paid.user_id, paid.result_request_id, 'ready')
      AND p.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.pipeline_version, r.plan_access_mode_snapshot, r.error_message)
          = (paid.result_request_id, paid.user_id, paid.preflight_id, 'failed', 'v2', 'production', media_error)
      AND r.idempotency_key ~ ('^earlybird:' || paid.id::text || '(\.r[0-9]{1,2})?$')
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT f.* INTO receipt FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.error_code, f.failed_job_key) = (request_row.id, media_error, narrative_job) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id ORDER BY j.job_key FOR UPDATE NOWAIT;
    -- The narrative is the only job left, and everything it needs is completed.
    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.input_hash, j.status, j.last_error_code)
          = (request_row.id, narrative_job, receipt.failed_job_input_hash, 'failed', media_error)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count <= 3
      AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
      AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
      AND j.dispatch_task_name IS NOT NULL AND j.dispatch_reservation_token IS NOT NULL;
    IF NOT FOUND
       OR encode(sha256(convert_to(job.dispatch_task_name, 'UTF8')), 'hex') IS DISTINCT FROM p_absent_task_sha
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j
           WHERE j.request_id = request_row.id AND j.status <> 'completed' AND j.job_key <> narrative_job)
       OR EXISTS (SELECT FROM unnest(job.required_job_keys) k(key) WHERE NOT EXISTS (
           SELECT FROM public.analysis_pipeline_jobs d
           WHERE (d.request_id, d.job_key, d.status) = (request_row.id, k.key, 'completed')))
    THEN RETURN 'blocked'; END IF;

    SELECT c.* INTO intent FROM public.analysis_v2_provider_cleanup_intents c
    WHERE c.request_id = request_row.id FOR UPDATE NOWAIT;
    has_cleanup := FOUND;
    IF has_cleanup AND (intent.completed_at IS NULL
       OR (intent.failed_job_key, intent.failed_job_input_hash, intent.failed_claim_token, intent.error_code)
          IS DISTINCT FROM (receipt.failed_job_key, receipt.failed_job_input_hash, receipt.failed_claim_token, receipt.error_code)
       OR (SELECT count(*) FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id = request_row.id) <> 1)
    THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO progress FROM public.analysis_progress_state p
    WHERE p.request_id = request_row.id AND p.status = 'failed' FOR UPDATE NOWAIT;
    IF NOT FOUND OR jsonb_typeof(progress.tracks) IS DISTINCT FROM 'object'
       OR NOT (progress.tracks ? 'finalization')
    THEN RETURN 'blocked'; END IF;

    IF EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id AND r.status IN ('pending', 'processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = request_row.id
           AND l.state IN ('leased', 'quarantined') AND l.expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = request_row.id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = request_row.id
           AND s.status = 'claimed' AND s.lease_expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id = request_row.id AND r.status IN ('starting', 'running'))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE (a.request_id, a.job_key) = (request_row.id, narrative_job)
           AND a.status IN ('reserved', 'ambiguous'))
    THEN RETURN 'blocked'; END IF;

    UPDATE public.paid_analysis_resumes SET narrative_resumed_at = now_at, narrative_failure = to_jsonb(receipt),
        narrative_cleanup = CASE WHEN has_cleanup THEN to_jsonb(intent) END,
        narrative_absent_task_sha256 = p_absent_task_sha,
        reason = left(reason || ' | narrative: ' || btrim(p_reason), 200)
    WHERE request_id = request_row.id;
    UPDATE public.earlybird_fulfillments SET status = 'analysis_in_progress',
        capacity_queued_at = coalesce(fulfillment.capacity_queued_at, paid.paid_at),
        capacity_acquired_at = now_at, capacity_waited = true, manual_review_at = NULL,
        last_error_code = NULL, last_error_at = NULL, next_attempt_at = now_at, updated_at = now_at
    WHERE order_id = paid.id;
    UPDATE public.analysis_requests SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'finalization', progress_step = 'V2 analysis finalization'
    WHERE id = request_row.id;
    IF has_cleanup THEN DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c = intent; END IF;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f = receipt;

    next_tracks := jsonb_set(jsonb_set(progress.tracks, '{finalization,state}', '"running"'),
        '{finalization,stageCode}', '"HIGH_RISK_NARRATIVES_WRITING"');
    UPDATE public.analysis_progress_state SET status = 'processing', background_processing = true,
        revision = progress.revision + 1,
        progress_bp = public.analysis_v2_calculate_progress_bp(next_tracks, 'processing'),
        tracks = next_tracks, active_profile = NULL, eta_range = NULL,
        snapshot_fingerprint = public.analysis_v2_progress_snapshot_fingerprint('processing', true, next_tracks, NULL, NULL),
        updated_at = now_at
    WHERE request_id = request_row.id;

    UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
        completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL,
        recovery_not_before = now_at, updated_at = now_at
    WHERE (j.request_id, j.job_key) = (request_row.id, narrative_job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
        request_row.id, narrative_job, job.dispatch_generation, job.dispatch_reservation_token,
        gen_random_uuid(), 'paid', 2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
    THEN RAISE EXCEPTION 'PAID_NARRATIVE_MEDIA_RESUME_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;
REVOKE ALL ON FUNCTION public.resume_paid_narrative_after_aged_media_v1(uuid, text, text)
    FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
