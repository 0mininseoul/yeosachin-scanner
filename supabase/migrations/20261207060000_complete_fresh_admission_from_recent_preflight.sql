-- Paid fresh admission re-reads the target profile only to re-check the plan
-- capacity against fresh follower/following counts. In 92% of the last 30 days
-- of paid orders the request was created within ten minutes of the preflight
-- finishing (median 21s), so that second read repeats a profile fetched seconds
-- earlier and adds ~20s before the analysis starts.
--
-- This wrapper completes the claimed admission with the counts the preflight
-- itself stored, but only when that preflight finished at most
-- p_max_age_seconds ago, is a production standard-channel preflight with a
-- public target, and this admission generation has not started its own
-- provider run. Otherwise it returns no row and the worker fetches as before.
-- Every plan, order and capacity fence stays in
-- complete_analysis_v2_preflight_admission, which it calls unchanged.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.complete_analysis_v2_preflight_admission_from_recent_preflight_v1(
    p_preflight_id UUID,
    p_admission_generation INTEGER,
    p_claim_token UUID,
    p_max_age_seconds INTEGER
)
RETURNS TABLE(admission_status TEXT, admission_error_code TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
    v_now TIMESTAMP WITH TIME ZONE := pg_catalog.clock_timestamp();
    v_preflight public.analysis_preflights%ROWTYPE;
BEGIN
    IF p_preflight_id IS NULL
       OR p_admission_generation IS NULL
       OR p_admission_generation NOT BETWEEN 1 AND 100
       OR p_claim_token IS NULL
       OR p_max_age_seconds IS NULL
       OR p_max_age_seconds NOT BETWEEN 1 AND 900 THEN
        RAISE EXCEPTION USING
            MESSAGE = 'ANALYSIS_V2_FRESH_ADMISSION_INVALID_INPUT',
            ERRCODE = 'P0001';
    END IF;

    SELECT preflight.* INTO v_preflight
    FROM public.analysis_preflights AS preflight
    WHERE preflight.id = p_preflight_id
      AND preflight.admission_generation = p_admission_generation
      AND preflight.admission_status = 'processing'
      AND preflight.admission_claim_token = p_claim_token
    FOR UPDATE;

    IF NOT FOUND
       OR v_preflight.status IS DISTINCT FROM 'ready'
       OR v_preflight.access_mode IS DISTINCT FROM 'production'
       OR v_preflight.analysis_entry_channel IS DISTINCT FROM 'standard'
       OR v_preflight.ready_at IS NULL
       OR v_preflight.ready_at > v_now
       OR v_preflight.ready_at
            < v_now - pg_catalog.make_interval(secs => p_max_age_seconds)
       OR v_preflight.target_is_private IS DISTINCT FROM FALSE
       OR v_preflight.target_instagram_id IS NULL
       OR v_preflight.target_followers_count IS NULL
       OR v_preflight.target_following_count IS NULL
       OR EXISTS (
            SELECT 1
            FROM public.analysis_preflight_provider_runs AS provider_run
            WHERE provider_run.preflight_id = p_preflight_id
              AND provider_run.operation_key =
                    'target-profile-fresh-admission:g' || p_admission_generation::TEXT
       ) THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT completed.admission_status, completed.admission_error_code
    FROM public.complete_analysis_v2_preflight_admission(
        p_preflight_id,
        p_admission_generation,
        p_claim_token,
        v_preflight.target_instagram_id,
        v_preflight.target_followers_count,
        v_preflight.target_following_count,
        FALSE
    ) AS completed;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_analysis_v2_preflight_admission_from_recent_preflight_v1(
    UUID, INTEGER, UUID, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_analysis_v2_preflight_admission_from_recent_preflight_v1(
    UUID, INTEGER, UUID, INTEGER
) TO service_role;

COMMIT;
