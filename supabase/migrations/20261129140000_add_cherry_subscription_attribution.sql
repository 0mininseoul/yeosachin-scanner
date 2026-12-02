-- Cherry members are kept apart from analyzer members: one shared login, two member lists.
create table public.cherry_members (
    user_id uuid primary key references public.users (id) on delete cascade,
    -- True when the account itself was created through Cherry rather than the analyzer.
    signed_up_via_cherry boolean not null default false,
    variant text check (variant in ('bf', 'crush', 'ex')),
    source text check (source in ('threads', 'everytime', 'x', 'ig')),
    joined_at timestamptz not null default now(),
    last_seen_at timestamptz not null default now()
);
create index cherry_members_joined_idx on public.cherry_members (joined_at desc);
alter table public.cherry_members enable row level security;
revoke all on table public.cherry_members from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.cherry_members to service_role;

-- Records a sign-in through Cherry. The first visit decides how the member arrived; later ones only refresh it.
create function public.cherry_note_member(p_user uuid, p_signed_up boolean, p_variant text, p_source text) returns void
language sql security definer set search_path = '' as $$
    insert into public.cherry_members as member (user_id, signed_up_via_cherry, variant, source)
    select p_user, coalesce(p_signed_up, false),
        case when p_variant in ('bf', 'crush', 'ex') and p_source is null then p_variant end,
        case when p_source in ('threads', 'everytime', 'x', 'ig') then p_source end
    where exists (select 1 from public.users where id = p_user)
    on conflict (user_id) do update set last_seen_at = pg_catalog.now()
$$;

