BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

ALTER TABLE public.analysis_order_audit_candidates
    ADD COLUMN nonpersonal_evidence TEXT,
    ADD CONSTRAINT analysis_order_audit_nonpersonal_evidence_check CHECK (
        nonpersonal_evidence IS NULL OR (
            nonpersonal_evidence IN ('pre_feature_admission', 'corroborated_official')
            AND NOT is_private AND final_gender_output IS NOT DISTINCT FROM 'unknown'
        )
    ) NOT VALID;

-- Expand the request's rich profile checkpoints once. Only the matching feature
-- row can carry an official designation into the immutable audit.
CREATE FUNCTION public.analysis_order_audit_nonpersonal_evidence(p_request_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH corroborated AS MATERIALIZED (
        SELECT DISTINCT checkpoint.batch_key,
               outcome->>'candidateId' AS candidate_id,
               outcome->>'instagramId' AS instagram_id,
               outcome->>'featureOperationKey' AS operation_key,
               outcome->>'featureResultHash' AS result_hash
        FROM public.analysis_v2_ai_scoring_stage_checkpoints AS checkpoint
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
            CASE WHEN pg_catalog.jsonb_typeof(checkpoint.payload->'outcomes') = 'array'
                THEN checkpoint.payload->'outcomes' ELSE '[]'::JSONB END
        ) AS entry(outcome)
        WHERE checkpoint.request_id = p_request_id
          AND checkpoint.stage_kind = 'profile_ai_batch'
          AND checkpoint.payload->>'aiStagePolicyVersion' = 'ai-stage-policy-v2.11'
          AND outcome->>'aiStagePolicyVersion' = 'ai-stage-policy-v2.11'
          AND outcome->'profile'->'isPrivate' = 'false'::JSONB
          AND outcome->>'officialScreeningStatus' = 'corroborated_official'
          AND outcome->>'officialExclusionReason' = 'model_group_context_plus_profile_signals'
          AND outcome->>'accountContextOverride' = 'official_group_or_brand'
          AND outcome->'feature'->'features'->>'accountContext' = 'official_group_or_brand'
    )
    SELECT COALESCE(pg_catalog.jsonb_object_agg(feature.candidate_id, CASE
        WHEN feature.pre_feature_policy_version = 'ai-stage-policy-v2.11'
         AND feature.pre_feature_admission = 'nonpersonal_or_official'
        THEN 'pre_feature_admission' ELSE 'corroborated_official' END), '{}'::JSONB)
    FROM public.analysis_v2_candidate_feature_rows AS feature
    LEFT JOIN corroborated AS confirmed
      ON (confirmed.batch_key, confirmed.candidate_id, confirmed.instagram_id,
          confirmed.operation_key, confirmed.result_hash)
       = (feature.batch, feature.candidate_id, feature.instagram_id,
          feature.feature_operation_key, feature.feature_result_hash)
    WHERE feature.request_id = p_request_id
      AND feature.terminal_classification IN ('unresolved', 'unresolved_stage_conflict')
      AND (
          (feature.pre_feature_policy_version = 'ai-stage-policy-v2.11'
           AND feature.pre_feature_admission = 'nonpersonal_or_official')
          OR confirmed.candidate_id IS NOT NULL
      );
$$;
REVOKE ALL ON FUNCTION public.analysis_order_audit_nonpersonal_evidence(UUID)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    patch record;
    definition TEXT;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$v_retained_source_set_hash VARCHAR(64);$old$,
         $new$v_retained_source_set_hash VARCHAR(64);
    v_nonpersonal_evidence JSONB := '{}'::JSONB;$new$, 1),
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$        v_retained_source_set_hash := public.analysis_order_audit_digest($old$,
         $new$        IF v_ai_policy = 'ai-stage-policy-v2.11' THEN
            v_nonpersonal_evidence := public.analysis_order_audit_nonpersonal_evidence(p_request_id);
            IF v_nonpersonal_evidence <> '{}'::JSONB THEN
                v_source_set_json := v_source_set_json || pg_catalog.jsonb_build_object(
                    'nonpersonalEvidence', v_nonpersonal_evidence
                );
            END IF;
        END IF;
        v_retained_source_set_hash := public.analysis_order_audit_digest($new$, 1),
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$partner_safety_operation_key, partner_safety_result_hash, resolver_audit
        )$old$,
         $new$partner_safety_operation_key, partner_safety_result_hash, resolver_audit, nonpersonal_evidence
        )$new$, 2),
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$candidate.partner_safety_operation_key, candidate.partner_safety_result_hash, candidate.resolver_audit$old$,
         $new$candidate.partner_safety_operation_key, candidate.partner_safety_result_hash, candidate.resolver_audit,
            candidate.nonpersonal_evidence$new$, 1),
        ('public.assemble_analysis_order_audit_bundle(uuid)',
         $old$ELSE feature.resolver_audit END$old$,
         $new$ELSE feature.resolver_audit END,
            CASE WHEN NOT mutual.is_private THEN v_nonpersonal_evidence->>feature.candidate_id END$new$, 1),
        ('public.analysis_order_audit_summary_counts(uuid,integer)',
         $old$WHERE candidate.final_gender_output IN ('female', 'male')
            )::INTEGER$old$,
         $new$WHERE candidate.final_gender_output IN ('female', 'male')
            )::INTEGER,
            'publicNonpersonalConfirmed', COUNT(*) FILTER (
                WHERE NOT candidate.is_private AND candidate.nonpersonal_evidence IS NOT NULL
            )::INTEGER,
            'publicUnresolved', COUNT(*) FILTER (
                WHERE NOT candidate.is_private AND candidate.nonpersonal_evidence IS NULL
                  AND (candidate.final_gender_output IS NULL
                    OR candidate.final_gender_output NOT IN ('female', 'male'))
            )::INTEGER$new$, 1),
        ('public.load_analysis_order_audit_bundle(uuid,text,integer,integer,text)',
         $old$ELSE jsonb_build_object('resolverAudit', page.resolver_audit) END ||$old$,
         $new$ELSE jsonb_build_object('resolverAudit', page.resolver_audit) END ||
                CASE WHEN page.nonpersonal_evidence IS NULL THEN '{}'::JSONB
                     ELSE pg_catalog.jsonb_build_object('nonpersonalEvidence', page.nonpersonal_evidence) END ||$new$, 1)
    ) AS changes(signature, before_text, after_text, expected_count) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.before_text)) <> patch.expected_count + 1 THEN
            RAISE EXCEPTION 'ORDER_AUDIT_NONPERSONAL_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.before_text, patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
