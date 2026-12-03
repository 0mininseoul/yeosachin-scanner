-- Keep the previous RPC for workers draining on the old response contract.
CREATE FUNCTION public.activate_precheckout_blite_cohort_v2(
    p_preflight_id UUID,
    p_claim_token UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMP WITH TIME ZONE;
    v_preflight public.analysis_preflights%ROWTYPE;
    v_deadline_at TIMESTAMP WITH TIME ZONE;
BEGIN
    IF p_preflight_id IS NULL OR p_claim_token IS NULL THEN
        RAISE EXCEPTION USING
            MESSAGE = 'PRECHECKOUT_BLITE_PREFLIGHT_FENCE_LOST', ERRCODE = 'P0001';
    END IF;

    SELECT preflight.* INTO v_preflight
    FROM public.analysis_preflights AS preflight
    WHERE preflight.id = p_preflight_id
    FOR UPDATE;
    v_now := pg_catalog.clock_timestamp();
    IF NOT FOUND
       OR v_preflight.status <> 'processing'
       OR v_preflight.lease_token IS DISTINCT FROM p_claim_token
       OR v_preflight.lease_expires_at IS NULL
       OR v_preflight.lease_expires_at <= v_now
       OR v_preflight.expires_at <= v_now
       OR v_preflight.pii_scrubbed_at IS NOT NULL THEN
        RAISE EXCEPTION USING
            MESSAGE = 'PRECHECKOUT_BLITE_PREFLIGHT_FENCE_LOST', ERRCODE = 'P0001';
    END IF;

    v_deadline_at := COALESCE(
        v_preflight.deadline_at,
        v_preflight.created_at + CASE
            WHEN v_preflight.precheckout_blite_deadline_seconds = 90
                THEN INTERVAL '90 seconds'
            ELSE INTERVAL '60 seconds'
        END
    );
    IF v_deadline_at <= v_now THEN
        RETURN NULL;
    END IF;

    IF NOT v_preflight.precheckout_blite_cohort THEN
        UPDATE public.analysis_preflights
        SET precheckout_blite_cohort = TRUE,
            updated_at = v_now
        WHERE id = v_preflight.id
        RETURNING * INTO v_preflight;
    END IF;

    IF v_preflight.submitted_at IS NULL OR v_preflight.deadline_at IS NULL THEN
        RAISE EXCEPTION USING
            MESSAGE = 'PRECHECKOUT_BLITE_PREFLIGHT_FENCE_LOST', ERRCODE = 'P0001';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'submittedAt', v_preflight.submitted_at,
        'deadlineAt', v_preflight.deadline_at,
        'expiresAt', v_preflight.expires_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_precheckout_blite_cohort_v2(UUID, UUID)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.activate_precheckout_blite_cohort_v2(UUID, UUID)
    TO service_role;

NOTIFY pgrst, 'reload schema';