-- Cherry-only: created through Cherry and never used the analyzer (no preflight, request, or order).
-- The analyzer console functions below inline the same test so the planner can use an anti-join.
create function public.cherry_is_cherry_only(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
    select exists (select 1 from public.cherry_members as member where member.user_id = p_user and member.signed_up_via_cherry)
        and not exists (select 1 from public.analysis_preflights as preflight where preflight.user_id = p_user)
        and not exists (select 1 from public.analysis_requests as request where request.user_id = p_user)
        and not exists (select 1 from public.earlybird_orders as orders where orders.user_id = p_user)
$$;

-- Ad arm (?v=) and distribution channel on Cherry subscriptions and payments, so payments can be
-- compared by arm the same way pre-reservations are. Values mirror namchin_launch_reservations.
set local lock_timeout = '5s';
set local statement_timeout = '2min';

alter table public.cherry_subscriptions
    add column variant text check (variant in ('bf', 'crush', 'ex')),
    add column source text check (source in ('threads', 'everytime', 'x', 'ig')),
    -- 'visit': read from the landing visit; 'reservation': the member's pre-reservation, used when the
    -- visit carried nothing (a reservation holder arriving from the launch notice).
    add column attribution text check (attribution in ('visit', 'reservation'));
alter table public.cherry_payments
    add column variant text check (variant in ('bf', 'crush', 'ex')),
    add column source text check (source in ('threads', 'everytime', 'x', 'ig')),
    add column attribution text check (attribution in ('visit', 'reservation'));

-- The visit wins when it says anything; otherwise the member's own pre-reservation, if any.
create function public.cherry_attribution_for(p_user uuid, p_variant text, p_source text)
returns table (variant text, source text, basis text)
language sql stable security definer set search_path = '' as $$
    select visit.variant, visit.source, 'visit'
    -- A recognized channel wins and the arm is then left out, the same rule as pre-reservations.
    from (select case when p_variant in ('bf', 'crush', 'ex')
                     and p_source is distinct from 'threads' and p_source is distinct from 'everytime'
                     and p_source is distinct from 'x' and p_source is distinct from 'ig' then p_variant end as variant,
                 case when p_source in ('threads', 'everytime', 'x', 'ig') then p_source end as source) as visit
    where visit.variant is not null or visit.source is not null
    union all
    select * from (
        select reservation.variant, reservation.source, 'reservation'
        from public.users as account
        join public.namchin_launch_reservations as reservation
            on reservation.phone = account.phone_number_normalized
            or reservation.email = pg_catalog.lower(pg_catalog.btrim(account.email))
        where account.id = p_user
            -- Unknown values count as an empty visit, so NULL must not decide this.
            and not coalesce(p_variant in ('bf', 'crush', 'ex') or p_source in ('threads', 'everytime', 'x', 'ig'), false)
            and (reservation.variant is not null or reservation.source is not null)
        order by (reservation.phone = account.phone_number_normalized) desc, reservation.consented_at
        limit 1
    ) as reserved
$$;

drop function public.cherry_begin_checkout(uuid, uuid, text, integer);
create function public.cherry_begin_checkout(
    p_user uuid, p_target_check uuid, p_terms_version text, p_expected_amount integer,
    p_variant text default null, p_source text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_settings public.cherry_settings%rowtype;
    v_account public.users%rowtype;
    v_target public.cherry_target_checks%rowtype;
    v_offer record;
    v_subscription public.cherry_subscriptions%rowtype;
    v_payment public.cherry_payments%rowtype;
    v_attribution record;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-checkout:' || p_user::text, 0));
    select * into strict v_settings from public.cherry_settings;
    if not v_settings.sales_enabled and not (p_user = any (v_settings.tester_user_ids)) then
        return pg_catalog.jsonb_build_object('outcome', 'sales_closed');
    end if;
    select * into v_account from public.users where id = p_user;
    if not found or v_account.lifecycle <> 'active' then
        return pg_catalog.jsonb_build_object('outcome', 'account_unavailable');
    end if;
    if v_account.provider <> 'kakao' or v_account.phone_number_normalized is null
        or v_account.phone_number_normalized !~ '^\+8210[0-9]{8}$'
        or v_account.phone_number_verification_source is distinct from 'kakao_rest_api' then
        return pg_catalog.jsonb_build_object('outcome', 'phone_required');
    end if;
    if exists (select 1 from public.cherry_subscriptions as live where live.user_id = p_user
        and live.status in ('preparing', 'active', 'paused', 'past_due')) then
        return pg_catalog.jsonb_build_object('outcome', 'already_subscribed');
    end if;
    select * into v_target from public.cherry_target_checks where id = p_target_check;
    if not found or v_target.status <> 'done' or v_target.result_code <> 'ok' or v_target.expires_at <= v_now
        or (v_target.user_id is not null and v_target.user_id <> p_user) then
        return pg_catalog.jsonb_build_object('outcome', 'target_check_required');
    end if;
    if exists (select 1 from public.cherry_target_blocks as block
        where block.instagram_id = v_target.instagram_id or block.username = v_target.username) then
        return pg_catalog.jsonb_build_object('outcome', 'target_blocked');
    end if;
    if public.cherry_available_budget_usd(v_now)
        < (v_target.followers_count + v_target.following_count) * 0.0007 + 0.01 then
        insert into public.cherry_capacity_waitlist (user_id) values (p_user) on conflict do nothing;
        return pg_catalog.jsonb_build_object('outcome', 'capacity_wait');
    end if;
    select * into v_offer from public.cherry_resolve_offer(p_user, v_now);
    if v_offer.code is null then
        return pg_catalog.jsonb_build_object('outcome', 'sales_closed');
    end if;
    if p_expected_amount is distinct from v_offer.price_krw then
        return pg_catalog.jsonb_build_object('outcome', 'price_changed', 'amountKrw', v_offer.price_krw);
    end if;
    if v_settings.payment_provider = 'groble'
        and (v_offer.groble_product_id is null or v_offer.groble_payment_address is null) then
        return pg_catalog.jsonb_build_object('outcome', 'payment_unavailable');
    end if;
    if exists (select 1 from public.cherry_payments as payment
        join public.cherry_subscriptions as waiting on waiting.id = payment.subscription_id
        where waiting.user_id = p_user and waiting.status = 'awaiting_payment' and payment.status = 'processing') then
        return pg_catalog.jsonb_build_object('outcome', 'payment_in_progress');
    end if;
    if v_offer.code in (select offer.code from public.cherry_offers as offer where offer.audience = 'reservation')
        and not exists (select 1 from public.cherry_reservation_claims where user_id = p_user and confirmed) then
        delete from public.cherry_reservation_claims where user_id = p_user and not confirmed;
        insert into public.cherry_reservation_claims as claim (reservation_hash, user_id, locked_until)
        values (public.cherry_reservation_hash_for(p_user), p_user, v_now + interval '6 hours')
        on conflict (reservation_hash) do update set user_id = excluded.user_id, locked_until = excluded.locked_until
            where not claim.confirmed and claim.locked_until <= v_now;
        if not found then
            -- Another member holds this reservation right now.
            return pg_catalog.jsonb_build_object('outcome', 'reservation_in_use');
        end if;
    end if;

    select * into v_attribution from public.cherry_attribution_for(p_user, p_variant, p_source);

    insert into public.cherry_subscriptions as subscription (user_id, target_instagram_id, target_username,
        target_full_name, target_profile_pic_url, recipient_phone, recipient_email, offer_code, price_krw,
        payment_provider, terms_version, terms_accepted_at, followers_count, following_count,
        variant, source, attribution)
    values (p_user, v_target.instagram_id, v_target.username, v_target.full_name, v_target.profile_pic_url,
        v_account.phone_number_normalized, v_account.email, v_offer.code, v_offer.price_krw,
        v_settings.payment_provider, p_terms_version, v_now, v_target.followers_count, v_target.following_count,
        v_attribution.variant, v_attribution.source, v_attribution.basis)
    on conflict (user_id) where status = 'awaiting_payment' do update set
        target_instagram_id = excluded.target_instagram_id, target_username = excluded.target_username,
        target_full_name = excluded.target_full_name, target_profile_pic_url = excluded.target_profile_pic_url,
        recipient_phone = excluded.recipient_phone, recipient_email = excluded.recipient_email,
        offer_code = excluded.offer_code, price_krw = excluded.price_krw,
        payment_provider = excluded.payment_provider, terms_version = excluded.terms_version,
        terms_accepted_at = excluded.terms_accepted_at, followers_count = excluded.followers_count,
        following_count = excluded.following_count, variant = excluded.variant, source = excluded.source,
        attribution = excluded.attribution, updated_at = v_now
    returning * into v_subscription;
    update public.cherry_target_checks set user_id = p_user where id = p_target_check;

    -- The order keeps its identity while price, product, and provider are unchanged.
    select * into v_payment from public.cherry_payments as payment
    where payment.subscription_id = v_subscription.id and payment.status in ('ready', 'processing') for update;
    if found and v_payment.status = 'processing' then
        return pg_catalog.jsonb_build_object('outcome', 'payment_in_progress');
    end if;
    -- A newer visit only relabels the open order, so a payment page already open stays valid.
    if found and (v_payment.variant, v_payment.source, v_payment.attribution)
        is distinct from (v_subscription.variant, v_subscription.source, v_subscription.attribution) then
        update public.cherry_payments set variant = v_subscription.variant, source = v_subscription.source,
            attribution = v_subscription.attribution, updated_at = v_now
        where id = v_payment.id
        returning * into v_payment;
    end if;
    if found and (v_payment.amount_krw <> v_offer.price_krw or v_payment.provider <> v_settings.payment_provider
        or v_payment.groble_product_id is distinct from
            case when v_settings.payment_provider = 'groble' then v_offer.groble_product_id end) then
        update public.cherry_payments set status = 'canceled', failure_code = 'superseded', updated_at = v_now
        where id = v_payment.id;
        v_payment := null;
    end if;
    if v_payment.id is null then
        insert into public.cherry_payments (subscription_id, user_id, cycle, provider, order_ref, offer_code,
            amount_krw, groble_product_id, variant, source, attribution)
        values (v_subscription.id, p_user, 1, v_settings.payment_provider,
            'chr_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), v_offer.code, v_offer.price_krw,
            case when v_settings.payment_provider = 'groble' then v_offer.groble_product_id end,
            v_subscription.variant, v_subscription.source, v_subscription.attribution)
        returning * into v_payment;
    end if;
    return pg_catalog.jsonb_build_object('outcome', 'ready', 'subscriptionId', v_subscription.id,
        'paymentId', v_payment.id, 'orderRef', v_payment.order_ref, 'amountKrw', v_payment.amount_krw,
        'provider', v_payment.provider, 'grobleAddress', v_offer.groble_payment_address);
end;
$$;

create or replace function public.cherry_begin_renewal(p_user uuid, p_expected_amount integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_settings public.cherry_settings%rowtype;
    v_subscription public.cherry_subscriptions%rowtype;
    v_offer public.cherry_offers%rowtype;
    v_payment public.cherry_payments%rowtype;
    v_provider text;
    v_product text;
    v_cycle integer;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-checkout:' || p_user::text, 0));
    select * into strict v_settings from public.cherry_settings;
    select * into v_subscription from public.cherry_subscriptions
    where user_id = p_user and status in ('active', 'past_due') for update;
    if not found or v_subscription.payment_provider = 'grant' then
        return pg_catalog.jsonb_build_object('outcome', 'not_renewable');
    end if;
    if exists (select 1 from public.cherry_payments where subscription_id = v_subscription.id and status = 'processing') then
        return pg_catalog.jsonb_build_object('outcome', 'payment_in_progress');
    end if;
    -- An active automatic plan only replaces its card; nothing is charged now.
    if v_subscription.payment_provider = 'toss' and v_subscription.status = 'active' then
        return pg_catalog.jsonb_build_object('outcome', 'ready', 'provider', 'toss', 'amountKrw', 0);
    end if;
    if v_subscription.current_period_end > v_now + interval '7 days' then
        return pg_catalog.jsonb_build_object('outcome', 'not_renewable');
    end if;
    v_provider := case when v_subscription.payment_provider = 'toss' then 'toss' else v_settings.payment_provider end;
    if v_subscription.price_lock_until > v_now then
        select * into v_offer from public.cherry_offers where code = v_subscription.offer_code;
    else
        select * into v_offer from public.cherry_offers where code = 'standard';
    end if;
    v_offer.price_krw := public.cherry_renewal_price(v_subscription.id, v_now);
    if p_expected_amount is distinct from v_offer.price_krw then
        return pg_catalog.jsonb_build_object('outcome', 'price_changed', 'amountKrw', v_offer.price_krw);
    end if;
    if v_provider = 'groble' then
        if v_offer.groble_product_id is null or v_offer.groble_payment_address is null then
            return pg_catalog.jsonb_build_object('outcome', 'payment_unavailable');
        end if;
        v_product := v_offer.groble_product_id;
    end if;
    select coalesce(pg_catalog.max(payment.cycle), 0) + 1 into v_cycle
    from public.cherry_payments as payment where payment.subscription_id = v_subscription.id
        and payment.granted;
    select * into v_payment from public.cherry_payments
    where subscription_id = v_subscription.id and cycle = v_cycle and status = 'ready' for update;
    if found and (v_payment.provider <> v_provider or v_payment.groble_product_id is distinct from v_product
        or v_payment.amount_krw <> v_offer.price_krw) then
        update public.cherry_payments set status = 'canceled', failure_code = 'superseded', updated_at = v_now
        where id = v_payment.id;
        v_payment := null;
    end if;
    if v_payment.id is null then
        insert into public.cherry_payments (subscription_id, user_id, cycle, provider, order_ref, offer_code,
            amount_krw, groble_product_id, variant, source, attribution)
        values (v_subscription.id, p_user, v_cycle, v_provider,
            'chr_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), v_offer.code,
            v_offer.price_krw, v_product, v_subscription.variant, v_subscription.source, v_subscription.attribution)
        returning * into v_payment;
    end if;
    return pg_catalog.jsonb_build_object('outcome', 'ready', 'subscriptionId', v_subscription.id,
        'paymentId', v_payment.id, 'orderRef', v_payment.order_ref, 'amountKrw', v_payment.amount_krw,
        'provider', v_provider, 'grobleAddress', v_offer.groble_payment_address);
end;
$$;

create or replace function public.cherry_claim_billing(p_limit integer) returns setof public.cherry_payments
language plpgsql security definer set search_path = '' as $$
declare
    v_row record;
    v_payment public.cherry_payments%rowtype;
    v_cycle integer;
    v_offer public.cherry_offers%rowtype;
begin
    for v_row in
        select subscription.* from public.cherry_subscriptions as subscription
        where subscription.payment_provider = 'toss' and subscription.status in ('active', 'past_due')
            and not subscription.cancel_at_period_end and subscription.current_period_end <= pg_catalog.now()
            and subscription.current_period_end > pg_catalog.now() - interval '4 days'
            and (subscription.billing_next_attempt_at is null or subscription.billing_next_attempt_at <= pg_catalog.now())
            and not exists (select 1 from public.cherry_payments as open_payment
                where open_payment.subscription_id = subscription.id and open_payment.status = 'processing')
        order by subscription.current_period_end for update skip locked limit p_limit
    loop
        -- An abandoned card change must not block the scheduled charge.
        update public.cherry_payments set status = 'canceled', failure_code = 'superseded', updated_at = pg_catalog.now()
        where subscription_id = v_row.id and status = 'ready';
        select coalesce(pg_catalog.max(payment.cycle), 0) + 1 into v_cycle from public.cherry_payments as payment
        where payment.subscription_id = v_row.id and payment.status in ('paid', 'partially_refunded', 'refunded', 'review');
        if v_row.price_lock_until > v_row.current_period_end then
            select * into strict v_offer from public.cherry_offers where code = v_row.offer_code;
            v_offer.price_krw := v_row.price_krw;
        else
            select * into strict v_offer from public.cherry_offers where code = 'standard';
        end if;
        insert into public.cherry_payments (subscription_id, user_id, cycle, provider, order_ref, offer_code, amount_krw, status,
            variant, source, attribution)
        values (v_row.id, v_row.user_id, v_cycle, 'toss',
            'chr_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), v_offer.code, v_offer.price_krw, 'processing',
            v_row.variant, v_row.source, v_row.attribution)
        returning * into v_payment;
        return next v_payment;
    end loop;
end;
$$;

revoke all on function public.cherry_attribution_for(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.cherry_attribution_for(uuid, text, text) to service_role;
revoke all on function public.cherry_begin_checkout(uuid, uuid, text, integer, text, text) from public, anon, authenticated, service_role;
grant execute on function public.cherry_begin_checkout(uuid, uuid, text, integer, text, text) to service_role;

CREATE OR REPLACE FUNCTION public.load_admin_users(
    p_search TEXT DEFAULT NULL,
    p_cursor_created_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_page_size INTEGER DEFAULT 25
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_rows JSONB;
    v_pattern TEXT;
BEGIN
    IF p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 51
       OR (p_search IS NOT NULL AND pg_catalog.char_length(p_search) NOT BETWEEN 1 AND 100)
       OR ((p_cursor_created_at IS NULL) <> (p_cursor_id IS NULL)) THEN
        RAISE EXCEPTION 'ADMIN_USERS_FILTER_INVALID';
    END IF;
    v_pattern := CASE WHEN p_search IS NULL THEN NULL
        ELSE '%' || pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' END;

    WITH page AS (
        SELECT account.*,
               COALESCE(account.created_at, '-infinity'::TIMESTAMPTZ) AS sort_at
        FROM public.users AS account
        -- Members who only ever used Cherry are listed in the Cherry console instead.
        WHERE NOT EXISTS (
            SELECT 1 FROM public.cherry_members AS member
            WHERE member.user_id = account.id AND member.signed_up_via_cherry
              AND NOT EXISTS (SELECT 1 FROM public.analysis_preflights AS preflight WHERE preflight.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.analysis_requests AS request WHERE request.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.earlybird_orders AS orders WHERE orders.user_id = account.id)
        ) AND (
            v_pattern IS NULL
            OR account.name ILIKE v_pattern
            OR account.nickname ILIKE v_pattern
            OR account.email ILIKE v_pattern
            OR account.phone_number ILIKE v_pattern
            OR account.phone_number_normalized ILIKE v_pattern
        )
          AND (
              p_cursor_created_at IS NULL
              OR (COALESCE(account.created_at, '-infinity'::TIMESTAMPTZ), account.id) < (p_cursor_created_at, p_cursor_id)
          )
        ORDER BY sort_at DESC, account.id DESC
        LIMIT p_page_size
    )
    SELECT COALESCE(pg_catalog.jsonb_agg(
        (pg_catalog.to_jsonb(page) - 'sort_at') || pg_catalog.jsonb_build_object(
            'paid_order_count', orders.paid_count,
            'paid_amount_krw', orders.paid_amount,
            'last_paid_at', orders.last_paid_at,
            'lead_input_count', leads.lead_count,
            'cursor_created_at', page.sort_at
        )
        ORDER BY page.sort_at DESC, page.id DESC
    ), '[]'::JSONB)
    INTO v_rows
    FROM page
    LEFT JOIN LATERAL (
        SELECT pg_catalog.count(*) FILTER (WHERE o.status IN ('paid', 'analysis_in_progress', 'completed')) AS paid_count,
               COALESCE(pg_catalog.sum(o.actual_amount_krw) FILTER (WHERE o.status IN ('paid', 'analysis_in_progress', 'completed')), 0) AS paid_amount,
               pg_catalog.max(o.paid_at) AS last_paid_at
        FROM public.earlybird_orders AS o
        WHERE o.user_id = page.id AND o.paid_at IS NOT NULL
          AND public.admin_console_is_real_order(o.actual_amount_krw, o.expected_amount_krw, o.preflight_id)
    ) AS orders ON TRUE
    LEFT JOIN LATERAL (
        SELECT pg_catalog.count(*) AS lead_count
        FROM public.landing_leads AS lead
        WHERE lead.auth_user_id = page.id AND lead.input_context = 'target'
    ) AS leads ON TRUE;

    RETURN pg_catalog.jsonb_build_object('rows', v_rows);
END;
$$;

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

    WITH base AS (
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
               EXISTS (
                   SELECT 1 FROM public.earlybird_orders AS o
                   WHERE o.user_id = account.id AND o.paid_at IS NOT NULL
                     AND o.status IN ('paid', 'analysis_in_progress', 'completed')
                     AND public.admin_console_is_real_order(o.actual_amount_krw, o.expected_amount_krw, o.preflight_id)
               ) AS paid,
               (account.created_at AT TIME ZONE v_tz)::DATE AS signup_day
        FROM public.users AS account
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

    WITH paid_orders AS (
        SELECT orders.user_id,
               orders.plan_id,
               (orders.paid_at AT TIME ZONE v_tz)::DATE AS paid_day
        FROM public.earlybird_orders AS orders
        WHERE orders.paid_at >= v_from_ts
          AND orders.paid_at <= p_now
          AND orders.status IN ('paid', 'analysis_in_progress', 'completed')
          AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
    ), spend AS (
        SELECT (run.reserved_at AT TIME ZONE v_tz)::DATE AS spend_day,
               'preflight'::TEXT AS source,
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
               pg_catalog.count(DISTINCT paid.user_id) FILTER (WHERE paid.plan_id <> 'basic') AS standard_payers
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
               COALESCE(cost.known_usd, 0) AS known_usd,
               COALESCE(cost.conservative_usd, 0) AS conservative_usd,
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
               COALESCE(pg_catalog.sum(cost.known_usd), 0) AS known_usd,
               COALESCE(pg_catalog.sum(cost.conservative_usd), 0) AS conservative_usd,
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
                'today', pg_catalog.count(*) FILTER (
                    WHERE (account.created_at AT TIME ZONE v_tz)::DATE = v_today),
                'last7Days', pg_catalog.count(*) FILTER (
                    WHERE (account.created_at AT TIME ZONE v_tz)::DATE > v_today - 7)
            )
            FROM public.users AS account
            WHERE NOT EXISTS (
            SELECT 1 FROM public.cherry_members AS member
            WHERE member.user_id = account.id AND member.signed_up_via_cherry
              AND NOT EXISTS (SELECT 1 FROM public.analysis_preflights AS preflight WHERE preflight.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.analysis_requests AS request WHERE request.user_id = account.id)
              AND NOT EXISTS (SELECT 1 FROM public.earlybird_orders AS orders WHERE orders.user_id = account.id)
        )
        ),
        'payersSinceConversion', (
            SELECT pg_catalog.count(DISTINCT orders.user_id)
            FROM public.earlybird_orders AS orders
            WHERE orders.paid_at >= p_conversion_since
              AND orders.paid_at <= p_now
              AND orders.status IN ('paid', 'analysis_in_progress', 'completed')
              AND public.admin_console_is_real_order(orders.actual_amount_krw, orders.expected_amount_krw, orders.preflight_id)
        ),
        'daily', (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'start', daily.start, 'payers', daily.payers,
            'basicPayers', daily.basic_payers, 'standardPayers', daily.standard_payers,
            'knownCostUsd', daily.known_usd, 'conservativeCostUsd', daily.conservative_usd,
            'preflightCostUsd', daily.preflight_usd, 'analysisCostUsd', daily.analysis_usd,
            'aiCostUsd', daily.ai_usd, 'unsettledCalls', daily.unsettled_calls
        ) ORDER BY daily.start) FROM daily),
        'weekly', (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'start', weekly.start, 'payers', weekly.payers,
            'basicPayers', weekly.basic_payers, 'standardPayers', weekly.standard_payers,
            'knownCostUsd', weekly.known_usd, 'conservativeCostUsd', weekly.conservative_usd,
            'preflightCostUsd', weekly.preflight_usd, 'analysisCostUsd', weekly.analysis_usd,
            'aiCostUsd', weekly.ai_usd, 'unsettledCalls', weekly.unsettled_calls
        ) ORDER BY weekly.start) FROM weekly)
    )
    INTO v_result;
    RETURN v_result;
END;
$$;

-- Paid periods by ad arm or channel and by where that came from, aggregated in the database.
create function public.cherry_paid_by_arm()
returns table (variant text, source text, attribution text, members bigint, payments bigint, net_krw bigint)
language sql stable security definer set search_path = '' as $$
    select payment.variant, payment.source, payment.attribution,
        pg_catalog.count(*) filter (where payment.cycle = 1), pg_catalog.count(*),
        pg_catalog.sum(payment.amount_krw - payment.refunded_krw)::bigint
    from public.cherry_payments as payment
    where payment.granted
    group by payment.variant, payment.source, payment.attribution
$$;
revoke all on function public.cherry_paid_by_arm() from public, anon, authenticated, service_role;
grant execute on function public.cherry_paid_by_arm() to service_role;

revoke all on function public.cherry_note_member(uuid, boolean, text, text) from public, anon, authenticated, service_role;
grant execute on function public.cherry_note_member(uuid, boolean, text, text) to service_role;
revoke all on function public.cherry_is_cherry_only(uuid) from public, anon, authenticated, service_role;
grant execute on function public.cherry_is_cherry_only(uuid) to service_role;
