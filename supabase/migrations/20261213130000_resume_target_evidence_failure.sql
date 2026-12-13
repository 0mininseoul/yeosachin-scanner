-- Resume a paid order whose target-evidence job failed, and rerun the profile batches its
-- failure cleanup aborted (order 3489e7b7, 2026-12-13).
--
-- The comment Actor answered three posts without comments with an unrecognised no-items row
-- (HTTP 200 instead of HTTP 404), so track:target-evidence:collect failed with SCRAPING_ERROR
-- after all three target Apify runs had succeeded. The failure cleanup aborted the two
-- candidate profile runs still in flight (billed $0.058 each).
--
-- 1. resume_failed_paid_analysis_v1 resumed only gender-coverage and AI 403 failures. It now also
--    resumes SCRAPING_ERROR when the failed job is track:target-evidence:collect and every Apify
--    run of that job succeeded (the parse of a saved dataset failed), and then no
--    longer requires the target-evidence manifest, which that failed job never saved. Every
--    other gate is unchanged. The resume record's error-code CHECK accepts SCRAPING_ERROR too.
-- 2. analysis_v2_reserve_provider_run_internal allowed a replacement profile run only after
--    $0 timed_out/failed runs. It now also allows one after a run that was aborted before a
--    recorded paid resume of the request, whatever it cost; the count limit, identity and key
--    rules are unchanged. Aborts come only from the cleanup of a terminated request, which
--    only an operator resume reruns.
-- Both bodies are copied from production (2026-12-13) with only these blocks changed.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.paid_analysis_resumes
    DROP CONSTRAINT paid_analysis_resumes_error_code_check,
    ADD CONSTRAINT paid_analysis_resumes_error_code_check CHECK (error_code = ANY (ARRAY[
        'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE'::text,
        'AI_GENERATION_REQUEST_ERROR'::text,
        'SCRAPING_ERROR'::text
    ]));

CREATE OR REPLACE FUNCTION public.resume_failed_paid_analysis_v1(p_order_id uuid, p_absent_tasks_sha text, p_reason text, p_force_rule_v2 boolean DEFAULT false)
 RETURNS text
 LANGUAGE plpgsql
 SET search_path TO ''
 SET lock_timeout TO '1s'
 SET "TimeZone" TO 'UTC'
AS $function$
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
    target_scraping_error constant text := 'SCRAPING_ERROR';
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
      AND r.error_message IN (coverage_error, forbidden_error, target_scraping_error)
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
       -- A scraping failure is resumable only on the target-evidence job, and only when every Apify
       -- run of that job succeeded: the rerun re-reads them, so a failed or aborted run would fail again.
       OR (failure.error_code = target_scraping_error AND (
           failed_job.job_key <> 'track:target-evidence:collect'
           OR NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs r
               WHERE (r.request_id, r.job_key, r.status) = (request_row.id, 'track:target-evidence:collect', 'succeeded'))
           OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r
               WHERE (r.request_id, r.job_key) = (request_row.id, 'track:target-evidence:collect')
                 AND r.status <> 'succeeded')))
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
    -- A failed target-evidence job never saved its manifest: it is the job this resume reruns.
    IF NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m
           WHERE (m.request_id, m.job_key) = (request_row.id, 'track:relationships:collect'))
       OR (failed_job.job_key <> 'track:target-evidence:collect'
           AND NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m
               WHERE (m.request_id, m.job_key) = (request_row.id, 'track:target-evidence:collect')))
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
        review_floor := coalesce((SELECT e.minimum_determined FROM public.paid_gender_review_floor_exceptions e
            WHERE (e.request_id, e.order_id) = (request_row.id, paid.id)), ceil(roster * 0.55)::integer);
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
$function$;

