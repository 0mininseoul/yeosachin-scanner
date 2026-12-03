BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- A single safe-display-name change left a proven, cancelled first attempt
-- under a new prompt identity. Retain the earlier recovery and payment.
CREATE TABLE public.paid_narrative_alias_recoveries (
    order_id uuid PRIMARY KEY REFERENCES public.paid_narrative_recoveries(order_id) ON DELETE CASCADE,
    request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    operation_key text NOT NULL CHECK (operation_key ~ '^high-risk-narrative:[0-9a-f]{64}$'),
    failure public.analysis_v2_failure_receipts NOT NULL,
    cleanup public.analysis_v2_provider_cleanup_intents NOT NULL,
    prior_attempt_count integer NOT NULL CHECK (prior_attempt_count = 7),
    prior_dispatch_hash text NOT NULL CHECK (prior_dispatch_hash ~ '^[a-f0-9]{64}$'),
    cancelled_reservation_created_at timestamptz NOT NULL,
    cancelled_reservation_closed_at timestamptz NOT NULL,
    queued_at timestamptz NOT NULL,
    resumed_at timestamptz,
    declined_at timestamptz
);
ALTER TABLE public.paid_narrative_alias_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_narrative_alias_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_narrative_alias_recoveries FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.paid_narrative_alias_task_hash(p_request_id uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT encode(extensions.digest(convert_to(
        j.job_key || ':' || j.dispatch_generation || ':' || j.dispatch_task_name,'UTF8'),'sha256'),'hex')
    FROM public.analysis_pipeline_jobs j
    WHERE j.request_id = p_request_id AND j.job_key = 'track:narratives:batch:0'
      AND j.status = 'failed' AND j.dispatch_state = 'delivered' AND j.dispatch_generation = 2
      AND j.attempt_count = 7 AND j.first_started_at IS NOT NULL
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2;
$$;

CREATE FUNCTION public.enqueue_paid_basic_narrative_alias(
    p_order_id uuid,p_operation_key text,p_task_hash text
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders;
    f public.earlybird_fulfillments;
    prior public.paid_narrative_recoveries;
    failure public.analysis_v2_failure_receipts;
    cleanup public.analysis_v2_provider_cleanup_intents;
    cancellation public.vertex_ai_budget_reservations;
    now_at timestamptz := clock_timestamp();
BEGIN
    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id = p_order_id FOR UPDATE NOWAIT;
    SELECT * INTO STRICT f FROM public.earlybird_fulfillments WHERE order_id = paid.id FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.paid_narrative_alias_recoveries a WHERE a.order_id = paid.id) THEN RETURN false; END IF;
    SELECT * INTO STRICT prior FROM public.paid_narrative_recoveries r
    WHERE r.order_id = paid.id AND r.request_id = f.request_id AND r.resumed_at IS NOT NULL;
    SELECT * INTO STRICT failure FROM public.analysis_v2_failure_receipts r WHERE r.request_id = prior.request_id;
    SELECT * INTO STRICT cleanup FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id = prior.request_id;
    SELECT * INTO STRICT cancellation FROM public.vertex_ai_budget_reservations b
    WHERE b.run_id = prior.request_id::text AND b.order_id = paid.id::text
      AND b.operation_key = p_operation_key AND b.attempt = 1 AND b.state = 'cancelled';
    IF paid.plan_id <> 'basic' OR paid.actual_amount_krw <> 3900 OR paid.status <> 'analysis_in_progress'
       OR paid.paid_at < timestamptz '2026-12-03 01:37:12+09' OR paid.paid_at >= timestamptz '2026-12-03 01:37:13+09'
       OR paid.result_request_id IS DISTINCT FROM prior.request_id OR f.status <> 'manual_review' OR f.lease_token IS NOT NULL
       OR (f.capacity_acquired_at IS NOT NULL AND f.capacity_acquired_at IS DISTINCT FROM prior.resumed_at)
       OR NOT EXISTS (SELECT FROM public.load_earlybird_final_analysis_failures(ARRAY[paid.id],NULL,prior.request_id))
       OR NOT public.paid_narrative_recovery_evidence(paid.id,prior.request_id,prior.operation_key)
       OR failure.created_at <= prior.resumed_at OR failure.error_code <> 'JOB_ATTEMPTS_EXHAUSTED'
       OR failure.failed_job_key <> 'track:narratives:batch:0'
       OR (cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code)
          IS DISTINCT FROM (failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
       OR cleanup.completed_at IS NULL
       OR p_task_hash IS NULL OR p_task_hash IS DISTINCT FROM public.paid_narrative_alias_task_hash(prior.request_id)
       OR p_operation_key IS NOT DISTINCT FROM prior.operation_key
       OR coalesce(cancellation.actual_cost_usd,0) <> 0
       OR cancellation.created_at < prior.resumed_at OR cancellation.max_output_tokens <> 8192
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id = prior.request_id
            AND a.operation_key = p_operation_key)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = prior.request_id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = prior.request_id AND s.status = 'claimed')
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id = prior.request_id AND q.purged_at IS NULL)
    THEN RAISE EXCEPTION 'PAID_NARRATIVE_ALIAS_NOT_ELIGIBLE'; END IF;

    INSERT INTO public.paid_narrative_alias_recoveries(
        order_id,request_id,operation_key,failure,cleanup,prior_attempt_count,prior_dispatch_hash,
        cancelled_reservation_created_at,cancelled_reservation_closed_at,queued_at
    ) VALUES (paid.id,prior.request_id,p_operation_key,failure,cleanup,7,p_task_hash,
        cancellation.created_at,cancellation.updated_at,now_at);
    UPDATE public.earlybird_orders SET status = 'paid', updated_at = now_at WHERE id = paid.id;
    UPDATE public.earlybird_fulfillments SET status = 'admission_pending', next_attempt_at = now_at,
        manual_review_at = NULL, updated_at = now_at WHERE order_id = paid.id;
    UPDATE public.earlybird_fulfillments SET capacity_queued_at = now_at, capacity_acquired_at = NULL,
        capacity_waited = true WHERE order_id = paid.id;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.paid_narrative_alias_task_hash(uuid),
    public.enqueue_paid_basic_narrative_alias(uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE patch record; definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.resume_queued_paid_narrative(uuid)', '    j public.analysis_pipeline_jobs;',
         E'    j public.analysis_pipeline_jobs;\n    v_alias public.paid_narrative_alias_recoveries;'),
        ('public.resume_queued_paid_narrative(uuid)',
         $old$    IF h.resumed_at IS NOT NULL OR h.declined_at IS NOT NULL THEN RETURN 'retry'; END IF;$old$,
         $new$    SELECT a.* INTO v_alias FROM public.paid_narrative_alias_recoveries a WHERE a.order_id = p_order_id FOR UPDATE NOWAIT;
    IF FOUND THEN
        IF v_alias.resumed_at IS NOT NULL OR v_alias.declined_at IS NOT NULL THEN RETURN 'retry'; END IF;
        h.failure := v_alias.failure;
        h.cleanup := v_alias.cleanup;
        h.queued_at := v_alias.queued_at;
    ELSIF h.resumed_at IS NOT NULL OR h.declined_at IS NOT NULL THEN RETURN 'retry'; END IF;$new$),
        ('public.resume_queued_paid_narrative(uuid)',
         $old$       OR NOT public.paid_narrative_recovery_evidence(p_order_id, h.request_id, h.operation_key)$old$,
         $new$       OR (v_alias.request_id IS NOT NULL AND v_alias.prior_dispatch_hash IS DISTINCT FROM public.paid_narrative_alias_task_hash(h.request_id))
       OR NOT public.paid_narrative_recovery_evidence(p_order_id, h.request_id, h.operation_key)$new$),
        ('public.resume_queued_paid_narrative(uuid)',
         $old$        UPDATE public.paid_narrative_recoveries SET declined_at = now_at WHERE order_id = p_order_id;$old$,
         $new$        IF v_alias.request_id IS NULL THEN
            UPDATE public.paid_narrative_recoveries SET declined_at = now_at WHERE order_id = p_order_id;
        ELSE UPDATE public.paid_narrative_alias_recoveries SET declined_at = now_at WHERE order_id = p_order_id;
        END IF;$new$),
        ('public.resume_queued_paid_narrative(uuid)',
         $old$        completion_token = NULL, completion_fanout_hash = NULL, updated_at = now_at$old$,
         $new$        completion_token = NULL, completion_fanout_hash = NULL, updated_at = now_at,
        attempt_count = CASE WHEN v_alias.request_id IS NULL THEN x.attempt_count ELSE 1 END$new$),
        ('public.resume_queued_paid_narrative(uuid)',
         $old$    UPDATE public.paid_narrative_recoveries SET resumed_at = now_at WHERE order_id = p_order_id;$old$,
         $new$    IF v_alias.request_id IS NULL THEN
        UPDATE public.paid_narrative_recoveries SET resumed_at = now_at WHERE order_id = p_order_id;
    ELSE UPDATE public.paid_narrative_alias_recoveries SET resumed_at = now_at WHERE order_id = p_order_id;
    END IF;$new$),
        ('public.claim_paid_analysis_capacity_v1(uuid)',
         $old$    IF EXISTS (SELECT FROM public.paid_narrative_recoveries h WHERE h.order_id = p_order_id$old$,
         $new$    IF EXISTS (SELECT FROM public.paid_narrative_alias_recoveries a
        WHERE a.order_id = p_order_id AND a.resumed_at IS NULL AND a.declined_at IS NULL) THEN RETURN 'waiting'; END IF;
    IF EXISTS (SELECT FROM public.paid_narrative_recoveries h WHERE h.order_id = p_order_id$new$),
        ('public.analysis_v2_paid_failure_retention_until(uuid)',
         $old$fulfillment.status = 'admission_pending' AND EXISTS ($old$,
         $new$fulfillment.status = 'admission_pending' AND EXISTS (
                SELECT FROM public.paid_narrative_alias_recoveries a WHERE a.order_id = paid_order.id
                  AND a.request_id = request.id AND a.resumed_at IS NULL AND a.declined_at IS NULL
            )
        ) OR (
            fulfillment.status = 'admission_pending' AND EXISTS ($new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    IF EXISTS (
        SELECT FROM public.paid_narrative_recoveries h
        WHERE h.request_id = p_request_id AND h.resumed_at IS NOT NULL
    ) AND (p_attempt <> 2 OR NOT public.can_retry_rejected_paid_narrative(p_request_id, p_operation_key)) THEN$old$,
         $new$    IF EXISTS (SELECT FROM public.paid_narrative_alias_recoveries a
        WHERE a.request_id = p_request_id AND a.resumed_at IS NOT NULL) THEN
        IF NOT EXISTS (
            SELECT FROM public.paid_narrative_alias_recoveries a
            JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id) = (a.order_id,a.request_id)
            JOIN public.vertex_ai_budget_reservations b ON b.run_id = a.request_id::text
              AND b.order_id = a.order_id::text AND b.operation_key = a.operation_key AND b.attempt = 1
            WHERE a.request_id = p_request_id AND a.operation_key = p_operation_key
              AND a.resumed_at IS NOT NULL AND f.status = 'analysis_in_progress' AND f.capacity_acquired_at IS NOT NULL
              AND b.state = 'reserved' AND b.created_at >= a.resumed_at
              AND p_job_key = 'track:narratives:batch:0' AND p_attempt = 1
              AND p_metadata->>'prompt_version' = 'high-risk-interactions-v3'
              AND p_metadata->>'stage' = 'highRiskNarrative'
        ) THEN RAISE EXCEPTION 'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE'; END IF;
    ELSIF EXISTS (
        SELECT FROM public.paid_narrative_recoveries h
        WHERE h.request_id = p_request_id AND h.resumed_at IS NOT NULL
    ) AND (p_attempt <> 2 OR NOT public.can_retry_rejected_paid_narrative(p_request_id, p_operation_key)) THEN$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);$old$,
         $new$        IF EXISTS (SELECT FROM public.paid_narrative_alias_recoveries a
            WHERE a.request_id = v_run_id::uuid AND a.resumed_at IS NOT NULL
              AND (a.operation_key IS DISTINCT FROM v_operation_key OR p_attempt IS DISTINCT FROM 1)
        ) THEN RAISE EXCEPTION 'ANALYSIS_V2_AI_ATTEMPT_NOT_RETRYABLE'; END IF;
        PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);$new$)
    ) AS patches(signature,old_text,new_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.old_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_NARRATIVE_ALIAS_ROUTINE_DRIFT %',patch.signature; END IF;
        EXECUTE replace(definition,patch.old_text,patch.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
