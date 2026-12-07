-- Follow-up to 20261208000500 (business/pet subject screen). Both changes apply only to
-- requests pinned with analysis_requests.feature_subject_screen; every other request reads
-- and writes exactly what it did before.
--  1. Paid gender coverage. A featureAnalysis result that names a business or pet subject
--     with evidence (isNonpersonalFeatureSubject) settles an account whose human gender stays
--     unresolved, the way a corroborated official account already does. The paid worker gate
--     (isConfirmedNonpersonal) counts it. Here the permanent order audit records it as
--     nonpersonal evidence (nonpersonal_subject_business / _pet), the rule v2 triage-male
--     display leaves it alone (as it leaves official accounts), and the saved paid gender
--     review counts it among the determined accounts.
--  2. Score audit provenance. A screened exclusion was recorded as OFFICIAL_GROUP_OR_BRAND,
--     like a corroborated official account. The final-score checkpoint of a screened request
--     now carries candidates[].nonpersonalSubject {kind, modelAccountContext}. Capture copies
--     it for screened requests, prepare stores it on the source row, and materialize writes
--     NONPERSONAL_SUBJECT_PET / NONPERSONAL_SUBJECT_BUSINESS with the account context the
--     candidate would have scored with without the screen. The exact-score check still reads
--     the scored (official) context.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Mirrors isNonpersonalFeatureSubject (lib/services/ai/v2-staged-analysis.ts) on a stored
-- profile outcome: 'business' or 'pet' with at least one evidence id, else NULL.
CREATE FUNCTION public.analysis_v2_outcome_nonpersonal_subject(p_outcome jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT p_outcome->'feature'->'features'->>'subjectKind'
    WHERE p_outcome->'feature'->'features'->>'subjectKind' IN ('business', 'pet')
      AND pg_catalog.jsonb_typeof(
            p_outcome->'feature'->'features'->'evidenceSelectionIds'->'subjectKind'
          ) = 'array'
      AND (p_outcome->'feature'->'features'->'evidenceSelectionIds'->'subjectKind'->0) IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION public.analysis_v2_outcome_nonpersonal_subject(jsonb)
    FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.analysis_order_audit_candidates
    DROP CONSTRAINT analysis_order_audit_nonpersonal_evidence_check,
    ADD CONSTRAINT analysis_order_audit_nonpersonal_evidence_check CHECK (
        nonpersonal_evidence IS NULL OR (
            nonpersonal_evidence IN (
                'pre_feature_admission', 'corroborated_official',
                'nonpersonal_subject_business', 'nonpersonal_subject_pet'
            )
            AND NOT is_private AND final_gender_output IS NOT DISTINCT FROM 'unknown'
        )
    ) NOT VALID;

ALTER TABLE public.analysis_v2_score_audit_source_rows
    ADD COLUMN nonpersonal_subject VARCHAR(16),
    ADD COLUMN model_account_context VARCHAR(32),
    ADD CONSTRAINT analysis_v2_score_audit_source_rows_nonpersonal_subject_check CHECK (
        (nonpersonal_subject IS NULL AND model_account_context IS NULL)
        OR (
            nonpersonal_subject IN ('business', 'pet')
            AND model_account_context IN ('personal', 'individual_creator', 'uncertain')
            AND account_context = 'official_group_or_brand'
        )
    );

-- Patch the live bodies in place. Each anchor must occur exactly once, and no target may
-- already name a nonpersonal subject, so a partial or repeated apply aborts.
CREATE TEMPORARY TABLE nonpersonal_subject_patches (
    target regprocedure NOT NULL,
    ordinal integer NOT NULL,
    old_text text NOT NULL,
    new_text text NOT NULL,
    PRIMARY KEY (target, ordinal)
) ON COMMIT DROP;

INSERT INTO nonpersonal_subject_patches (target, ordinal, old_text, new_text) VALUES
    ('public.analysis_order_audit_nonpersonal_evidence(uuid)'::regprocedure, 1,
     $old$          AND outcome->'feature'->'features'->>'accountContext' = 'official_group_or_brand'
    )
$old$,
     $new$          AND outcome->'feature'->'features'->>'accountContext' = 'official_group_or_brand'
    ), screened AS MATERIALIZED (
        SELECT DISTINCT checkpoint.batch_key,
               outcome->>'candidateId' AS candidate_id,
               outcome->>'instagramId' AS instagram_id,
               outcome->>'featureOperationKey' AS operation_key,
               outcome->>'featureResultHash' AS result_hash,
               public.analysis_v2_outcome_nonpersonal_subject(outcome) AS subject_kind
        FROM public.analysis_requests AS request
        JOIN public.analysis_v2_ai_scoring_stage_checkpoints AS checkpoint
          ON checkpoint.request_id = request.id
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
            CASE WHEN pg_catalog.jsonb_typeof(checkpoint.payload->'outcomes') = 'array'
                THEN checkpoint.payload->'outcomes' ELSE '[]'::JSONB END
        ) AS entry(outcome)
        WHERE request.id = p_request_id
          AND request.feature_subject_screen
          AND checkpoint.stage_kind = 'profile_ai_batch'
          AND checkpoint.payload->>'aiStagePolicyVersion' = 'ai-stage-policy-v2.11'
          AND outcome->>'aiStagePolicyVersion' = 'ai-stage-policy-v2.11'
          AND outcome->'profile'->'isPrivate' = 'false'::JSONB
          AND public.analysis_v2_outcome_nonpersonal_subject(outcome) IS NOT NULL
    )
