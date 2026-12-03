-- Keep expired and scrubbed requests out of the bounded dispatch recovery batch.
CREATE OR REPLACE FUNCTION public.list_analysis_preflight_dispatch_recovery_v2(
    p_limit INTEGER DEFAULT 64
)
RETURNS TABLE(
    preflight_id UUID,
    dispatch_generation INTEGER,
    dispatch_token UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 64 THEN
        RAISE EXCEPTION USING MESSAGE = 'PREFLIGHT_DISPATCH_RECOVERY_INVALID_LIMIT', ERRCODE = 'P0001';
    END IF;
    RETURN QUERY
    SELECT preflight.id, preflight.dispatch_generation, preflight.dispatch_token
    FROM public.analysis_preflights AS preflight
    WHERE preflight.status = 'pending'
      AND preflight.expires_at > v_now
      AND preflight.pii_scrubbed_at IS NULL
      AND preflight.dispatch_state = 'reserved'
      AND preflight.dispatch_token IS NOT NULL
      AND preflight.dispatch_workload_role IS NOT DISTINCT FROM 'preflight'
      AND preflight.dispatch_contract_version IS NOT DISTINCT FROM 2
      AND preflight.dispatch_reserved_at <= v_now - INTERVAL '30 seconds'
    ORDER BY preflight.dispatch_reserved_at, preflight.id
    LIMIT p_limit;
END;
$$;
