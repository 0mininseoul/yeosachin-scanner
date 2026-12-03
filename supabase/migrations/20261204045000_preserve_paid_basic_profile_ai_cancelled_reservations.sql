BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- Two exact budget holds were cancelled before any provider request. Preserve
-- those receipts and the original scheduler operation and attempt identities.
DO $migration$
DECLARE
    routine constant regprocedure := 'public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)'::regprocedure;
    definition text := pg_get_functiondef(routine);
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ($old$    v_existing public.vertex_ai_budget_reservations%ROWTYPE;$old$,
         $new$    v_existing public.vertex_ai_budget_reservations%ROWTYPE;
    v_replacement_suffix constant text := ':pre-dispatch-recovery-v1';
    v_original_hold_digests constant text[] := ARRAY[
        '4bae412d85e494258bd5e49ea53cbd4509d0f8f357298b23ab772a29398153e4',
        'a5495209dd2795d261835f48c235998c3c5993c7352a2c71ab46d698656d90e5'
    ];
    v_original_hold_key text;
    v_use_scoped_replacement boolean := false;$new$),
        ($old$    SELECT reservation.*
      INTO v_existing$old$,
         $new$    IF right(p_reservation_key,length(v_replacement_suffix))=v_replacement_suffix
       AND encode(sha256(convert_to(left(p_reservation_key,-length(v_replacement_suffix)),'UTF8')),'hex')
           =ANY(v_original_hold_digests) THEN
        RAISE EXCEPTION 'PAID_BASIC_PROFILE_AI_RECOVERY_DIRECT_KEY';
    END IF;

    v_original_hold_key := v_run_id||':'||v_operation_key||':1';
    IF encode(sha256(convert_to(v_original_hold_key,'UTF8')),'hex')=ANY(v_original_hold_digests) THEN
        IF p_attempt IS DISTINCT FROM 1 OR p_route IS DISTINCT FROM 'default'
           OR p_reservation_key IS DISTINCT FROM v_original_hold_key
           OR NOT EXISTS (
               SELECT FROM public.vertex_ai_budget_reservations original
               JOIN public.earlybird_basic_final_profile_repairs scope ON scope.request_id::text=original.run_id
               JOIN public.earlybird_orders paid ON (paid.id,paid.result_request_id)=(scope.order_id,scope.request_id)
               JOIN public.earlybird_fulfillments fulfillment
                 ON (fulfillment.order_id,fulfillment.request_id)=(scope.order_id,scope.request_id)
               JOIN public.analysis_requests request ON request.id=scope.request_id
               JOIN public.analysis_pipeline_jobs job ON job.request_id=scope.request_id
                 AND job.job_key='track:profile-ai:batch:0'
               JOIN public.analysis_v2_scheduler_operations operation
                 ON (operation.request_id,operation.job_key,operation.operation_key)=
                    (scope.request_id,job.job_key,original.operation_key)
               WHERE original.reservation_key=p_reservation_key
                 AND (original.run_id,original.order_id,original.operation_key,original.attempt,original.route)=
                     (v_run_id,v_order_id,v_operation_key,1,'default')
                 AND original.state='cancelled' AND original.usage_unknown AND original.actual_cost_usd IS NULL
                 AND (original.model_name,original.model_location,original.input_tokens,original.max_output_tokens)=
                     (v_model_name,v_location,p_input_tokens,p_max_output_tokens)
                 AND original.created_at>=scope.enrolled_at
                 AND paid.paid_at>=timestamptz '2026-12-02 23:34:00+09'
                 AND paid.paid_at<timestamptz '2026-12-02 23:34:01+09'
                 AND (paid.plan_id,paid.actual_amount_krw,paid.status)=('basic',3900,'analysis_in_progress')
                 AND paid.payment_id IS NOT NULL
                 AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events refund
                   WHERE refund.payment_id=paid.payment_id AND (refund.event_type IN ('payment.refunded','payment.cancel_requested')
                     OR refund.refunded_at IS NOT NULL OR coalesce(refund.refund_amount_krw,0)>0))
                 AND fulfillment.status='analysis_in_progress' AND fulfillment.capacity_acquired_at IS NOT NULL
                 AND (request.status,request.idempotency_key)=('processing','earlybird:'||paid.id::text||'.r1')
                 -- Native scheduler continuation can rotate the delivery while
                 -- keeping these same two operations and their one replacement key.
                 AND job.dispatch_generation>=3
                 AND (job.status,job.claim_workload_role,job.claim_contract_version)=('processing','paid',2)
                 AND job.lease_expires_at>clock_timestamp()
                 AND (operation.stage,operation.status)=('genderTriage','claimed') AND operation.result_json IS NULL
                 AND operation.lease_expires_at>clock_timestamp()
           ) THEN RAISE EXCEPTION 'PAID_BASIC_PROFILE_AI_RECOVERY_SCOPE_DRIFT'; END IF;
        p_reservation_key := p_reservation_key||v_replacement_suffix;
        v_use_scoped_replacement := true;
    END IF;

    SELECT reservation.*
      INTO v_existing$new$),
        ($old$        DELETE FROM public.vertex_ai_budget_reservations AS reservation
         WHERE reservation.reservation_key = p_reservation_key;
    END IF;$old$,
         $new$        IF v_use_scoped_replacement THEN
            RAISE EXCEPTION 'PAID_BASIC_PROFILE_AI_RECOVERY_BUDGET_SPENT';
        END IF;
        DELETE FROM public.vertex_ai_budget_reservations AS reservation
         WHERE reservation.reservation_key = p_reservation_key;
    ELSIF v_use_scoped_replacement AND (
        EXISTS (SELECT FROM public.analysis_v2_ai_attempts a
          WHERE a.request_id=v_run_id::uuid AND a.operation_key=v_operation_key)
        OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
          WHERE c.request_id=v_run_id::uuid AND c.operation_key=v_operation_key)
    ) THEN
        RAISE EXCEPTION 'PAID_BASIC_PROFILE_AI_RECOVERY_EXISTING_ATTEMPT';
    END IF;$new$)
    ) AS patches(before_text,after_text)
    LOOP
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_PROFILE_AI_BUDGET_ROUTINE_DRIFT';
        END IF;
        definition := replace(definition,patch.before_text,patch.after_text);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

COMMIT;
