-- Risk-policy v2.6: rank-spread display scores inside the high-risk and caution
-- bands, and a ten-point reverse like. Band membership is exactly v2.5.
-- Forward-only: immutable v2.3/v2.4/v2.5 requests keep their exact score paths;
-- only requests whose policy snapshot names risk-policy-v2.6 use the new math.
-- One fix applies to every version: the candidate checkpoint now expects
-- raw = clamp(clamp(pre + weak, 0, 95) + reverse like, 0, 100), the formula the
-- worker has always used. The old clamp(total + weak) rejected a weak-partner
-- candidate whose pre score clamped at 0 and whose reverse like was observed.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.analysis_v2_candidate_score_manifests
    DROP CONSTRAINT IF EXISTS analysis_v2_candidate_score_manifests_risk_policy_version_check;
ALTER TABLE public.analysis_v2_candidate_score_manifests
    ADD CONSTRAINT analysis_v2_candidate_score_manifests_risk_policy_version_check
    CHECK (risk_policy_version IN (
        'risk-policy-v2.2', 'risk-policy-v2.3', 'risk-policy-v2.4', 'risk-policy-v2.5',
        'risk-policy-v2.6'
    ));

ALTER TABLE public.analysis_v2_result_summaries
    DROP CONSTRAINT IF EXISTS analysis_v2_result_summaries_score_policy_version_check;
ALTER TABLE public.analysis_v2_result_summaries
    ADD CONSTRAINT analysis_v2_result_summaries_score_policy_version_check
    CHECK (score_policy_version IN (
        'risk-policy-v2.2', 'risk-policy-v2.3', 'risk-policy-v2.4', 'risk-policy-v2.5',
        'risk-policy-v2.6'
    ));

-- Mirror of assignRelativeRiskTiersV26. Bands, natural clamps and exclusions come
-- unchanged from v2.5; personal high-risk/caution rows then show the larger of
-- their v2.5 score and their competition-rank slot, capped at the band maximum.
CREATE OR REPLACE FUNCTION public.analysis_v2_expected_relative_risk_rows_v26(
    p_rows JSONB,
    p_strong_partner_candidate_ids TEXT[]
)
RETURNS TABLE(candidate_id TEXT, display_score NUMERIC, risk_band TEXT, relative_tier_applied BOOLEAN)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
WITH source_rows AS (
    SELECT
        item.value->>'candidateId' AS candidate_id,
        (item.value->>'publicScore')::NUMERIC AS public_score,
        COALESCE(item.value->>'accountContext', 'personal') <> 'official_group_or_brand'
            AND NOT (
                (item.value->>'candidateId') = ANY(
                    COALESCE(p_strong_partner_candidate_ids, ARRAY[]::TEXT[])
                )
            ) AS spread
    FROM pg_catalog.jsonb_array_elements(p_rows) AS item(value)
),
v25 AS (
    SELECT expected.*, source.public_score, source.spread
    FROM public.analysis_v2_expected_relative_risk_rows_v25(
        p_rows, p_strong_partner_candidate_ids
    ) AS expected
    JOIN source_rows AS source ON source.candidate_id = expected.candidate_id
),
ranked AS (
    SELECT v25.*,
        pg_catalog.rank() OVER (
            PARTITION BY v25.spread, v25.risk_band
            ORDER BY v25.public_score DESC
        )::INTEGER AS band_rank
    FROM v25
)
SELECT ranked.candidate_id,
    CASE
        WHEN NOT ranked.spread OR ranked.risk_band = 'normal' THEN ranked.display_score
        WHEN ranked.risk_band = 'high_risk' THEN LEAST(10.0, GREATEST(
            ranked.display_score,
            COALESCE((ARRAY[9.1, 8.2, 7.3]::NUMERIC[])[ranked.band_rank], 6.8)
        ))
        ELSE LEAST(6.7, GREATEST(
            ranked.display_score,
            COALESCE(
                (ARRAY[6.5, 6.3, 6.0, 5.8, 5.5, 5.3, 5.0, 4.8, 4.5, 4.3]::NUMERIC[])
                    [ranked.band_rank],
                4.2
            )
        ))
    END::NUMERIC AS display_score,
    ranked.risk_band,
    ranked.relative_tier_applied