$new$),
    ('public.analysis_order_audit_nonpersonal_evidence(uuid)'::regprocedure, 2,
     $old$        THEN 'pre_feature_admission' ELSE 'corroborated_official' END), '{}'::JSONB)$old$,
     $new$        THEN 'pre_feature_admission'
        WHEN confirmed.candidate_id IS NOT NULL THEN 'corroborated_official'
        ELSE 'nonpersonal_subject_' || subject.subject_kind END), '{}'::JSONB)$new$),
    ('public.analysis_order_audit_nonpersonal_evidence(uuid)'::regprocedure, 3,
     $old$          feature.feature_operation_key, feature.feature_result_hash)
    WHERE feature.request_id = p_request_id$old$,
     $new$          feature.feature_operation_key, feature.feature_result_hash)
    LEFT JOIN screened AS subject
      ON (subject.batch_key, subject.candidate_id, subject.instagram_id,
          subject.operation_key, subject.result_hash)
       = (feature.batch, feature.candidate_id, feature.instagram_id,
          feature.feature_operation_key, feature.feature_result_hash)
    WHERE feature.request_id = p_request_id$new$),
    ('public.analysis_order_audit_nonpersonal_evidence(uuid)'::regprocedure, 4,
     $old$          OR confirmed.candidate_id IS NOT NULL
      );$old$,
     $new$          OR confirmed.candidate_id IS NOT NULL
          OR subject.candidate_id IS NOT NULL
      );$new$),
    ('public.analysis_v2_paid_gender_rule_v2_triage_male(uuid)'::regprocedure, 1,
     $old$        SELECT request.id
        FROM public.analysis_requests AS request$old$,
     $new$        SELECT request.id, request.feature_subject_screen
        FROM public.analysis_requests AS request$new$),
    ('public.analysis_v2_paid_gender_rule_v2_triage_male(uuid)'::regprocedure, 2,
     $old$          AND entry.value->>'officialScreeningStatus' IS DISTINCT FROM 'corroborated_official'
$old$,
     $new$          AND entry.value->>'officialScreeningStatus' IS DISTINCT FROM 'corroborated_official'
          AND NOT (rule_v2_request.feature_subject_screen
               AND public.analysis_v2_outcome_nonpersonal_subject(entry.value) IS NOT NULL)
$new$),
    ('public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)'::regprocedure, 1,
     $old$                   OR outcome->>'officialScreeningStatus'='corroborated_official' END),$old$,
     $new$                   OR outcome->>'officialScreeningStatus'='corroborated_official'
                   OR (EXISTS (SELECT FROM public.analysis_requests screened
                           WHERE screened.id=p_request_id AND screened.feature_subject_screen)
                       AND public.analysis_v2_outcome_nonpersonal_subject(outcome) IS NOT NULL) END),$new$),
    ('public.analysis_v2_score_audit_valid_candidate(jsonb)'::regprocedure, 1,
     $old$       AND pg_catalog.jsonb_typeof(p_value->'hasStrongPartnerEvidence') = 'boolean';$old$,
     $new$       AND pg_catalog.jsonb_typeof(p_value->'hasStrongPartnerEvidence') = 'boolean'
       AND (NOT p_value ? 'nonpersonalSubject' OR (
            p_value->>'accountContext' = 'official_group_or_brand'
            AND pg_catalog.jsonb_typeof(p_value->'nonpersonalSubject') = 'object'
            AND p_value->'nonpersonalSubject'->>'kind' IN ('business', 'pet')
            AND p_value->'nonpersonalSubject'->>'modelAccountContext' IN (
                'personal', 'individual_creator', 'uncertain'
            )
       ));$new$),
    ('public.capture_analysis_v2_score_audit_source(uuid)'::regprocedure, 1,
     $old$                'genderProvenance', 'unavailable'
            ) ORDER BY item.ordinality$old$,
     $new$                'genderProvenance', 'unavailable'
            ) || CASE WHEN item.value ? 'nonpersonalSubject' AND EXISTS (
                    SELECT FROM public.analysis_requests AS screened
                    WHERE screened.id = p_request_id AND screened.feature_subject_screen
                ) THEN pg_catalog.jsonb_build_object(
                    'nonpersonalSubject', item.value->'nonpersonalSubject'
                ) ELSE '{}'::JSONB END ORDER BY item.ordinality$new$),
    ('public.prepare_analysis_v2_score_audit_source(uuid,text,integer)'::regprocedure, 1,
     $old$        partner_cap_applied, strong_partner_evidence
    )$old$,
     $new$        partner_cap_applied, strong_partner_evidence, nonpersonal_subject,
        model_account_context
    )$new$),
    ('public.prepare_analysis_v2_score_audit_source(uuid,text,integer)'::regprocedure, 2,
     $old$        (item.value->>'hasStrongPartnerEvidence')::BOOLEAN
    FROM pg_catalog.jsonb_array_elements(v_source.source_payload->'candidates') AS item(value)
    ON CONFLICT$old$,
     $new$        (item.value->>'hasStrongPartnerEvidence')::BOOLEAN,
        item.value->'nonpersonalSubject'->>'kind',
        item.value->'nonpersonalSubject'->>'modelAccountContext'
    FROM pg_catalog.jsonb_array_elements(v_source.source_payload->'candidates') AS item(value)
    ON CONFLICT$new$),
    ('public.materialize_analysis_v2_score_audit(uuid,uuid)'::regprocedure, 1,
     $old$        source.account_context, source.account_context = 'official_group_or_brand',
        CASE WHEN source.account_context = 'official_group_or_brand'
            THEN 'OFFICIAL_GROUP_OR_BRAND' ELSE NULL END,$old$,
     $new$        COALESCE(source.model_account_context, source.account_context),
        source.account_context = 'official_group_or_brand',
        CASE WHEN source.nonpersonal_subject = 'pet' THEN 'NONPERSONAL_SUBJECT_PET'
            WHEN source.nonpersonal_subject = 'business' THEN 'NONPERSONAL_SUBJECT_BUSINESS'
            WHEN source.account_context = 'official_group_or_brand'
            THEN 'OFFICIAL_GROUP_OR_BRAND' ELSE NULL END,$new$);

