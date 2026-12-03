-- A successful profile fetch can report that the account became private after
-- relationship collection. The feature executor skips that account before AI.
BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.analysis_v2_has_private_profile_fetch_skip(
    p_request_id UUID,
    p_batch INTEGER,
    p_candidate_id TEXT,
    p_instagram_id TEXT,
    p_profile_snapshot JSONB
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT p_profile_snapshot->'isPrivate' IS NOT DISTINCT FROM 'true'::JSONB
       AND EXISTS (
        SELECT 1
        FROM public.analysis_v2_ai_scoring_stage_checkpoints AS rich_stage
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
            CASE WHEN pg_catalog.jsonb_typeof(rich_stage.payload->'outcomes') = 'array'
                THEN rich_stage.payload->'outcomes'
                ELSE '[]'::JSONB
            END
        ) AS rich_outcome(value)
        WHERE rich_stage.request_id = p_request_id
          AND rich_stage.stage_kind = 'profile_ai_batch'
          AND rich_stage.batch_key = p_batch
          AND rich_outcome.value->>'candidateId' = p_candidate_id
          AND rich_outcome.value->>'instagramId' = p_instagram_id
          AND rich_outcome.value->>'status' = 'fetch_unavailable'
          AND rich_outcome.value->>'unavailableReason' = 'profile_fetch'
    );
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_has_private_profile_fetch_skip(
    UUID, INTEGER, TEXT, TEXT, JSONB
) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.analysis_v2_set_feature_unavailable_reason()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_fetch_status TEXT;
    v_private BOOLEAN;
BEGIN
    IF NEW.terminal_classification <> 'unavailable' THEN
        NEW.unavailable_reason := NULL;
        RETURN NEW;
    END IF;

    SELECT outcome.status,
        outcome.profile_snapshot->'isPrivate' IS NOT DISTINCT FROM 'true'::JSONB
    INTO v_fetch_status, v_private
    FROM public.analysis_v2_profile_fetch_batches AS profile_batch
    JOIN public.analysis_v2_profile_fetch_outcomes AS outcome
      ON outcome.request_id = profile_batch.request_id
     AND outcome.job_key = profile_batch.job_key
     AND outcome.username = NEW.instagram_id
     AND outcome.attempt = public.analysis_v2_profile_terminal_attempt(
            profile_batch.request_id,
            profile_batch.job_key,
            NEW.instagram_id,
            profile_batch.frozen_unresolved_usernames
     )
    WHERE profile_batch.request_id = NEW.request_id
      AND profile_batch.job_key = 'track:profiles:batch:' || NEW.batch::TEXT;

    IF v_fetch_status IS NULL THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_RESULT_NOT_READY', ERRCODE = 'P0001';
    END IF;
    NEW.unavailable_reason := CASE
        WHEN v_fetch_status = 'success'
            AND NOT (v_private AND NEW.baseline_classification = 'fetch_unavailable')
            THEN 'ai_response'
        ELSE 'profile_fetch'
    END;
    RETURN NEW;
END;
$$;

DO $migration$
DECLARE
    v_patch RECORD;
    v_definition TEXT;
    v_fetch_condition TEXT := $condition$(outcome.status <> 'success' OR (
                            outcome.status = 'success'
                            AND feature.baseline_classification = 'fetch_unavailable'
                            AND public.analysis_v2_has_private_profile_fetch_skip(
                                feature.request_id, feature.batch, feature.candidate_id,
                                feature.instagram_id, outcome.profile_snapshot
                            )
                        ))$condition$;
    v_normalize TEXT := $normalize$-- Earlier workers wrote 'ai_response' for this fetch skip. Repair the
    -- derived reason within this request's finalization transaction.
    UPDATE public.analysis_v2_candidate_feature_rows AS feature
    SET unavailable_reason = 'profile_fetch'
    FROM public.analysis_v2_profile_fetch_batches AS profile_batch
    JOIN public.analysis_v2_profile_fetch_outcomes AS outcome
      ON outcome.request_id = profile_batch.request_id
     AND outcome.job_key = profile_batch.job_key
     AND outcome.attempt = public.analysis_v2_profile_terminal_attempt(
            profile_batch.request_id,
            profile_batch.job_key,
            outcome.username,
            profile_batch.frozen_unresolved_usernames
     )
    WHERE feature.request_id = p_request_id
      AND feature.terminal_classification = 'unavailable'
      AND feature.unavailable_reason = 'ai_response'
      AND feature.baseline_classification = 'fetch_unavailable'
      AND profile_batch.request_id = feature.request_id
      AND profile_batch.job_key = 'track:profiles:batch:' || feature.batch::TEXT
      AND outcome.username = feature.instagram_id
      AND outcome.status = 'success'
      AND public.analysis_v2_has_private_profile_fetch_skip(
            feature.request_id, feature.batch, feature.candidate_id,
            feature.instagram_id, outcome.profile_snapshot
      );

    IF EXISTS (
        SELECT 1
        FROM public.analysis_v2_candidate_feature_rows AS feature$normalize$;
    v_diagnostic TEXT := $diagnostic$AND (
                                    (feature.unavailable_reason = 'profile_fetch'
                                        AND outcome.status <> 'success')
                                    OR (feature.unavailable_reason IN ('profile_fetch', 'ai_response')
                                        AND outcome.status = 'success'
                                        AND feature.baseline_classification = 'fetch_unavailable'
                                        AND public.analysis_v2_has_private_profile_fetch_skip(
                                            feature.request_id, feature.batch, feature.candidate_id,
                                            feature.instagram_id, outcome.profile_snapshot
                                        ))
                                )$diagnostic$;
BEGIN
    FOR v_patch IN SELECT * FROM (VALUES
        (
            'public.analysis_v2_complete_result_and_purge_before_v28_tone(uuid,text,uuid,text,text)',
            $old$IF EXISTS (
        SELECT 1
        FROM public.analysis_v2_candidate_feature_rows AS feature$old$,
            v_normalize
        ),
        (
            'public.analysis_v2_complete_result_and_purge_before_v28_tone(uuid,text,uuid,text,text)',
            'AND outcome.status <> ''success''',
            'AND ' || v_fetch_condition
        ),
        (
            'public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
            'AND outcome.status <> ''success''',
            'AND ' || v_fetch_condition
        ),
        (
            'public.load_analysis_v2_finalizer_readiness(uuid)',
            $old$AND feature.unavailable_reason = 'profile_fetch'
                                AND outcome.status <> 'success'$old$,
            v_diagnostic
        )
    ) AS patches(signature, old_fragment, new_fragment)
    LOOP
        SELECT pg_catalog.pg_get_functiondef(v_patch.signature::pg_catalog.regprocedure)
        INTO v_definition;
        IF (pg_catalog.length(v_definition)
              - pg_catalog.length(pg_catalog.replace(v_definition, v_patch.old_fragment, '')))
           <> pg_catalog.length(v_patch.old_fragment) THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_PRIVATE_PROFILE_FINALIZER_MIGRATION_DRIFT',
                ERRCODE = 'P0001';
        END IF;
        EXECUTE pg_catalog.replace(v_definition, v_patch.old_fragment, v_patch.new_fragment);
    END LOOP;
END;
$migration$;

COMMIT;
