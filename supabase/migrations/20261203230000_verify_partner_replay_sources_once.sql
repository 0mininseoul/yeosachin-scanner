BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    row_match constant regprocedure := 'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)';
    checkpoint constant regprocedure := 'public.checkpoint_analysis_v2_partner_safety(uuid,text,uuid,text,jsonb)';
    matcher text := pg_get_functiondef(row_match);
    definition text := pg_get_functiondef(checkpoint);
    signature constant text :=
        'analysis_v2_result_partner_safety_row_matches(p_request_id uuid, p_partner_job_key text, p_value jsonb)';
    feature_proof constant text := $old$public.paid_coupon_ai_reuse_matches(
                  manifest.request_id, manifest.producer_job_key, v_feature.feature_operation_key,
                  'featureAnalysis', v_feature.feature_result_hash
              )$old$;
    local_variable constant text := '    v_hash TEXT;';
    normalize_rows constant text := '    SELECT COALESCE(pg_catalog.jsonb_agg(item.value ORDER BY item.value->>''candidateId''), ''[]'')';
    validate_row constant text := $old$public.analysis_v2_result_partner_safety_row_matches(
                p_request_id,
                p_job_key,
                item.value
              )$old$;
BEGIN
    IF cardinality(string_to_array(matcher,signature)) <> 2
       OR cardinality(string_to_array(matcher,feature_proof)) <> 2
       OR cardinality(string_to_array(definition,local_variable)) <> 2
       OR cardinality(string_to_array(definition,normalize_rows)) <> 2
       OR cardinality(string_to_array(definition,validate_row)) <> 2
    THEN RAISE EXCEPTION 'ANALYSIS_V2_PARTNER_REUSE_ROUTINE_DRIFT'; END IF;

    EXECUTE replace(replace(matcher,signature,
        'analysis_v2_result_partner_safety_row_matches(p_request_id uuid, p_partner_job_key text, p_value jsonb, p_verified_sources uuid[])'),
        feature_proof,$new$public.analysis_v2_feature_reuse_matches(
                  manifest.request_id, manifest.producer_job_key, v_feature.feature_operation_key,
                  'featureAnalysis', v_feature.feature_result_hash, p_verified_sources
              )$new$);
    definition := replace(definition,local_variable,
        local_variable || chr(10) || '    v_verified_reuse_sources uuid[] := ARRAY[]::uuid[];');
    definition := replace(definition,normalize_rows,$new$    IF EXISTS (
        SELECT 1 FROM public.paid_coupon_ai_result_reuses reuse
        JOIN public.analysis_v2_scheduler_operations current_operation
          ON (current_operation.request_id,current_operation.operation_key) = (reuse.request_id,reuse.operation_key)
        WHERE reuse.request_id = p_request_id AND current_operation.stage = 'featureAnalysis'
    ) THEN
        v_verified_reuse_sources := ARRAY(
            SELECT source.request_id FROM public.paid_coupon_ai_replay_sources(p_request_id) source
        );
    END IF;$new$ || chr(10) || normalize_rows);
    EXECUTE replace(definition,validate_row,$new$public.analysis_v2_result_partner_safety_row_matches(
                p_request_id, p_job_key, item.value, v_verified_reuse_sources
              )$new$);
END;
$migration$;

REVOKE ALL ON FUNCTION public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb,uuid[])
    FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
