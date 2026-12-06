-- Paid gender rule v2, display side. The gate already counts an unresolved public account whose
-- first-pass triage said "male, medium" as settled (lib/services/analysis/v2-ai-scoring-executors.ts,
-- paidGenderRuleV2MediumMale). Result counts and the order audit now show the same accounts as male.
--
-- Scope, per request pinned to rule v2 (analysis_requests.paid_gender_rule_v2, or a resume pinned
-- with gender_rule 'v2', the same test load_analysis_v2_ai_runtime_policy_v1 uses):
--   * the feature row is still 'unresolved' at finalize (resolver, feature and stage-conflict
--     verdicts are left as they are),
--   * the saved profile-AI outcome for that exact triage (operation key and result hash) reads
--     inferredGender 'male' with confidence 'medium', from the name or the images,
--   * neither the feature analysis nor the gender resolver read the account as female,
--   * the order has no applied operator review (its gate uses the review floor, not rule v2),
--     no pre-feature nonpersonal admission and no corroborated official.
-- The display set is narrower than the gate count on purpose: an account a later stage read as
-- female stays in "기타".
-- Feature rows, candidate selection, scoring and the female path are unchanged: only the summary
-- trigger and the audit assembly read the helper below. No backfill: finalized orders keep their
-- saved counts and audits.
--
-- Audit rows relabelled here carry final reason 'gender_rule_v2_triage_male' and the triage model.
-- They are a display rule, not a signed male verdict: recovery or review tools that read
-- final_gender_output must not treat that reason as a verified non-female classification.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.analysis_v2_paid_gender_rule_v2_triage_male(p_request_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    WITH rule_v2_request AS MATERIALIZED (
        SELECT request.id
        FROM public.analysis_requests AS request
        WHERE request.id = p_request_id
          AND (request.paid_gender_rule_v2 OR EXISTS (
              SELECT FROM public.paid_analysis_resumes AS resumed
              WHERE resumed.request_id = request.id AND resumed.gender_rule = 'v2'
          ))
          AND NOT EXISTS (
              SELECT FROM public.analysis_v2_paid_gender_applications AS applied
              WHERE applied.request_id = request.id
          )
    ), outcome AS MATERIALIZED (
        SELECT checkpoint.batch_key, entry.value AS outcome
        FROM rule_v2_request
        JOIN public.analysis_v2_ai_scoring_stage_checkpoints AS checkpoint
          ON checkpoint.request_id = rule_v2_request.id
         AND checkpoint.stage_kind = 'profile_ai_batch'
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
            CASE WHEN pg_catalog.jsonb_typeof(checkpoint.payload->'outcomes') = 'array'
                THEN checkpoint.payload->'outcomes' ELSE '[]'::jsonb END
        ) AS entry(value)
        WHERE pg_catalog.jsonb_typeof(entry.value) = 'object'
          AND entry.value->'triage'->'assessment'->>'inferredGender' = 'male'
          AND entry.value->'triage'->'assessment'->>'confidence' = 'medium'
          AND NOT entry.value ? 'paidGenderReviewDecision'
          AND entry.value->>'v29FeatureAdmission' IS DISTINCT FROM 'nonpersonal_or_official'
          AND entry.value->>'officialScreeningStatus' IS DISTINCT FROM 'corroborated_official'
          AND entry.value->'feature'->'features'->>'gender' IS DISTINCT FROM 'female'
    )
    SELECT COALESCE(pg_catalog.jsonb_agg(DISTINCT feature.candidate_id), '[]'::jsonb)
    FROM outcome
    JOIN public.analysis_v2_candidate_feature_rows AS feature
      ON feature.request_id = p_request_id
     AND feature.batch = outcome.batch_key
     AND feature.candidate_id = outcome.outcome->>'candidateId'
     AND feature.gender_operation_key = outcome.outcome->>'genderOperationKey'
     AND feature.gender_result_hash = outcome.outcome->>'genderResultHash'
    LEFT JOIN public.analysis_v2_ai_result_checkpoints AS resolver
      ON resolver.request_id = feature.request_id
     AND resolver.operation_key = feature.gender_resolution_operation_key
    WHERE feature.terminal_classification = 'unresolved'
      AND feature.classification_source IS DISTINCT FROM 'manual_review'
      AND feature.pre_feature_admission IS DISTINCT FROM 'nonpersonal_or_official'
      AND resolver.result_json->'assessment'->>'inferredGender' IS DISTINCT FROM 'female';
