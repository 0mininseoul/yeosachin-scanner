BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.paid_narrative_recoveries (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    operation_key text NOT NULL CHECK (operation_key ~ '^high-risk-narrative:[0-9a-f]{64}$'),
    failure public.analysis_v2_failure_receipts NOT NULL,
    cleanup public.analysis_v2_provider_cleanup_intents NOT NULL,
    queued_at timestamptz NOT NULL,
    resumed_at timestamptz,
    declined_at timestamptz
);
ALTER TABLE public.paid_narrative_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_narrative_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_narrative_recoveries FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.paid_narrative_recovery_evidence(
    p_order_id uuid, p_request_id uuid, p_operation_key text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        JOIN public.analysis_requests r ON r.id = o.result_request_id AND r.user_id = o.user_id
        JOIN public.users u ON u.id = o.user_id AND u.lifecycle = 'active'
        LEFT JOIN public.paid_narrative_recoveries recovery ON recovery.request_id = r.id
        JOIN public.analysis_v2_ai_attempts a ON a.request_id = r.id
        JOIN public.vertex_ai_budget_reservations v ON v.run_id = r.id::text
             AND v.order_id = o.id::text AND v.operation_key = a.operation_key AND v.attempt = a.attempt
        JOIN public.analysis_v2_dag_stage_manifests m ON m.request_id = r.id AND m.stage_kind = 'final_score'
        JOIN public.analysis_v2_ai_scoring_stage_checkpoints s ON s.request_id = r.id
             AND s.stage_kind = m.stage_kind AND s.result_hash = m.result_hash
        JOIN public.analysis_preflights p ON p.id = r.preflight_id AND p.id = o.preflight_id
             AND p.user_id = r.user_id AND p.consumed_request_id = r.id AND p.pii_scrubbed_at IS NULL
        WHERE o.id = p_order_id AND r.id = p_request_id
          AND o.status IN ('paid', 'analysis_in_progress')
          AND o.disclosure_version = 'earlybird-auto-email-v4'
          AND o.actual_amount_krw > 0 AND o.paid_at IS NOT NULL AND o.seller_reference_confirmed_at IS NOT NULL
          AND o.actual_amount_krw <= o.expected_amount_krw AND o.actual_groble_product_id = o.expected_groble_product_id
          AND NOT o.operator_paid_checkout_pilot AND r.pipeline_version = 'v2'
          AND r.target_instagram_id = o.target_instagram_id AND p.target_instagram_id = o.target_instagram_id
          AND r.policy_versions_snapshot->>'aiStage' = 'ai-stage-policy-v2.11'
          AND m.narrative_count = 2
          AND a.operation_key = p_operation_key AND a.job_key = 'track:narratives:batch:0'
          AND a.stage = 'highRiskNarrative' AND a.prompt_version = 'high-risk-interactions-v2'
          AND a.attempt = 1 AND a.status = 'response_rejected' AND a.terminalized_at IS NOT NULL
          AND a.finish_reason IN ('STOP', 'MAX_TOKENS') AND a.usage_complete AND a.usage_metadata_status = 'complete'
          AND v.state = 'settled' AND NOT v.usage_unknown AND v.actual_cost_usd IS NOT NULL
          AND EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.order_id = o.id
                AND e.payment_id = o.payment_id AND e.product_id = o.expected_groble_product_id
                AND e.amount_krw = o.actual_amount_krw AND e.event_type = 'payment.completed' AND e.disposition = 'accepted')
          AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.payment_id = o.payment_id
                AND (e.event_type IN ('payment.refunded','payment.cancel_requested') OR e.refunded_at IS NOT NULL
                     OR coalesce(e.refund_amount_krw, 0) > 0))
          AND NOT EXISTS (SELECT FROM public.earlybird_orders d WHERE d.payment_id = o.payment_id AND d.id <> o.id)
          AND EXISTS (SELECT FROM public.earlybird_payment_discord_outbox e WHERE e.order_id = o.id)
          AND NOT EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries x
                WHERE x.order_id = o.id OR x.source_request_id = r.id)
          AND NOT EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id = o.id)
          AND EXISTS (SELECT FROM public.paid_result_email_recipients e WHERE e.order_id = o.id)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_result_summaries x WHERE x.request_id = r.id)
          AND NOT EXISTS (SELECT FROM public.analysis_results x WHERE x.request_id = r.id)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations x WHERE x.run_id = r.id::text
                AND (x.state = 'reserved' OR (x.state = 'settled' AND x.usage_unknown))
                AND NOT (recovery.resumed_at IS NOT NULL AND x.state = 'reserved'
                    AND x.operation_key = a.operation_key AND x.attempt = 2 AND x.created_at >= recovery.resumed_at))
          AND NOT EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = r.id
                AND l.expires_at > statement_timestamp()
                AND NOT (recovery.resumed_at IS NOT NULL AND l.operation_key = a.operation_key
                    AND l.job_key = a.job_key AND l.attempt = 2 AND l.acquired_at >= recovery.resumed_at))
          AND (SELECT count(*) FROM public.analysis_v2_ai_attempts n WHERE n.request_id = r.id
                AND n.job_key = a.job_key) = 2
          AND (SELECT count(*) FROM public.analysis_v2_ai_result_checkpoints c WHERE c.request_id = r.id
                AND c.job_key = a.job_key) = 1
          AND EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
                JOIN public.analysis_v2_ai_attempts x ON x.request_id = c.request_id AND x.operation_key = c.operation_key
                     AND x.attempt = c.attempt AND x.status = 'success'
                WHERE c.request_id = r.id AND c.job_key = a.job_key AND c.stage = a.stage
                  AND c.operation_key <> a.operation_key AND c.prompt_version = a.prompt_version)
    );
