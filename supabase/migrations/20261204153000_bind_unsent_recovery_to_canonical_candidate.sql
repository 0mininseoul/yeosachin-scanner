BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

-- The audit uses a fallback identifier when this candidate never reached profile AI.
-- Bind fresh slots to the same canonical identity used by the archived media.
CREATE OR REPLACE FUNCTION public.earlybird_standard_profile_2345_fresh_candidates(p_source uuid,p_job text)
RETURNS TABLE(candidate_id text,slot smallint,operation_key text) LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH scope AS MATERIALIZED (
        SELECT replay.media_by_job->p_job AS media
        FROM public.earlybird_standard_narrative_replays replay WHERE replay.source_request_id=p_source
          AND replay.replay_kind='profile_api_2345'
    ), candidates AS (
        SELECT 'candidate:'||substr(encode(extensions.digest(convert_to(
            'analysis-v2-candidate-id-v1'||chr(10)||lower(btrim(c.username)), 'UTF8'),'sha256'),'hex'),1,40) AS candidate_id,
            row_number() OVER(ORDER BY c.mutual_ordinal)-1 AS ordinal
        FROM public.analysis_order_audit_candidates c
        WHERE c.request_id=p_source AND NOT c.is_private
          AND c.version=(SELECT max(b.version) FROM public.analysis_order_audit_bundles b WHERE b.request_id=p_source)
    ), allowed AS (
        SELECT s.slot,s.operation_key FROM public.earlybird_standard_profile_2345_unsent_slots(p_source,p_job) s
        UNION ALL
        SELECT slot::smallint,NULL::text FROM generate_series(0,29) slot
        WHERE public.earlybird_standard_profile_2345_unstarted_batch(p_source,p_job)
    )
    SELECT c.candidate_id,allowed.slot,allowed.operation_key
    FROM scope CROSS JOIN allowed JOIN candidates c ON allowed.slot=c.ordinal%30
    WHERE p_job='track:profile-ai:batch:'||(c.ordinal/30)::text
      AND (allowed.operation_key IS NULL OR EXISTS (
         SELECT FROM jsonb_array_elements(scope.media) images
         WHERE images->>'stage'='triage' AND images->>'candidateId'=c.candidate_id
      ));
$$;

COMMIT;
