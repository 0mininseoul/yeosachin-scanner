BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.load_admin_analyzer_revenue_trend(p_now TIMESTAMPTZ)
RETURNS JSONB
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = '' AS $$
    WITH bounds AS (
        SELECT DATE '2026-11-19' AS since,
               (p_now AT TIME ZONE 'Asia/Seoul')::DATE AS today,
               pg_catalog.date_trunc('week', p_now AT TIME ZONE 'Asia/Seoul')::DATE AS this_week
    ), paid_by_day AS (
        SELECT (orders.paid_at AT TIME ZONE 'Asia/Seoul')::DATE AS paid_day,
               pg_catalog.sum(GREATEST(0, orders.actual_amount_krw - COALESCE(refunds.amount_krw, 0))) AS amount_krw
        FROM public.earlybird_orders AS orders
        CROSS JOIN bounds
        LEFT JOIN LATERAL (
            SELECT pg_catalog.sum(event.refund_amount_krw) AS amount_krw
            FROM public.earlybird_webhook_events AS event
            WHERE event.order_id = orders.id
              AND event.payment_id = orders.payment_id
              AND event.disposition = 'partial_refund_recorded'
              AND event.refunded_at <= p_now
        ) AS refunds ON TRUE
        WHERE orders.paid_at >= bounds.since::TIMESTAMP AT TIME ZONE 'Asia/Seoul'
          AND orders.paid_at <= p_now
          AND orders.payment_id IS NOT NULL
          AND orders.actual_amount_krw > 0
          AND orders.status IN ('paid', 'analysis_in_progress', 'completed')
          AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
        GROUP BY 1
    ), paid_by_week AS (
        SELECT pg_catalog.date_trunc('week', paid_day::TIMESTAMP)::DATE AS paid_week,
               pg_catalog.sum(amount_krw) AS amount_krw
        FROM paid_by_day
        GROUP BY 1
    )
    SELECT pg_catalog.jsonb_build_object(
        'since', bounds.since,
        'totalKrw', (SELECT COALESCE(pg_catalog.sum(amount_krw), 0) FROM paid_by_day),
        'daily', (
            SELECT COALESCE(pg_catalog.jsonb_object_agg(bounds.today - series.days, COALESCE(paid.amount_krw, 0)), '{}'::JSONB)
            FROM pg_catalog.generate_series(0, 13) AS series(days)
            LEFT JOIN paid_by_day AS paid ON paid.paid_day = bounds.today - series.days
            WHERE bounds.today - series.days >= bounds.since
        ),
        'weekly', (
            SELECT COALESCE(pg_catalog.jsonb_object_agg(bounds.this_week - series.weeks * 7, COALESCE(paid.amount_krw, 0)), '{}'::JSONB)
            FROM pg_catalog.generate_series(0, 7) AS series(weeks)
            LEFT JOIN paid_by_week AS paid ON paid.paid_week = bounds.this_week - series.weeks * 7
            WHERE bounds.this_week - series.weeks * 7 + 6 >= bounds.since AND bounds.today >= bounds.since
        )
    )
    FROM bounds;
$$;

REVOKE ALL ON FUNCTION public.load_admin_analyzer_revenue_trend(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_admin_analyzer_revenue_trend(TIMESTAMPTZ) TO service_role;

COMMIT;
