-- Lets resume_failed_paid_analysis_v1 resume an order rerun through the Apify re-import
-- (20261206100000). The reopen there restored the preflight's target and exclusion from the order
-- but kept pii_scrubbed_at, so the resume's preflight check refused every such order. Order 498cc6
-- failed the paid gender coverage gate again after its rerun. An operator saves a gender review in
-- the console, then resumes it with this function as for any other order. The only change: such a
-- request passes the preflight check when its target and exclusion still equal the order's.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE OR REPLACE FUNCTION public.resume_failed_paid_analysis_v1(
    p_order_id uuid, p_absent_tasks_sha text, p_reason text, p_force_rule_v2 boolean DEFAULT false
) RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    has_cleanup boolean;
    progress public.analysis_progress_state%ROWTYPE;
    failed_job public.analysis_pipeline_jobs%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    rearm_jobs public.analysis_pipeline_jobs[];
    rearm_keys text[];
    review public.analysis_v2_paid_gender_reviews%ROWTYPE;
    capacity integer;
    roster integer;
    review_floor integer;
    determined integer;
    reopened integer := 0;
    reopened_rows jsonb := '[]';
    stored_tasks_sha text;
    gate_rule text := 'v2';
    track text;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    primary_job constant text := 'coordinator:join:primary-evidence';
    coverage_error constant text := 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE';
    forbidden_error constant text := 'AI_GENERATION_REQUEST_ERROR';