$$;
REVOKE ALL ON FUNCTION public.analysis_v2_paid_gender_rule_v2_triage_male(uuid)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        -- Result summary counts.
        ('public.analysis_v2_populate_result_gender_stats()',
         $old$    v_unknown_count INTEGER;
BEGIN$old$,
         $new$    v_unknown_count INTEGER;
    v_rule_v2_triage_male JSONB := public.analysis_v2_paid_gender_rule_v2_triage_male(NEW.request_id);
BEGIN$new$, 1),
        ('public.analysis_v2_populate_result_gender_stats()',
         $old$            ELSE raw.terminal_classification END AS terminal_classification,$old$,
         $new$            WHEN raw.terminal_classification = 'unresolved'
                AND v_rule_v2_triage_male ? raw.candidate_id::text THEN 'verified_non_female'
            ELSE raw.terminal_classification END AS terminal_classification,$new$, 1),
        -- Order audit: the final gender columns and the hashed source set.
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$    v_nonpersonal_evidence JSONB := '{}'::JSONB;$old$,
         $new$    v_nonpersonal_evidence JSONB := '{}'::JSONB;
    v_rule_v2_triage_male JSONB := '[]'::JSONB;$new$, 1),
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$        v_retained_source_set_hash := public.analysis_order_audit_digest($old$,
         $new$        v_rule_v2_triage_male := public.analysis_v2_paid_gender_rule_v2_triage_male(p_request_id);
        IF v_rule_v2_triage_male <> '[]'::JSONB THEN
            v_source_set_json := v_source_set_json || pg_catalog.jsonb_build_object(
                'genderRuleV2TriageMale', v_rule_v2_triage_male
            );
        END IF;
        v_retained_source_set_hash := public.analysis_order_audit_digest($new$, 1),
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$            CASE COALESCE(feature.terminal_classification, feature.baseline_classification)
                WHEN 'verified_female' THEN 'female'
                WHEN 'verified_non_female' THEN 'male'
                WHEN 'unavailable' THEN 'unavailable'
                WHEN 'media_unavailable' THEN 'unavailable'
                ELSE 'unknown'
            END,
            final_checkpoint.model_name,
            final_checkpoint.result_json->'assessment'->>'confidence',
            COALESCE(final_checkpoint.result_json->>'reason',
                feature.gender_resolution_status, feature.classification_source),$old$,
         $new$            CASE WHEN feature.terminal_classification = 'unresolved'
                    AND v_rule_v2_triage_male ? feature.candidate_id::text THEN 'male'
            ELSE CASE COALESCE(feature.terminal_classification, feature.baseline_classification)
                WHEN 'verified_female' THEN 'female'
                WHEN 'verified_non_female' THEN 'male'
                WHEN 'unavailable' THEN 'unavailable'
                WHEN 'media_unavailable' THEN 'unavailable'
                ELSE 'unknown'
            END END,
            CASE WHEN feature.terminal_classification = 'unresolved'
                    AND v_rule_v2_triage_male ? feature.candidate_id::text THEN initial_checkpoint.model_name
                ELSE final_checkpoint.model_name END,
            CASE WHEN feature.terminal_classification = 'unresolved'
                    AND v_rule_v2_triage_male ? feature.candidate_id::text THEN 'medium'
                ELSE final_checkpoint.result_json->'assessment'->>'confidence' END,
            CASE WHEN feature.terminal_classification = 'unresolved'
                    AND v_rule_v2_triage_male ? feature.candidate_id::text THEN 'gender_rule_v2_triage_male'
                ELSE COALESCE(final_checkpoint.result_json->>'reason',
                    feature.gender_resolution_status, feature.classification_source) END,$new$, 1)
    ) AS changes(signature, before_text, after_text, expected_count) LOOP
        definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.before_text)) <> patch.expected_count + 1 THEN
            RAISE EXCEPTION 'PAID_GENDER_RULE_V2_DISPLAY_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.before_text, patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
