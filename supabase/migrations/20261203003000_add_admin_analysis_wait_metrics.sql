BEGIN;

CREATE FUNCTION public.load_admin_analysis_wait(p_now TIMESTAMPTZ)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
    WITH waiting AS (
        SELECT EXTRACT(EPOCH FROM GREATEST(p_now - orders.paid_at, INTERVAL '0 seconds')) AS wait_seconds
        FROM public.earlybird_orders AS orders
        WHERE orders.status = 'paid'
          AND orders.paid_at IS NOT NULL
          AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
    )
    SELECT pg_catalog.jsonb_build_object(
        'orderCount', pg_catalog.count(*),
        'longestWaitSeconds', pg_catalog.floor(pg_catalog.max(wait_seconds))::BIGINT,
        'averageWaitSeconds', pg_catalog.floor(pg_catalog.avg(wait_seconds))::BIGINT
    )
    FROM waiting;
$$;

REVOKE ALL ON FUNCTION public.load_admin_analysis_wait(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_admin_analysis_wait(TIMESTAMPTZ) TO service_role;

COMMIT;
