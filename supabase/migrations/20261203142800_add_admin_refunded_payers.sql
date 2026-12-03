BEGIN;
SET LOCAL lock_timeout = '5s';

-- Count unique paying users with at least one completed refund or cancellation.
CREATE OR REPLACE FUNCTION public.load_admin_user_stats(p_now TIMESTAMPTZ, p_days INTEGER DEFAULT 30)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_tz CONSTANT TEXT := 'Asia/Seoul';
    v_today DATE;
    v_year INTEGER;
    v_result JSONB;
BEGIN
    IF p_now IS NULL OR p_days IS NULL OR p_days NOT BETWEEN 7 AND 120 THEN
        RAISE EXCEPTION 'ADMIN_USER_STATS_INVALID';
    END IF;
    v_today := (p_now AT TIME ZONE v_tz)::DATE;
    v_year := pg_catalog.date_part('year', p_now AT TIME ZONE v_tz)::INTEGER;

    WITH paid_orders_by_user AS (
        SELECT o.user_id,
               pg_catalog.bool_or(
                   o.status IN ('refunded', 'cancelled')
                   OR EXISTS (
                       SELECT 1
                       FROM public.earlybird_webhook_events AS event
                       WHERE event.payment_id = o.payment_id
                         AND event.refund_amount_krw > 0
                         AND event.refund_amount_krw <= o.actual_amount_krw
                         AND event.refunded_at <= p_now
                         AND (
                             (event.order_id = o.id AND event.disposition = 'partial_refund_recorded')
                             OR (
                                 -- A signed partial refund can arrive before its payment is linked.
                                 event.order_id IS NULL
                                 AND event.disposition = 'refund_unmatched'
                                 AND event.event_type = 'payment.refunded'
                                 AND event.partial_refund IS TRUE
                                 AND event.product_id = o.expected_groble_product_id
                                 AND event.product_id = o.actual_groble_product_id
                                 AND event.amount_krw = o.actual_amount_krw
                             )
                         )
                   )
               ) AS refunded_or_cancelled
        FROM public.earlybird_orders AS o
        WHERE o.paid_at IS NOT NULL
          AND o.payment_id IS NOT NULL
          AND o.actual_amount_krw > 0
          AND o.status IN (
              'paid', 'analysis_in_progress', 'completed',
              'refund_pending', 'refunded', 'overflow_refund_required', 'cancelled'
          )
          AND public.admin_console_is_real_order(o.actual_amount_krw, o.expected_amount_krw, o.preflight_id)
        GROUP BY o.user_id
    ), base AS (
        SELECT account.id,
               CASE
                   WHEN account.gender IN ('female', '여성') THEN 'female'
                   WHEN account.gender IN ('male', '남성') THEN 'male'
                   ELSE 'unknown'
               END AS gender,
               CASE
                   WHEN account.birthyear IS NULL OR account.birthyear !~ '^[0-9]{4}$' THEN 'unknown'
                   WHEN v_year - account.birthyear::INTEGER + 1 < 20 THEN '10s'
                   WHEN v_year - account.birthyear::INTEGER + 1 < 25 THEN '20_24'
                   WHEN v_year - account.birthyear::INTEGER + 1 < 30 THEN '25_29'
                   WHEN v_year - account.birthyear::INTEGER + 1 < 35 THEN '30_34'
                   WHEN v_year - account.birthyear::INTEGER + 1 < 40 THEN '35_39'
                   ELSE '40_plus'
               END AS age_band,
               COALESCE(account.signup_attribution_label, 'unknown') AS source,
               paid_orders.user_id IS NOT NULL AS paid,
               COALESCE(paid_orders.refunded_or_cancelled, FALSE) AS refunded_or_cancelled,
               (account.created_at AT TIME ZONE v_tz)::DATE AS signup_day
        FROM public.users AS account
        LEFT JOIN paid_orders_by_user AS paid_orders ON paid_orders.user_id = account.id
        WHERE NOT EXISTS (
            SELECT 1 FROM public.cherry_members AS member
            WHERE member.user_id = account.id AND member.signed_up_via_cherry
              AND NOT EXISTS (SELECT 1 FROM public.analysis_preflights AS preflight WHERE preflight.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.analysis_requests AS request WHERE request.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.earlybird_orders AS orders WHERE orders.user_id = account.id)
        )
    ), days AS (
        SELECT series.day::DATE AS day
        FROM pg_catalog.generate_series(v_today - (p_days - 1), v_today, INTERVAL '1 day') AS series(day)
    )
    SELECT pg_catalog.jsonb_build_object(
        'total', (SELECT pg_catalog.count(*) FROM base),
        'paidUsers', (SELECT pg_catalog.count(*) FILTER (WHERE paid) FROM base),
        'refundedOrCancelledUsers', (SELECT pg_catalog.count(*) FILTER (WHERE refunded_or_cancelled) FROM base),
        'byGenderAge', (
            SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'gender', grouped.gender, 'ageBand', grouped.age_band, 'users', grouped.users, 'paidUsers', grouped.paid_users
            ) ORDER BY grouped.age_band, grouped.gender), '[]'::JSONB)
            FROM (
                SELECT gender, age_band, pg_catalog.count(*) AS users, pg_catalog.count(*) FILTER (WHERE paid) AS paid_users
                FROM base GROUP BY gender, age_band
            ) AS grouped
        ),
        'bySource', (
            SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'source', grouped.source, 'users', grouped.users, 'paidUsers', grouped.paid_users
            ) ORDER BY grouped.users DESC), '[]'::JSONB)
            FROM (
                SELECT source, pg_catalog.count(*) AS users, pg_catalog.count(*) FILTER (WHERE paid) AS paid_users
                FROM base GROUP BY source
            ) AS grouped
        ),
        'daily', (
            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'day', days.day,
                'signups', (SELECT pg_catalog.count(*) FROM base WHERE base.signup_day = days.day)
            ) ORDER BY days.day)
            FROM days
        )
    ) INTO v_result;
    RETURN v_result;
END;
$$;

COMMIT;
