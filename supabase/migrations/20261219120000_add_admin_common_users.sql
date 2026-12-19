-- Console 공통 '유저' menu: one people list and one set of numbers for both services.
-- * 판독기 유저: every account except Cherry-only ones (made through Cherry, never used the analyzer) - the
--   analyzer console's existing rule. 체리 유저: cherry_members. 전체: their union, which is every account.
-- * admin_user_memos: operator notes on a person, shared by both consoles.
-- * analyzer_user_visits: the last analyzer page visit, written by note_analyzer_visit() from the request proxy and
--   backfilled once from what is already recorded.
-- Read functions are operator-only (service_role); nothing that exists changes.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '2min';

-- ---------- operator memos ----------
create table public.admin_user_memos (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references public.users (id) on delete cascade,
    author_id uuid references public.users (id) on delete set null,
    body text not null check (pg_catalog.char_length(body) between 1 and 1000 and pg_catalog.btrim(body) <> ''),
    created_at timestamptz not null default pg_catalog.now()
);
create index admin_user_memos_user_idx on public.admin_user_memos (user_id, created_at desc);
alter table public.admin_user_memos enable row level security;
revoke all on table public.admin_user_memos from public, anon, authenticated, service_role;
grant select, insert, delete on table public.admin_user_memos to service_role;

-- ---------- last analyzer visit ----------
create table public.analyzer_user_visits (
    user_id uuid primary key references public.users (id) on delete cascade,
    last_seen_at timestamptz not null
);
alter table public.analyzer_user_visits enable row level security;
revoke all on table public.analyzer_user_visits from public, anon, authenticated, service_role;
grant select on table public.analyzer_user_visits to service_role;

