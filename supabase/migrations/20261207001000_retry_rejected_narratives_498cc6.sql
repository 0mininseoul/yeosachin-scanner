-- One owner-approved narrative retry for order 498cc6.
-- After its reviewed resume (PR #1050/#1052), the narrative job generated three high-risk narratives.
-- One passed. One answer failed validation and one was cut off at the output limit, so each became a
-- durable response rejection and the job ended with JOB_ATTEMPTS_EXHAUSTED.
-- The existing operator recovery (paid_narrative_recoveries) takes one rejected operation and needs an
-- unscrubbed preflight; this order has two and was rerun through the Apify re-import.
-- resume_rejected_paid_narrative_v1 reopens that one job once. can_retry_rejected_paid_narrative then
-- lets each recorded rejected operation take attempt 2 (same model and limits) while the job runs.
-- The passed narrative is reused. The operator checks that the job's Cloud Tasks delivery is NOT_FOUND first.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE TABLE public.paid_rejected_narrative_retries (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    approved_reason text NOT NULL CHECK (char_length(btrim(approved_reason)) BETWEEN 1 AND 200),
    operation_keys text[] CHECK (operation_keys IS NULL OR cardinality(operation_keys) BETWEEN 1 AND 8),
    failure jsonb CHECK (failure IS NULL OR jsonb_typeof(failure) = 'object'),
    cleanup jsonb CHECK (cleanup IS NULL OR jsonb_typeof(cleanup) = 'object'),
    absent_task_sha256 text CHECK (absent_task_sha256 ~ '^[a-f0-9]{64}$'),
    reason text CHECK (reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 200),
    resumed_at timestamptz,
    CONSTRAINT paid_rejected_narrative_retries_complete CHECK (
        (resumed_at IS NULL) = (operation_keys IS NULL)
        AND (resumed_at IS NULL) = (failure IS NULL)
        AND (resumed_at IS NULL) = (absent_task_sha256 IS NULL)
        AND (resumed_at IS NULL) = (reason IS NULL))
);
ALTER TABLE public.paid_rejected_narrative_retries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_rejected_narrative_retries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_rejected_narrative_retries FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    target constant text := '6e16b8e6e698058b0308705b429be169c5a96de0f575647cd41f6d3d459c35c1';
BEGIN
    -- A database without this order (a local reset) records nothing.
    IF NOT EXISTS (SELECT FROM public.earlybird_orders o
                   WHERE encode(sha256(convert_to(o.id::text, 'UTF8')), 'hex') = target) THEN
        RETURN;
    END IF;
    INSERT INTO public.paid_rejected_narrative_retries(order_id, request_id, approved_reason)
    SELECT o.id, o.result_request_id, 'owner approved one retry of the rejected high-risk narratives'
    FROM public.earlybird_orders o
    JOIN public.analysis_requests r ON r.id = o.result_request_id
    WHERE encode(sha256(convert_to(o.id::text, 'UTF8')), 'hex') = target
      AND o.status = 'analysis_in_progress'
      AND (r.status, r.error_message) = ('failed', 'JOB_ATTEMPTS_EXHAUSTED')
      AND public.paid_purged_apify_reimport_reopened_v1(o.result_request_id)
      AND EXISTS (SELECT FROM public.paid_gender_review_floor_exceptions e
                  WHERE (e.order_id, e.request_id) = (o.id, o.result_request_id));
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PAID_REJECTED_NARRATIVE_RETRY_TARGET_DRIFT';
    END IF;
END;
$migration$;

CREATE FUNCTION public.resume_rejected_paid_narrative_v1(
    p_order_id uuid, p_absent_task_sha text, p_reason text
) RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    approved public.paid_rejected_narrative_retries%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    receipt public.analysis_v2_failure_receipts%ROWTYPE;
    intent public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    has_cleanup boolean;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    rejected text[];
    capacity integer;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    exhausted constant text := 'JOB_ATTEMPTS_EXHAUSTED';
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
    SELECT x.* INTO approved FROM public.paid_rejected_narrative_retries x
    WHERE (x.order_id, x.request_id) = (paid.id, paid.result_request_id) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF approved.resumed_at IS NOT NULL THEN RETURN 'already_resumed'; END IF;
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

    -- Same preflight rule as resume_failed_paid_analysis_v1 for a re-imported request.
    PERFORM FROM public.analysis_preflights p
    WHERE (p.id, p.user_id, p.consumed_request_id, p.admission_status)
          = (paid.preflight_id, paid.user_id, paid.result_request_id, 'ready')
      AND (p.pii_scrubbed_at IS NULL OR (
          public.paid_purged_apify_reimport_reopened_v1(paid.result_request_id)
          AND p.target_instagram_id = paid.target_instagram_id
          AND p.exclusion_decision IS NOT DISTINCT FROM paid.exclusion_decision
          AND p.excluded_instagram_id IS NOT DISTINCT FROM paid.excluded_instagram_id))
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT r.* INTO request_row FROM public.analysis_requests r
    WHERE (r.id, r.user_id, r.preflight_id, r.status, r.pipeline_version, r.plan_access_mode_snapshot, r.error_message)
          = (paid.result_request_id, paid.user_id, paid.preflight_id, 'failed', 'v2', 'production', exhausted)
      AND r.idempotency_key ~ ('^earlybird:' || paid.id::text || '(\.r[0-9]{1,2})?$')
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT f.* INTO receipt FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id, f.error_code, f.failed_job_key) = (request_row.id, exhausted, narrative_job) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id = request_row.id ORDER BY j.job_key FOR UPDATE NOWAIT;
    -- The narrative is the only job left, and everything it needs is completed.
    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id, j.job_key, j.input_hash, j.status, j.last_error_code)
          = (request_row.id, narrative_job, receipt.failed_job_input_hash, 'failed', exhausted)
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

    -- Every narrative operation either passed once or was rejected on its only attempt.
    SELECT array_agg(a.operation_key ORDER BY a.operation_key) FILTER (WHERE a.status = 'response_rejected')
      INTO rejected
    FROM public.analysis_v2_ai_attempts a
    WHERE (a.request_id, a.job_key) = (request_row.id, narrative_job);
    IF coalesce(cardinality(rejected), 0) NOT BETWEEN 1 AND 8
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
           WHERE (a.request_id, a.job_key) = (request_row.id, narrative_job)
             AND (a.attempt <> 1 OR a.status NOT IN ('success', 'response_rejected')
                  OR a.operation_key !~ '^high-risk-narrative:[0-9a-f]+$'))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
           WHERE c.request_id = request_row.id AND c.operation_key = ANY(rejected))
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
    THEN RETURN 'blocked'; END IF;

    UPDATE public.paid_rejected_narrative_retries SET operation_keys = rejected, failure = to_jsonb(receipt),
        cleanup = CASE WHEN has_cleanup THEN to_jsonb(intent) END,
        absent_task_sha256 = p_absent_task_sha, reason = btrim(p_reason), resumed_at = now_at
    WHERE order_id = paid.id;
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
    THEN RAISE EXCEPTION 'PAID_REJECTED_NARRATIVE_RESUME_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;
