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

CREATE OR REPLACE FUNCTION public.claim_analysis_v2_preflight_v2(
    p_preflight_id UUID,
    p_dispatch_generation INTEGER,
    p_dispatch_token UUID,
    p_claim_token UUID,
    p_lease_seconds INTEGER DEFAULT 300,
    p_workload_role TEXT DEFAULT 'preflight',
    p_contract_version SMALLINT DEFAULT 2
)
RETURNS TABLE(
    preflight_id UUID,
    user_id UUID,
    claimed BOOLEAN,
    target_instagram_id TEXT,
    access_mode TEXT,
    analysis_entry_channel TEXT,
    plan_catalog_snapshot JSONB,
    pricing_version TEXT,
    pricing_snapshot JSONB,
    worker_attempt_count INTEGER,
    lease_expires_at TIMESTAMP WITH TIME ZONE,
    preflight_status TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_preflight public.analysis_preflights%ROWTYPE;
    v_result RECORD;
BEGIN
    IF p_workload_role IS DISTINCT FROM 'preflight'
       OR p_contract_version IS DISTINCT FROM 2
       OR p_dispatch_generation IS NULL
       OR p_dispatch_generation NOT BETWEEN 1 AND 100
       OR p_dispatch_token IS NULL THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_WORKLOAD_ROLE_MISMATCH', ERRCODE = 'P0001';
    END IF;
    SELECT preflight.* INTO v_preflight
    FROM public.analysis_preflights AS preflight
    WHERE preflight.id = p_preflight_id
    FOR UPDATE;
    IF NOT FOUND THEN
        -- Retention cleanup can remove the row before Cloud Tasks delivers the task.
        -- An empty result tells the worker to acknowledge the obsolete delivery.
        RETURN;
    END IF;
    IF v_preflight.dispatch_workload_role IS DISTINCT FROM 'preflight'
       OR v_preflight.dispatch_contract_version IS DISTINCT FROM 2
       OR v_preflight.dispatch_state IS DISTINCT FROM 'enqueued'
       OR v_preflight.dispatch_generation IS DISTINCT FROM p_dispatch_generation
       OR v_preflight.last_dispatch_token IS DISTINCT FROM p_dispatch_token THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PREFLIGHT_DISPATCH_FENCE_MISMATCH', ERRCODE = 'P0001';
    END IF;
    SELECT claimed.* INTO v_result
    FROM public.claim_analysis_v2_preflight(
            p_preflight_id, p_claim_token, p_lease_seconds
    ) AS claimed;
    IF v_result.claimed THEN
        UPDATE public.analysis_preflights AS preflight
        SET claim_workload_role = 'preflight', claim_contract_version = 2
        WHERE preflight.id = p_preflight_id
          AND preflight.lease_token = p_claim_token
          AND preflight.status = 'processing';
        IF NOT FOUND THEN
            RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_PREFLIGHT_CLAIM_FENCE_LOST', ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN QUERY SELECT v_result.preflight_id, v_result.user_id, v_result.claimed,
        v_result.target_instagram_id, v_result.access_mode, v_result.analysis_entry_channel,
        v_result.plan_catalog_snapshot,
        v_result.pricing_version, v_result.pricing_snapshot, v_result.worker_attempt_count,
        v_result.lease_expires_at, v_result.preflight_status;
END;
$$;
