BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Provider profile evidence feeds immutable model identities. Normalize display
-- names only at the existing public feature checkpoint boundary.
CREATE OR REPLACE FUNCTION public.checkpoint_analysis_v2_candidate_features(
    p_request_id uuid, p_job_key text, p_claim_token uuid, p_job_input_hash text,
    p_batch integer, p_analyzed_count integer, p_rows jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    feature_rows jsonb;
    receipt jsonb;
BEGIN
    IF pg_catalog.jsonb_typeof(p_rows) = 'array' THEN
        IF EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(p_rows) AS r
            WHERE r ? 'resolverAudit'
              AND public.analysis_v2_valid_resolver_audit(r->'resolverAudit') IS NOT TRUE
        ) THEN
            RAISE EXCEPTION 'ANALYSIS_V2_RESOLVER_AUDIT_INVALID';
        END IF;
        SELECT pg_catalog.jsonb_agg(
            CASE
                WHEN pg_catalog.jsonb_typeof(r.value) <> 'object' THEN r.value
                WHEN pg_catalog.jsonb_typeof(r.value->'fullName') = 'string'
                  AND r.value->>'fullName' ~ '[[:cntrl:]]' THEN
                    (r.value - 'resolverAudit') || pg_catalog.jsonb_build_object(
                        'fullName', NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(
                            r.value->>'fullName', '[[:cntrl:]]+', ' ', 'g'
                        )), '')
                    )
                ELSE r.value - 'resolverAudit'
            END ORDER BY r.ordinality
        )
        INTO feature_rows
        FROM pg_catalog.jsonb_array_elements(p_rows) WITH ORDINALITY AS r(value, ordinality);
    END IF;
    receipt := public.analysis_v2_checkpoint_candidate_features_complete(
        p_request_id, p_job_key, p_claim_token, p_job_input_hash, p_batch,
        p_analyzed_count, coalesce(feature_rows, p_rows)
    );
    IF feature_rows IS NOT NULL THEN
        UPDATE public.analysis_v2_candidate_feature_rows AS f
        SET resolver_audit = r->'resolverAudit'
        FROM pg_catalog.jsonb_array_elements(p_rows) AS r
        WHERE r ? 'resolverAudit' AND f.request_id = p_request_id AND f.batch = p_batch
          AND f.candidate_id = r->>'candidateId' AND f.resolver_audit IS NULL;
    END IF;
    RETURN receipt;
END;
$$;

COMMIT;
