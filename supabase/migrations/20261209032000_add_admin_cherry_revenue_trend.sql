-- Cherry console overview: a revenue (매출) trend beside the visitor, payer and cost charts, shaped like
-- load_admin_analyzer_revenue_trend ({since, totalKrw, daily, weekly}) so the console reads both the same way.
-- Revenue is what the records console calls 순매출: granted payments, amount_krw - refunded_krw, on the KST day the
-- payment was made. A zeroed payment (refunded_krw = amount_krw, e.g. the owner's test) adds 0; a payment under review
-- or never paid is not granted. Read-only and operator-only; nothing else changes.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

create or replace function public.load_admin_cherry_revenue_trend(p_now timestamptz)
returns jsonb
language sql stable strict security definer set search_path = '' as $$
    with bounds as (
        -- Cherry opened on 12/1; days before it have no revenue to show.
        select date '2026-12-01' as since,
               (p_now at time zone 'Asia/Seoul')::date as today,
               pg_catalog.date_trunc('week', p_now at time zone 'Asia/Seoul')::date as this_week
    ), paid_by_day as (
        select (payment.paid_at at time zone 'Asia/Seoul')::date as paid_day,
               pg_catalog.sum(payment.amount_krw - payment.refunded_krw) as amount_krw
        from public.cherry_payments as payment
        cross join bounds
        where payment.granted
          and payment.paid_at >= bounds.since::timestamp at time zone 'Asia/Seoul'
          and payment.paid_at <= p_now
        group by 1
    ), paid_by_week as (
        select pg_catalog.date_trunc('week', paid_day::timestamp)::date as paid_week,
               pg_catalog.sum(amount_krw) as amount_krw
        from paid_by_day
        group by 1
    )
    select pg_catalog.jsonb_build_object(
        'since', bounds.since,
        'totalKrw', (select coalesce(pg_catalog.sum(amount_krw), 0) from paid_by_day),
        'daily', (
            select coalesce(pg_catalog.jsonb_object_agg(bounds.today - series.days, coalesce(paid.amount_krw, 0)), '{}'::jsonb)
            from pg_catalog.generate_series(0, 13) as series(days)
            left join paid_by_day as paid on paid.paid_day = bounds.today - series.days
            where bounds.today - series.days >= bounds.since
        ),
        'weekly', (
            select coalesce(pg_catalog.jsonb_object_agg(bounds.this_week - series.weeks * 7, coalesce(paid.amount_krw, 0)), '{}'::jsonb)
            from pg_catalog.generate_series(0, 7) as series(weeks)
            left join paid_by_week as paid on paid.paid_week = bounds.this_week - series.weeks * 7
            where bounds.this_week - series.weeks * 7 + 6 >= bounds.since and bounds.today >= bounds.since
        )
    )
    from bounds;
$$;

revoke all on function public.load_admin_cherry_revenue_trend(timestamptz) from public, anon, authenticated;
grant execute on function public.load_admin_cherry_revenue_trend(timestamptz) to service_role;