$$;

CREATE FUNCTION public.enqueue_paid_narrative_recovery(p_order_id uuid, p_request_id uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    paid public.earlybird_orders;
    f public.earlybird_fulfillments;
    fail public.analysis_v2_failure_receipts;
    cleaned public.analysis_v2_provider_cleanup_intents;
    operation text;
    now_at timestamptz := clock_timestamp();
BEGIN
    PERFORM 1 FROM public.paid_analysis_capacity_policy p WHERE p.singleton AND p.max_active IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders o WHERE o.id = p_order_id FOR UPDATE;
    SELECT * INTO STRICT f FROM public.earlybird_fulfillments x WHERE x.order_id = paid.id FOR UPDATE;
    IF paid.result_request_id IS DISTINCT FROM p_request_id OR f.request_id IS DISTINCT FROM p_request_id
       OR f.status <> 'manual_review' OR f.lease_token IS NOT NULL
       OR EXISTS (SELECT FROM public.paid_narrative_recoveries h WHERE h.order_id = paid.id)
       OR NOT EXISTS (SELECT FROM public.load_earlybird_final_analysis_failures(ARRAY[paid.id], NULL, p_request_id))
    THEN RETURN false; END IF;
    SELECT * INTO STRICT fail FROM public.analysis_v2_failure_receipts x WHERE x.request_id = p_request_id;
    SELECT * INTO STRICT cleaned FROM public.analysis_v2_provider_cleanup_intents x WHERE x.request_id = p_request_id;
    SELECT a.operation_key INTO STRICT operation FROM public.analysis_v2_ai_attempts a
        WHERE a.request_id = p_request_id AND a.job_key = fail.failed_job_key AND a.status = 'response_rejected';
    IF fail.failed_job_key <> 'track:narratives:batch:0'
       OR fail.error_code NOT IN ('ANALYSIS_V2_STAGE_SCHEMA_VALIDATION_ERROR', 'JOB_ATTEMPTS_EXHAUSTED')
       OR (cleaned.failed_job_key, cleaned.failed_job_input_hash, cleaned.error_code)
           IS DISTINCT FROM (fail.failed_job_key, fail.failed_job_input_hash, fail.error_code)
       OR cleaned.completed_at IS NULL
       OR NOT public.paid_narrative_recovery_evidence(paid.id, p_request_id, operation)
    THEN RETURN false; END IF;
    INSERT INTO public.paid_narrative_recoveries (order_id, request_id, operation_key, failure, cleanup, queued_at)
    VALUES (paid.id, p_request_id, operation, fail, cleaned, now_at);
    UPDATE public.earlybird_orders SET status = 'paid', updated_at = now_at WHERE id = paid.id;
    UPDATE public.earlybird_fulfillments SET status = 'admission_pending', next_attempt_at = now_at,
        operator_admitted_at = now_at, manual_review_at = NULL, updated_at = now_at WHERE order_id = paid.id;
    -- The existing trigger sets a terminal rearm to its original paid time.
    -- Place this operator repair at the tail without changing any other position.
    UPDATE public.earlybird_fulfillments SET capacity_queued_at = now_at, capacity_acquired_at = NULL,
        capacity_waited = true WHERE order_id = paid.id;
    RETURN true;
END;
$$;

CREATE FUNCTION public.resume_queued_paid_narrative(p_order_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    h public.paid_narrative_recoveries;
    j public.analysis_pipeline_jobs;
    p public.analysis_progress_state;
    ready_request boolean;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
BEGIN
    IF NOT EXISTS (SELECT FROM public.paid_narrative_recoveries x WHERE x.order_id = p_order_id)
    THEN RETURN 'unregistered'; END IF;

    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    PERFORM 1 FROM public.earlybird_orders WHERE id = p_order_id AND status = 'paid' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'retry'; END IF;
    PERFORM 1 FROM public.earlybird_fulfillments
        WHERE order_id = p_order_id AND status = 'admission_pending' AND lease_token IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'retry'; END IF;
    SELECT * INTO STRICT h FROM public.paid_narrative_recoveries x WHERE x.order_id = p_order_id FOR UPDATE;
    IF h.resumed_at IS NOT NULL OR h.declined_at IS NOT NULL THEN RETURN 'retry'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(p_order_id, h.queued_at,
        (SELECT max_active FROM public.paid_analysis_capacity_policy WHERE singleton))
    THEN RETURN 'waiting'; END IF;

    -- Dispatch rearm acquires the preflight before the request and job.
    PERFORM 1 FROM public.analysis_preflights f
        JOIN public.analysis_requests r ON r.preflight_id = f.id AND f.consumed_request_id = r.id
        WHERE r.id = h.request_id FOR UPDATE OF f NOWAIT;
    ready_request := FOUND;
    PERFORM 1 FROM public.analysis_requests r WHERE r.id = h.request_id
        AND r.status = 'failed' AND r.error_message = (h.failure).error_code FOR UPDATE NOWAIT;
    ready_request := ready_request AND FOUND;
    SELECT x.* INTO j FROM public.analysis_pipeline_jobs x WHERE x.request_id = h.request_id
        AND x.job_key = (h.failure).failed_job_key AND x.input_hash = (h.failure).failed_job_input_hash
        AND x.status = 'failed' AND x.dispatch_state = 'delivered' AND x.lease_token IS NULL
        AND x.dispatch_workload_role = 'paid' AND x.dispatch_contract_version = 2 FOR UPDATE NOWAIT;
    SELECT x.* INTO p FROM public.analysis_progress_state x WHERE x.request_id = h.request_id
        AND x.status = 'failed' AND x.tracks->'relationshipAi'->>'state' = 'completed'
        AND x.tracks->'interactions'->>'state' = 'completed'
        AND x.tracks->'finalization'->>'state' = 'failed'
        AND x.tracks->'finalization'->>'stageCode' = 'HIGH_RISK_NARRATIVES_WRITING' FOR UPDATE NOWAIT;
    IF NOT ready_request OR j.request_id IS NULL OR p.request_id IS NULL
       OR NOT EXISTS (SELECT FROM public.earlybird_fulfillments f WHERE f.order_id = p_order_id
            AND f.request_id = h.request_id AND f.capacity_queued_at = h.queued_at AND f.capacity_acquired_at IS NULL)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_failure_receipts f WHERE f = h.failure)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_provider_cleanup_intents c WHERE c = h.cleanup)
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs x WHERE x.request_id = h.request_id
            AND x.job_key = 'coordinator:join:final-score' AND x.status = 'completed')
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs x WHERE x.request_id = h.request_id
            AND x.job_key <> j.job_key AND x.status <> 'completed')
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.status IN ('pending','processing')
            AND r.user_id = (SELECT a.user_id FROM public.analysis_requests a WHERE a.id = h.request_id))
       OR NOT public.paid_narrative_recovery_evidence(p_order_id, h.request_id, h.operation_key)
    THEN
        UPDATE public.paid_narrative_recoveries SET declined_at = now_at WHERE order_id = p_order_id;
        UPDATE public.earlybird_orders SET status = 'analysis_in_progress', updated_at = now_at WHERE id = p_order_id;
        UPDATE public.earlybird_fulfillments SET status = 'manual_review', next_attempt_at = now_at,
            manual_review_at = now_at, updated_at = now_at WHERE order_id = p_order_id;
        RETURN 'manual_review';
    END IF;
    -- This is the same policy-row lock and FIFO predicate as the regular grant.
    -- Retain the existing first-start timestamp and estimate for this order.
    UPDATE public.earlybird_fulfillments SET capacity_acquired_at = now_at
        WHERE order_id = p_order_id;

    -- Save the terminal receipts in the operator ledger before opening a new dispatch generation.
    DELETE FROM public.analysis_v2_failure_receipts WHERE request_id = h.request_id;
    DELETE FROM public.analysis_v2_provider_cleanup_intents WHERE request_id = h.request_id;
    UPDATE public.analysis_pipeline_jobs x SET status = 'pending', completed_at = NULL,
        completion_token = NULL, completion_fanout_hash = NULL, updated_at = now_at
        WHERE x.request_id = h.request_id AND x.job_key = j.job_key;
    next_tracks := jsonb_set(
        jsonb_set(p.tracks, '{finalization,state}', '"running"'::jsonb),
        '{finalization,stageCode}', '"HIGH_RISK_NARRATIVES_WRITING"'::jsonb
    );
    UPDATE public.analysis_progress_state x SET status = 'processing', background_processing = true,
        revision = p.revision + 1, progress_bp = public.analysis_v2_calculate_progress_bp(next_tracks, 'processing'),
        tracks = next_tracks, active_profile = NULL, eta_range = NULL,
        snapshot_fingerprint = public.analysis_v2_progress_snapshot_fingerprint('processing', true, next_tracks, NULL, NULL),
        updated_at = now_at WHERE x.request_id = h.request_id;
    UPDATE public.analysis_requests SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'finalization', progress_step = 'V2 analysis finalization' WHERE id = h.request_id;
    UPDATE public.earlybird_orders SET status = 'analysis_in_progress', updated_at = now_at WHERE id = p_order_id;
    UPDATE public.earlybird_fulfillments SET status = 'analysis_in_progress', manual_review_at = NULL,
        last_error_code = NULL, last_error_at = NULL, updated_at = now_at WHERE order_id = p_order_id;
    UPDATE public.paid_narrative_recoveries SET resumed_at = now_at WHERE order_id = p_order_id;
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(h.request_id, j.job_key, j.dispatch_generation,
        j.dispatch_reservation_token, gen_random_uuid(), 'paid', 2::smallint) a WHERE a.rearmed)
    THEN RAISE EXCEPTION 'PAID_NARRATIVE_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