DO $migration$
DECLARE
    v_target regprocedure;
    v_patch record;
    v_definition text;
    v_occurrences integer;
BEGIN
    FOR v_target IN SELECT DISTINCT target FROM nonpersonal_subject_patches LOOP
        v_definition := pg_catalog.pg_get_functiondef(v_target);
        IF pg_catalog.strpos(v_definition, 'nonpersonal_subject') > 0
           OR pg_catalog.strpos(v_definition, 'nonpersonalSubject') > 0 THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_NONPERSONAL_SUBJECT_ALREADY_PATCHED',
                DETAIL = v_target::text;
        END IF;
        FOR v_patch IN
            SELECT old_text, new_text FROM nonpersonal_subject_patches
            WHERE target = v_target ORDER BY ordinal
        LOOP
            v_occurrences := (
                pg_catalog.length(v_definition)
                - pg_catalog.length(pg_catalog.replace(v_definition, v_patch.old_text, ''))
            ) / pg_catalog.length(v_patch.old_text);
            IF v_occurrences <> 1 THEN
                RAISE EXCEPTION USING
                    MESSAGE = 'ANALYSIS_V2_NONPERSONAL_SUBJECT_ANCHOR_MISMATCH',
                    DETAIL = v_target::text || ' found ' || v_occurrences::text;
            END IF;
            v_definition := pg_catalog.replace(v_definition, v_patch.old_text, v_patch.new_text);
        END LOOP;
        EXECUTE v_definition;
    END LOOP;
END;
$migration$;

-- CREATE OR REPLACE keeps the owners and grants; restate the originals' ACLs anyway.
REVOKE ALL ON FUNCTION public.analysis_order_audit_nonpersonal_evidence(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.analysis_v2_paid_gender_rule_v2_triage_male(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.analysis_v2_score_audit_valid_candidate(jsonb)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.prepare_analysis_v2_score_audit_source(uuid,text,integer)
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.capture_analysis_v2_score_audit_source(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.capture_analysis_v2_score_audit_source(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.materialize_analysis_v2_score_audit(uuid,uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.materialize_analysis_v2_score_audit(uuid,uuid) TO service_role;

COMMIT;
