BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef(
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)'::regprocedure
    );
    coupon_only CONSTANT TEXT := $proof$          AND public.paid_coupon_ai_reuse_matches(
              manifest.request_id, manifest.producer_job_key, v_feature.feature_operation_key,
              'featureAnalysis', v_feature.feature_result_hash
          );$proof$;
    combined_proof CONSTANT TEXT := $proof$          AND (
              public.analysis_v2_has_repaired_feature_lineage_v1(
                  manifest.request_id, manifest.producer_job_key,
                  v_feature.feature_operation_key, v_feature.feature_result_hash
              )
              OR public.paid_coupon_ai_reuse_matches(
                  manifest.request_id, manifest.producer_job_key, v_feature.feature_operation_key,
                  'featureAnalysis', v_feature.feature_result_hash
              )
          );$proof$;
BEGIN
    -- A clean migration chain already combines both proofs. Production had
    -- the coupon-only predecessor when the repair helper was installed.
    IF cardinality(string_to_array(definition, combined_proof)) = 2 THEN
        RETURN;
    END IF;
    IF cardinality(string_to_array(definition, coupon_only)) IS DISTINCT FROM 2
       OR position('analysis_v2_has_repaired_feature_lineage_v1' IN definition) <> 0 THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PARTNER_FEATURE_LINEAGE_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, coupon_only, combined_proof);
END;
$migration$;

COMMIT;
