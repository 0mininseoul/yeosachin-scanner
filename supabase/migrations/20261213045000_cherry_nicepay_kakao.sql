-- Opt-in KakaoPay checkout. No change to the default provider, existing mandates or prices.
set local lock_timeout = '5s';

alter table public.cherry_subscriptions drop constraint cherry_subscriptions_payment_provider_check,
    add constraint cherry_subscriptions_payment_provider_check check (payment_provider in ('groble','toss','grant','nicepay'));
alter table public.cherry_payments drop constraint cherry_payments_provider_check,
    add column nicepay_merchant text,
    add column nicepay_units bigint check (nicepay_units >= 0),
    add column nicepay_lookup_at timestamptz,
    add constraint cherry_payments_provider_check check (provider in ('groble','toss','nicepay'));
alter table public.cherry_payment_events drop constraint cherry_payment_events_provider_check,
    add constraint cherry_payment_events_provider_check check (provider in ('groble','toss','nicepay'));

-- One immutable tariff and one pseudonymous registration per first order. Never select keys on member pages.
create table public.cherry_nicepay_agreements (
    first_order text primary key references public.cherry_payments(order_ref),
    subscription_id uuid not null references public.cherry_subscriptions(id),
    merchant text not null,
    registration text unique not null default ('reg_' || replace(gen_random_uuid()::text, '-', '')),
    mall_user text not null default left(replace(gen_random_uuid()::text, '-', ''), 20),
    base_krw integer not null check (base_krw > 0),
    included integer not null check (included >= 0),
    unit_krw integer not null check (unit_krw >= 0),
    cap_krw integer not null check (cap_krw >= base_krw),
    accepted_at timestamptz not null default now(),
    confirmed_at timestamptz,
    confirmed_for timestamptz,
    ciphertext text,
    expired_at timestamptz
);
create index cherry_nicepay_subscription_idx on public.cherry_nicepay_agreements(subscription_id);
alter table public.cherry_nicepay_agreements enable row level security;
revoke all on public.cherry_nicepay_agreements from public, anon, authenticated;
grant select, update on public.cherry_nicepay_agreements to service_role;

