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
--   * no operator review decision, no pre-feature nonpersonal admission, no corroborated official.
-- Feature rows, candidate selection, scoring and the female path are unchanged: only the summary
-- trigger and the audit assembly read the helper below.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.analysis_v2_paid_gender_rule_v2_triage_male(p_request_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT COALESCE(pg_catalog.jsonb_agg(DISTINCT feature.candidate_id), '[]'::jsonb)
    FROM public.analysis_requests AS request
    JOIN public.analysis_v2_candidate_feature_rows AS feature
      ON feature.request_id = request.id
    JOIN public.analysis_v2_ai_scoring_stage_checkpoints AS checkpoint
      ON checkpoint.request_id = feature.request_id
     AND checkpoint.stage_kind = 'profile_ai_batch'
     AND checkpoint.batch_key = feature.batch
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
        CASE WHEN pg_catalog.jsonb_typeof(checkpoint.payload->'outcomes') = 'array'
            THEN checkpoint.payload->'outcomes' ELSE '[]'::jsonb END
    ) AS entry(outcome)
    LEFT JOIN public.analysis_v2_paid_gender_applications AS applied
      ON applied.request_id = request.id
    LEFT JOIN public.analysis_v2_paid_gender_reviews AS review
      ON (review.request_id, review.revision) = (applied.request_id, applied.revision)
    WHERE request.id = p_request_id
      AND (request.paid_gender_rule_v2 OR EXISTS (
          SELECT FROM public.paid_analysis_resumes AS resumed
          WHERE resumed.request_id = request.id AND resumed.gender_rule = 'v2'
      ))
      AND feature.terminal_classification = 'unresolved'
      AND feature.classification_source IS DISTINCT FROM 'manual_review'
      AND feature.pre_feature_admission IS DISTINCT FROM 'nonpersonal_or_official'
      AND NOT COALESCE(review.decisions ? feature.candidate_id, false)
      AND pg_catalog.jsonb_typeof(entry.outcome) = 'object'
      AND entry.outcome->>'candidateId' = feature.candidate_id
      AND entry.outcome->>'genderOperationKey' = feature.gender_operation_key
      AND entry.outcome->>'genderResultHash' = feature.gender_result_hash
      AND entry.outcome->'triage'->'assessment'->>'inferredGender' = 'male'
      AND entry.outcome->'triage'->'assessment'->>'confidence' = 'medium'
      AND NOT entry.outcome ? 'paidGenderReviewDecision'
      AND entry.outcome->>'v29FeatureAdmission' IS DISTINCT FROM 'nonpersonal_or_official'
      AND entry.outcome->>'officialScreeningStatus' IS DISTINCT FROM 'corroborated_official';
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
        -- Order audit: the final gender column and the hashed source set.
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
            final_checkpoint.model_name,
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