REVOKE ALL ON FUNCTION public.resume_rejected_paid_narrative_v1(uuid, text, text)
    FROM PUBLIC, anon, authenticated, service_role;

-- The worker asks this before giving a rejected narrative its second attempt, and
-- reserve_analysis_v2_ai_attempt asks it again. A resumed retry above now also qualifies.
DO $migration$
BEGIN
    IF md5(pg_get_functiondef('public.can_retry_rejected_paid_narrative(uuid,text)'::regprocedure))
       IS DISTINCT FROM '4b34d29a0aaf693d5d8a4b05de76da2b' THEN
        RAISE EXCEPTION 'PAID_REJECTED_NARRATIVE_RETRY_ROUTINE_DRIFT';
    END IF;
END;
$migration$;

CREATE OR REPLACE FUNCTION public.can_retry_rejected_paid_narrative(p_request_id uuid, p_operation_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
    SELECT EXISTS (
        SELECT FROM public.paid_narrative_recoveries h
        JOIN public.earlybird_fulfillments f ON f.order_id = h.order_id AND f.request_id = h.request_id
        JOIN public.analysis_pipeline_jobs j ON j.request_id = h.request_id AND j.job_key = (h.failure).failed_job_key
        WHERE h.request_id = p_request_id AND h.operation_key = p_operation_key AND h.resumed_at IS NOT NULL
          AND f.status = 'analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
          AND j.status = 'processing' AND j.lease_expires_at > statement_timestamp()
          AND public.paid_narrative_recovery_evidence(h.order_id, h.request_id, h.operation_key)
    ) OR EXISTS (
        SELECT FROM public.paid_rejected_narrative_retries x
        JOIN public.earlybird_fulfillments f ON (f.order_id, f.request_id) = (x.order_id, x.request_id)
        JOIN public.analysis_pipeline_jobs j ON (j.request_id, j.job_key) = (x.request_id, 'track:narratives:batch:0')
        WHERE x.request_id = p_request_id AND p_operation_key = ANY(x.operation_keys) AND x.resumed_at IS NOT NULL
          AND f.status = 'analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
          AND j.status = 'processing' AND j.lease_expires_at > statement_timestamp()
          AND (SELECT count(*) FROM public.analysis_v2_ai_attempts a
               WHERE (a.request_id, a.operation_key) = (x.request_id, p_operation_key)) = 1
    );
$function$;

-- While the retry runs, the narrative job may reserve nothing but attempt 2 of a recorded
-- rejected operation. A changed operation key or a third attempt is refused instead of billed.
DO $migration$
DECLARE
    signature constant text := 'public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)';
    original constant text := $old$    ) AND (p_attempt <> 2 OR NOT public.can_retry_rejected_paid_narrative(p_request_id, p_operation_key)) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE', ERRCODE = 'P0001';
    END IF;$old$;
    replacement constant text := $new$    ) AND (p_attempt <> 2 OR NOT public.can_retry_rejected_paid_narrative(p_request_id, p_operation_key)) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE', ERRCODE = 'P0001';
    ELSIF p_job_key = 'track:narratives:batch:0' AND EXISTS (
        SELECT FROM public.paid_rejected_narrative_retries x
        WHERE x.request_id = p_request_id AND x.resumed_at IS NOT NULL
    ) AND (p_attempt <> 2 OR NOT public.can_retry_rejected_paid_narrative(p_request_id, p_operation_key)) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE', ERRCODE = 'P0001';
    END IF;$new$;
    definition text := pg_get_functiondef(signature::regprocedure);
BEGIN
    IF cardinality(string_to_array(definition, original)) <> 2 THEN
        RAISE EXCEPTION 'PAID_REJECTED_NARRATIVE_RESERVE_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, original, replacement);
END;
$migration$;

COMMIT;
