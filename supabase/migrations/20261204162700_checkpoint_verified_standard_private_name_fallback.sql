BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';

-- The exact recovery scheduler can reproduce the old neutral payload without
-- issuing a model call. Allow only those archived rows through the private
-- checkpoint's existing fence, detailed membership validation, and storage.
DO $migration$
DECLARE
    routine constant regprocedure :=
        'public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)'::regprocedure;
    definition text := pg_get_functiondef(routine);
    anchor constant text := '    SELECT topology.item_count INTO v_expected_count';
    replacement constant text := $patch$    IF NOT v_verified_recovery_fallback AND p_source='safe_fallback'
       AND p_ai_result_hash IS NULL AND p_batch BETWEEN 0 AND 2
       AND p_job_key='track:private-names:batch:'||p_batch::text
       AND jsonb_typeof(p_rows)='array' THEN
        SELECT EXISTS (
            SELECT
            FROM public.analysis_v2_scheduler_operations old
            JOIN public.analysis_v2_scheduler_operations destination
              ON (destination.request_id,destination.job_key,destination.operation_key,destination.stage)
                   =(p_request_id,p_job_key,p_operation_key,'privateAccountName')
            WHERE (destination.status,destination.result_json->>'source',destination.result_json->>'operationKey')
                    =('ready','safe_fallback',p_operation_key)
              AND destination.result_json->'resultHash'='null'::jsonb
              AND destination.result_json->'results'=old.result_json->'results'
              AND old.request_id=public.earlybird_standard_profile_2345_destination_source(p_request_id)
              AND (old.job_key,old.operation_key,old.stage)=(p_job_key,p_operation_key,'privateAccountName')
              AND public.earlybird_standard_profile_0101_terminal_proof(
                    old.request_id,p_job_key,p_operation_key,'privateAccountName')
              AND (SELECT jsonb_agg(item.value ORDER BY item.value->>'id')
                   FROM jsonb_array_elements(old.result_json->'results') item(value))
                  =(SELECT jsonb_agg(jsonb_build_object('id',item.value->>'candidateId',
                       'femaleScore',item.value->'nameFemaleScore','isName',item.value->'nameIsName',
                       'confidence',item.value->'nameConfidence') ORDER BY item.value->>'candidateId')
                    FROM jsonb_array_elements(p_rows) item(value))
        ) INTO v_verified_recovery_fallback;
    END IF;

    SELECT topology.item_count INTO v_expected_count$patch$;
BEGIN
    IF cardinality(string_to_array(definition,anchor))<>2
       OR strpos(definition,'AND NOT v_verified_recovery_fallback')=0 THEN
        RAISE EXCEPTION 'PAID_STANDARD_0101_PRIVATE_CHECKPOINT_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition,anchor,replacement);
END;
$migration$;

COMMIT;
