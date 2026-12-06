BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- The caller verifies Cloud Tasks NOT_FOUND on the recorded failed delivery
-- before supplying its fingerprint. The ordinary sweep dispatches the successor.
CREATE FUNCTION public.resume_saved_paid_gender_review(
    p_request_id uuid, p_revision integer, p_bundle_version integer, p_task_fingerprint text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    capacity integer;
    selected_count integer;
    publication_floor integer;
    determined_count integer;
    marker_key text;
    marker_payload jsonb;
    next_tracks jsonb;
    entered_at timestamptz := clock_timestamp();
    primary_job constant text := 'coordinator:join:primary-evidence';
    coverage_error constant text := 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE';
BEGIN
    IF p_request_id IS NULL OR coalesce(p_revision, 0) <= 0
       OR coalesce(p_bundle_version, 0) <= 0
       OR coalesce(p_task_fingerprint, '') !~ '^[a-f0-9]{64}$' THEN
        RETURN 'blocked';
    END IF;

    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p
    WHERE p.singleton FOR UPDATE NOWAIT;
    IF capacity IS NULL OR capacity <= 0 THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request_id::text, 0)) THEN
        RETURN 'retry';
    END IF;

    SELECT o.* INTO paid FROM public.earlybird_orders o
    WHERE o.result_request_id = p_request_id AND o.plan_id = 'basic'
      AND o.expected_amount_krw = 3900 AND o.actual_amount_krw = 3900
      AND o.paid_at >= timestamp with time zone '2026-12-02 20:47:48+09'
      AND (o.paid_at < timestamp with time zone '2026-12-02 20:47:49+09'
           OR (o.paid_at >= timestamp with time zone '2026-12-05 13:36:49+09'
               AND o.paid_at < timestamp with time zone '2026-12-05 13:36:50+09'))
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    IF paid.paid_at < timestamp with time zone '2026-12-02 20:47:49+09' THEN
        selected_count := 88;
        publication_floor := 46;
    ELSE
        selected_count := 89;
        publication_floor := 49;
    END IF;

    marker_key := encode(sha256(convert_to('paid_gender_review_rearm:v1' || chr(10) || p_request_id::text, 'UTF8')), 'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind, m.target_key_hash) = ('rearm', marker_key)) THEN
        RETURN 'already_resumed';
    END IF;

    SELECT f.* INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id, f.request_id, f.status) = (paid.id, p_request_id, 'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND f.capacity_first_started_at IS NOT NULL
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.admin_paid_gender_review_eligible_v1(p_request_id)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_paid_gender_reviews a
           WHERE (a.request_id, a.revision, a.bundle_version) = (p_request_id, p_revision, p_bundle_version))
       OR p_revision IS DISTINCT FROM (SELECT max(a.revision) FROM public.analysis_v2_paid_gender_reviews a
           WHERE a.request_id = p_request_id)
       OR p_bundle_version IS DISTINCT FROM (SELECT max(a.version) FROM public.analysis_order_audit_bundles a
           WHERE a.request_id = p_request_id)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
    THEN RETURN 'blocked'; END IF;
    -- The live capacity policy excludes an unleased manual_review fulfillment
    -- linked to a failed request even when its old acquisition stamp remains.
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id, paid.paid_at, capacity) THEN
        RETURN 'waiting';
    END IF;

    PERFORM 1 FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id) = (paid.preflight_id, paid.user_id, p_request_id)
      AND p.admission_status = 'ready' AND p.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.error_message) =
          (p_request_id, paid.user_id, paid.preflight_id, 'failed', coverage_error)
      AND r.idempotency_key IN ('earlybird:' || paid.id::text, 'earlybird:' || paid.id::text || '.r1')
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.status, j.last_error_code) = (request_row.id, primary_job, 'failed', coverage_error)
      AND j.dispatch_state = 'delivered' AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name, 'UTF8')), 'hex') = p_task_fingerprint
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.failed_job_key, f.failed_job_input_hash, f.error_code) =
          (request_row.id, job.job_key, job.input_hash, coverage_error) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id, c.failed_job_key, c.failed_job_input_hash, c.failed_claim_token, c.error_code) =
          (failure.request_id, failure.failed_job_key, failure.failed_job_input_hash, failure.failed_claim_token, failure.error_code)
      AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT p.* INTO progress FROM public.analysis_progress_state p
    WHERE p.request_id = request_row.id AND p.status = 'failed'
      AND p.tracks->'relationshipAi'->>'stageCode' = 'EVIDENCE_JOINING' FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id = paid.user_id AND r.status IN ('pending', 'processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id = request_row.id)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id
           AND j.job_key <> primary_job AND j.status <> 'completed')
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints c
           WHERE c.request_id = request_row.id AND c.stage_kind = 'primary_join')
       OR (SELECT count(*) FROM public.analysis_v2_ai_scoring_stage_checkpoints c
           WHERE c.request_id = request_row.id AND c.stage_kind = 'profile_ai_batch') <> 3
       OR (SELECT sum(c.item_count) FROM public.analysis_v2_ai_scoring_stage_checkpoints c
           WHERE c.request_id = request_row.id AND c.stage_kind = 'profile_ai_batch') IS DISTINCT FROM selected_count::bigint
       OR (SELECT count(*) FROM public.analysis_v2_mutual_rows m WHERE m.request_id = request_row.id
           AND NOT m.is_private AND m.detailed_ordinal IS NOT NULL) <> selected_count
       OR (SELECT count(*) FROM public.analysis_v2_candidate_feature_rows f WHERE f.request_id = request_row.id) <> selected_count
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = request_row.id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = request_row.id AND l.expires_at > entered_at)
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = request_row.id
           AND s.status = 'claimed' AND s.lease_expires_at > entered_at)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id = request_row.id AND r.status IN ('starting', 'running'))
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id = request_row.id AND q.purged_at IS NULL)
    THEN RETURN 'blocked'; END IF;

    determined_count := public.apply_analysis_v2_paid_gender_review(request_row.id, p_revision, p_bundle_version, publication_floor);
    IF determined_count IS NULL OR determined_count NOT BETWEEN publication_floor AND selected_count THEN
        RAISE EXCEPTION 'PAID_GENDER_REVIEW_REARM_COVERAGE_DRIFT';
    END IF;

    -- Archive the terminal identities before their single-row working slots are reused.
    marker_payload := jsonb_build_object('schema_version', 1, 'revision', p_revision,
        'bundle_version', p_bundle_version, 'selected_count', selected_count, 'determined_count', determined_count,
        'prior_task_sha256', p_task_fingerprint,
        'prior_error_code', coverage_error, 'prior_failed_at', failure.created_at,
        'prior_cleanup_completed_at', cleanup.completed_at,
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
    THEN RAISE EXCEPTION 'PAID_GENDER_REVIEW_REARM_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
WHEN raise_exception THEN
    IF SQLERRM IN ('PAID_GENDER_REVIEW_NOT_APPLICABLE', 'PAID_GENDER_REVIEW_STALE',
                  'PAID_GENDER_REVIEW_SCOPE_MISMATCH', 'PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE') THEN
        RETURN 'blocked';
    END IF;
    RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.resume_saved_paid_gender_review(uuid, integer, integer, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resume_saved_paid_gender_review(uuid, integer, integer, text) TO service_role;

COMMIT;
