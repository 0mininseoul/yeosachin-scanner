BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

CREATE FUNCTION public.retained_paid_gender_partner_success(p_request_id uuid)
RETURNS TABLE(operation_key text, result_hash text) LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT c.operation_key::text, c.result_hash::text
    FROM public.analysis_v2_ai_attempts a
    JOIN public.analysis_v2_ai_result_checkpoints c
      ON (c.request_id, c.job_key, c.operation_key, c.attempt, c.reservation_token, c.stage) =
         (a.request_id, a.job_key, a.operation_key, a.attempt, a.reservation_token, a.stage)
    JOIN public.earlybird_orders o ON o.result_request_id = a.request_id
    JOIN public.vertex_ai_budget_reservations b
      ON (b.run_id, b.order_id, b.operation_key, b.attempt, b.model_name, b.model_location) =
         (c.request_id::text, o.id::text, c.operation_key, c.attempt, a.model_name, a.location)
    WHERE (a.request_id, a.job_key, a.stage, a.status) = (p_request_id, 'track:partner-safety:batch:0', 'partnerSafety', 'success')
      AND a.usage_complete AND a.terminalized_at IS NOT NULL AND c.source = 'generated'
      AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd IS NOT NULL;
$$;

-- The caller verifies the old Cloud Task is absent before passing its digest.
-- The existing paid dispatch sweep sends the new reserved delivery.
CREATE FUNCTION public.resume_paid_gender_partner_input(
    p_request_id uuid, p_revision integer, p_task_fingerprint text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    application public.analysis_v2_paid_gender_applications%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    capacity integer;
    prior_marker text;
    marker_key text;
    marker_payload jsonb;
    retained_operation text;
    retained_result_hash text;
    next_tracks jsonb;
    entered_at timestamptz := clock_timestamp();
    partner_job constant text := 'track:partner-safety:batch:0';
    failure_code constant text := 'ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR';
BEGIN
    IF p_request_id IS NULL OR p_revision IS DISTINCT FROM 5
       OR coalesce(p_task_fingerprint, '') !~ '^[a-f0-9]{64}$' THEN
        RETURN 'blocked';
    END IF;
    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p
    WHERE p.singleton FOR UPDATE NOWAIT;
    IF capacity IS NULL OR capacity <= 0 THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request_id::text, 0)) THEN RETURN 'retry'; END IF;

    SELECT o.* INTO paid FROM public.earlybird_orders o
    WHERE o.result_request_id = p_request_id AND o.plan_id = 'basic'
      AND o.expected_amount_krw = 3900 AND o.actual_amount_krw = 3900
      AND o.paid_at >= timestamptz '2026-12-05 13:36:49+09' AND o.paid_at < timestamptz '2026-12-05 13:36:50+09'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    prior_marker := encode(sha256(convert_to('paid_gender_review_rearm:v1' || chr(10) || p_request_id::text, 'UTF8')), 'hex');
    marker_key := encode(sha256(convert_to('paid_gender_partner_input_rearm:v1' || chr(10) || p_request_id::text, 'UTF8')), 'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind, m.target_key_hash) = ('rearm', marker_key)) THEN
        RETURN 'already_resumed';
    END IF;
    SELECT a.* INTO application FROM public.analysis_v2_paid_gender_applications a
    WHERE (a.request_id, a.revision, a.bundle_version, a.roster_size, a.minimum_determined, a.determined) =
          (p_request_id, p_revision, 2, 89, 49, 82)
      AND a.revision = (SELECT max(r.revision) FROM public.analysis_v2_paid_gender_reviews r WHERE r.request_id = a.request_id)
      AND EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind, m.target_key_hash, m.state) = ('rearm', prior_marker, 'succeeded')
          AND m.payload->>'revision' = a.revision::text AND m.payload->>'bundle_version' = a.bundle_version::text
          AND m.payload->>'determined_count' = a.determined::text)
    FOR SHARE;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id, f.request_id) = (paid.id, p_request_id) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF fulfillment.status <> 'manual_review' THEN
        IF fulfillment.status IN ('analysis_in_progress', 'admission_pending', 'retryable_failure')
           AND EXISTS (SELECT FROM public.analysis_requests r WHERE r.id = p_request_id AND r.status = 'failed'
               AND r.error_message = failure_code) THEN RETURN 'retry'; END IF;
        RETURN 'blocked';
    END IF;
    IF fulfillment.lease_token IS NOT NULL OR fulfillment.lease_expires_at IS NOT NULL THEN RETURN 'retry'; END IF;
    IF NOT public.admin_paid_gender_review_eligible_v1(p_request_id)
       OR NOT EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id = paid.id AND e.expires_at > entered_at)
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id = p_request_id)
    THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id, paid.paid_at, capacity) THEN RETURN 'waiting'; END IF;

    PERFORM 1 FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id) = (paid.preflight_id, paid.user_id, p_request_id)
      AND p.admission_status = 'ready' AND p.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.error_message) =
          (p_request_id, paid.user_id, paid.preflight_id, 'failed', failure_code)
      AND r.idempotency_key = 'earlybird:' || paid.id::text FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.status, j.last_error_code) = (request_row.id, partner_job, 'failed', failure_code)
      AND j.dispatch_state = 'delivered' AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2
      AND j.dispatch_generation = 1 AND j.attempt_count = 1
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name, 'UTF8')), 'hex') = p_task_fingerprint
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.failed_job_key, f.failed_job_input_hash, f.error_code) =
          (request_row.id, job.job_key, job.input_hash, failure_code)
      AND f.created_at >= application.applied_at FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id, c.failed_job_key, c.failed_job_input_hash, c.failed_claim_token, c.error_code) =
          (failure.request_id, failure.failed_job_key, failure.failed_job_input_hash, failure.failed_claim_token, failure.error_code)
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR cleanup.completed_at IS NULL THEN RETURN 'retry'; END IF;

    SELECT p.* INTO progress FROM public.analysis_progress_state p
    WHERE p.request_id = request_row.id AND p.status = 'failed'
      AND p.tracks->'relationshipAi'->>'stageCode' = 'PARTNER_CONTEXT_CHECKING' FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id AND r.status IN ('pending', 'processing'))
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id
           AND j.job_key <> partner_job AND j.status <> 'completed')
       OR (SELECT count(DISTINCT c.stage_kind) FROM public.analysis_v2_ai_scoring_stage_checkpoints c
           WHERE c.request_id = request_row.id AND c.stage_kind IN ('primary_join', 'screening', 'reverse_likes')) <> 3
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints c WHERE c.request_id = request_row.id
           AND c.stage_kind IN ('partner_safety', 'final_score', 'narrative'))
       OR EXISTS (SELECT FROM public.analysis_v2_partner_safety_manifests c WHERE c.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_v2_partner_safety_rows c WHERE c.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = request_row.id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = request_row.id AND l.expires_at > entered_at)
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = request_row.id
           AND s.status = 'claimed' AND s.lease_expires_at > entered_at)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id = request_row.id
           AND (r.status IN ('starting', 'running') OR (r.updated_at >= application.applied_at
              AND (r.usage_reconciled_at IS NULL OR r.actual_usage_usd IS NULL))))
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id = request_row.id AND q.purged_at IS NULL)
    THEN RETURN 'blocked'; END IF;

    -- Only first calls and native cached results may run. A billable partner
    -- operation that began must have its own settled result and exact identity.
    IF EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id = request_row.id::text
            AND (b.updated_at >= application.applied_at OR b.operation_key LIKE 'partner-safety:%')
            AND (b.state = 'reserved' OR (b.state = 'settled' AND (b.usage_unknown OR b.actual_cost_usd IS NULL))))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id = request_row.id
            AND a.updated_at >= application.applied_at AND a.status IN ('reserved', 'ambiguous'))
       OR (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE (a.request_id, a.job_key) = (request_row.id, partner_job)
            AND a.created_at >= application.applied_at) <> 1
       OR (SELECT count(*) FROM public.analysis_v2_ai_attempts a WHERE (a.request_id, a.job_key) = (request_row.id, partner_job)) <> 1
       OR (SELECT count(*) FROM public.vertex_ai_budget_reservations b WHERE b.run_id = request_row.id::text
            AND b.created_at >= application.applied_at) <> 1
    THEN RETURN 'blocked'; END IF;
    SELECT min(c.operation_key), min(c.result_hash) INTO retained_operation, retained_result_hash
    FROM public.retained_paid_gender_partner_success(request_row.id) c HAVING count(*) = 1;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    marker_payload := jsonb_build_object('schema_version', 1, 'revision', application.revision,
        'bundle_version', application.bundle_version, 'review_applied_at', application.applied_at,
        'failure_created_at', failure.created_at, 'cleanup_completed_at', cleanup.completed_at,
        'prior_task_sha256', p_task_fingerprint,
        'retained_operation_sha256', encode(sha256(convert_to(retained_operation, 'UTF8')), 'hex'),
        'retained_result_sha256', retained_result_hash,
        'failure_receipt_sha256', encode(sha256(convert_to(to_jsonb(failure)::text, 'UTF8')), 'hex'),
        'cleanup_intent_sha256', encode(sha256(convert_to(to_jsonb(cleanup)::text, 'UTF8')), 'hex'));
    INSERT INTO public.maintenance_jobs(kind, target_key_hash, state, terminal_at, payload, content_hash)
    VALUES ('rearm', marker_key, 'succeeded', entered_at, marker_payload,
        encode(sha256(convert_to(marker_payload::text, 'UTF8')), 'hex'));

    UPDATE public.earlybird_orders SET status = 'analysis_in_progress', updated_at = entered_at WHERE id = paid.id;
    UPDATE public.earlybird_fulfillments SET status = 'analysis_in_progress', capacity_queued_at = paid.paid_at,
        capacity_acquired_at = entered_at, capacity_waited = true, manual_review_at = NULL,
        last_error_code = NULL, last_error_at = NULL, next_attempt_at = entered_at, updated_at = entered_at
    WHERE order_id = fulfillment.order_id;
    UPDATE public.analysis_requests SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'relationshipAi', progress_step = 'V2 analysis processing' WHERE id = request_row.id;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c = cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f = failure;

    next_tracks := jsonb_set(jsonb_set(jsonb_set(progress.tracks, '{relationshipAi,state}', '"running"'),
        '{interactions,state}', to_jsonb(CASE WHEN progress.tracks->'interactions'->>'state' = 'completed' THEN 'completed'
              WHEN (progress.tracks->'interactions'->>'done')::integer > 0 THEN 'running' ELSE 'pending' END)),
        '{finalization,state}', to_jsonb(CASE WHEN progress.tracks->'finalization'->>'state' = 'completed' THEN 'completed'
              WHEN (progress.tracks->'finalization'->>'done')::integer > 0 THEN 'running' ELSE 'pending' END));
    UPDATE public.analysis_progress_state SET status = 'processing', background_processing = true, revision = progress.revision + 1,
        progress_bp = public.analysis_v2_calculate_progress_bp(next_tracks, 'processing'),
        tracks = next_tracks, active_profile = NULL, eta_range = NULL,
        snapshot_fingerprint = public.analysis_v2_progress_snapshot_fingerprint('processing', true, next_tracks, NULL, NULL),
        updated_at = entered_at WHERE request_id = request_row.id;

    UPDATE public.analysis_pipeline_jobs SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
        completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL, updated_at = entered_at
    WHERE (request_id, job_key) = (job.request_id, job.job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(job.request_id, job.job_key, job.dispatch_generation,
        job.dispatch_reservation_token, gen_random_uuid(), 'paid', 2::smallint) r
        WHERE r.rearmed AND r.dispatch_generation = job.dispatch_generation + 1 AND r.dispatch_state = 'reserved')
    THEN RAISE EXCEPTION 'PAID_GENDER_PARTNER_REARM_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

