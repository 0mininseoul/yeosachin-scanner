-- Follow-up to 20261206140000. The trigger on analysis_v2_profile_fetch_outcomes sums telemetry per
-- (request, batch, source, status), and the failure purge leaves those rows. When a re-armed profile
-- batch wrote the same outcomes again, outcome_count passed its CHECK (1..30), the checkpoint failed with
-- 23514, and orders 103ab8 and 04ac93 failed with ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR. This migration:
--   * makes advance archive and clear the profile-batch telemetry before it re-arms the batches;
--   * adds resume_failed_paid_purged_apify_reimport_v1 for an enrolled order that failed that way after
--     advance. It follows resume_failed_paid_analysis_v1 (20261206070000): it checks the failure receipt,
--     that the operator proved the Cloud Tasks of the jobs to rerun NOT_FOUND (SHA-256 of their task
--     names, C collation, LF joined), and that the evidence the rerun reads is still the archived one.
--     Then it archives and clears the telemetry of those batches and reruns only the failed and the
--     REQUEST_TERMINATED profile and private-name jobs. One resume per order.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.paid_purged_apify_reimports
    ADD COLUMN failure_resumed_at timestamptz,
    ADD COLUMN failure_resume jsonb,
    ADD CONSTRAINT paid_purged_apify_reimports_failure_resume_check CHECK (
        (failure_resumed_at IS NULL) = (failure_resume IS NULL)
        AND (failure_resumed_at IS NULL OR advanced_at IS NOT NULL)
        AND (failure_resume IS NULL OR jsonb_typeof(failure_resume) = 'object'));

CREATE OR REPLACE FUNCTION public.advance_paid_purged_apify_reimport_v1(p_order_id uuid)
RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    enrollment public.paid_purged_apify_reimports%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    profile_jobs public.analysis_pipeline_jobs[];
    held_jobs public.analysis_pipeline_jobs[];
    now_at timestamptz := clock_timestamp();
