CREATE OR REPLACE FUNCTION public.claim_precheckout_blite_v3(
    p_preflight_id UUID,
    p_dispatch_generation INTEGER,
    p_dispatch_token UUID,
    p_workload_role TEXT DEFAULT 'preflight',
    p_contract_version SMALLINT DEFAULT 2
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '350ms'
AS $$
DECLARE
    v_result JSONB;
BEGIN
    IF p_workload_role IS DISTINCT FROM 'preflight'
       OR p_contract_version IS DISTINCT FROM 2
       OR p_dispatch_generation IS NULL
       OR p_dispatch_generation NOT BETWEEN 1 AND 100
       OR p_dispatch_token IS NULL THEN
        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_WORKLOAD_ROLE_MISMATCH', ERRCODE = 'P0001';
    END IF;
    -- Parent writers such as exclusion and account deletion lock preflight first.
    -- Allow brief contention before taking dispatch. Do not wait on dispatch
    -- because a legacy reservation can already hold it while waiting for preflight.
    PERFORM 1 FROM public.analysis_preflights AS preflight
    WHERE preflight.id = p_preflight_id FOR UPDATE;
    PERFORM 1 FROM public.precheckout_blite_dispatches AS dispatch
    WHERE dispatch.preflight_id = p_preflight_id FOR UPDATE NOWAIT;
    -- Cloud Tasks can deliver before the producer records its create response.
    -- An authenticated delivery with the exact current fence can acknowledge that
    -- reservation. The producer's later acknowledgement remains idempotent.
    IF NOT public.mark_precheckout_blite_dispatch_v2(
        p_preflight_id, p_dispatch_generation, p_dispatch_token,
        p_workload_role, p_contract_version
    ) THEN
        RAISE EXCEPTION USING MESSAGE = 'PRECHECKOUT_BLITE_DISPATCH_ROLE_MISMATCH', ERRCODE = 'P0001';
    END IF;
    v_result := public.claim_precheckout_blite_v2(p_preflight_id);
    IF v_result->>'disposition' = 'claimed' THEN
        UPDATE public.precheckout_blite_cache AS cache
        SET claim_workload_role = 'preflight', claim_contract_version = 2
        WHERE cache.preflight_id = p_preflight_id;
    END IF;
    RETURN v_result;
EXCEPTION
    WHEN lock_not_available THEN
        -- The function subtransaction releases the locks before retry.
        RAISE LOG 'B-lite delivery deferred by database row lock';
        RETURN pg_catalog.jsonb_build_object('disposition', 'pending');
END;
$$;
