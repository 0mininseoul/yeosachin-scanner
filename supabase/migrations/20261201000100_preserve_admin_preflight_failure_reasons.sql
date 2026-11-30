-- Keep the original preflight failure on the operator console after retention.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.admin_console_apply_preflight_outcome(p_preflight public.analysis_preflights)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_status TEXT;
    v_code TEXT;
BEGIN
    IF p_preflight.status IN ('ready', 'consumed')
       OR (p_preflight.status = 'expired' AND p_preflight.ready_at IS NOT NULL) THEN
        v_status := 'completed';
    ELSIF p_preflight.status = 'blocked' THEN
        v_status := 'failed';
        v_code := COALESCE(p_preflight.error_code, 'ANALYSIS_FAILED');
    ELSIF p_preflight.status = 'expired' THEN
        v_status := 'failed';
        v_code := 'PREFLIGHT_EXPIRED';
    ELSE
        v_status := 'processing';
    END IF;
    IF v_code IS NOT NULL AND v_code !~ '^[A-Z][A-Z0-9_]{1,63}$' THEN
        v_code := 'ANALYSIS_FAILED';
    END IF;

    UPDATE public.landing_leads AS lead
    SET preflight_status = v_status,
        preflight_stage = CASE WHEN v_status = 'failed' THEN 'preflight' ELSE NULL END,
        preflight_error_code = v_code,
        preflight_outcome_at = CASE
            WHEN v_status = 'completed' THEN COALESCE(p_preflight.ready_at, p_preflight.updated_at)
            WHEN v_status = 'failed' THEN COALESCE(p_preflight.blocked_at, p_preflight.updated_at)
            ELSE p_preflight.updated_at
        END,
        preflight_followers_count = CASE WHEN v_status = 'completed'
            THEN p_preflight.target_followers_count ELSE lead.preflight_followers_count END,
        preflight_following_count = CASE WHEN v_status = 'completed'
            THEN p_preflight.target_following_count ELSE lead.preflight_following_count END,
        preflight_is_private = CASE WHEN v_status = 'completed'
            THEN p_preflight.target_is_private ELSE lead.preflight_is_private END,
        preflight_required_plan_id = CASE WHEN v_status = 'completed'
            THEN p_preflight.required_plan_id ELSE lead.preflight_required_plan_id END
    WHERE lead.source_preflight_id = p_preflight.id
      AND lead.input_context = 'target'
      -- A completed outcome is final; later scrubbing or expiry never downgrades it.
      AND lead.preflight_status IS DISTINCT FROM 'completed'
      -- Retention scrubs the source error fields before the status trigger runs.
      -- Keep the existing failure code, stage and time on the bound lead.
      AND (
          v_code IS DISTINCT FROM 'PREFLIGHT_EXPIRED'
          OR lead.preflight_status IS DISTINCT FROM 'failed'
          OR lead.preflight_error_code IS NULL
      );
END;
$$;

COMMIT;
