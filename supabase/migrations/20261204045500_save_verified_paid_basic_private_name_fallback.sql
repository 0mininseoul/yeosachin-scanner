BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='25s';

-- The recovery scheduler has durably recorded the neutral response. Recognize
-- that proof only for the already enrolled order and exact private name batch.
DO $migration$
DECLARE
    routine constant regprocedure :=
        'public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)'::regprocedure;
    definition text := pg_get_functiondef(routine);
    patch record;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ($old$    v_existing public.analysis_v2_private_name_manifests%ROWTYPE;$old$,
         $new$    v_existing public.analysis_v2_private_name_manifests%ROWTYPE;
    v_verified_recovery_fallback boolean := false;$new$),
        ($old$    SELECT topology.item_count INTO v_expected_count$old$,
         $new$    IF p_source='safe_fallback' AND p_job_key='track:private-names:batch:0' AND p_batch=0 THEN
        SELECT EXISTS (
            SELECT FROM public.earlybird_basic_private_name_recovery_scope(p_request_id) scope
            JOIN public.analysis_v2_scheduler_operations operation ON operation.request_id=p_request_id
              AND operation.job_key=p_job_key AND operation.operation_key=p_operation_key
            WHERE (operation.stage,operation.status)=('privateAccountName','ready')
              AND operation.result_json->>'source'='safe_fallback'
              AND operation.result_json->>'operationKey'=p_operation_key
              AND operation.result_json->'resultHash'='null'::jsonb
              AND public.earlybird_vertex_incident_checkpoint_source(p_request_id)=scope.source_request_id
              AND public.earlybird_basic_private_name_recovery_source_key(scope.order_id,scope.source_request_id)=p_operation_key
              AND (SELECT jsonb_agg(saved.value ORDER BY saved.value->>'id')
                   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(operation.result_json->'results')='array'
                       THEN operation.result_json->'results' ELSE '[]'::jsonb END) saved(value))
                  =(SELECT jsonb_agg(jsonb_build_object('id',submitted.value->>'candidateId',
                       'femaleScore',submitted.value->'nameFemaleScore','isName',submitted.value->'nameIsName',
                       'confidence',submitted.value->'nameConfidence') ORDER BY submitted.value->>'candidateId')
                    FROM jsonb_array_elements(p_rows) submitted(value))
        ) INTO v_verified_recovery_fallback;
    END IF;

    SELECT topology.item_count INTO v_expected_count$new$),
        ($old$            p_source = 'safe_fallback'
            AND NOT EXISTS ($old$,
         $new$            p_source = 'safe_fallback'
            AND NOT v_verified_recovery_fallback
            AND NOT EXISTS ($new$)
    ) AS patches(before_text,after_text)
    LOOP
        IF cardinality(string_to_array(definition,patch.before_text))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_PRIVATE_NAME_CHECKPOINT_ROUTINE_DRIFT';
        END IF;
        definition:=replace(definition,patch.before_text,patch.after_text);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

COMMIT;