FROM ranked
ORDER BY ranked.candidate_id;
$$;

CREATE OR REPLACE FUNCTION public.analysis_v2_expected_relative_risk_rows(
    p_rows JSONB,
    p_strong_partner_candidate_ids TEXT[],
    p_risk_policy_version TEXT
)
RETURNS TABLE(candidate_id TEXT, display_score NUMERIC, risk_band TEXT, relative_tier_applied BOOLEAN)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT * FROM public.analysis_v2_expected_relative_risk_rows_v23(
        p_rows, p_strong_partner_candidate_ids
    ) WHERE p_risk_policy_version = 'risk-policy-v2.3'
    UNION ALL
    SELECT * FROM public.analysis_v2_expected_relative_risk_rows(
        p_rows, p_strong_partner_candidate_ids
    ) WHERE p_risk_policy_version = 'risk-policy-v2.4'
    UNION ALL
    SELECT * FROM public.analysis_v2_expected_relative_risk_rows_v25(
        p_rows, p_strong_partner_candidate_ids
    ) WHERE p_risk_policy_version = 'risk-policy-v2.5'
    UNION ALL
    SELECT * FROM public.analysis_v2_expected_relative_risk_rows_v26(
        p_rows, p_strong_partner_candidate_ids
    ) WHERE p_risk_policy_version = 'risk-policy-v2.6'
    ORDER BY candidate_id;
$$;

