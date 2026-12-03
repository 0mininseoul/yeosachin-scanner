BEGIN;

CREATE FUNCTION public.load_admin_preflight_trend(p_now TIMESTAMPTZ)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
    WITH daily AS (
        SELECT (lead.created_at AT TIME ZONE 'Asia/Seoul')::DATE AS day,
               pg_catalog.count(*) AS requests
        FROM public.landing_leads AS lead
        WHERE lead.input_context = 'target'
          AND (lead.source_preflight_id IS NOT NULL OR lead.preflight_status IS NOT NULL)
          AND lead.created_at >= (pg_catalog.date_trunc('week', p_now AT TIME ZONE 'Asia/Seoul') - INTERVAL '49 days') AT TIME ZONE 'Asia/Seoul'
          AND lead.created_at <= p_now
        GROUP BY 1
    ), weekly AS (
        SELECT pg_catalog.date_trunc('week', day::TIMESTAMP)::DATE AS week,
               pg_catalog.sum(requests) AS requests
        FROM daily
        GROUP BY 1
    )
    SELECT pg_catalog.jsonb_build_object(
        'daily', COALESCE((SELECT pg_catalog.jsonb_object_agg(day, requests) FROM daily
                           WHERE day >= (p_now AT TIME ZONE 'Asia/Seoul')::DATE - 13), '{}'::JSONB),
        'weekly', COALESCE((SELECT pg_catalog.jsonb_object_agg(week, requests) FROM weekly), '{}'::JSONB)
    );
$$;

REVOKE ALL ON FUNCTION public.load_admin_preflight_trend(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_admin_preflight_trend(TIMESTAMPTZ) TO service_role;

COMMIT;