BEGIN
    IF p_order_id IS NULL OR p_force_rule_v2 IS NULL OR (p_absent_tasks_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE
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
    IF EXISTS (SELECT FROM public.paid_analysis_resumes x WHERE x.request_id = paid.result_request_id OR x.order_id = paid.id) THEN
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
      AND (p.pii_scrubbed_at IS NULL OR (
          -- A purged order rerun from its Apify datasets keeps the original scrub time, but the
          -- reopen restored the target and exclusion from the order. A later scrub would replace them.
          public.paid_purged_apify_reimport_reopened_v1(paid.result_request_id)
          AND p.target_instagram_id = paid.target_instagram_id
          AND p.exclusion_decision IS NOT DISTINCT FROM paid.exclusion_decision
          AND p.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id))
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.pipeline_version, r.plan_access_mode_snapshot)
          = (paid.result_request_id, paid.user_id, paid.preflight_id, 'failed', 'v2', 'production')
      AND r.error_message IN (coverage_error, forbidden_error)
      AND r.idempotency_key ~ ('^earlybird:' || paid.id::text || '(\.r[0-9]{1,2})?$')
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.error_code) = (request_row.id, request_row.error_message) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT j.* INTO failed_job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.input_hash, j.status, j.last_error_code)
          = (request_row.id, failure.failed_job_key, failure.failed_job_input_hash, 'failed', failure.error_code);
    IF NOT FOUND
       OR (failure.error_code = coverage_error AND failed_job.job_key <> primary_job)
       OR (failure.error_code = forbidden_error AND failed_job.job_key !~ '^track:profile-ai:batch:[0-9]{1,3}$')
    THEN RETURN 'blocked'; END IF;
    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE c.request_id = request_row.id FOR UPDATE NOWAIT;
    has_cleanup := FOUND;
    IF has_cleanup AND (cleanup.completed_at IS NULL
       OR (cleanup.failed_job_key, cleanup.failed_job_input_hash, cleanup.failed_claim_token, cleanup.error_code)
          IS DISTINCT FROM (failure.failed_job_key, failure.failed_job_input_hash, failure.failed_claim_token, failure.error_code)
       OR (SELECT count(*) FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id = request_row.id) <> 1)
    THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO progress FROM public.analysis_progress_state p
    WHERE p.request_id = request_row.id AND p.status = 'failed' FOR UPDATE NOWAIT;
    IF NOT FOUND OR jsonb_typeof(progress.tracks) IS DISTINCT FROM 'object'
       OR NOT (progress.tracks ?& ARRAY['relationshipAi', 'interactions', 'finalization'])
    THEN RETURN 'blocked'; END IF;

    -- Rerun every job the failure stopped. Nothing new is created; completed work stays.
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}'),
           coalesce(array_agg(j.job_key::text ORDER BY j.job_key), '{}'),
           encode(sha256(convert_to(coalesce(string_agg(j.dispatch_task_name, chr(10)
               ORDER BY j.dispatch_task_name COLLATE "C") FILTER (WHERE j.dispatch_generation > 0), ''), 'UTF8')), 'hex')
      INTO rearm_jobs, rearm_keys, stored_tasks_sha
    FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id AND j.status <> 'completed';
    IF cardinality(rearm_jobs) NOT BETWEEN 1 AND 64 OR stored_tasks_sha IS DISTINCT FROM p_absent_tasks_sha
       OR EXISTS (SELECT FROM unnest(rearm_jobs) j WHERE NOT (
            j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count <= 3
            AND ((j.job_key = failed_job.job_key AND j.status = 'failed')
                 OR (j.job_key <> failed_job.job_key AND (j.status, j.last_error_code) = ('cancelled', 'REQUEST_TERMINATED')))
            AND ((j.dispatch_generation = 0 AND j.dispatch_state = 'pending'
                  AND j.dispatch_task_name IS NULL AND j.dispatch_reservation_token IS NULL)
                 OR (j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
                     AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
                     AND j.dispatch_task_name IS NOT NULL AND j.dispatch_reservation_token IS NOT NULL))
            AND NOT EXISTS (SELECT FROM unnest(j.required_job_keys) k(key) WHERE NOT EXISTS (
                SELECT FROM public.analysis_pipeline_jobs d
                WHERE (d.request_id, d.job_key, d.status) = (request_row.id, k.key, 'completed')))))
       OR (failure.error_code = coverage_error AND cardinality(rearm_jobs) <> 1)
       OR (failure.error_code = forbidden_error
           AND EXISTS (SELECT FROM unnest(rearm_keys) k WHERE k !~ '^track:profile-ai:batch:[0-9]{1,3}$'))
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
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id = request_row.id
           AND a.status IN ('reserved', 'ambiguous') AND a.job_key::text = ANY(rearm_keys))
    THEN RETURN 'blocked'; END IF;

    -- A 403 resume only helps when every refusal in the rerun jobs predates the provider fallback.
    IF failure.error_code = forbidden_error AND (
        NOT EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
            WHERE a.request_id = request_row.id AND a.job_key::text = ANY(rearm_keys) AND a.attempt = 1
              AND (a.status, a.finish_reason, a.usage_metadata_status) = ('rejected', 'REQUEST_HTTP_403', 'missing')
              AND a.terminalized_at IS NOT NULL AND a.created_at < timestamptz '2026-12-06 06:00:00+09')
        OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
            WHERE a.request_id = request_row.id AND a.job_key::text = ANY(rearm_keys)
              AND a.finish_reason = 'REQUEST_HTTP_403'
              AND a.created_at >= timestamptz '2026-12-06 06:00:00+09'))
    THEN RETURN 'blocked'; END IF;

    IF failure.error_code = coverage_error AND NOT p_force_rule_v2 THEN
        SELECT a.* INTO review FROM public.analysis_v2_paid_gender_reviews a
        WHERE a.request_id = request_row.id ORDER BY a.revision DESC LIMIT 1;
        IF FOUND THEN gate_rule := 'saved_review'; END IF;
    END IF;
    INSERT INTO public.paid_analysis_resumes(request_id, order_id, error_code, gender_rule, review_revision,
        review_bundle_version, rearmed_job_keys, absent_tasks_sha256, failure, cleanup, reason, resumed_at)
    VALUES (request_row.id, paid.id, failure.error_code, gate_rule,
        CASE WHEN gate_rule = 'saved_review' THEN review.revision END,
        CASE WHEN gate_rule = 'saved_review' THEN review.bundle_version END,
        rearm_keys, p_absent_tasks_sha, to_jsonb(failure), CASE WHEN has_cleanup THEN to_jsonb(cleanup) END,
        btrim(p_reason), now_at);

    IF gate_rule = 'saved_review' THEN
        -- The operator's decisions settle the gate with the original 45% floor.
        SELECT sum(d.item_count)::integer INTO roster FROM public.analysis_v2_dag_batch_topology d
        WHERE (d.request_id, d.topology_kind) = (request_row.id, 'profile');
        review_floor := ceil(roster * 0.55)::integer;
        determined := public.apply_analysis_v2_paid_gender_review(
            request_row.id, review.revision, review.bundle_version, review_floor);
        IF determined IS NULL OR determined NOT BETWEEN review_floor AND roster THEN
            RAISE EXCEPTION 'PAID_ANALYSIS_RESUME_REVIEW_DRIFT';
        END IF;
    END IF;

    IF failure.error_code = forbidden_error THEN
        -- Reopen only scheduler slots whose single attempt was a usage-less 403 with no result.
        WITH reopened_operations AS (
            DELETE FROM public.analysis_v2_scheduler_operations s
            WHERE s.request_id = request_row.id AND s.job_key::text = ANY(rearm_keys)
              AND (s.status = 'terminal_unavailable' OR (s.status = 'claimed' AND s.lease_expires_at <= now_at))
              AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
                  WHERE (c.request_id, c.operation_key) = (s.request_id, s.operation_key))
              AND NOT EXISTS (SELECT FROM public.paid_coupon_ai_result_reuses u
                  WHERE (u.request_id, u.operation_key) = (s.request_id, s.operation_key))
              AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a
                  WHERE (a.request_id, a.operation_key) = (s.request_id, s.operation_key)) = 1
              AND EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
                  WHERE (a.request_id, a.operation_key, a.job_key, a.attempt) = (s.request_id, s.operation_key, s.job_key, 1)
                    AND (a.status, a.finish_reason, a.usage_metadata_status) = ('rejected', 'REQUEST_HTTP_403', 'missing')
                    AND a.terminalized_at IS NOT NULL AND a.created_at < timestamptz '2026-12-06 06:00:00+09')
            RETURNING to_jsonb(s) AS saved
        )
        SELECT count(*), coalesce(jsonb_agg(saved), '[]') INTO reopened, reopened_rows FROM reopened_operations;
        UPDATE public.paid_analysis_resumes SET reopened_operations = reopened, reopened_scheduler_rows = reopened_rows
        WHERE request_id = request_row.id;
    END IF;

    UPDATE public.earlybird_fulfillments SET status = 'analysis_in_progress',
        capacity_queued_at = coalesce(fulfillment.capacity_queued_at, paid.paid_at),
        capacity_acquired_at = now_at, capacity_waited = true, manual_review_at = NULL,
        last_error_code = NULL, last_error_at = NULL, next_attempt_at = now_at, updated_at = now_at
    WHERE order_id = paid.id;
    UPDATE public.analysis_requests SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'relationshipAi', progress_step = 'V2 analysis processing'
    WHERE id = request_row.id;
    IF has_cleanup THEN DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c = cleanup; END IF;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f = failure;

    next_tracks := jsonb_set(progress.tracks, '{relationshipAi,state}', '"running"');
    FOREACH track IN ARRAY ARRAY['interactions', 'finalization'] LOOP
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

    FOREACH job IN ARRAY rearm_jobs LOOP
        UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
            completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL,
            recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (request_row.id, job.job_key);
        -- A never-dispatched job is picked up by the ordinary recovery scan.
        IF job.dispatch_generation > 0 AND NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            request_row.id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_ANALYSIS_RESUME_DISPATCH_DRIFT'; END IF;
    END LOOP;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
-- The saved-review roster only exists for full-price Basic orders.
WHEN no_data_found THEN
    RETURN 'blocked_review';
WHEN raise_exception THEN
    IF SQLERRM IN ('PAID_GENDER_REVIEW_NOT_APPLICABLE', 'PAID_GENDER_REVIEW_STALE',
                  'PAID_GENDER_REVIEW_SCOPE_MISMATCH', 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE') THEN
        RETURN 'blocked_review';
    END IF;
    RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.resume_failed_paid_analysis_v1(uuid, text, text, boolean)
FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