-- The partner worker checks this key against its prepared shortlist and verifies
-- the cached result hash before starting any new calls.
CREATE FUNCTION public.load_recovered_paid_gender_partner_operation(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = '' AS $$
DECLARE
    marker_payload jsonb;
    retained_operation text;
    retained_result_hash text;
BEGIN
    IF p_job_key IS DISTINCT FROM 'track:partner-safety:batch:0' THEN RETURN NULL; END IF;
    SELECT m.payload INTO marker_payload FROM public.maintenance_jobs m
    WHERE (m.kind, m.target_key_hash, m.state) = ('rearm',
        encode(sha256(convert_to('paid_gender_partner_input_rearm:v1' || chr(10) || p_request_id::text, 'UTF8')), 'hex'), 'succeeded');
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j
        JOIN public.analysis_requests r ON r.id = j.request_id
        JOIN public.earlybird_fulfillments f ON f.request_id = j.request_id
        WHERE (j.request_id, j.job_key, j.lease_token, j.input_hash) = (p_request_id, p_job_key, p_claim_token, p_job_input_hash)
          AND j.dispatch_generation = 2 AND j.claim_workload_role = 'paid' AND j.claim_contract_version = 2
          AND j.status = 'processing' AND j.lease_expires_at > statement_timestamp()
          AND r.status = 'processing' AND f.status = 'analysis_in_progress') THEN
        RAISE EXCEPTION 'PAID_GENDER_PARTNER_RECOVERY_CLAIM_MISMATCH';
    END IF;
    SELECT min(c.operation_key), min(c.result_hash) INTO retained_operation, retained_result_hash
    FROM public.retained_paid_gender_partner_success(p_request_id) c
    WHERE (encode(sha256(convert_to(c.operation_key, 'UTF8')), 'hex'), c.result_hash) =
          (marker_payload->>'retained_operation_sha256', marker_payload->>'retained_result_sha256') HAVING count(*) = 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_GENDER_PARTNER_RECOVERY_CHECKPOINT_MISMATCH'; END IF;
    RETURN jsonb_build_object('operationKey', retained_operation, 'resultHash', retained_result_hash);
END;
$$;

REVOKE ALL ON FUNCTION public.retained_paid_gender_partner_success(uuid),
    public.resume_paid_gender_partner_input(uuid, integer, text),
    public.load_recovered_paid_gender_partner_operation(uuid, text, uuid, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resume_paid_gender_partner_input(uuid, integer, text),
    public.load_recovered_paid_gender_partner_operation(uuid, text, uuid, text) TO service_role;

COMMIT;