-- Until now no analyzer visit was recorded. Start every analyzer member at the latest time we know they were there:
-- signup, an analysis input, a preflight, a request or an order, and their last sign-in unless they are a Cherry
-- member too (a Cherry member's last sign-in may have been on Cherry).
insert into public.analyzer_user_visits (user_id, last_seen_at)
select account.id, seen.at
from public.users as account
left join public.cherry_members as member on member.user_id = account.id
left join auth.users as auth_user on auth_user.id = account.id
cross join lateral (
    select least(pg_catalog.now(), greatest(
        account.created_at,
        case when member.user_id is null then auth_user.last_sign_in_at end,
        (select pg_catalog.max(lead.created_at) from public.landing_leads as lead where lead.auth_user_id = account.id),
        (select pg_catalog.max(preflight.created_at) from public.analysis_preflights as preflight where preflight.user_id = account.id),
        (select pg_catalog.max(request.created_at) from public.analysis_requests as request where request.user_id = account.id),
        (select pg_catalog.max(greatest(orders.created_at, orders.paid_at)) from public.earlybird_orders as orders where orders.user_id = account.id)
    )) as at
) as seen
where seen.at is not null
  and not (
      coalesce(member.signed_up_via_cherry, false)
      and not exists (select 1 from public.analysis_preflights as preflight where preflight.user_id = account.id)
      and not exists (select 1 from public.analysis_requests as request where request.user_id = account.id)
      and not exists (select 1 from public.earlybird_orders as orders where orders.user_id = account.id)
  );

-- The signed-in member's own visit; at most one write per 10 minutes. Called from the request proxy with the
-- member's session, so it can only ever touch the caller's row.
create function public.note_analyzer_visit() returns void
language sql volatile security definer set search_path = '' as $$
    insert into public.analyzer_user_visits as visit (user_id, last_seen_at)
    select account.id, pg_catalog.now()
    from public.users as account
    where account.id = (select auth.uid())
    on conflict (user_id) do update set last_seen_at = excluded.last_seen_at
    where visit.last_seen_at < excluded.last_seen_at - interval '10 minutes';
$$;
revoke all on function public.note_analyzer_visit() from public, anon, authenticated, service_role;
grant execute on function public.note_analyzer_visit() to authenticated;

-- ---------- numbers for the 통계 tab ----------
-- 결제 유저: 판독기 = a real paid order, refunds and cancellations included (admin_user_paid_orders, the analyzer
-- console's rule); 체리 = a granted payment above 0원, refunds included, by the Cherry 개요's 결제자 rule
-- (load_admin_cherry_overview, 20261219110000): production external accounts only, testers (테스트 결제 허용) left out.
-- 결제 추이 counts a person once, on the day of
-- their first payment (전체: the earlier of the two). 매출 = paid minus refunded, on the KST day of the payment, the
-- same as load_admin_analyzer_revenue_trend and load_admin_cherry_revenue_trend.
create function public.load_admin_common_user_stats(p_now timestamptz, p_days integer)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
    v_tz constant text := 'Asia/Seoul';
    v_today date;
    v_since timestamptz;
    v_result jsonb;
begin
    if p_now is null or p_days is null or p_days not between 7 and 120 then
        raise exception 'ADMIN_COMMON_USER_STATS_INVALID';
    end if;
    v_today := (p_now at time zone v_tz)::date;
    v_since := (v_today - (p_days - 1))::timestamp at time zone v_tz;

    with analyzer_paid as (
        select o.user_id, pg_catalog.min(o.paid_at) as first_paid_at,
               pg_catalog.bool_or(o.status in ('refunded', 'cancelled') or o.partially_refunded) as reversed
        from public.admin_user_paid_orders as o
        where o.paid_at <= p_now
        group by o.user_id
    ), cherry_paid as (
        select payment.user_id, pg_catalog.min(payment.paid_at) as first_paid_at,
               pg_catalog.bool_or(payment.refunded_krw > 0 or payment.status in ('refunded', 'partially_refunded')) as refunded
        from public.cherry_payments as payment
        join public.users as payer on payer.id = payment.user_id
            and payer.account_class = 'production' and payer.traffic_class = 'external'
        where payment.granted and payment.status in ('paid', 'partially_refunded', 'refunded') and payment.amount_krw > 0
          and payment.paid_at is not null and payment.paid_at <= p_now
          and not exists (select 1 from public.cherry_settings as settings where payment.user_id = any (settings.tester_user_ids))
        group by payment.user_id
    ), cherry_live as (
        select subscription.user_id,
               pg_catalog.bool_or(not subscription.cancel_at_period_end) as uncancelled,
               pg_catalog.bool_or(subscription.cancel_at_period_end) as cancel_scheduled
        from public.cherry_subscriptions as subscription
        where subscription.first_paid_at is not null
          and subscription.payment_provider <> 'grant'
          and subscription.status in ('preparing', 'active', 'paused', 'past_due')
        group by subscription.user_id
    ), people as (
        select account.id,
               account.created_at,
               member.joined_at,
               member.user_id is not null as in_cherry,
               not (
                   coalesce(member.signed_up_via_cherry, false)
                   and not exists (select 1 from public.analysis_preflights as preflight where preflight.user_id = account.id)
                   and not exists (select 1 from public.analysis_requests as request where request.user_id = account.id)
                   and not exists (select 1 from public.earlybird_orders as orders where orders.user_id = account.id)
               ) as in_analyzer,
               case
                   when coalesce(nullif(account.gender, ''), retained.gender) in ('female', '여성') then 'female'
                   when coalesce(nullif(account.gender, ''), retained.gender) in ('male', '남성') then 'male'
                   else 'unknown'
               end as gender,
               case when coalesce(nullif(account.birthyear, ''), retained.birthyear) ~ '^[0-9]{4}$'
                   then coalesce(nullif(account.birthyear, ''), retained.birthyear) end as birthyear,
               analyzer_paid.first_paid_at as analyzer_first_paid_at,
               coalesce(analyzer_paid.reversed, false) as analyzer_reversed,
               case when member.user_id is not null then cherry_paid.first_paid_at end as cherry_first_paid_at,
               member.user_id is not null and coalesce(cherry_paid.refunded, false) as cherry_refunded,
               member.user_id is not null and cherry_paid.user_id is not null
                   and coalesce(cherry_live.uncancelled, false) as cherry_active,
               member.user_id is not null and cherry_paid.user_id is not null
                   and coalesce(cherry_live.cancel_scheduled, false) and not coalesce(cherry_live.uncancelled, false) as cherry_cancel_scheduled
        from public.users as account
        left join public.cherry_members as member on member.user_id = account.id
        left join public.admin_retained_withdrawal_demographics as retained on retained.account_id = account.id
        left join analyzer_paid on analyzer_paid.user_id = account.id
        left join cherry_paid on cherry_paid.user_id = account.id
        left join cherry_live on cherry_live.user_id = account.id
    ), days as (
        select (v_today - offsets.days)::date as day
        from pg_catalog.generate_series(p_days - 1, 0, -1) as offsets(days)
    ), signups_by_day as (
        select (created_at at time zone v_tz)::date as day,
               pg_catalog.count(*) as all_count,
               pg_catalog.count(*) filter (where in_analyzer) as analyzer_count
        from people where created_at >= v_since group by 1
    ), cherry_signups_by_day as (
        select (joined_at at time zone v_tz)::date as day, pg_catalog.count(*) as cherry_count
        from people where in_cherry and joined_at >= v_since group by 1
    ), payers_by_day as (
        select firsts.day,
               pg_catalog.sum(firsts.all_count) as all_count,
               pg_catalog.sum(firsts.analyzer_count) as analyzer_count,
               pg_catalog.sum(firsts.cherry_count) as cherry_count
        from (
            select (least(analyzer_first_paid_at, cherry_first_paid_at) at time zone v_tz)::date as day,
                   1 as all_count, 0 as analyzer_count, 0 as cherry_count
            from people where least(analyzer_first_paid_at, cherry_first_paid_at) >= v_since
            union all
            select (analyzer_first_paid_at at time zone v_tz)::date, 0, 1, 0 from people where analyzer_first_paid_at >= v_since
            union all
            select (cherry_first_paid_at at time zone v_tz)::date, 0, 0, 1 from people where cherry_first_paid_at >= v_since
        ) as firsts
        group by firsts.day
    ), analyzer_revenue_by_day as (
        select (orders.paid_at at time zone v_tz)::date as day,
               pg_catalog.sum(greatest(0, orders.actual_amount_krw - coalesce(refunds.amount_krw, 0))) as amount_krw
        from public.earlybird_orders as orders
        left join lateral (
            select pg_catalog.sum(event.refund_amount_krw) as amount_krw
            from public.earlybird_webhook_events as event
            where event.order_id = orders.id
              and event.payment_id = orders.payment_id
              and event.disposition = 'partial_refund_recorded'
              and event.refunded_at <= p_now
        ) as refunds on true
        where orders.paid_at >= v_since
          and orders.paid_at <= p_now
          and orders.payment_id is not null
          and orders.actual_amount_krw > 0
          and orders.status in ('paid', 'analysis_in_progress', 'completed')
          and public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
        group by 1
    ), cherry_revenue_by_day as (
        select (payment.paid_at at time zone v_tz)::date as day,
               pg_catalog.sum(payment.amount_krw - payment.refunded_krw) as amount_krw
        from public.cherry_payments as payment
        where payment.granted and payment.paid_at >= v_since and payment.paid_at <= p_now
        group by 1
    )
    select pg_catalog.jsonb_build_object(
        'totals', (
            select pg_catalog.jsonb_build_object(
                'all', pg_catalog.jsonb_build_object(
                    'signups', pg_catalog.count(*),
                    'payers', pg_catalog.count(*) filter (where analyzer_first_paid_at is not null or cherry_first_paid_at is not null)
                ),
                'yeosachin', pg_catalog.jsonb_build_object(
                    'signups', pg_catalog.count(*) filter (where in_analyzer),
                    'payers', pg_catalog.count(*) filter (where analyzer_first_paid_at is not null),
                    'reversedPayers', pg_catalog.count(*) filter (where analyzer_reversed)
                ),
                'cherry', pg_catalog.jsonb_build_object(
                    'signups', pg_catalog.count(*) filter (where in_cherry),
                    'payers', pg_catalog.count(*) filter (where cherry_first_paid_at is not null),
                    'activePayers', pg_catalog.count(*) filter (where cherry_active),
                    'cancelScheduledPayers', pg_catalog.count(*) filter (where cherry_cancel_scheduled),
                    'refundedPayers', pg_catalog.count(*) filter (where cherry_refunded)
                ),
                'overlap', pg_catalog.jsonb_build_object(
                    'signups', pg_catalog.count(*) filter (where in_analyzer and in_cherry),
                    'payers', pg_catalog.count(*) filter (where analyzer_first_paid_at is not null and cherry_first_paid_at is not null)
                )
            )
            from people
        ),
        'daily', (
            select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'day', days.day,
                'signups', pg_catalog.jsonb_build_object(
                    'all', coalesce(signups.all_count, 0),
                    'yeosachin', coalesce(signups.analyzer_count, 0),
                    'cherry', coalesce(cherry_signups.cherry_count, 0)
                ),
                'payers', pg_catalog.jsonb_build_object(
                    'all', coalesce(payers.all_count, 0),
                    'yeosachin', coalesce(payers.analyzer_count, 0),
                    'cherry', coalesce(payers.cherry_count, 0)
                ),
                'revenue', pg_catalog.jsonb_build_object(
                    'yeosachin', coalesce(analyzer_revenue.amount_krw, 0),
                    'cherry', coalesce(cherry_revenue.amount_krw, 0)
                )
            ) order by days.day)
            from days
            left join signups_by_day as signups on signups.day = days.day
            left join cherry_signups_by_day as cherry_signups on cherry_signups.day = days.day
            left join payers_by_day as payers on payers.day = days.day
            left join analyzer_revenue_by_day as analyzer_revenue on analyzer_revenue.day = days.day
            left join cherry_revenue_by_day as cherry_revenue on cherry_revenue.day = days.day
        ),
        'distribution', (
            select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'service', grouped.service, 'gender', grouped.gender, 'birthyear', grouped.birthyear,
                'signups', grouped.signups, 'payers', grouped.payers
            ) order by grouped.service, grouped.birthyear nulls last, grouped.gender), '[]'::jsonb)
            from (
                select 'yeosachin' as service, gender, birthyear, pg_catalog.count(*) as signups,
                       pg_catalog.count(*) filter (where analyzer_first_paid_at is not null) as payers
                from people where in_analyzer group by gender, birthyear
                union all
                select 'cherry', gender, birthyear, pg_catalog.count(*),
                       pg_catalog.count(*) filter (where cherry_first_paid_at is not null)
                from people where in_cherry group by gender, birthyear
            ) as grouped
        )
    ) into v_result;
    return v_result;
