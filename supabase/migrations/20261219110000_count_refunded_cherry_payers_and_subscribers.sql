-- Cherry 개요 (owner, 2026-12-19): 결제자 and the conversion rate count everyone who paid, refunded or not, and a new card
-- shows the paid subscriptions running now (at most one a member) with those that will not renew. A full refund used to
-- be left out, which also hid zeroed test payments; operators and the members allowed to pay as a test (테스트 결제 허용)
-- are now left out by account instead.
begin;
set local lock_timeout = '5s';

create or replace function public.load_admin_cherry_overview(p_now timestamptz, p_conversion_since timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
    with calendar as (
        select (p_now at time zone 'Asia/Seoul')::date as today,
               date_trunc('week', p_now at time zone 'Asia/Seoul')::date as monday
    ), periods as (
        select 'daily' as unit, today - n as start_day, today - n + 1 as end_day
        from calendar cross join generate_series(0, 13) n
        union all
        select 'weekly', monday - n * 7, monday - n * 7 + 7
        from calendar cross join generate_series(0, 7) n
    ), bounds as (
        select min(start_day)::timestamp at time zone 'Asia/Seoul' as start_at from periods
    ), payments as (
        select p.user_id, p.paid_at, (p.paid_at at time zone 'Asia/Seoul')::date as day
        from public.cherry_payments p
        join public.users u on u.id = p.user_id and u.account_class = 'production' and u.traffic_class = 'external'
        where p.granted and p.status in ('paid', 'partially_refunded', 'refunded') and p.amount_krw > 0
          and not exists (select 1 from public.cherry_settings t where p.user_id = any (t.tester_user_ids))
          and p.paid_at between least((select start_at from bounds), p_conversion_since) and p_now
    ), spend as (
        select (r.created_at at time zone 'Asia/Seoul')::date as day,
               coalesce(r.estimated_cost_usd, 0) as usage_usd,
               coalesce(r.estimated_cost_usd, r.max_charge_usd) as upper_usd,
               0::numeric as ai_usd, r.estimated_cost_usd is null as unsettled
        from public.cherry_provider_runs r
        where r.created_at between (select start_at from bounds) and p_now and r.status <> 'rejected'
        union all
        select (v.created_at at time zone 'Asia/Seoul')::date, coalesce(v.actual_cost_usd, 0),
               coalesce(v.actual_cost_usd, v.estimated_cost_usd), coalesce(v.actual_cost_usd, 0),
               v.actual_cost_usd is null
        from public.vertex_ai_budget_reservations v
        where v.created_at between (select start_at from bounds) and p_now and v.state <> 'cancelled'
          and v.run_id like 'cherry:event:%'
    ), costs_by_day as (
        select day, sum(usage_usd) usage_usd, sum(upper_usd) upper_usd,
               sum(ai_usd) ai_usd, count(*) filter (where unsettled) unsettled
        from spend group by day
    ), buckets as (
        select b.unit, b.start_day, jsonb_build_object(
            'start', b.start_day, 'payers', (select count(distinct p.user_id) from payments p
                where p.day >= b.start_day and p.day < b.end_day),
            'basicPayers', 0, 'standardPayers', 0, 'preflightCostUsd', 0,
            'knownCostUsd', coalesce(sum(c.usage_usd), 0), 'conservativeCostUsd', coalesce(sum(c.upper_usd), 0),
            'analysisCostUsd', coalesce(sum(c.usage_usd - c.ai_usd), 0), 'aiCostUsd', coalesce(sum(c.ai_usd), 0),
            'unsettledCalls', coalesce(sum(c.unsettled), 0)
        ) as bucket
        from periods b left join costs_by_day c on c.day >= b.start_day and c.day < b.end_day
        group by b.unit, b.start_day, b.end_day
    )
    select jsonb_build_object(
        'signups', (select jsonb_build_object(
            'total', count(*),
            'today', count(*) filter (where m.joined_at >= (c.today::timestamp at time zone 'Asia/Seoul')),
            'last7Days', count(*) filter (where m.joined_at >= ((c.today - 6)::timestamp at time zone 'Asia/Seoul'))
        ) from public.cherry_members m cross join calendar c where m.signed_up_via_cherry and m.joined_at <= p_now),
        'subscribers', (select jsonb_build_object(
            'total', count(*), 'canceling', count(*) filter (where s.cancel_at_period_end)
        ) from public.cherry_subscriptions s
            join public.users u on u.id = s.user_id and u.account_class = 'production' and u.traffic_class = 'external'
            where s.status in ('preparing', 'active', 'paused', 'past_due') and s.payment_provider <> 'grant'
                and not exists (select 1 from public.cherry_settings t where s.user_id = any (t.tester_user_ids))),
        'payersSinceConversion', (select count(distinct user_id) from payments where paid_at >= p_conversion_since),
        'daily', jsonb_agg(bucket order by start_day) filter (where unit = 'daily'),
        'weekly', jsonb_agg(bucket order by start_day) filter (where unit = 'weekly')
    ) from buckets;
$$;
revoke all on function public.load_admin_cherry_overview(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.load_admin_cherry_overview(timestamptz, timestamptz) to service_role;
commit;