BEGIN
    IF p_order_id IS NULL THEN RETURN 'blocked'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order_id::text, 0)) THEN RETURN 'retry'; END IF;
    SELECT x.* INTO enrollment FROM public.paid_purged_apify_reimports x WHERE x.order_id = p_order_id FOR UPDATE NOWAIT;
    IF NOT FOUND OR enrollment.reopened_at IS NULL OR enrollment.roots_rerun_at IS NULL THEN RETURN 'blocked'; END IF;
    IF enrollment.advanced_at IS NOT NULL THEN RETURN 'already_advanced'; END IF;
    PERFORM FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id, f.request_id) = (o.id, o.result_request_id)
    WHERE (o.id, o.result_request_id, o.status, f.status)
        = (enrollment.order_id, enrollment.request_id, 'analysis_in_progress', 'analysis_in_progress');
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights p WHERE p.consumed_request_id = enrollment.request_id FOR UPDATE NOWAIT;
    PERFORM FROM public.analysis_requests r
    WHERE (r.id, r.status, r.pipeline_version) = (enrollment.request_id, 'processing', 'v2') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF 2 <> (SELECT count(*) FROM public.analysis_pipeline_jobs j
           WHERE j.request_id = enrollment.request_id
             AND j.job_key IN ('track:relationships:collect', 'track:target-evidence:collect')
             AND j.status = 'completed' AND j.completed_at > enrollment.roots_rerun_at)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
           WHERE (m.request_id, m.job_key) = (enrollment.request_id, 'track:relationships:collect'))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m
           WHERE (m.request_id, m.job_key) = (enrollment.request_id, 'track:target-evidence:collect'))
    THEN RETURN 'waiting'; END IF;

    -- The rerun must have rebuilt exactly what the original run froze.
    IF EXISTS (SELECT FROM unnest(ARRAY['relationships', 'target_evidence']) AS k(stage)
           WHERE public.paid_purged_apify_reimport_archived_root_v1(enrollment.request_id, k.stage) IS NULL
              OR (SELECT to_jsonb(d) - 'created_at' FROM public.analysis_v2_dag_stage_manifests d
                  WHERE (d.request_id, d.stage_kind) = (enrollment.request_id, k.stage))
                 IS DISTINCT FROM
                 (public.paid_purged_apify_reimport_archived_root_v1(enrollment.request_id, k.stage) - 'created_at'))
       OR public.paid_purged_apify_reimport_topology_v1(enrollment.request_id, false)
          IS DISTINCT FROM public.paid_purged_apify_reimport_topology_v1(enrollment.request_id, true)
       OR public.paid_purged_apify_reimport_topology_v1(enrollment.request_id, true) = '[]'::jsonb
    THEN RETURN 'hash_mismatch'; END IF;

    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = enrollment.request_id ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}') INTO profile_jobs
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = enrollment.request_id AND j.job_key ~ '^track:profiles:batch:[0-9]+$';
    IF cardinality(profile_jobs) = 0
       OR cardinality(profile_jobs) <> (SELECT count(*) FROM public.analysis_v2_dag_batch_topology d
           WHERE (d.request_id, d.topology_kind) = (enrollment.request_id, 'profile'))
       OR EXISTS (SELECT FROM unnest(profile_jobs) j WHERE NOT (
            j.status = 'completed' AND j.completed_at < enrollment.reopened_at
            AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count < 7
            AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
            AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
            AND j.dispatch_reservation_token IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b
           WHERE b.request_id = enrollment.request_id AND b.job_key ~ '^track:profiles:batch:[0-9]+$')
    THEN RETURN 'blocked'; END IF;

    -- Private-name batches still held by rerun_paid_purged_apify_reimport_roots_v1.
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}') INTO held_jobs
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = enrollment.request_id AND j.job_key ~ '^track:private-names:batch:[0-9]+$'
      AND j.scheduler_not_before_at > now_at;
    IF EXISTS (SELECT FROM unnest(held_jobs) j WHERE NOT (
            j.status = 'pending' AND j.created_at > enrollment.reopened_at
            AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count < 7
            AND j.dispatch_generation BETWEEN 1 AND 998 AND j.dispatch_state IN ('enqueued', 'delivered')
            AND (j.dispatch_workload_role, j.dispatch_contract_version) = ('paid', 2)
            AND j.dispatch_reservation_token IS NOT NULL))
    THEN RETURN 'blocked'; END IF;

    -- The outcome trigger sums telemetry per batch, and the original run's rows are still there.
    -- Writing the same outcomes again would push outcome_count past its CHECK (at most 30).
    INSERT INTO public.paid_purged_apify_reimport_archive(request_id, source_table, rows, archived_at)
    SELECT enrollment.request_id, 'analysis_v2_profile_fetch_telemetry', coalesce(jsonb_agg(to_jsonb(t)
        ORDER BY t.job_key, t.source, t.status, t.failure_category_key, t.http_status_key), '[]'), now_at
    FROM public.analysis_v2_profile_fetch_telemetry t
    WHERE t.request_id = enrollment.request_id AND t.job_key ~ '^track:profiles:batch:[0-9]+$';
    DELETE FROM public.analysis_v2_profile_fetch_telemetry t
    WHERE t.request_id = enrollment.request_id AND t.job_key ~ '^track:profiles:batch:[0-9]+$';

    FOREACH job IN ARRAY held_jobs LOOP
        UPDATE public.analysis_pipeline_jobs j SET scheduler_not_before_at = NULL, last_error_code = NULL,
            last_error_at = NULL, recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (enrollment.request_id, job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            enrollment.request_id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_DISPATCH_DRIFT'; END IF;
    END LOOP;
    FOREACH job IN ARRAY profile_jobs LOOP
        UPDATE public.analysis_pipeline_jobs j SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
            completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL,
            recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (enrollment.request_id, job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            enrollment.request_id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_DISPATCH_DRIFT'; END IF;
    END LOOP;
    UPDATE public.paid_purged_apify_reimports SET advanced_at = now_at,
        advanced_job_keys = (SELECT array_agg(k ORDER BY k) FROM (
            SELECT j.job_key::text AS k FROM unnest(profile_jobs) j
            UNION ALL SELECT j.job_key::text FROM unnest(held_jobs) j) AS keys)
    WHERE order_id = enrollment.order_id;
    RETURN 'advanced';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

CREATE FUNCTION public.resume_failed_paid_purged_apify_reimport_v1(p_order_id uuid, p_absent_tasks_sha text)
RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    enrollment public.paid_purged_apify_reimports%ROWTYPE;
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
    capacity integer;
    stored_tasks_sha text;
    track text;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    checkpoint_error constant text := 'ANALYSIS_V2_PROFILE_CHECKPOINT_ERROR';
BEGIN
    IF p_order_id IS NULL OR (p_absent_tasks_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN 'blocked'; END IF;
    SELECT p.max_active INTO capacity FROM public.paid_analysis_capacity_policy p WHERE p.singleton FOR UPDATE NOWAIT;
    IF coalesce(capacity, 0) <= 0 THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_order_id::text, 0)) THEN RETURN 'retry'; END IF;

    SELECT x.* INTO enrollment FROM public.paid_purged_apify_reimports x WHERE x.order_id = p_order_id FOR UPDATE NOWAIT;
    IF NOT FOUND OR enrollment.roots_rerun_at IS NULL OR enrollment.advanced_at IS NULL THEN RETURN 'blocked'; END IF;
    IF enrollment.failure_resumed_at IS NOT NULL THEN RETURN 'already_resumed'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    WHERE o.id = enrollment.order_id AND o.result_request_id = enrollment.request_id AND o.status = 'analysis_in_progress'
      AND o.actual_amount_krw > 0 AND o.actual_amount_krw <= o.expected_amount_krw
      AND NOT o.operator_paid_checkout_pilot AND o.seller_reference_confirmed_at IS NOT NULL
      AND o.actual_groble_product_id = o.expected_groble_product_id
    FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR EXISTS (SELECT FROM public.paid_analysis_resumes x WHERE x.request_id = paid.result_request_id OR x.order_id = paid.id)
    THEN RETURN 'blocked'; END IF;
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

    -- Reopen restored the target and exclusion from the order; a later scrub would have replaced them.
    PERFORM FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id, p.admission_status)
          = (paid.preflight_id, paid.user_id, paid.result_request_id, 'ready')
      AND p.target_instagram_id = paid.target_instagram_id
      AND p.exclusion_decision IS NOT DISTINCT FROM paid.exclusion_decision
      AND p.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.pipeline_version, r.plan_access_mode_snapshot)
          = (paid.result_request_id, paid.user_id, paid.preflight_id, 'failed', 'v2', 'production')
      AND r.error_message = checkpoint_error AND r.target_instagram_id = paid.target_instagram_id
      AND r.exclusion_decision_snapshot IS NOT DISTINCT FROM paid.exclusion_decision
      AND r.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id
      AND r.idempotency_key ~ ('^earlybird:' || paid.id::text || '(\.r[0-9]{1,2})?$')
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.error_code) = (request_row.id, checkpoint_error) FOR UPDATE NOWAIT;
    IF NOT FOUND OR failure.created_at <= enrollment.advanced_at THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT j.* INTO failed_job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.input_hash, j.status, j.last_error_code)
          = (request_row.id, failure.failed_job_key, failure.failed_job_input_hash, 'failed', checkpoint_error);
    IF NOT FOUND OR failed_job.job_key !~ '^track:profiles:batch:[0-9]+$' THEN RETURN 'blocked'; END IF;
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

    -- Rerun every job the failure stopped: only profile and private-name batches qualify.
    SELECT coalesce(array_agg(j ORDER BY j.job_key), '{}'),
           coalesce(array_agg(j.job_key::text ORDER BY j.job_key), '{}'),
           encode(sha256(convert_to(coalesce(string_agg(j.dispatch_task_name, chr(10)
               ORDER BY j.dispatch_task_name COLLATE "C") FILTER (WHERE j.dispatch_generation > 0), ''), 'UTF8')), 'hex')
      INTO rearm_jobs, rearm_keys, stored_tasks_sha
    FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id AND j.status <> 'completed';
    IF cardinality(rearm_jobs) NOT BETWEEN 1 AND 64 OR stored_tasks_sha IS DISTINCT FROM p_absent_tasks_sha
       OR EXISTS (SELECT FROM unnest(rearm_jobs) j WHERE NOT (
            j.job_key ~ '^track:(profiles|private-names):batch:[0-9]+$'
            AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.attempt_count < 7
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
    THEN RETURN 'blocked'; END IF;

    -- The rerun reads the evidence the fenced roots rebuilt; it must still match the original run.
    IF NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
           WHERE (m.request_id, m.job_key) = (request_row.id, 'track:relationships:collect'))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m
           WHERE (m.request_id, m.job_key) = (request_row.id, 'track:target-evidence:collect'))
       OR EXISTS (SELECT FROM unnest(ARRAY['relationships', 'target_evidence']) AS k(stage)
           WHERE public.paid_purged_apify_reimport_archived_root_v1(request_row.id, k.stage) IS NULL
              OR (SELECT to_jsonb(d) - 'created_at' FROM public.analysis_v2_dag_stage_manifests d
                  WHERE (d.request_id, d.stage_kind) = (request_row.id, k.stage))
                 IS DISTINCT FROM (public.paid_purged_apify_reimport_archived_root_v1(request_row.id, k.stage) - 'created_at'))
       OR public.paid_purged_apify_reimport_topology_v1(request_row.id, false)
          IS DISTINCT FROM public.paid_purged_apify_reimport_topology_v1(request_row.id, true)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id
           AND j.status = 'completed' AND j.job_key ~ '^track:profiles:batch:[0-9]+$'
           AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b
               WHERE (b.request_id, b.job_key) = (j.request_id, j.job_key)))
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b
           WHERE b.request_id = request_row.id AND b.job_key = ANY(rearm_keys))
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_outcomes b
           WHERE b.request_id = request_row.id AND b.job_key = ANY(rearm_keys))
       OR EXISTS (SELECT FROM public.analysis_v2_dag_batch_results b
           WHERE b.request_id = request_row.id AND b.producer_job_key = ANY(rearm_keys))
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

    INSERT INTO public.paid_purged_apify_reimport_archive(request_id, source_table, rows, archived_at)
    SELECT request_row.id, 'analysis_v2_profile_fetch_telemetry_resume', coalesce(jsonb_agg(to_jsonb(t)
        ORDER BY t.job_key, t.source, t.status, t.failure_category_key, t.http_status_key), '[]'), now_at
    FROM public.analysis_v2_profile_fetch_telemetry t
    WHERE t.request_id = request_row.id AND t.job_key = ANY(rearm_keys);
    DELETE FROM public.analysis_v2_profile_fetch_telemetry t
    WHERE t.request_id = request_row.id AND t.job_key = ANY(rearm_keys);
    UPDATE public.paid_purged_apify_reimports SET failure_resumed_at = now_at,
        failure_resume = jsonb_build_object('failure', to_jsonb(failure),
            'cleanup', CASE WHEN has_cleanup THEN to_jsonb(cleanup) END,
            'rearmed_job_keys', to_jsonb(rearm_keys), 'absent_tasks_sha256', p_absent_tasks_sha,
            'fulfillment_status', fulfillment.status, 'manual_review_at', fulfillment.manual_review_at)
    WHERE order_id = enrollment.order_id;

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
            scheduler_not_before_at = NULL, recovery_not_before = now_at, updated_at = now_at
        WHERE (j.request_id, j.job_key) = (request_row.id, job.job_key);
        IF job.dispatch_generation > 0 AND NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            request_row.id, job.job_key, job.dispatch_generation, job.dispatch_reservation_token,
            gen_random_uuid(), 'paid', 2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation = job.dispatch_generation + 1 AND d.dispatch_state = 'reserved')
        THEN RAISE EXCEPTION 'PAID_PURGED_REIMPORT_RESUME_DISPATCH_DRIFT'; END IF;
    END LOOP;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

REVOKE ALL ON FUNCTION public.advance_paid_purged_apify_reimport_v1(uuid),
    public.resume_failed_paid_purged_apify_reimport_v1(uuid,text)
FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