end;
$$;
revoke all on function public.load_admin_common_user_stats(timestamptz, integer) from public, anon, authenticated, service_role;
grant execute on function public.load_admin_common_user_stats(timestamptz, integer) to service_role;

-- ---------- one page of the DB tab ----------
-- p_scope: 'yeosachin' (가입 = account created), 'cherry' (가입 = first Cherry visit) or 'all' (the later of the two,
-- so a new Cherry join of an old analyzer member comes up first). Keyset paging on (that time, id), newest first.
create function public.load_admin_common_users(
    p_scope text,
    p_user_id uuid,
    p_search text,
    p_withdrawn_only boolean,
    p_cursor_at timestamptz,
    p_cursor_id uuid,
    p_page_size integer
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
    v_pattern text;
    v_digits text;
    v_rows jsonb;
begin
    if p_scope is null or p_scope not in ('all', 'yeosachin', 'cherry')
       or p_page_size is null or p_page_size not between 1 and 51
       or (p_search is not null and pg_catalog.char_length(p_search) not between 1 and 100)
       or ((p_cursor_at is null) <> (p_cursor_id is null)) then
        raise exception 'ADMIN_COMMON_USERS_INVALID';
    end if;
    if p_search is not null then
        v_pattern := '%' || pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
        -- A phone number typed as 010-1234-5678 also finds the stored +821012345678.
        if p_search ~ '^[0-9 +().-]+$' then
            v_digits := pg_catalog.regexp_replace(p_search, '[^0-9]', '', 'g');
            if pg_catalog.char_length(v_digits) < 4 then
                v_digits := null;
            elsif v_digits like '0%' then
                v_digits := '82' || pg_catalog.substr(v_digits, 2);
            end if;
        end if;
    end if;

    with candidates as (
        select account.id,
               account.created_at,
               member.joined_at,
               member.user_id is not null as in_cherry,
               not (
                   coalesce(member.signed_up_via_cherry, false)
                   and not exists (select 1 from public.analysis_preflights as preflight where preflight.user_id = account.id)
                   and not exists (select 1 from public.analysis_requests as request where request.user_id = account.id)
                   and not exists (select 1 from public.earlybird_orders as orders where orders.user_id = account.id)
               ) as in_analyzer
        from public.users as account
        left join public.cherry_members as member on member.user_id = account.id
        where (p_user_id is null or account.id = p_user_id)
          and (
              p_withdrawn_only is not true
              or (account.lifecycle = 'retired' and exists (
                  select 1 from public.account_deletion_jobs as job where job.account_id = account.id
              ))
          )
          and (
              v_pattern is null
              or account.name ilike v_pattern
              or account.nickname ilike v_pattern
              or account.email ilike v_pattern
              or account.phone_number ilike v_pattern
              or account.phone_number_normalized ilike v_pattern
              or (v_digits is not null
                  and pg_catalog.regexp_replace(coalesce(account.phone_number_normalized, ''), '[^0-9]', '', 'g') like '%' || v_digits || '%')
              -- A Cherry member who left with work still open keeps the contacts here (20261219100000).
              or exists (
                  select 1 from public.cherry_withdrawn_contacts as kept
                  where kept.account_id = account.id
                    and (kept.name ilike v_pattern or kept.email ilike v_pattern or kept.phone_number_normalized ilike v_pattern
                         or (v_digits is not null
                             and pg_catalog.regexp_replace(coalesce(kept.phone_number_normalized, ''), '[^0-9]', '', 'g') like '%' || v_digits || '%'))
              )
          )
    ), scoped as (
        select candidates.*,
               case p_scope
                   when 'yeosachin' then coalesce(candidates.created_at, '-infinity'::timestamptz)
                   when 'cherry' then candidates.joined_at
                   else greatest(coalesce(candidates.created_at, '-infinity'::timestamptz), coalesce(candidates.joined_at, '-infinity'::timestamptz))
               end as sort_at
        from candidates
        where case p_scope when 'yeosachin' then candidates.in_analyzer when 'cherry' then candidates.in_cherry else true end
    ), page as (
        select scoped.*
        from scoped
        where p_cursor_at is null or (scoped.sort_at, scoped.id) < (p_cursor_at, p_cursor_id)
        order by scoped.sort_at desc, scoped.id desc
        limit p_page_size
    )
    select coalesce(pg_catalog.jsonb_agg(listed.row_data order by listed.sort_at desc, listed.id desc), '[]'::jsonb)
    into v_rows
    from (
        select page.sort_at, page.id, pg_catalog.jsonb_build_object(
            'id', account.id,
            'cursor_at', page.sort_at,
            'name', account.name,
            'nickname', account.nickname,
            'provider', account.provider,
            'email', account.email,
            'phone_number', account.phone_number,
            'phone_number_normalized', account.phone_number_normalized,
            'gender', case when retained.account_id is not null then retained.gender else account.gender end,
            'birthyear', case when retained.account_id is not null then retained.birthyear else account.birthyear end,
            'retained_demographics', retained.account_id is not null,
            'profile_image', account.profile_image,
            'created_at', account.created_at,
            'lifecycle', account.lifecycle,
            'account_class', account.account_class,
            'traffic_class', account.traffic_class,
            'withdrawal_state', case
                when job.account_id is null then null
                when job.state in ('completed', 'database_purged') then job.state
                else 'in_progress'
            end,
            'withdrawn_at', job.completed_at,
            'withdrawn_contacts', case when kept.account_id is not null then pg_catalog.jsonb_build_object(
                'name', kept.name, 'email', kept.email, 'phone_number_normalized', kept.phone_number_normalized
            ) end,
            'memo_count', memos.memo_count,
            'yeosachin', case when page.in_analyzer then pg_catalog.jsonb_build_object(
                'joined_at', account.created_at,
                'signup_source', account.signup_attribution_label,
                'last_seen_at', visit.last_seen_at,
                'lead_input_count', leads.lead_count,
                'paid_order_count', orders.paid_count,
                'refunded_order_count', orders.refunded_count,
                'partially_refunded_order_count', orders.partially_refunded_count,
                'cancelled_order_count', orders.cancelled_count,
                'refund_pending_order_count', orders.refund_pending_count,
                'paid_amount_krw', orders.paid_amount,
                'last_paid_at', orders.last_paid_at
            ) end,
            'cherry', case when page.in_cherry then pg_catalog.jsonb_build_object(
                'joined_at', member.joined_at,
                'last_seen_at', member.last_seen_at,
                'signed_up_via_cherry', member.signed_up_via_cherry,
                'variant', member.variant,
                'source', member.source,
                'page_variant', member.page_variant,
                'lookup_count', lookups.lookup_count,
                -- Pre-reserved for launch, matched by the account's phone number (both stored as +8210…).
                'reserved', account.phone_number_normalized is not null and exists (
                    select 1 from public.namchin_launch_reservations as reservation
                    where reservation.phone = account.phone_number_normalized
                ),
                'subscription_count', subscription.subscription_count,
                'subscription', subscription.latest
            ) end
        ) as row_data
        from page
        join public.users as account on account.id = page.id
        left join public.cherry_members as member on member.user_id = page.id
        left join public.analyzer_user_visits as visit on visit.user_id = page.id
        left join public.cherry_withdrawn_contacts as kept on kept.account_id = page.id
        left join public.account_deletion_jobs as job on job.account_id = page.id and account.lifecycle = 'retired'
        left join public.admin_retained_withdrawal_demographics as retained
          on retained.account_id = job.account_id and job.state in ('database_purged', 'completed')
        left join lateral (
            select pg_catalog.count(*) as memo_count from public.admin_user_memos as memo where memo.user_id = page.id
        ) as memos on true
        left join lateral (
            select pg_catalog.count(*) as paid_count,
                   pg_catalog.count(*) filter (where o.status = 'refunded') as refunded_count,
                   pg_catalog.count(*) filter (where o.status = 'cancelled') as cancelled_count,
                   pg_catalog.count(*) filter (where o.partially_refunded) as partially_refunded_count,
                   pg_catalog.count(*) filter (where o.status in ('refund_pending', 'overflow_refund_required')) as refund_pending_count,
                   coalesce(pg_catalog.sum(o.actual_amount_krw) filter (where o.status in ('paid', 'analysis_in_progress', 'completed')), 0) as paid_amount,
                   pg_catalog.max(o.paid_at) as last_paid_at
            from public.admin_user_paid_orders as o
            where page.in_analyzer and o.user_id = page.id
        ) as orders on true
        left join lateral (
            select pg_catalog.count(*) as lead_count
            from public.landing_leads as lead
            where page.in_analyzer and lead.auth_user_id = page.id and lead.input_context = 'target'
        ) as leads on true
        left join lateral (
            -- Lookups the member ran; a console free pass (ip_hash operator:…) is no visit of theirs.
            select pg_catalog.count(*) as lookup_count
            from public.cherry_target_checks as lookup
            where page.in_cherry and lookup.user_id = page.id
              and (lookup.ip_hash is null or lookup.ip_hash not like 'operator:%')
        ) as lookups on true
        left join lateral (
            -- The newest subscription that started (its first payment, or a grant); checkouts never paid are left out.
            select (select pg_catalog.count(*) from public.cherry_subscriptions as counted
                    where counted.user_id = page.id and counted.first_paid_at is not null) as subscription_count,
                   (select pg_catalog.jsonb_build_object(
                        'id', s.id,
                        'status', s.status,
                        'status_reason', s.status_reason,
                        'target_username', s.target_username,
                        'price_krw', s.price_krw,
                        'payment_provider', s.payment_provider,
                        'cancel_at_period_end', s.cancel_at_period_end,
                        'current_period_end', s.current_period_end,
                        'ended_at', s.ended_at,
                        'first_paid_at', s.first_paid_at,
                        'payment_count', (select pg_catalog.count(*) from public.cherry_payments as p
                                          where p.subscription_id = s.id and p.granted and p.amount_krw > 0),
                        'refunded_krw', (select coalesce(pg_catalog.sum(p.refunded_krw), 0) from public.cherry_payments as p
                                         where p.subscription_id = s.id and p.granted),
                        'refund_open_krw', (select coalesce(pg_catalog.sum(r.amount_krw), 0) from public.cherry_refunds as r
                                            where r.subscription_id = s.id and r.status in ('pending', 'processing', 'manual_required'))
                    )
                    from public.cherry_subscriptions as s
                    where s.user_id = page.id and s.first_paid_at is not null
                    order by s.created_at desc, s.id desc
                    limit 1) as latest
            where page.in_cherry
        ) as subscription on true
    ) as listed;

    return pg_catalog.jsonb_build_object('rows', v_rows);
end;
$$;
revoke all on function public.load_admin_common_users(text, uuid, text, boolean, timestamptz, uuid, integer)
    from public, anon, authenticated, service_role;
grant execute on function public.load_admin_common_users(text, uuid, text, boolean, timestamptz, uuid, integer) to service_role;

commit;
