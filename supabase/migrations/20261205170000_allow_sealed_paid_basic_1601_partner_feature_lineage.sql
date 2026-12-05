BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- The ordinary feature checkpoint belongs to the profile manifest. This
-- approved supplement belongs to the one completed auxiliary job instead.
DO $migration$
DECLARE
    matcher regprocedure;
    definition text;
    anchor constant text := '      AND ai_result.result_hash = v_feature.feature_result_hash;';
    supplement constant text := $proof$
    IF NOT FOUND AND v_feature.classification_source='manual_review' THEN
        SELECT checkpoint.* INTO v_feature_ai
        FROM public.paid_basic_1601_feature_replay_approval AS approved
        JOIN public.analysis_v2_paid_gender_applications AS applied
          ON (applied.request_id,applied.revision,applied.bundle_version)=(approved.request_id,1,2)
        JOIN public.analysis_pipeline_jobs AS auxiliary
          ON (auxiliary.request_id,auxiliary.job_key,auxiliary.status)=
             (approved.request_id,'track:approved-feature-recovery:1601','completed')
        JOIN public.paid_basic_1601_feature_replay_checkpoint(p_request_id) AS checkpoint
          ON (checkpoint.request_id,checkpoint.operation_key,checkpoint.result_hash,checkpoint.result_json)=
             (approved.request_id,approved.recovery_operation_key,approved.evidence->>'resultHash',approved.evidence->'feature'->'features')
        WHERE (approved.request_id,approved.candidate_id)=(p_request_id,v_feature.candidate_id)
          AND approved.evidence IS NOT NULL
          AND (v_feature.feature_operation_key,v_feature.feature_result_hash,v_feature.media_context)=
              (checkpoint.operation_key,checkpoint.result_hash,approved.media_context);
    END IF;$proof$;
BEGIN
    FOREACH matcher IN ARRAY ARRAY[
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)'::regprocedure,
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb,uuid[])'::regprocedure
    ] LOOP
        definition := pg_get_functiondef(matcher);
        IF cardinality(string_to_array(definition,anchor))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_1601_PARTNER_FEATURE_LINEAGE_ROUTINE_DRIFT %',matcher;
        END IF;
        EXECUTE replace(definition,anchor,anchor||supplement);
    END LOOP;
END;
$migration$;

COMMIT;
