-- Keep original preflight failures on the operator console after retention.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.admin_console_preflight_failure_matches(p_source TEXT, p_reported TEXT)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
    SELECT COALESCE(
        p_source = p_reported
        OR (p_source = 'OVER_PLUS_CAPACITY' AND p_reported = 'PLAN_CAPACITY_EXCEEDED')
        OR (p_source = 'ANALYSIS_FAILED' AND p_reported IN ('INTERNAL_ERROR', 'PROVIDER_TEMPORARY_FAILURE')),
        FALSE
    );
$$;

REVOKE ALL ON FUNCTION public.admin_console_preflight_failure_matches(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_console_apply_preflight_outcome(
    p_preflight public.analysis_preflights,
    p_preserve_reported_failure BOOLEAN
)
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
      AND (
          NOT p_preserve_reported_failure
          OR lead.preflight_status IS DISTINCT FROM 'failed'
          OR NOT public.admin_console_preflight_failure_matches(v_code, lead.preflight_error_code)
      );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_console_apply_preflight_outcome(public.analysis_preflights, BOOLEAN)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_console_apply_preflight_outcome(p_preflight public.analysis_preflights)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
    SELECT public.admin_console_apply_preflight_outcome(p_preflight, FALSE);
$$;

CREATE OR REPLACE FUNCTION public.admin_console_preflight_outcome_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    BEGIN
        IF TG_OP = 'UPDATE' AND NEW.status = 'expired' THEN
            IF OLD.status = 'blocked' THEN
                -- Report from before scrubbing and keep any detailed failure already recorded.
                PERFORM public.admin_console_apply_preflight_outcome(OLD, TRUE);
                RETURN NEW;
            ELSIF OLD.status = 'expired' THEN
                RETURN NEW;
            END IF;
        END IF;
        PERFORM public.admin_console_apply_preflight_outcome(NEW);
    EXCEPTION WHEN OTHERS THEN
        -- Reporting only: never block the preflight lifecycle.
        NULL;
    END;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_console_preflight_failure_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    BEGIN
        UPDATE public.landing_leads AS lead
        SET preflight_status = 'failed',
            preflight_stage = NEW.stage,
            preflight_error_code = NEW.error_code,
            preflight_outcome_at = NEW.occurred_at
        WHERE lead.input_context = 'target'
          AND lead.preflight_status IS DISTINCT FROM 'completed'
          -- A delayed observation must not rewrite a closed preflight.
          AND lead.preflight_error_code IS DISTINCT FROM 'PREFLIGHT_EXPIRED'
          AND (
              lead.source_preflight_id IS NULL
              OR EXISTS (
                  SELECT 1 FROM public.analysis_preflights AS preflight
                  WHERE preflight.id = lead.source_preflight_id
                    AND (
                        preflight.status IN ('pending', 'processing')
                        OR (
                            preflight.status = 'blocked'
                            AND NEW.preflight_id = preflight.id
                            AND NEW.stage = 'profile'
                            AND NEW.occurred_at >= preflight.blocked_at
                            AND public.admin_console_preflight_failure_matches(preflight.error_code, NEW.error_code)
                        )
                    )
              )
          )
          AND (
              (NEW.preflight_id IS NOT NULL AND lead.source_preflight_id = NEW.preflight_id)
              OR (NEW.landing_journey_id IS NOT NULL AND lead.journey_id = NEW.landing_journey_id)
          );
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END;
    RETURN NULL;
END;
$$;

COMMIT;
