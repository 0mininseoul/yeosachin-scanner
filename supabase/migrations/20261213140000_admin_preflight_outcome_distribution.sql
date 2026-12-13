-- Operator console: outcome distribution of preflights that actually ran.
-- One target account counts once per result; inputs keeps the raw input count.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.load_admin_preflight_outcome_distribution(
    p_mapping_status TEXT DEFAULT NULL,
    p_from TIMESTAMPTZ DEFAULT NULL,
    p_to TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_result JSONB;
BEGIN
    IF (p_mapping_status IS NOT NULL AND p_mapping_status NOT IN (
            'legacy_unlinked', 'anonymous_device',
            'authenticated_user', 'unlinked_after_deletion'
       ))
       OR (p_from IS NOT NULL AND p_to IS NOT NULL AND p_from >= p_to) THEN
        RAISE EXCEPTION 'ADMIN_PREFLIGHT_DISTRIBUTION_FILTER_INVALID';
    END IF;

    WITH classified AS (
        SELECT lead.instagram_id,
               CASE
                   WHEN lead.preflight_status IS NULL AND lead.source_preflight_id IS NULL THEN 'notRequested'
                   WHEN lead.preflight_status IS NULL THEN 'noResult'
                   WHEN lead.preflight_status = 'processing' THEN 'processing'
                   -- Rejected before any lookup ran (rate limit, auth, request validation).
                   WHEN lead.preflight_status = 'failed' AND lead.preflight_stage = 'request' THEN 'requestRejected'
                   -- 2026-12-02/03 incident: never enqueued, or expired without any account verdict.
                   WHEN lead.preflight_status = 'failed'
                        AND lead.preflight_error_code IN ('QUEUE_UNAVAILABLE', 'PREFLIGHT_EXPIRED') THEN 'notStarted'
               END AS excluded_reason,
               lead.preflight_status AS status,
               CASE
                   WHEN lead.preflight_status IS DISTINCT FROM 'failed' THEN NULL
                   WHEN lead.preflight_error_code = 'OVER_PLUS_CAPACITY' THEN 'PLAN_CAPACITY_EXCEEDED'
                   ELSE COALESCE(lead.preflight_error_code, 'ANALYSIS_FAILED')
               END AS code
        FROM public.landing_leads AS lead
        WHERE lead.input_context = 'target'
          AND (p_mapping_status IS NULL OR lead.mapping_status = p_mapping_status)
          AND (p_from IS NULL OR lead.created_at >= p_from)
          AND (p_to IS NULL OR lead.created_at < p_to)
    ),
    checked AS (
        SELECT classified.status,
               classified.code,
               pg_catalog.count(DISTINCT classified.instagram_id)::INTEGER AS count,
               pg_catalog.count(*)::INTEGER AS inputs
        FROM classified
        WHERE classified.excluded_reason IS NULL
        GROUP BY classified.status, classified.code
    ),
    excluded AS (
        SELECT classified.excluded_reason AS reason,
               pg_catalog.count(DISTINCT classified.instagram_id)::INTEGER AS count,
               pg_catalog.count(*)::INTEGER AS inputs
        FROM classified
        WHERE classified.excluded_reason IS NOT NULL
        GROUP BY classified.excluded_reason
    )
    SELECT pg_catalog.jsonb_build_object(
        'checked', COALESCE((
            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'status', checked.status, 'code', checked.code,
                'count', checked.count, 'inputs', checked.inputs
            ) ORDER BY checked.count DESC, checked.code NULLS FIRST)
            FROM checked
        ), '[]'::JSONB),
        'excluded', COALESCE((
            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'reason', excluded.reason, 'count', excluded.count, 'inputs', excluded.inputs
            ) ORDER BY excluded.count DESC, excluded.reason)
            FROM excluded
        ), '[]'::JSONB)
    )
    INTO v_result;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.load_admin_preflight_outcome_distribution(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_admin_preflight_outcome_distribution(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

COMMIT;