CREATE FUNCTION public.can_retry_rejected_paid_narrative(p_request_id uuid, p_operation_key text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_narrative_recoveries h
        JOIN public.earlybird_fulfillments f ON f.order_id = h.order_id AND f.request_id = h.request_id
        JOIN public.analysis_pipeline_jobs j ON j.request_id = h.request_id AND j.job_key = (h.failure).failed_job_key
        WHERE h.request_id = p_request_id AND h.operation_key = p_operation_key AND h.resumed_at IS NOT NULL
          AND f.status = 'analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
          AND j.status = 'processing' AND j.lease_expires_at > statement_timestamp()
          AND public.paid_narrative_recovery_evidence(h.order_id, h.request_id, h.operation_key)
    );
$$;

REVOKE ALL ON FUNCTION public.paid_narrative_recovery_evidence(uuid, uuid, text),
    public.enqueue_paid_narrative_recovery(uuid, uuid), public.resume_queued_paid_narrative(uuid),
    public.can_retry_rejected_paid_narrative(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resume_queued_paid_narrative(uuid),
    public.can_retry_rejected_paid_narrative(uuid, text) TO service_role;

DO $migration$
DECLARE
    reserve_routine constant regprocedure := 'public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)';
    capacity_routine constant regprocedure := 'public.claim_paid_analysis_capacity_v1(uuid)';
    retention_routine constant regprocedure := 'public.analysis_v2_paid_failure_retention_until(uuid)';
    reserve_anchor constant text := '    IF p_attempt > 1 THEN';
    rejection_anchor constant text := '               v_previous.status <> ''rate_limited''';
    retention_anchor constant text := '      AND fulfillment.status IN (''analysis_in_progress'', ''manual_review'')';
    definition text;
BEGIN
    definition := pg_get_functiondef(reserve_routine);
    IF length(definition) - length(replace(definition, reserve_anchor, '')) <> length(reserve_anchor)
       OR length(definition) - length(replace(definition, rejection_anchor, '')) <> length(rejection_anchor)
    THEN RAISE EXCEPTION 'PAID_NARRATIVE_RESERVE_DEFINITION_DRIFT'; END IF;
    definition := replace(definition, reserve_anchor, $new$    IF EXISTS (
        SELECT FROM public.paid_narrative_recoveries h
        WHERE h.request_id = p_request_id AND h.resumed_at IS NOT NULL
    ) AND (p_attempt <> 2 OR NOT public.can_retry_rejected_paid_narrative(p_request_id, p_operation_key)) THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE', ERRCODE = 'P0001';
    END IF;

$new$ || reserve_anchor);
    EXECUTE replace(definition, rejection_anchor, rejection_anchor || $new$
               AND NOT (p_attempt = 2 AND v_previous.status = 'response_rejected'
                   AND public.can_retry_rejected_paid_narrative(p_request_id, p_operation_key))$new$);

    definition := pg_get_functiondef(capacity_routine);
    IF length(definition) - length(replace(definition, E'\nBEGIN\n', '')) <> length(E'\nBEGIN\n')
    THEN RAISE EXCEPTION 'PAID_NARRATIVE_CAPACITY_DEFINITION_DRIFT'; END IF;
    EXECUTE replace(definition, E'\nBEGIN\n', $guard$
BEGIN
    IF EXISTS (SELECT FROM public.paid_narrative_recoveries h WHERE h.order_id = p_order_id
        AND h.resumed_at IS NULL AND h.declined_at IS NULL) THEN RETURN 'waiting'; END IF;
$guard$);

    definition := pg_get_functiondef(retention_routine);
    IF length(definition) - length(replace(definition, retention_anchor, '')) <> length(retention_anchor)
    THEN RAISE EXCEPTION 'PAID_NARRATIVE_RETENTION_DEFINITION_DRIFT'; END IF;
    EXECUTE replace(definition, retention_anchor, $new$      AND (
        fulfillment.status IN ('analysis_in_progress', 'manual_review') OR (
            fulfillment.status = 'admission_pending' AND EXISTS (
                SELECT FROM public.paid_narrative_recoveries h
                WHERE h.order_id = paid_order.id AND h.request_id = request.id
                  AND h.resumed_at IS NULL AND h.declined_at IS NULL
            )
        )
      )$new$);
END;
$migration$;

COMMIT;

