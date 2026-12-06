BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

-- This cancellation happened before the model attempt could be written.
-- Keep its immutable budget row and use a second hold for the same single
-- attempt. The SDK settles or cancels the key returned by the budget RPC.
CREATE FUNCTION public.paid_basic_204532_cancelled_correction_hold_v1(p_request uuid,p_operation text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request) scope
        JOIN public.vertex_ai_budget_reservations original
          ON (original.run_id,original.order_id,original.operation_key,original.attempt)
           =(p_request::text,scope.order_id::text,p_operation,1)
        WHERE scope.marker->'correction'->>'operationKey'=p_operation
          AND original.reservation_key=original.run_id||':'||original.operation_key||':1'
          AND (original.state,original.usage_unknown)=('cancelled',true) AND original.actual_cost_usd IS NULL
          AND encode(sha256(convert_to(to_jsonb(original)::text,'UTF8')),'hex')
            ='debde6f41c09c19f78c11fda5bc1b221b6ac503038c1e2032c5e641d8103b880'
    );
$$;
REVOKE ALL ON FUNCTION public.paid_basic_204532_cancelled_correction_hold_v1(uuid,text)
    FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.paid_basic_204532_model_allowed_v1(uuid,text,text,integer)',
         $old$               AND b.usage_unknown)$old$,
         $new$               AND b.usage_unknown AND b.state<>'reserved'
               AND NOT (b.state='cancelled' AND b.reservation_key=p_request::text||':'||p_operation||':1'
                   AND public.paid_basic_204532_cancelled_correction_hold_v1(p_request,p_operation)))$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$    v_use_scoped_replacement boolean := false;$old$,
         $new$    v_use_scoped_replacement boolean := false;
    v_use_basic_204532_replacement boolean := false;
    v_basic_204532_suffix constant text := ':paid-basic-204532-recovery-v1';$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       AND public.paid_basic_204532_archive_was_registered_v1(v_run_id::uuid) AND ($old$,
         $new$    IF right(p_reservation_key,length(v_basic_204532_suffix))=v_basic_204532_suffix THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_CORRECTION_DIRECT_KEY';
    END IF;

    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       AND public.paid_basic_204532_cancelled_correction_hold_v1(v_run_id::uuid,v_operation_key)
    THEN
        IF p_attempt IS DISTINCT FROM 1
           OR p_reservation_key IS DISTINCT FROM (v_run_id||':'||v_operation_key||':1')
           OR NOT EXISTS (
              SELECT FROM public.paid_basic_204532_archive_scope_v1(v_run_id::uuid) scope
              JOIN public.analysis_v2_scheduler_operations scheduler
                ON (scheduler.request_id,scheduler.job_key,scheduler.operation_key,scheduler.stage,scheduler.status)
                   =(v_run_id::uuid,scope.marker->'correction'->>'jobKey',v_operation_key,'featureAnalysis','claimed')
              JOIN public.vertex_ai_budget_reservations original ON original.reservation_key=p_reservation_key
              WHERE scope.order_id::text=v_order_id AND scheduler.result_json IS NULL
                AND scheduler.lease_expires_at>clock_timestamp()
                AND (original.route,original.model_name,original.model_location,original.input_tokens,original.max_output_tokens,original.estimated_cost_usd)
                   =(p_route,v_model_name,v_location,p_input_tokens,p_max_output_tokens,p_estimated_cost_usd)
           )
        THEN RAISE EXCEPTION 'PAID_BASIC_204532_CORRECTION_HOLD_SCOPE_DRIFT'; END IF;
        p_reservation_key:=p_reservation_key||v_basic_204532_suffix;
        v_use_basic_204532_replacement:=true;
    END IF;
    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       AND public.paid_basic_204532_archive_was_registered_v1(v_run_id::uuid) AND ($new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        IF v_use_scoped_replacement THEN
            RAISE EXCEPTION 'PAID_BASIC_PROFILE_AI_RECOVERY_BUDGET_SPENT';
        END IF;$old$,
         $new$        IF v_use_basic_204532_replacement THEN
            RAISE EXCEPTION 'PAID_BASIC_204532_CORRECTION_HOLD_ALREADY_USED';
        END IF;
        IF v_use_scoped_replacement THEN
            RAISE EXCEPTION 'PAID_BASIC_PROFILE_AI_RECOVERY_BUDGET_SPENT';
        END IF;$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$    ELSIF v_use_scoped_replacement AND ($old$,
         $new$    ELSIF (v_use_scoped_replacement OR v_use_basic_204532_replacement) AND ($new$)
    ) AS patches(routine,previous,replacement) LOOP
        definition:=pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition,patch.previous))<>2 THEN
           RAISE EXCEPTION 'PAID_BASIC_204532_CORRECTION_BUDGET_ROUTINE_DRIFT %',patch.routine;
        END IF;
        EXECUTE replace(definition,patch.previous,patch.replacement);
    END LOOP;
END;
$migration$;

COMMIT;
