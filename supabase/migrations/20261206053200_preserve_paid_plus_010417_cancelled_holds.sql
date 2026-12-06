BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- Only the four observed current-request cancellations before durable model
-- intent qualify for a second hold. The original paid ledger remains intact.
CREATE FUNCTION public.paid_plus_010417_cancelled_hold_v1(p_request uuid,p_job text,p_operation text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT EXISTS (
        SELECT FROM public.paid_plus_010417_archive_scope_v1(p_request) scope
        JOIN public.vertex_ai_budget_reservations b
          ON (b.run_id,b.order_id,b.operation_key,b.attempt)=(p_request::text,scope.order_id::text,p_operation,1)
        CROSS JOIN LATERAL (VALUES
            ('36cea3f1d4aa6f6a283b41245ab7c1c967ed2d592ef3d1557756bb92dbb4cf77','feature-analysis','track:profile-ai:batch:9'),
            ('4d0e9440274a8a66e812df35590aa00a55ed4076504afc5e0fe62b505b77e93e','feature-analysis','track:profile-ai:batch:2'),
            ('87fe0c9d99f3a80cf0e2bb343dc0549d98f048d69ad72a2939485c1d37823167','gender-resolution',NULL),
            ('db2a1e1c169564df34ce7b373730a5fecdf95fee425a0fde2af3c09da4536232','gender-resolution',NULL)
        ) proof(hash,stage,job_key)
        WHERE (b.state,b.usage_unknown)=('cancelled',true) AND b.actual_cost_usd IS NULL
          AND b.reservation_key=p_request::text||':'||p_operation||':1'
          AND proof.hash=encode(sha256(convert_to(to_jsonb(b)::text,'UTF8')),'hex')
          AND proof.stage=split_part(p_operation,':',1)
          AND CASE WHEN proof.job_key IS NULL THEN p_job IS NULL OR p_job IN ('track:profile-ai:batch:2','track:profile-ai:batch:9')
                   ELSE (p_job IS NULL OR proof.job_key=p_job)
                    AND EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
                         WHERE (s.request_id,s.job_key,s.operation_key,s.stage)
                             =(p_request,proof.job_key,p_operation,'featureAnalysis'))
               END);
$$;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.paid_plus_010417_new_model_allowed_v1(uuid,text,text,integer)',
         'OR (b.usage_unknown AND b.state <> ''reserved'')))',
         $new$OR (b.usage_unknown AND b.state <> 'reserved'
                                AND NOT (b.reservation_key=p_request::text||':'||p_operation||':1'
                                    AND public.paid_plus_010417_cancelled_hold_v1(p_request,job.job_key,p_operation)))))$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$    v_use_basic_204532_replacement boolean := false;$old$,
         $new$    v_use_basic_204532_replacement boolean := false;
    v_use_plus_010417_replacement boolean := false;
    v_plus_010417_suffix constant text := ':paid-plus-010417-cancelled-hold-v1';$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         '    IF right(p_reservation_key,length(v_basic_204532_suffix))=v_basic_204532_suffix THEN',
         $new$    IF right(p_reservation_key,length(v_plus_010417_suffix))=v_plus_010417_suffix THEN
        RAISE EXCEPTION 'PAID_PLUS_010417_DIRECT_REPLACEMENT_KEY';
    END IF;
    IF v_run_id~'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       AND public.paid_plus_010417_cancelled_hold_v1(v_run_id::uuid,NULL,v_operation_key) THEN
        IF p_attempt IS DISTINCT FROM 1 OR p_reservation_key IS DISTINCT FROM v_run_id||':'||v_operation_key||':1'
           OR NOT EXISTS (
              SELECT FROM public.paid_plus_010417_archive_scope_v1(v_run_id::uuid) scope
              JOIN public.analysis_pipeline_jobs job ON job.request_id=v_run_id::uuid
              JOIN public.vertex_ai_budget_reservations original ON original.reservation_key=p_reservation_key
              WHERE scope.order_id::text=v_order_id AND job.job_key IN ('track:profile-ai:batch:2','track:profile-ai:batch:9')
                AND (job.status,job.claim_workload_role,job.claim_contract_version)=('processing','paid',2)
                AND job.lease_token IS NOT NULL AND job.lease_expires_at>clock_timestamp()
                AND public.paid_plus_010417_cancelled_hold_v1(v_run_id::uuid,job.job_key,v_operation_key)
                AND (original.route,original.model_name,original.model_location,original.input_tokens,
                     original.max_output_tokens,original.estimated_cost_usd)
                    =(p_route,v_model_name,v_location,p_input_tokens,p_max_output_tokens,p_estimated_cost_usd)
                AND (v_operation_key LIKE 'gender-resolution:%' OR EXISTS (
                    SELECT FROM public.analysis_v2_scheduler_operations s
                    WHERE (s.request_id,s.job_key,s.operation_key,s.stage,s.status)
                         =(job.request_id,job.job_key,v_operation_key,'featureAnalysis','claimed')
                      AND s.result_json IS NULL AND s.lease_expires_at>clock_timestamp()))
           )
        THEN RAISE EXCEPTION 'PAID_PLUS_010417_REPLACEMENT_SCOPE_DRIFT'; END IF;
        p_reservation_key:=p_reservation_key||v_plus_010417_suffix;
        v_use_plus_010417_replacement:=true;
    END IF;
    IF right(p_reservation_key,length(v_basic_204532_suffix))=v_basic_204532_suffix THEN$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         '        IF v_use_basic_204532_replacement THEN',
         $new$        IF v_use_plus_010417_replacement THEN
            RAISE EXCEPTION 'PAID_PLUS_010417_REPLACEMENT_ALREADY_USED';
        END IF;
        IF v_use_basic_204532_replacement THEN$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         '    ELSIF (v_use_scoped_replacement OR v_use_basic_204532_replacement) AND (',
         '    ELSIF (v_use_scoped_replacement OR v_use_basic_204532_replacement OR v_use_plus_010417_replacement) AND (')
    ) AS patches(routine, previous, replacement) LOOP
        definition:=pg_get_functiondef(patch.routine::regprocedure);
        IF cardinality(string_to_array(definition,patch.previous))<>2 THEN
            RAISE EXCEPTION 'PAID_PLUS_010417_REPLACEMENT_ROUTINE_DRIFT %',patch.routine;
        END IF;
        EXECUTE replace(definition,patch.previous,patch.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_plus_010417_cancelled_hold_v1(uuid,text,text)
FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