-- Apply the same sales, ownership, price, target and capacity checks as the main checkout, in the same transaction.
create function public.cherry_begin_nicepay(
    p_user uuid, p_target_check uuid, p_terms_version text, p_expected_amount integer,
    p_variant text, p_source text, p_merchant text, p_first integer, p_included integer, p_unit integer, p_cap integer,
    p_offer_code text, p_base integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_order jsonb;
    v_payment public.cherry_payments%rowtype;
    v_key public.cherry_nicepay_agreements%rowtype;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-checkout:' || p_user::text, 0));
    if p_offer_code not in ('regular_monthly','earlybird_monthly') or not exists (
        select 1 from public.cherry_offers where code = 'regular_monthly' and price_krw = p_base
    ) or p_first is null or p_first <= 0 or p_first > p_base or (p_first < p_base and exists (
        select 1 from public.cherry_payments where user_id = p_user and granted and amount_krw > 0
    )) then
        return pg_catalog.jsonb_build_object('outcome', 'price_changed');
    end if;
    v_order := public.cherry_begin_plan_checkout(p_user, p_target_check, p_terms_version,
        p_offer_code, p_expected_amount, p_variant, p_source);
    if v_order->>'outcome' is distinct from 'ready' then return v_order; end if;
    -- A previously opened Groble link must retain its own order reference and provider.
    update public.cherry_payments set status = 'canceled', failure_code = 'superseded', updated_at = now()
        where id = (v_order->>'paymentId')::uuid and status = 'ready' returning * into strict v_payment;
    update public.cherry_subscriptions set payment_provider = 'nicepay', price_krw = p_first
        where id = v_payment.subscription_id;
    insert into public.cherry_payments(subscription_id, user_id, cycle, provider, order_ref, offer_code,
        amount_krw, variant, source, attribution, nicepay_merchant)
    values (v_payment.subscription_id, p_user, 1, 'nicepay', 'chr_' || replace(gen_random_uuid()::text, '-', ''),
        p_offer_code, p_first, v_payment.variant, v_payment.source, v_payment.attribution, p_merchant)
    returning * into v_payment;
    insert into public.cherry_nicepay_agreements(first_order, subscription_id, merchant, base_krw, included, unit_krw, cap_krw)
    values (v_payment.order_ref, v_payment.subscription_id, p_merchant, p_base, p_included, p_unit, p_cap)
    returning * into v_key;
    return pg_catalog.jsonb_build_object('outcome','ready','provider','nicepay','amountKrw',p_first,
        'registration',v_key.registration,'mallUserId',v_key.mall_user);
end;
$$;

-- Serialize a successful issue with checkout replacement and any simultaneous callback.
create function public.cherry_accept_nicepay(p_registration text, p_merchant text, p_ciphertext text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    a public.cherry_nicepay_agreements%rowtype;
    p public.cherry_payments%rowtype;
    s public.cherry_subscriptions%rowtype;
begin
    select * into a from public.cherry_nicepay_agreements where registration = p_registration and merchant = p_merchant;
    if not found or a.accepted_at < now() - interval '30 minutes' or a.ciphertext is not null or a.expired_at is not null then return null; end if;
    select * into strict s from public.cherry_subscriptions where id = a.subscription_id;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-checkout:' || s.user_id::text, 0));
    select * into strict s from public.cherry_subscriptions where id = a.subscription_id for update;
    if s.status <> 'awaiting_payment' or s.payment_provider <> 'nicepay' or public.cherry_subscription_suspended(s.id)
        or exists (select 1 from public.cherry_target_blocks where instagram_id = s.target_instagram_id or username = s.target_username)
        or not exists (select 1 from public.users where id = s.user_id and lifecycle = 'active')
        or not exists (select 1 from public.cherry_settings where sales_enabled or s.user_id = any(tester_user_ids))
        then return null; end if;
    update public.cherry_payments set status = 'processing', updated_at = now()
        where order_ref = a.first_order and subscription_id = s.id and provider = 'nicepay' and status = 'ready'
        returning * into p;
    if not found then return null; end if;
    update public.cherry_nicepay_agreements set ciphertext = p_ciphertext where first_order = a.first_order;
    return pg_catalog.jsonb_build_object('order_ref',p.order_ref,'amount_krw',p.amount_krw,'id',p.id);
end;
$$;

-- Upgrades require an explicit confirmation of the actual transition date within 30 days.
create function public.cherry_confirm_nicepay(p_user uuid, p_end timestamptz, p_base integer, p_cap integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
    update public.cherry_nicepay_agreements a set confirmed_at = now(), confirmed_for = p_end
    from public.cherry_subscriptions s, public.cherry_payments p
    where s.user_id = p_user and s.id = a.subscription_id and s.status = 'active' and s.payment_provider = 'nicepay'
        and not s.cancel_at_period_end and s.current_period_end = p_end and p_end > now() and p_end <= now() + interval '30 days'
        and a.first_order = p.order_ref and p.granted and p.amount_krw < a.base_krw and a.confirmed_for is distinct from p_end
        and not exists (select 1 from public.cherry_payments m where m.subscription_id = s.id and m.cycle > 1 and m.granted)
        and a.base_krw = p_base and a.cap_krw = p_cap and a.ciphertext is not null;
    return found;
end;
$$;

-- Invoice the closed period once. The agreed unit is one collected item in a successful daily check.
-- Baseline, failed checks, events outside the period and any later edits during retries do not change the invoice.
create function public.cherry_claim_nicepay(p_merchant text, p_limit integer)
returns setof jsonb language plpgsql security definer set search_path = '' as $$
declare
    r record;
    v_cycle integer;
    v_units bigint;
    v_amount integer;
    v_payment public.cherry_payments%rowtype;
begin
    for r in
        select s.*, a.first_order, a.base_krw, a.included, a.unit_krw, a.cap_krw, a.ciphertext, a.confirmed_for,
            p.amount_krw as first_krw
        from public.cherry_subscriptions s
        join public.cherry_nicepay_agreements a on a.subscription_id = s.id
        join public.cherry_payments p on p.order_ref = a.first_order and p.granted
        join public.users u on u.id = s.user_id and u.lifecycle = 'active'
        where s.payment_provider = 'nicepay' and s.status in ('active','past_due') and not s.cancel_at_period_end
            and s.current_period_end <= now() and s.current_period_end > now() - interval '4 days'
            and (s.billing_next_attempt_at is null or s.billing_next_attempt_at <= now())
            and a.merchant = p_merchant and a.ciphertext is not null and not public.cherry_subscription_suspended(s.id)
            and not exists (select 1 from public.cherry_target_blocks where instagram_id = s.target_instagram_id or username = s.target_username)
            and not exists (select 1 from public.cherry_payments where subscription_id = s.id and status in ('processing','review'))
        order by s.current_period_end for update of s skip locked limit p_limit
    loop
        select max(cycle) + 1 into v_cycle from public.cherry_payments where subscription_id = r.id and granted;
        if v_cycle = 2 and r.first_krw < r.base_krw and r.confirmed_for is distinct from r.current_period_end then
            update public.cherry_subscriptions set status = 'ended', status_reason = 'price_unconfirmed', ended_at = now(),
                next_check_at = null, updated_at = now() where id = r.id;
            continue;
        end if;
        select amount_krw,nicepay_units into v_amount,v_units from public.cherry_payments
            where subscription_id = r.id and cycle = v_cycle and provider = 'nicepay' and status = 'failed'
            order by created_at limit 1;
        if not found then
            select coalesce(sum(items_collected),0) into v_units from public.cherry_checks
            where subscription_id = r.id and kind = 'daily' and status = 'succeeded'
                and finished_at >= r.current_period_start and finished_at < r.current_period_end;
            v_amount := least(r.cap_krw, r.base_krw + greatest(0, v_units - r.included) * r.unit_krw);
        end if;
        insert into public.cherry_payments(subscription_id,user_id,cycle,provider,order_ref,offer_code,amount_krw,
            status,variant,source,attribution,nicepay_merchant,nicepay_units)
        values (r.id,r.user_id,v_cycle,'nicepay','chr_' || replace(gen_random_uuid()::text,'-',''),r.offer_code,
            v_amount,'processing',r.variant,r.source,r.attribution,p_merchant,v_units)
        returning * into v_payment;
        return next pg_catalog.jsonb_build_object('id',v_payment.id,'order_ref',v_payment.order_ref,'amount_krw',v_amount,
            'first_order',r.first_order,'ciphertext',r.ciphertext);
    end loop;
end;
$$;

create function public.cherry_nicepay_expirations(p_merchant text)
returns table(first_order text, ciphertext text) language sql security definer set search_path = '' as $$
    select a.first_order, a.ciphertext from public.cherry_nicepay_agreements a
    join public.cherry_subscriptions s on s.id = a.subscription_id
    join public.cherry_payments p on p.order_ref = a.first_order
    where a.merchant = p_merchant and a.ciphertext is not null
        and (s.status = 'ended' or p.status in ('failed','canceled'))
        and not exists (select 1 from public.cherry_payments m where m.subscription_id = s.id and m.status = 'processing')
    order by a.accepted_at limit 10
$$;

-- Preserve other providers' business logic. Abort if a function has drifted.
do $$
declare
    item record;
    def text;
begin
    for item in select * from (values
        ('cherry_begin_renewal(uuid,integer)', 'v_subscription.payment_provider = ''grant''',
            'v_subscription.payment_provider in (''grant'',''nicepay'')'),
        ('cherry_end_with_refund(uuid,text)', 'v_payment.provider = ''groble''',
            'v_payment.provider in (''groble'',''nicepay'')'),
        ('cherry_enqueue_due(timestamptz)', 'payment_provider = ''toss''', 'payment_provider in (''toss'',''nicepay'')'),
        ('cherry_enqueue_due(timestamptz)', 'subscription.payment_provider <> ''grant''',
            'subscription.payment_provider not in (''grant'',''nicepay'')'),
        ('cherry_apply_paid(uuid,text,timestamptz)', 'cancel_at_period_end = false, billing_next_attempt_at',
            'cancel_at_period_end = case when v_payment.provider = ''nicepay'' then cancel_at_period_end else false end, billing_next_attempt_at')
    ) as patches(fn, anchor, replacement)
    loop
        def := pg_get_functiondef(('public.' || item.fn)::regprocedure);
        if strpos(def,item.anchor) = 0 then raise exception 'Unexpected definition %', item.fn; end if;
        execute replace(def,item.anchor,item.replacement);
    end loop;
end;
$$;

revoke all on function public.cherry_begin_nicepay(uuid,uuid,text,integer,text,text,text,integer,integer,integer,integer,text,integer),
    public.cherry_accept_nicepay(text,text,text), public.cherry_confirm_nicepay(uuid,timestamptz,integer,integer),
    public.cherry_claim_nicepay(text,integer), public.cherry_nicepay_expirations(text) from public, anon, authenticated;
grant execute on function public.cherry_begin_nicepay(uuid,uuid,text,integer,text,text,text,integer,integer,integer,integer,text,integer),
    public.cherry_accept_nicepay(text,text,text), public.cherry_confirm_nicepay(uuid,timestamptz,integer,integer),
    public.cherry_claim_nicepay(text,integer), public.cherry_nicepay_expirations(text) to service_role;