-- Score audit components: v2.4 math with the ten-point reverse like.
CREATE OR REPLACE FUNCTION public.analysis_v2_score_audit_expected_v26_components(
    p_signals JSONB,
    p_account_context TEXT
)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT pg_catalog.jsonb_set(
        public.analysis_v2_score_audit_expected_v24_components(p_signals, p_account_context),
        ARRAY['targetToCandidateLike'],
        pg_catalog.to_jsonb(
            CASE WHEN p_signals->>'targetLikedCandidate' = 'observed' THEN 10 ELSE 0 END
        ),
        FALSE
    );
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_expected_relative_risk_rows_v26(JSONB, TEXT[])
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.analysis_v2_score_audit_expected_v26_components(JSONB, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;

-- Patch the live general-path fences in place. Each anchor must occur exactly once,
-- and no target may already name v2.6, so a partial or repeated apply aborts.
-- Snapshot fences admit only the exact v2.6 twins of the live v2.11/v2.12 families;
-- reverse-like rows keep their five-point marker and the candidate checkpoint maps
-- an observed marker to ten points only for v2.6.
CREATE TEMPORARY TABLE risk_policy_v26_patches (
    target REGPROCEDURE NOT NULL,
    ordinal INTEGER NOT NULL,
    old_text TEXT NOT NULL,
    new_text TEXT NOT NULL,
    PRIMARY KEY (target, ordinal)
) ON COMMIT DROP;

INSERT INTO risk_policy_v26_patches (target, ordinal, old_text, new_text) VALUES
    ('public.lock_analysis_v2_profile_plan_job(uuid,text,uuid,text)'::REGPROCEDURE, 1,
     $patch$'{"pipeline":"v2","risk":"risk-policy-v2.5","aiStage":"ai-stage-policy-v2.11","scheduler":"ai-scheduler-v1"}'::JSONB$patch$,
     $patch$'{"pipeline":"v2","risk":"risk-policy-v2.5","aiStage":"ai-stage-policy-v2.11","scheduler":"ai-scheduler-v1"}'::JSONB,
           '{"pipeline":"v2","risk":"risk-policy-v2.6","aiStage":"ai-stage-policy-v2.11","scheduler":"ai-scheduler-v1"}'::JSONB$patch$),
    ('public.checkpoint_analysis_v2_preliminary_scores_v24(uuid,text,uuid,text,jsonb,text)'::REGPROCEDURE, 1,
     $patch$IF p_risk_policy_version NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$IF p_risk_policy_version NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.checkpoint_analysis_v2_preliminary_scores_v24(uuid,text,uuid,text,jsonb,text)'::REGPROCEDURE, 2,
     $patch$LEAST((item.value->>'preScore')::NUMERIC + 5, 100)$patch$,
     $patch$LEAST((item.value->>'preScore')::NUMERIC
                    + CASE WHEN p_risk_policy_version = 'risk-policy-v2.6' THEN 10 ELSE 5 END, 100)$patch$),
    ('public.capture_analysis_v2_score_audit_source(uuid)'::REGPROCEDURE, 1,
     $patch$v_policy NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$v_policy NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.claim_analysis_v2_score_audit(uuid)'::REGPROCEDURE, 1,
     $patch$v_summary.score_policy_version NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$v_summary.score_policy_version NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.acquire_analysis_v2_scheduler_gemini_lease_v1(uuid,text,text,text,integer,uuid,integer)'::REGPROCEDURE, 1,
     $patch$pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.5', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1')$patch$,
     $patch$pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.5', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1') OR v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.6', 'aiStage', 'ai-stage-policy-v2.11', 'scheduler', 'ai-scheduler-v1') OR v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.6', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1')$patch$),
    ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)'::REGPROCEDURE, 1,
     $patch$pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.5', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1')$patch$,
     $patch$pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.5', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1') OR v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.6', 'aiStage', 'ai-stage-policy-v2.11', 'scheduler', 'ai-scheduler-v1') OR v_request.policy_versions_snapshot = pg_catalog.jsonb_build_object('pipeline', 'v2', 'risk', 'risk-policy-v2.6', 'aiStage', 'ai-stage-policy-v2.12', 'scheduler', 'ai-scheduler-v1')$patch$),
    ('public.analysis_v2_score_audit_valid_candidate(jsonb)'::REGPROCEDURE, 1,
     $patch$p_value->'risk'->>'policyVersion' IN ('risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$p_value->'risk'->>'policyVersion' IN ('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.refresh_analysis_v2_score_audit_scan_locator(uuid)'::REGPROCEDURE, 1,
     $patch$v_summary.score_policy_version IN ('risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$v_summary.score_policy_version IN ('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)'::REGPROCEDURE, 1,
     $patch$NOT IN ('risk-policy-v2.3', 'risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$NOT IN ('risk-policy-v2.3', 'risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.checkpoint_analysis_v2_candidate_scores(uuid,text,uuid,text,jsonb,text)'::REGPROCEDURE, 1,
     $patch$IF p_risk_policy_version NOT IN ('risk-policy-v2.3', 'risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$IF p_risk_policy_version NOT IN ('risk-policy-v2.3', 'risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.checkpoint_analysis_v2_candidate_scores(uuid,text,uuid,text,jsonb,text)'::REGPROCEDURE, 2,
     $patch$p_risk_policy_version IN ('risk-policy-v2.4', 'risk-policy-v2.5')
                        AND item.value ?& ARRAY[$patch$,
     $patch$p_risk_policy_version IN ('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')
                        AND item.value ?& ARRAY[$patch$),
    ('public.checkpoint_analysis_v2_candidate_scores(uuid,text,uuid,text,jsonb,text)'::REGPROCEDURE, 3,
     $patch$                        WHEN p_risk_policy_version IN ('risk-policy-v2.4', 'risk-policy-v2.5')
                            AND reverse_like.reverse_like_status = 'observed'
                            AND reverse_like.component_score = 3
                        THEN 5::NUMERIC$patch$,
     $patch$                        WHEN p_risk_policy_version = 'risk-policy-v2.6'
                            AND reverse_like.reverse_like_status = 'observed'
                            AND reverse_like.component_score = 5
                        THEN 10::NUMERIC
                        WHEN p_risk_policy_version IN ('risk-policy-v2.4', 'risk-policy-v2.5')
                            AND reverse_like.reverse_like_status = 'observed'
                            AND reverse_like.component_score = 3
                        THEN 5::NUMERIC$patch$),
    ('public.checkpoint_analysis_v2_candidate_scores(uuid,text,uuid,text,jsonb,text)'::REGPROCEDURE, 4,
     $patch$THEN 3 ELSE 5 END$patch$,
     $patch$THEN 3
                        WHEN p_risk_policy_version = 'risk-policy-v2.6' THEN 10 ELSE 5 END$patch$),
    ('public.checkpoint_analysis_v2_candidate_scores(uuid,text,uuid,text,jsonb,text)'::REGPROCEDURE, 5,
     $patch$                GREATEST(0, LEAST(
                    component_sum.component_total
                        + (item.value->>'weakPartnerAdjustment')::NUMERIC,
                    100
                )) AS expected_raw_score$patch$,
     $patch$                GREATEST(0, LEAST(
                    GREATEST(0, LEAST(
                        component_sum.preliminary_component_total
                            + (item.value->>'weakPartnerAdjustment')::NUMERIC,
                        CASE WHEN p_risk_policy_version = 'risk-policy-v2.3'
                            THEN 97 ELSE 95 END
                    ))
                        + (item.value->'components'->>'targetToCandidateLike')::NUMERIC,
                    100
                )) AS expected_raw_score$patch$),
    ('public.materialize_analysis_v2_score_audit(uuid,uuid)'::REGPROCEDURE, 1,
     $patch$IF v_run.risk_policy_version NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5')$patch$,
     $patch$IF v_run.risk_policy_version NOT IN ('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$patch$),
    ('public.materialize_analysis_v2_score_audit(uuid,uuid)'::REGPROCEDURE, 2,
     $patch$= CASE WHEN source.signals->>'targetLikedCandidate' = 'observed' THEN 5 ELSE 0 END$patch$,
     $patch$= CASE WHEN source.signals->>'targetLikedCandidate' = 'observed'
                        THEN CASE WHEN v_run.risk_policy_version = 'risk-policy-v2.6' THEN 10 ELSE 5 END
                        ELSE 0 END$patch$),
    ('public.materialize_analysis_v2_score_audit(uuid,uuid)'::REGPROCEDURE, 3,
     $patch$            SELECT public.analysis_v2_score_audit_expected_v24_components(
                source.signals, source.account_context
            ) AS value$patch$,
     $patch$            SELECT CASE WHEN v_run.risk_policy_version = 'risk-policy-v2.6'
                THEN public.analysis_v2_score_audit_expected_v26_components(
                    source.signals, source.account_context
                )
                ELSE public.analysis_v2_score_audit_expected_v24_components(
                    source.signals, source.account_context
                )
            END AS value$patch$),
    ('public.analysis_v2_result_valid_score_components(jsonb)'::REGPROCEDURE, 1,
     $patch$(p_value->>'targetToCandidateLike')::NUMERIC BETWEEN 0 AND 5$patch$,
     $patch$(p_value->>'targetToCandidateLike')::NUMERIC BETWEEN 0 AND 10$patch$);

DO $migration$
DECLARE
    v_target REGPROCEDURE;
    v_patch RECORD;
    v_definition TEXT;
    v_occurrences INTEGER;
BEGIN
    FOR v_target IN SELECT DISTINCT target FROM risk_policy_v26_patches LOOP
        v_definition := pg_catalog.pg_get_functiondef(v_target);
        IF pg_catalog.strpos(v_definition, 'risk-policy-v2.6') > 0 THEN
            RAISE EXCEPTION USING
                MESSAGE = 'RISK_POLICY_V26_ALREADY_PATCHED',
                DETAIL = v_target::TEXT;
        END IF;
        FOR v_patch IN
            SELECT old_text, new_text FROM risk_policy_v26_patches
            WHERE target = v_target ORDER BY ordinal
        LOOP
            v_occurrences := (
                pg_catalog.length(v_definition)
                - pg_catalog.length(pg_catalog.replace(v_definition, v_patch.old_text, ''))
            ) / pg_catalog.length(v_patch.old_text);
            IF v_occurrences <> 1 THEN
                RAISE EXCEPTION USING
                    MESSAGE = 'RISK_POLICY_V26_ANCHOR_MISMATCH',
                    DETAIL = v_target::TEXT || ' found ' || v_occurrences::TEXT;
            END IF;
            v_definition := pg_catalog.replace(
                v_definition, v_patch.old_text, v_patch.new_text
            );
        END LOOP;
        EXECUTE v_definition;
    END LOOP;
END;
$migration$;

COMMIT;