CREATE OR REPLACE FUNCTION public.analysis_v2_reserve_provider_run_internal(p_request_id uuid, p_job_key text, p_claim_token uuid, p_operation_key text, p_input_hash text, p_logical_provider text, p_actor_id text, p_credential_slot text, p_max_charge_usd numeric, p_reservation_token uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_now TIMESTAMP WITH TIME ZONE := pg_catalog.clock_timestamp();
    v_preflight_id UUID;
    v_request public.analysis_requests%ROWTYPE;
    v_job public.analysis_pipeline_jobs%ROWTYPE;
    v_existing public.analysis_v2_provider_runs%ROWTYPE;
    v_replacement_base TEXT;
    v_replacement_count INTEGER;
BEGIN
    IF p_request_id IS NULL
       OR p_job_key IS NULL
       OR pg_catalog.char_length(p_job_key) NOT BETWEEN 1 AND 160
       OR p_job_key !~ '^[a-z0-9][a-z0-9:._-]{0,159}$'
       OR p_claim_token IS NULL
       OR p_operation_key IS NULL
       OR NOT public.analysis_v2_valid_provider_operation_key(p_operation_key)
       OR p_input_hash IS NULL
       OR p_input_hash !~ '^[0-9a-f]{64}$'
       OR p_logical_provider IS NULL
       OR p_logical_provider NOT IN ('apify', 'coderx')
       OR p_actor_id IS NULL
       OR pg_catalog.char_length(p_actor_id) NOT BETWEEN 3 AND 200
       OR p_actor_id !~ '^[A-Za-z0-9][A-Za-z0-9._~/-]{2,199}$'
       OR NOT public.analysis_v2_valid_apify_credential_slot(
            p_credential_slot
       )
       OR p_max_charge_usd IS NULL
       OR p_max_charge_usd NOT BETWEEN 0 AND 100000
       OR p_max_charge_usd <> pg_catalog.round(p_max_charge_usd, 12)
       OR p_reservation_token IS NULL THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_INVALID',
            ERRCODE = 'P0001';
    END IF;

    SELECT preflight.id
    INTO v_preflight_id
    FROM public.analysis_preflights AS preflight
    WHERE preflight.consumed_request_id = p_request_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_NOT_FOUND',
            ERRCODE = 'P0001';
    END IF;

    SELECT analysis_request.*
    INTO v_request
    FROM public.analysis_requests AS analysis_request
    WHERE analysis_request.id = p_request_id
      AND analysis_request.pipeline_version = 'v2'
    FOR UPDATE;
    IF NOT FOUND OR v_request.status NOT IN ('pending', 'processing') THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_NOT_ACTIVE',
            ERRCODE = 'P0001';
    END IF;

    SELECT job.*
    INTO v_job
    FROM public.analysis_pipeline_jobs AS job
    WHERE job.request_id = p_request_id
      AND job.job_key = p_job_key
    FOR UPDATE;
    IF NOT FOUND
       OR v_job.status <> 'processing'
       OR v_job.lease_token IS DISTINCT FROM p_claim_token
       OR v_job.lease_expires_at IS NULL
       OR v_job.lease_expires_at <= v_now THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_FENCE_MISMATCH',
            ERRCODE = 'P0001';
    END IF;

    SELECT provider_run.*
    INTO v_existing
    FROM public.analysis_v2_provider_runs AS provider_run
    WHERE provider_run.request_id = p_request_id
      AND provider_run.job_key = p_job_key
      AND provider_run.operation_key = p_operation_key
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing.input_hash IS DISTINCT FROM p_input_hash
           OR v_existing.logical_provider IS DISTINCT FROM p_logical_provider
           OR v_existing.actor_id IS DISTINCT FROM p_actor_id
           OR v_existing.credential_slot IS DISTINCT FROM p_credential_slot
           OR v_existing.max_charge_usd IS DISTINCT FROM p_max_charge_usd THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_PROVIDER_RUN_IDENTITY_CONFLICT',
                ERRCODE = 'P0001';
        END IF;

        IF v_existing.job_claim_token IS DISTINCT FROM p_claim_token THEN
            UPDATE public.analysis_v2_provider_runs AS provider_run
            SET job_claim_token = p_claim_token,
                updated_at = v_now
            WHERE provider_run.request_id = p_request_id
              AND provider_run.job_key = p_job_key
              AND provider_run.operation_key = p_operation_key
            RETURNING provider_run.* INTO v_existing;
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'created', FALSE,
            'run', public.analysis_v2_provider_run_json(v_existing)
        );
    END IF;

    -- A candidate profile batch keeps one Apify run per generation. Before its
    -- checkpoint exists, a new profile-fallback run is allowed only as the next
    -- replacement of earlier runs that all ended timed_out/failed with $0 usage,
    -- or aborted (at any cost) before a recorded paid resume of the request,
    -- at most twice, under the key derived from the first run's key.
    IF p_job_key ~ '^track:profiles:batch:[0-9]+$'
       AND p_operation_key ~ '^profile-fallback:'
       AND NOT EXISTS (
            SELECT FROM public.analysis_v2_profile_fetch_batches AS batch
            WHERE batch.request_id = p_request_id
              AND batch.job_key = p_job_key
       ) THEN
        SELECT pg_catalog.count(*)::INTEGER,
               (pg_catalog.array_agg(prior.operation_key ORDER BY prior.reserved_at, prior.operation_key))[1]
        INTO v_replacement_count, v_replacement_base
        FROM public.analysis_v2_provider_runs AS prior
        WHERE prior.request_id = p_request_id
          AND prior.job_key = p_job_key
          AND prior.operation_key LIKE 'profile-fallback:%';
        IF v_replacement_count > 0 AND (
            v_replacement_count > 2
            OR EXISTS (
                SELECT FROM public.analysis_v2_provider_runs AS prior
                WHERE prior.request_id = p_request_id
                  AND prior.job_key = p_job_key
                  AND prior.operation_key LIKE 'profile-fallback:%'
                  AND NOT (
                      prior.logical_provider = 'apify'
                      AND prior.actor_id = 'apify/instagram-profile-scraper'
                      AND prior.run_id IS NOT NULL
                      AND prior.terminalized_at IS NOT NULL
                      AND prior.usage_reconciled_at IS NOT NULL
                      AND prior.actual_usage_usd IS NOT NULL
                      AND (
                          (prior.status IN ('timed_out', 'failed') AND prior.actual_usage_usd = 0)
                          OR (prior.status = 'aborted' AND EXISTS (
                              SELECT FROM public.paid_analysis_resumes AS resume
                              WHERE resume.request_id = p_request_id
                                AND resume.resumed_at > prior.terminalized_at
                          ))
                      )
                      AND prior.input_hash = p_input_hash
                      AND prior.logical_provider = p_logical_provider
                      AND prior.actor_id = p_actor_id
                      AND prior.credential_slot = p_credential_slot
                      AND prior.max_charge_usd = p_max_charge_usd
                  )
            )
            OR p_operation_key IS DISTINCT FROM (
                SELECT replacement.operation_key
                FROM public.paid_coupon_profile_replay_provider_key(
                    'profile-fallback',
                    ARRAY['profile-fallback-replacement-v1', v_replacement_base, v_replacement_count::TEXT]
                ) AS replacement
            )
        ) THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_PROFILE_REPLACEMENT_RUN_FORBIDDEN',
                ERRCODE = 'P0001';
        END IF;
    END IF;

    INSERT INTO public.analysis_v2_provider_runs (
        request_id,
        job_key,
        operation_key,
        input_hash,
        job_claim_token,
        reservation_token,
        logical_provider,
        actor_id,
        credential_slot,
        max_charge_usd
    ) VALUES (
        p_request_id,
        p_job_key,
        p_operation_key,
        p_input_hash,
        p_claim_token,
        p_reservation_token,
        p_logical_provider,
        p_actor_id,
        p_credential_slot,
        p_max_charge_usd
    )
    RETURNING * INTO v_existing;

    RETURN pg_catalog.jsonb_build_object(
        'created', TRUE,
        'run', public.analysis_v2_provider_run_json(v_existing)
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.resume_failed_paid_analysis_v1(uuid, text, text, boolean)
FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.analysis_v2_reserve_provider_run_internal(
    uuid, text, uuid, text, text, text, text, text, numeric, uuid
) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
