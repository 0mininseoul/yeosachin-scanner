BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.load_admin_console_overview(
    p_now TIMESTAMPTZ,
    p_conversion_since TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_tz CONSTANT TEXT := 'Asia/Seoul';
    v_today DATE;
    v_week DATE;
    v_daily_from DATE;
    v_weekly_from DATE;
    v_from_ts TIMESTAMPTZ;
    v_result JSONB;
BEGIN
    IF p_now IS NULL OR p_conversion_since IS NULL OR p_conversion_since > p_now THEN
        RAISE EXCEPTION 'ADMIN_CONSOLE_OVERVIEW_INVALID';
    END IF;
    v_today := (p_now AT TIME ZONE v_tz)::DATE;
    v_week := pg_catalog.date_trunc('week', p_now AT TIME ZONE v_tz)::DATE;
    v_daily_from := v_today - 13;
    v_weekly_from := v_week - 49;
    v_from_ts := LEAST(v_weekly_from, v_daily_from)::TIMESTAMP AT TIME ZONE v_tz;

    -- Use the same analyzer signup population for the header and both trend windows.
    WITH signup_accounts AS (
        SELECT account.created_at, (account.created_at AT TIME ZONE v_tz)::DATE AS signup_day
        FROM public.users AS account
        WHERE NOT EXISTS (
            SELECT 1 FROM public.cherry_members AS member
            WHERE member.user_id = account.id AND member.signed_up_via_cherry
              AND NOT EXISTS (SELECT 1 FROM public.analysis_preflights AS preflight WHERE preflight.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.analysis_requests AS request WHERE request.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.earlybird_orders AS orders WHERE orders.user_id = account.id)
        )
    ), signup_days AS (
        SELECT signup_day, pg_catalog.count(*) AS signups
        FROM signup_accounts
        WHERE created_at >= v_from_ts AND created_at <= p_now
        GROUP BY signup_day
    ), paid_orders AS (
        SELECT orders.user_id,
               orders.plan_id,
               (orders.paid_at AT TIME ZONE v_tz)::DATE AS paid_day
        FROM public.earlybird_orders AS orders
        WHERE orders.paid_at >= v_from_ts
          AND orders.paid_at <= p_now
          -- Count recorded charges on their original payment date, even after reversal.
          AND orders.payment_id IS NOT NULL
          AND orders.actual_amount_krw > 0
          AND orders.status IN (
              'paid', 'analysis_in_progress', 'completed',
              'refund_pending', 'refunded', 'overflow_refund_required', 'cancelled'
          )
          AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
    ), spend AS (
        SELECT (run.reserved_at AT TIME ZONE v_tz)::DATE AS spend_day,
               'preflight'::TEXT AS source,
               run.status = 'resolved_identity_drift' AS apify_estimate,
               CASE
                   WHEN run.status = 'resolved_no_run' THEN 0::NUMERIC
                   WHEN run.usage_reconciled_at IS NOT NULL AND run.actual_usage_usd IS NOT NULL
                       THEN run.actual_usage_usd
                   ELSE 0::NUMERIC
               END AS known_usd,
               CASE
                   WHEN run.status = 'resolved_no_run' THEN 0::NUMERIC
                   WHEN run.usage_reconciled_at IS NOT NULL AND run.actual_usage_usd IS NOT NULL
                       THEN run.actual_usage_usd
                   ELSE run.max_charge_usd
               END AS conservative_usd,
               (run.status <> 'resolved_no_run'
                AND (run.usage_reconciled_at IS NULL OR run.actual_usage_usd IS NULL)) AS unsettled
        FROM public.analysis_preflight_provider_runs AS run
        WHERE run.reserved_at >= v_from_ts
          AND run.reserved_at <= p_now
        UNION ALL
        SELECT (run.reserved_at AT TIME ZONE v_tz)::DATE,
               'analysis'::TEXT,
               run.manual_resolution_kind IS NOT NULL,
               CASE
                   WHEN run.usage_reconciled_at IS NOT NULL AND run.actual_usage_usd IS NOT NULL
                       THEN run.actual_usage_usd
                   ELSE 0::NUMERIC
               END,
               CASE
                   WHEN run.usage_reconciled_at IS NOT NULL AND run.actual_usage_usd IS NOT NULL
                       THEN run.actual_usage_usd
                   ELSE run.max_charge_usd
               END,
               (run.usage_reconciled_at IS NULL OR run.actual_usage_usd IS NULL)
        FROM public.analysis_v2_provider_runs AS run
        WHERE run.reserved_at >= v_from_ts
          AND run.reserved_at <= p_now
        UNION ALL
        SELECT (attempt.created_at AT TIME ZONE v_tz)::DATE,
               'ai'::TEXT,
               FALSE,
               CASE
                   WHEN attempt.status IN ('rejected', 'rate_limited') THEN 0::NUMERIC
                   ELSE COALESCE(attempt.metered_estimated_cost_usd, 0::NUMERIC)
               END,
               CASE
                   WHEN attempt.status IN ('rejected', 'rate_limited') THEN 0::NUMERIC
                   ELSE COALESCE(attempt.metered_estimated_cost_usd, attempt.estimated_cost_usd, 0::NUMERIC)
               END,
               (attempt.status NOT IN ('rejected', 'rate_limited')
                AND attempt.metered_estimated_cost_usd IS NULL)
        FROM public.analysis_v2_ai_attempts AS attempt
        WHERE attempt.created_at >= v_from_ts
          AND attempt.created_at <= p_now
    ), daily_spend AS (
        SELECT spend.spend_day,
               pg_catalog.sum(spend.known_usd) AS known_usd,
               pg_catalog.sum(spend.conservative_usd) AS conservative_usd,
               pg_catalog.sum(spend.conservative_usd) FILTER (WHERE spend.source IN ('preflight', 'analysis')) AS apify_conservative_usd,
               pg_catalog.sum(spend.known_usd) FILTER (WHERE spend.source IN ('preflight', 'analysis') AND NOT spend.apify_estimate) AS apify_known_usd,
               pg_catalog.sum(spend.known_usd) FILTER (WHERE spend.source = 'preflight') AS preflight_usd,
               pg_catalog.sum(spend.known_usd) FILTER (WHERE spend.source = 'analysis') AS analysis_usd,
               pg_catalog.sum(spend.known_usd) FILTER (WHERE spend.source = 'ai') AS ai_usd,
               pg_catalog.count(*) FILTER (WHERE spend.unsettled) AS unsettled_calls
        FROM spend
        GROUP BY spend.spend_day
    ), daily_paid AS (
        SELECT paid.paid_day,
               pg_catalog.count(DISTINCT paid.user_id) AS payers,
               pg_catalog.count(DISTINCT paid.user_id) FILTER (WHERE paid.plan_id = 'basic') AS basic_payers,
               pg_catalog.count(DISTINCT paid.user_id) FILTER (WHERE paid.plan_id <> 'basic') AS standard_payers,
               pg_catalog.count(DISTINCT paid.user_id) FILTER (WHERE paid.plan_id = 'standard') AS standard_only_payers,
               pg_catalog.count(DISTINCT paid.user_id) FILTER (WHERE paid.plan_id = 'plus') AS plus_payers
        FROM paid_orders AS paid
        GROUP BY paid.paid_day
    ), days AS (
        SELECT series.day::DATE AS day
        FROM pg_catalog.generate_series(v_daily_from, v_today, INTERVAL '1 day') AS series(day)
    ), weeks AS (
        SELECT series.week::DATE AS week
        FROM pg_catalog.generate_series(v_weekly_from, v_week, INTERVAL '7 days') AS series(week)
    ), daily AS (
        SELECT days.day AS start,
               COALESCE(paid.payers, 0) AS payers,
               COALESCE(paid.basic_payers, 0) AS basic_payers,
               COALESCE(paid.standard_payers, 0) AS standard_payers,
               COALESCE(paid.standard_only_payers, 0) AS standard_only_payers,
               COALESCE(paid.plus_payers, 0) AS plus_payers,
               COALESCE(cost.known_usd, 0) AS known_usd,
               COALESCE(cost.conservative_usd, 0) AS conservative_usd,
               COALESCE(cost.apify_conservative_usd, 0) AS apify_conservative_usd,
               COALESCE(cost.apify_known_usd, 0) AS apify_known_usd,
               COALESCE(cost.preflight_usd, 0) AS preflight_usd,
               COALESCE(cost.analysis_usd, 0) AS analysis_usd,
               COALESCE(cost.ai_usd, 0) AS ai_usd,
               COALESCE(cost.unsettled_calls, 0) AS unsettled_calls
        FROM days
        LEFT JOIN daily_paid AS paid ON paid.paid_day = days.day
        LEFT JOIN daily_spend AS cost ON cost.spend_day = days.day
    ), weekly AS (
        SELECT weeks.week AS start,
               (SELECT pg_catalog.count(DISTINCT paid.user_id) FROM paid_orders AS paid
                WHERE paid.paid_day >= weeks.week AND paid.paid_day < weeks.week + 7) AS payers,
               (SELECT pg_catalog.count(DISTINCT paid.user_id) FROM paid_orders AS paid
                WHERE paid.paid_day >= weeks.week AND paid.paid_day < weeks.week + 7
                  AND paid.plan_id = 'basic') AS basic_payers,
               (SELECT pg_catalog.count(DISTINCT paid.user_id) FROM paid_orders AS paid
                WHERE paid.paid_day >= weeks.week AND paid.paid_day < weeks.week + 7
                  AND paid.plan_id <> 'basic') AS standard_payers,
               (SELECT pg_catalog.count(DISTINCT paid.user_id) FROM paid_orders AS paid
                WHERE paid.paid_day >= weeks.week AND paid.paid_day < weeks.week + 7
                  AND paid.plan_id = 'standard') AS standard_only_payers,
               (SELECT pg_catalog.count(DISTINCT paid.user_id) FROM paid_orders AS paid
                WHERE paid.paid_day >= weeks.week AND paid.paid_day < weeks.week + 7
                  AND paid.plan_id = 'plus') AS plus_payers,
               COALESCE(pg_catalog.sum(cost.known_usd), 0) AS known_usd,
               COALESCE(pg_catalog.sum(cost.conservative_usd), 0) AS conservative_usd,
               COALESCE(pg_catalog.sum(cost.apify_conservative_usd), 0) AS apify_conservative_usd,
               COALESCE(pg_catalog.sum(cost.apify_known_usd), 0) AS apify_known_usd,
               COALESCE(pg_catalog.sum(cost.preflight_usd), 0) AS preflight_usd,
               COALESCE(pg_catalog.sum(cost.analysis_usd), 0) AS analysis_usd,
               COALESCE(pg_catalog.sum(cost.ai_usd), 0) AS ai_usd,
               COALESCE(pg_catalog.sum(cost.unsettled_calls), 0) AS unsettled_calls
        FROM weeks
        LEFT JOIN daily_spend AS cost
            ON cost.spend_day >= weeks.week AND cost.spend_day < weeks.week + 7
        GROUP BY weeks.week
    )
    SELECT pg_catalog.jsonb_build_object(
        'signups', (
            SELECT pg_catalog.jsonb_build_object(
                'total', pg_catalog.count(*),
                'today', pg_catalog.count(*) FILTER (WHERE account.signup_day = v_today AND account.created_at <= p_now),
                'last7Days', pg_catalog.count(*) FILTER (WHERE account.signup_day > v_today - 7 AND account.created_at <= p_now)
            )
            FROM signup_accounts AS account
        ),
        'payersSinceConversion', (
            SELECT pg_catalog.count(DISTINCT orders.user_id)
            FROM public.earlybird_orders AS orders
            WHERE orders.paid_at >= p_conversion_since
              AND orders.paid_at <= p_now
              -- Count recorded charges on their original payment date, even after reversal.
              AND orders.payment_id IS NOT NULL
              AND orders.actual_amount_krw > 0
              AND orders.status IN (
                  'paid', 'analysis_in_progress', 'completed',
                  'refund_pending', 'refunded', 'overflow_refund_required', 'cancelled'
              )
              AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
        ),
        'daily', (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'start', daily.start, 'payers', daily.payers,
            'signups', COALESCE((SELECT signups FROM signup_days WHERE signup_day = daily.start), 0),
            'basicPayers', daily.basic_payers, 'standardPayers', daily.standard_payers,
            'standardOnlyPayers', daily.standard_only_payers, 'plusPayers', daily.plus_payers,
            'knownCostUsd', daily.known_usd, 'conservativeCostUsd', daily.conservative_usd,
            'apifyConservativeCostUsd', daily.apify_conservative_usd,
            'apifyKnownCostUsd', daily.apify_known_usd,
            'preflightCostUsd', daily.preflight_usd, 'analysisCostUsd', daily.analysis_usd,
            'aiCostUsd', daily.ai_usd, 'unsettledCalls', daily.unsettled_calls
        ) ORDER BY daily.start) FROM daily),
        'weekly', (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'start', weekly.start, 'payers', weekly.payers,
            'signups', COALESCE((SELECT pg_catalog.sum(signups) FROM signup_days
                WHERE signup_day >= weekly.start AND signup_day < weekly.start + 7), 0),
            'basicPayers', weekly.basic_payers, 'standardPayers', weekly.standard_payers,
            'standardOnlyPayers', weekly.standard_only_payers, 'plusPayers', weekly.plus_payers,
            'knownCostUsd', weekly.known_usd, 'conservativeCostUsd', weekly.conservative_usd,
            'apifyConservativeCostUsd', weekly.apify_conservative_usd,
            'apifyKnownCostUsd', weekly.apify_known_usd,
            'preflightCostUsd', weekly.preflight_usd, 'analysisCostUsd', weekly.analysis_usd,
            'aiCostUsd', weekly.ai_usd, 'unsettledCalls', weekly.unsettled_calls
        ) ORDER BY weekly.start) FROM weekly)
    )
    INTO v_result;
    RETURN v_result;
END;
$$;

COMMIT;
