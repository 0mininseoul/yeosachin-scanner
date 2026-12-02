-- Cherry 12/1 open: four plans (1 and 6 months, early-bird and reservation), Groble recurring billing,
-- reservations linked by phone number, and a refund reason for reported targets.
-- Additive for the running code: no existing function changes its signature. The functions re-created at the
-- end change behaviour only for Groble recurring subscriptions (groble_cycle_months is not null).
set local lock_timeout = '5s';
set local statement_timeout = '2min';

alter table public.cherry_offers
    add column billing_months smallint not null default 1 check (billing_months between 1 and 12);
alter table public.cherry_subscriptions
    -- Set when Groble renews this subscription by itself every this many months.
    add column groble_cycle_months smallint check (groble_cycle_months between 1 and 12),
    -- When Groble said the subscription ended. Until then, one ended here may still be billed there.
    add column groble_terminated_at timestamptz;
alter table public.cherry_refunds drop constraint cherry_refunds_reason_check;
alter table public.cherry_refunds add constraint cherry_refunds_reason_check check (reason in (
    'target_private', 'target_not_found', 'target_too_large', 'target_blocked', 'target_reported', 'baseline_failed', 'operator'));

-- The list price is only the discount reference now; it is not sold.
update public.cherry_offers set price_krw = 10000, active = false, updated_at = now() where code = 'standard';
-- Product IDs stay as they are: they become known from the first webhook of each product.
insert into public.cherry_offers as offer (code, name, price_krw, audience, lock_months, billing_months, active, ends_at,
    groble_payment_address)
values
    ('reservation', '사전혜택가 1개월', 4900, 'reservation', 12, 1, true, '2027-12-01 00:00:00+09', 'EkE6Vv'),
    ('reservation_6m', '사전혜택가 6개월', 27000, 'reservation', 12, 6, true, '2027-12-01 00:00:00+09', 'KVEWDL'),
    ('earlybird_monthly', '얼리버드 1개월 구독', 7900, 'everyone', null, 1, true, null, 'KEKYDL'),
    ('earlybird_6m', '얼리버드 6개월 구독', 39000, 'everyone', null, 6, true, null, 'VFVdLk')
on conflict (code) do update set name = excluded.name, price_krw = excluded.price_krw, audience = excluded.audience,
    lock_months = excluded.lock_months, billing_months = excluded.billing_months, active = excluded.active,
    ends_at = excluded.ends_at, groble_payment_address = excluded.groble_payment_address, updated_at = now();

-- Reserved numbers typed by members. Only counts are read: five per member and five per address each KST day.
create table public.cherry_reservation_claim_attempts (
    id bigint generated always as identity primary key,
    user_id uuid not null references public.users (id) on delete cascade,
    ip_hash text not null check (char_length(ip_hash) between 1 and 128),
    outcome text not null check (outcome in ('claimed', 'in_use', 'not_found')),
    created_at timestamptz not null default now()
);
create index cherry_reservation_claim_attempts_user_idx on public.cherry_reservation_claim_attempts (user_id, created_at);
create index cherry_reservation_claim_attempts_ip_idx on public.cherry_reservation_claim_attempts (ip_hash, created_at);
alter table public.cherry_reservation_claim_attempts enable row level security;
revoke all on table public.cherry_reservation_claim_attempts from public, anon, authenticated, service_role;
grant select, insert, delete on table public.cherry_reservation_claim_attempts to service_role;

-- A reservation the member linked (by checkout or by number) comes first, then the one their Kakao contact matches.
create or replace function public.cherry_reservation_hash_for(p_user uuid) returns text
language sql stable security definer set search_path = '' as $$
    select coalesce(
        (select claim.reservation_hash from public.cherry_reservation_claims as claim where claim.user_id = p_user),
        (select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(reservation.email, 'UTF8')), 'hex')
        from public.users as account
        join public.namchin_launch_reservations as reservation
            on reservation.phone = account.phone_number_normalized
            or reservation.email = pg_catalog.lower(pg_catalog.btrim(account.email))
        where account.id = p_user
        order by (reservation.phone = account.phone_number_normalized) desc, reservation.consented_at
        limit 1))
$$;

-- One plan per term (1 and 6 months): the reservation pair when the member holds a reservation and both
-- reservation plans are on sale, otherwise the pair sold to everyone.
create function public.cherry_resolve_plan_offers(p_user uuid, p_at timestamptz default now())
returns table (code text, name text, price_krw integer, billing_months smallint, audience text, groble_payment_address text)
language sql stable security definer set search_path = '' as $$
    with mine as (
        select claim.confirmed, claim.locked_until from public.cherry_reservation_claims as claim where claim.user_id = p_user
    ), available as (
        select public.cherry_reservation_hash_for(p_user) as hash
    ), reserved as (
        select case
            when exists (select 1 from mine where mine.confirmed or mine.locked_until > p_at) then true
            when (select available.hash from available) is null then false
            else not exists (
                select 1 from public.cherry_reservation_claims as claim
                join available on claim.reservation_hash = available.hash
                where claim.user_id <> p_user and (claim.confirmed or claim.locked_until > p_at)
            )
        end as eligible
    ), candidates as (
        select offer.code, offer.name, offer.price_krw, offer.billing_months, offer.audience, offer.groble_payment_address
        from public.cherry_offers as offer, reserved
        where offer.active and offer.code <> 'standard' and offer.billing_months in (1, 6)
            and (offer.starts_at is null or offer.starts_at <= p_at)
            and (offer.ends_at is null or offer.ends_at > p_at)
            and (offer.audience = 'everyone' or reserved.eligible)
    ), chosen as (
        select case when (select pg_catalog.count(distinct candidate.billing_months) from candidates as candidate
            where candidate.audience = 'reservation') = 2 then 'reservation' else 'everyone' end as audience
    )
    select distinct on (candidate.billing_months) candidate.code, candidate.name, candidate.price_krw,
        candidate.billing_months, candidate.audience, candidate.groble_payment_address
    from candidates as candidate, chosen
    where candidate.audience = chosen.audience
    order by candidate.billing_months, candidate.price_krw, candidate.code
$$;

-- The 6-argument cherry_begin_checkout with the plan the member picked on the card.
create function public.cherry_begin_plan_checkout(
    p_user uuid, p_target_check uuid, p_terms_version text, p_offer_code text, p_expected_amount integer,
    p_variant text default null, p_source text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_settings public.cherry_settings%rowtype;
    v_account public.users%rowtype;
    v_target public.cherry_target_checks%rowtype;
    v_offer public.cherry_offers%rowtype;
    v_subscription public.cherry_subscriptions%rowtype;
    v_payment public.cherry_payments%rowtype;
    v_attribution record;
    v_hash text;
    v_product text;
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
    -- Only a plan this member is offered right now; a reservation plan needs the member's own reservation.
    select offer.* into v_offer from public.cherry_offers as offer
    where offer.code = p_offer_code
        and exists (select 1 from public.cherry_resolve_plan_offers(p_user, v_now) as available
            where available.code = p_offer_code);
    if not found then
        return pg_catalog.jsonb_build_object('outcome', 'offer_unavailable');
    end if;
    if p_expected_amount is distinct from v_offer.price_krw then
        return pg_catalog.jsonb_build_object('outcome', 'price_changed', 'amountKrw', v_offer.price_krw);
    end if;
    -- The Groble product ID is learned from the first webhook; the order reference identifies the payment until then.
    if (v_settings.payment_provider = 'groble' and v_offer.groble_payment_address is null)
        or (v_settings.payment_provider = 'toss' and v_offer.billing_months <> 1) then
        return pg_catalog.jsonb_build_object('outcome', 'payment_unavailable');
    end if;
    v_product := case when v_settings.payment_provider = 'groble' then v_offer.groble_product_id end;
    if exists (select 1 from public.cherry_payments as payment
        join public.cherry_subscriptions as waiting on waiting.id = payment.subscription_id
        where waiting.user_id = p_user and waiting.status = 'awaiting_payment' and payment.status = 'processing') then
        return pg_catalog.jsonb_build_object('outcome', 'payment_in_progress');
    end if;
    if v_offer.audience = 'reservation'
        and not exists (select 1 from public.cherry_reservation_claims where user_id = p_user and confirmed) then
        -- A reservation linked by number keeps its hold; a checkout holds the Kakao-matched one for six hours.
        v_hash := public.cherry_reservation_hash_for(p_user);
        if v_hash is null then
            return pg_catalog.jsonb_build_object('outcome', 'offer_unavailable');
        end if;
        delete from public.cherry_reservation_claims where user_id = p_user and not confirmed and reservation_hash <> v_hash;
        insert into public.cherry_reservation_claims as claim (reservation_hash, user_id, locked_until)
        values (v_hash, p_user, v_now + interval '6 hours')
        on conflict (reservation_hash) do update set user_id = excluded.user_id,
            locked_until = case when claim.user_id = excluded.user_id
                then greatest(claim.locked_until, excluded.locked_until) else excluded.locked_until end
            where not claim.confirmed and (claim.user_id = excluded.user_id or claim.locked_until <= v_now);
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

    -- The order keeps its identity while plan, price, product, and provider are unchanged.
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
    if found and (v_payment.offer_code <> v_offer.code or v_payment.amount_krw <> v_offer.price_krw
        or v_payment.provider <> v_settings.payment_provider or v_payment.groble_product_id is distinct from v_product) then
        update public.cherry_payments set status = 'canceled', failure_code = 'superseded', updated_at = v_now
        where id = v_payment.id;
        v_payment := null;
    end if;
    if v_payment.id is null then
        insert into public.cherry_payments (subscription_id, user_id, cycle, provider, order_ref, offer_code,
            amount_krw, groble_product_id, variant, source, attribution)
        values (v_subscription.id, p_user, 1, v_settings.payment_provider,
            'chr_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), v_offer.code, v_offer.price_krw,
            v_product, v_subscription.variant, v_subscription.source, v_subscription.attribution)
        returning * into v_payment;
    end if;
    return pg_catalog.jsonb_build_object('outcome', 'ready', 'subscriptionId', v_subscription.id,
        'paymentId', v_payment.id, 'orderRef', v_payment.order_ref, 'amountKrw', v_payment.amount_krw,
        'provider', v_payment.provider, 'grobleAddress', v_offer.groble_payment_address);
end;
$$;

-- A paid round of a Groble subscription (subscription_payment.completed). INITIAL is the order the member
-- opened; every RENEWAL carries the same order reference and adds one round until nextBillingDate.
create function public.cherry_record_subscription_payment(
    p_event_id text, p_order_ref text, p_provider_payment_id text, p_product_id text, p_amount_krw integer,
    p_paid_at timestamptz, p_billing_reason text, p_round integer, p_next_billing_on date, p_cycle_months integer,
    p_buyer_phone text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_first public.cherry_payments%rowtype;
    v_subscription public.cherry_subscriptions%rowtype;
    v_months integer;
    v_start timestamptz;
    v_end timestamptz := (p_next_billing_on::timestamp at time zone 'Asia/Seoul');
    v_disposition text;
begin
    if p_billing_reason is null or p_billing_reason not in ('INITIAL', 'RENEWAL') or p_round is null or p_round < 1
        or p_amount_krw is null or p_amount_krw <= 0 then
        raise exception 'CHERRY_SUBSCRIPTION_PAYMENT_INVALID';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-payment:' || p_provider_payment_id, 0));
    if exists (select 1 from public.cherry_payment_events where event_id = p_event_id) then
        return pg_catalog.jsonb_build_object('disposition', 'duplicate_event');
    end if;
    -- The first order of the subscription; its lock also orders a renewal behind the first payment.
    select * into v_first from public.cherry_payments where order_ref = p_order_ref and provider = 'groble' for update;
    if exists (select 1 from public.cherry_payments where provider_payment_id = p_provider_payment_id) then
        v_disposition := 'duplicate_payment';
    elsif v_first.id is null then
        v_disposition := 'unmatched';
    else
        select * into strict v_subscription from public.cherry_subscriptions where id = v_first.subscription_id for update;
        v_months := greatest(1, least(12, coalesce(p_cycle_months,
            (select offer.billing_months from public.cherry_offers as offer where offer.code = v_first.offer_code), 1)));
        if p_billing_reason = 'INITIAL' then
            if v_first.provider_payment_id is not null then
                -- A second first payment for one order.
                v_disposition := 'unmatched';
            elsif v_first.amount_krw <> p_amount_krw
                or (v_first.groble_product_id is not null and v_first.groble_product_id is distinct from p_product_id) then
                update public.cherry_payments set status = 'review', review_reason = 'amount_or_product_mismatch',
                    provider_payment_id = p_provider_payment_id, paid_at = p_paid_at, updated_at = v_now
                where id = v_first.id;
                v_disposition := 'review';
            else
                if v_first.groble_product_id is null then
                    update public.cherry_payments set groble_product_id = p_product_id where id = v_first.id;
                    update public.cherry_offers set groble_product_id = p_product_id, updated_at = v_now
                    where code = v_first.offer_code and groble_product_id is null
                        and not exists (select 1 from public.cherry_offers as taken where taken.groble_product_id = p_product_id);
                end if;
                v_disposition := public.cherry_apply_paid(v_first.id, p_provider_payment_id, p_paid_at);
                if v_disposition = 'activated' then
                    -- The paid period follows Groble's billing cycle, not the first stored list.
                    if v_end is null or v_end <= p_paid_at then
                        v_end := p_paid_at + pg_catalog.make_interval(months => v_months);
                    end if;
                    update public.cherry_payments set period_start = p_paid_at, period_end = v_end, updated_at = v_now
                    where id = v_first.id;
                    update public.cherry_subscriptions set groble_cycle_months = v_months, current_period_start = p_paid_at,
                        current_period_end = v_end, price_lock_until = null, updated_at = v_now
                    where id = v_subscription.id;
                end if;
            end if;
        elsif v_subscription.status = 'awaiting_payment' or not v_first.granted then
            -- The first payment has not arrived yet: kept for an operator, nothing starts from a renewal.
            v_disposition := 'renewal_before_initial';
        elsif exists (select 1 from public.cherry_payments as paid
            where paid.subscription_id = v_subscription.id and paid.cycle = p_round and paid.granted) then
            v_disposition := 'duplicate_round';
        else
            v_start := coalesce(v_subscription.current_period_end, p_paid_at);
            if v_end is null or v_end <= v_start then
                v_end := v_start + pg_catalog.make_interval(months => v_months);
            end if;
            if v_subscription.status = 'ended' or p_amount_krw <> v_subscription.price_krw then
                insert into public.cherry_payments (subscription_id, user_id, cycle, provider, order_ref, offer_code,
                    amount_krw, status, review_reason, provider_payment_id, groble_product_id, paid_at,
                    variant, source, attribution)
                values (v_subscription.id, v_subscription.user_id, p_round, 'groble',
                    'chr_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), v_subscription.offer_code,
                    p_amount_krw, 'review',
                    case when v_subscription.status = 'ended' then 'subscription_ended' else 'amount_mismatch' end,
                    p_provider_payment_id, p_product_id, p_paid_at,
                    v_subscription.variant, v_subscription.source, v_subscription.attribution);
                v_disposition := 'review';
            else
                insert into public.cherry_payments (subscription_id, user_id, cycle, provider, order_ref, offer_code,
                    amount_krw, status, granted, provider_payment_id, groble_product_id, period_start, period_end, paid_at,
                    variant, source, attribution)
                values (v_subscription.id, v_subscription.user_id, p_round, 'groble',
                    'chr_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), v_subscription.offer_code,
                    p_amount_krw, 'paid', true, p_provider_payment_id, p_product_id, v_start, v_end, p_paid_at,
                    v_subscription.variant, v_subscription.source, v_subscription.attribution);
                update public.cherry_subscriptions set status = case when status = 'past_due' then 'active' else status end,
                    status_reason = case when status in ('active', 'past_due') then null else status_reason end,
                    current_period_start = v_start, current_period_end = v_end, cancel_at_period_end = false,
                    groble_cycle_months = v_months, billing_next_attempt_at = null,
                    -- A lapsed plan missed days, so the next check reads both lists again.
                    followers_listed_at = case when status = 'past_due' then null else followers_listed_at end,
                    following_listed_at = case when status = 'past_due' then null else following_listed_at end,
                    next_check_at = case when status = 'past_due' then v_now else next_check_at end, updated_at = v_now
                where id = v_subscription.id;
                v_disposition := 'renewed';
            end if;
        end if;
    end if;
    insert into public.cherry_payment_events (event_id, provider, event_type, provider_payment_id, order_ref, amount_krw, disposition)
    values (p_event_id, 'groble', 'subscription_payment.completed', p_provider_payment_id, p_order_ref, p_amount_krw, v_disposition);
    return pg_catalog.jsonb_build_object('disposition', v_disposition, 'subscriptionId', v_first.subscription_id);
end;
$$;

-- Other Groble subscription events. A failure is final only after Groble's retries; the subscription
-- ends when Groble says so (subscription.terminated), not when a period passes here.
create function public.cherry_record_subscription_event(
    p_event_id text, p_event_type text, p_order_ref text, p_provider_payment_id text, p_amount_krw integer,
    p_occurred_at timestamptz, p_final boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_subscription public.cherry_subscriptions%rowtype;
    v_disposition text;
begin
    if p_event_type is null or p_event_type not in
        ('subscription_payment.failed', 'subscription.cancel_requested', 'subscription.terminated') then
        raise exception 'CHERRY_SUBSCRIPTION_EVENT_INVALID';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-subscription-event:' || p_event_id, 0));
    if exists (select 1 from public.cherry_payment_events where event_id = p_event_id) then
        return pg_catalog.jsonb_build_object('disposition', 'duplicate_event');
    end if;
    select subscription.* into v_subscription from public.cherry_subscriptions as subscription
    join public.cherry_payments as payment on payment.subscription_id = subscription.id
    where payment.order_ref = p_order_ref and payment.provider = 'groble'
    for update of subscription;
    if v_subscription.id is null or v_subscription.status = 'awaiting_payment' then
        v_disposition := 'unmatched';
    elsif p_event_type = 'subscription_payment.failed' then
        if coalesce(p_final, false) then
            update public.cherry_subscriptions set status = case when status = 'active' then 'past_due' else status end,
                status_reason = 'payment_failed', updated_at = v_now
            where id = v_subscription.id and status in ('active', 'past_due');
            if found then
                perform public.cherry_queue_notification(v_subscription.id, 'payment_failed',
                    'groble-failed:' || v_subscription.id::text || ':'
                        || coalesce(public.cherry_kst_date(v_subscription.current_period_end)::text, ''), '{}'::jsonb);
            end if;
            v_disposition := 'payment_failed_final';
        else
            v_disposition := 'payment_failed';
        end if;
    elsif p_event_type = 'subscription.cancel_requested' then
        -- Paid time runs to the period end; an ended subscription records that Groble stopped billing too.
        update public.cherry_subscriptions set cancel_at_period_end = true, updated_at = v_now where id = v_subscription.id;
        v_disposition := 'subscription_cancel_requested';
    else
        update public.cherry_subscriptions set groble_terminated_at = coalesce(groble_terminated_at, p_occurred_at, v_now),
            updated_at = v_now
        where id = v_subscription.id;
        if v_subscription.status = 'ended' then
            v_disposition := 'already_ended';
        else
            update public.cherry_subscriptions set status = 'ended', status_reason = 'groble_terminated', ended_at = v_now,
                next_check_at = null, updated_at = v_now
            where id = v_subscription.id;
            update public.cherry_checks set status = 'failed', error_code = 'subscription_ended', finished_at = v_now,
                lease_token = null, lease_expires_at = null
            where subscription_id = v_subscription.id and status = 'queued';
            update public.cherry_payments set status = 'canceled', failure_code = 'subscription_ended', updated_at = v_now
            where subscription_id = v_subscription.id and status = 'ready';
            v_disposition := 'terminated';
        end if;
    end if;
    insert into public.cherry_payment_events (event_id, provider, event_type, provider_payment_id, order_ref, amount_krw, disposition)
    values (p_event_id, 'groble', p_event_type, p_provider_payment_id, p_order_ref, p_amount_krw, v_disposition);
    return pg_catalog.jsonb_build_object('disposition', v_disposition, 'subscriptionId', v_subscription.id);
end;
$$;

-- A refunded round (subscription_payment.refunded). Groble keeps the subscription, so the service keeps
-- running; a refund an operator opened here is closed and the member is told.
create function public.cherry_record_subscription_refund(
    p_event_id text, p_provider_payment_id text, p_amount_krw integer, p_partial boolean
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_payment public.cherry_payments%rowtype;
    v_refunded integer;
    v_refund record;
    v_disposition text;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-payment:' || p_provider_payment_id, 0));
    if exists (select 1 from public.cherry_payment_events where event_id = p_event_id) then
        return pg_catalog.jsonb_build_object('disposition', 'duplicate_event');
    end if;
    select * into v_payment from public.cherry_payments
    where provider = 'groble' and provider_payment_id = p_provider_payment_id for update;
    if not found then
        v_disposition := 'unmatched';
    else
        v_refunded := case when p_partial
            then least(v_payment.amount_krw, v_payment.refunded_krw + p_amount_krw) else v_payment.amount_krw end;
        update public.cherry_payments set refunded_krw = v_refunded,
            status = case when v_refunded >= amount_krw then 'refunded' else 'partially_refunded' end,
            updated_at = pg_catalog.now()
        where id = v_payment.id;
        for v_refund in
            update public.cherry_refunds set status = 'done', done_at = pg_catalog.now(), updated_at = pg_catalog.now()
            where payment_id = v_payment.id and status in ('pending', 'processing', 'manual_required')
            returning id, subscription_id, amount_krw
        loop
            perform public.cherry_queue_notification(v_refund.subscription_id, 'refund_done', 'refund:' || v_refund.id::text,
                pg_catalog.jsonb_build_object('refundKrw', v_refund.amount_krw));
        end loop;
        v_disposition := case when v_refunded >= v_payment.amount_krw then 'refunded' else 'partially_refunded' end;
    end if;
    insert into public.cherry_payment_events (event_id, provider, event_type, provider_payment_id, amount_krw, disposition)
    values (p_event_id, 'groble', 'subscription_payment.refunded', p_provider_payment_id, p_amount_krw, v_disposition);
    return pg_catalog.jsonb_build_object('disposition', v_disposition, 'subscriptionId', v_payment.subscription_id);
end;
$$;

-- A member who was not recognized by Kakao links a reservation by its phone number, without an SMS code.
-- One reservation serves one member; a number already in use says only that.
create function public.cherry_claim_reservation_by_phone(
    p_user uuid, p_phone text, p_ip_hash text, p_daily_limit integer default 5
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_day_start timestamptz := (public.cherry_kst_date(pg_catalog.clock_timestamp())::timestamp at time zone 'Asia/Seoul');
    v_email text;
    v_hash text;
    v_mine public.cherry_reservation_claims%rowtype;
    v_outcome text;
begin
    if p_phone is null or p_phone !~ '^\+8210[0-9]{8}$' or p_ip_hash is null then
        raise exception 'CHERRY_RESERVATION_CLAIM_INVALID';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-reservation-claims', 0));
    if (select pg_catalog.count(*) from public.cherry_reservation_claim_attempts as attempt
            where attempt.user_id = p_user and attempt.created_at >= v_day_start) >= p_daily_limit
        or (select pg_catalog.count(*) from public.cherry_reservation_claim_attempts as attempt
            where attempt.ip_hash = p_ip_hash and attempt.created_at >= v_day_start) >= p_daily_limit then
        return pg_catalog.jsonb_build_object('outcome', 'limited');
    end if;
    select reservation.email into v_email from public.namchin_launch_reservations as reservation where reservation.phone = p_phone;
    if v_email is null then
        v_outcome := 'not_found';
    else
        v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_email, 'UTF8')), 'hex');
        select * into v_mine from public.cherry_reservation_claims where user_id = p_user;
        if v_mine.confirmed then
            -- The member already paid with a reservation; nothing moves.
            v_outcome := 'claimed';
        elsif exists (select 1 from public.cherry_reservation_claims as claim
            where claim.reservation_hash = v_hash and claim.user_id <> p_user and (claim.confirmed or claim.locked_until > v_now)) then
            v_outcome := 'in_use';
        else
            delete from public.cherry_reservation_claims where user_id = p_user and not confirmed and reservation_hash <> v_hash;
            -- Only an expired hold of another member can remain on this reservation here.
            delete from public.cherry_reservation_claims where reservation_hash = v_hash and user_id <> p_user and not confirmed;
            -- A checkout hold another member made after the check above stays theirs: this member gets in_use.
            insert into public.cherry_reservation_claims as claim (reservation_hash, user_id, confirmed, locked_until)
            values (v_hash, p_user, false, coalesce((select pg_catalog.max(offer.ends_at) from public.cherry_offers as offer
                where offer.audience = 'reservation' and offer.active), v_now + interval '1 year'))
            on conflict (reservation_hash) do update set locked_until = greatest(claim.locked_until, excluded.locked_until)
                where claim.user_id = excluded.user_id;
            v_outcome := case when found then 'claimed' else 'in_use' end;
        end if;
    end if;
    insert into public.cherry_reservation_claim_attempts (user_id, ip_hash, outcome) values (p_user, p_ip_hash, v_outcome);
    delete from public.cherry_reservation_claim_attempts where created_at < v_now - interval '7 days';
    return pg_catalog.jsonb_build_object('outcome', v_outcome);
end;
$$;

-- An operator frees a reservation another member linked first, so the reserver can link it.
create function public.cherry_release_reservation_claim(p_phone text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_email text;
    v_claim public.cherry_reservation_claims%rowtype;
begin
    select reservation.email into v_email from public.namchin_launch_reservations as reservation where reservation.phone = p_phone;
    if v_email is null then
        return pg_catalog.jsonb_build_object('outcome', 'not_found');
    end if;
    select * into v_claim from public.cherry_reservation_claims
    where reservation_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_email, 'UTF8')), 'hex') for update;
    if not found then
        return pg_catalog.jsonb_build_object('outcome', 'not_claimed');
    elsif v_claim.confirmed then
        -- A paid reservation is a price promise to that member; moving it is handled by hand.
        return pg_catalog.jsonb_build_object('outcome', 'confirmed');
    end if;
    delete from public.cherry_reservation_claims where reservation_hash = v_claim.reservation_hash;
    return pg_catalog.jsonb_build_object('outcome', 'done');
end;
$$;

-- ---------------------------------------------------------------------------
-- Existing functions, re-created unchanged except for Groble recurring subscriptions.
-- ---------------------------------------------------------------------------
create or replace function public.cherry_apply_check(p_check uuid, p_lease uuid, p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_check public.cherry_checks%rowtype;
    v_subscription public.cherry_subscriptions%rowtype;
    v_settings public.cherry_settings%rowtype;
    v_report uuid;
    v_new integer := 0;
    v_items integer := coalesce((p_payload ->> 'items')::integer, 0);
begin
    select * into v_check from public.cherry_checks where id = p_check for update;
    if not found or v_check.status <> 'running' or v_check.lease_token is distinct from p_lease then
        raise exception 'CHERRY_CHECK_FENCE';
    end if;
    select * into strict v_subscription from public.cherry_subscriptions where id = v_check.subscription_id for update;
    if v_subscription.status not in ('preparing', 'active') then raise exception 'CHERRY_CHECK_FENCE'; end if;
    select * into strict v_settings from public.cherry_settings;

    insert into public.cherry_relations as relation (subscription_id, instagram_id, username, full_name, is_private, is_verified,
        is_follower, is_following, follower_new_at, following_new_at, follower_misses, following_misses,
        follower_missing_since, following_missing_since, updated_at)
    select v_subscription.id, entry.id, entry.username, entry.full_name, entry.is_private, entry.is_verified,
        entry.follower, entry.following, case when entry.follower_new then v_now end,
        case when entry.following_new then v_now end, entry.follower_misses, entry.following_misses,
        entry.follower_missing_since, entry.following_missing_since, v_now
    from pg_catalog.jsonb_to_recordset(coalesce(p_payload -> 'relations', '[]'::jsonb)) as entry(
        id text, username text, full_name text, is_private boolean, is_verified boolean, follower boolean, following boolean,
        follower_new boolean, following_new boolean, follower_misses smallint, following_misses smallint,
        follower_missing_since timestamptz, following_missing_since timestamptz)
    on conflict (subscription_id, instagram_id) do update set username = excluded.username, full_name = excluded.full_name,
        is_private = excluded.is_private, is_verified = excluded.is_verified,
        is_follower = excluded.is_follower, is_following = excluded.is_following,
        follower_new_at = case when not excluded.is_follower then null
            else coalesce(relation.follower_new_at, excluded.follower_new_at) end,
        following_new_at = case when not excluded.is_following then null
            else coalesce(relation.following_new_at, excluded.following_new_at) end,
        follower_misses = excluded.follower_misses, following_misses = excluded.following_misses,
        follower_missing_since = excluded.follower_missing_since,
        following_missing_since = excluded.following_missing_since, updated_at = v_now;
    delete from public.cherry_relations where subscription_id = v_subscription.id and not is_follower and not is_following;

    select pg_catalog.count(*) into v_new
    from pg_catalog.jsonb_to_recordset(coalesce(p_payload -> 'events', '[]'::jsonb)) as entry(kind text)
    where entry.kind = 'new';
    if v_new > 0 then
        insert into public.cherry_reports (subscription_id, check_id, report_date, new_count)
        values (v_subscription.id, v_check.id, public.cherry_kst_date(v_now), v_new)
        on conflict (check_id) do update set new_count = public.cherry_reports.new_count + excluded.new_count,
            status = 'building', attempts = 0, lease_token = null, lease_expires_at = null
        returning id into v_report;
    end if;
    insert into public.cherry_mutual_events (subscription_id, check_id, report_id, kind, certainty, position, instagram_id,
        username, full_name, is_private, is_verified, detected_at, detail_status, ai_status)
    select v_subscription.id, v_check.id, case when entry.kind = 'new' then v_report end, entry.kind, entry.certainty,
        entry.position, entry.id, entry.username, entry.full_name, entry.is_private, entry.is_verified, v_now,
        case when entry.kind = 'new' then 'pending' else 'skipped' end,
        case when entry.kind = 'new' then 'pending' else 'skipped' end
    from pg_catalog.jsonb_to_recordset(coalesce(p_payload -> 'events', '[]'::jsonb)) as entry(
        id text, username text, full_name text, is_private boolean, is_verified boolean, kind text, certainty text, position integer)
    on conflict (check_id, instagram_id) do nothing;

    if v_check.kind = 'baseline' then
        -- A Groble subscription already has its paid period from the payment; only a pass starts it here.
        update public.cherry_subscriptions set status = 'active', baseline_at = v_now,
            current_period_start = coalesce(current_period_start, v_now),
            current_period_end = coalesce(current_period_end, v_now + interval '1 month'),
            items_period_start = v_now, items_used = 0,
            next_check_at = public.cherry_next_check_at(v_subscription.id, v_now, v_settings.check_hour_kst)
        where id = v_subscription.id and status = 'preparing';
        update public.cherry_payments set period_start = v_now, period_end = v_now + interval '1 month', updated_at = v_now
        where subscription_id = v_subscription.id and cycle = 1 and granted and period_start is null;
        perform public.cherry_queue_notification(v_subscription.id, 'baseline_ready', 'baseline:' || v_subscription.id::text,
            pg_catalog.jsonb_build_object('mutuals', coalesce((p_payload ->> 'mutuals')::integer, 0)));
    end if;
    update public.cherry_subscriptions set last_checked_at = v_now, failure_streak = 0,
        -- A direction that was not read keeps its old count, so its change stays pending.
        followers_count = coalesce((p_payload #>> '{followers,count}')::integer, followers_count),
        followers_gap = coalesce((p_payload #>> '{followers,gap}')::integer, followers_gap),
        followers_listed_at = case when p_payload ? 'followers' then v_now else followers_listed_at end,
        following_count = coalesce((p_payload #>> '{following,count}')::integer, following_count),
        following_gap = coalesce((p_payload #>> '{following,gap}')::integer, following_gap),
        following_listed_at = case when p_payload ? 'following' then v_now else following_listed_at end,
        unavailable_code = null, unavailable_since = null, updated_at = v_now,
        items_used = case
            when v_check.kind = 'baseline' then items_used
            when items_period_start is null or items_period_start <= v_now - interval '1 month' then v_items
            else items_used + v_items end,
        items_period_start = case
            when items_period_start is null or items_period_start <= v_now - interval '1 month' then v_now
            else items_period_start end
    where id = v_subscription.id;
    update public.cherry_checks set status = 'succeeded', finished_at = v_now, error_code = null, items_collected = v_items,
        result = p_payload -> 'result', lease_token = null, lease_expires_at = null
    where id = v_check.id;
    return pg_catalog.jsonb_build_object('newEvents', v_new, 'reportId', v_report);
end;
$$;

create or replace function public.cherry_enqueue_due(p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_settings public.cherry_settings%rowtype;
    v_checks integer := 0;
    v_row record;
begin
    select * into strict v_settings from public.cherry_settings;
    -- Period ends are processed even while monitoring is off.
    for v_row in
        select subscription.* from public.cherry_subscriptions as subscription
        where subscription.status = 'active' and subscription.current_period_end <= p_now
            -- Groble renews a recurring subscription by itself; only a canceled one ends at its period end.
            and ((subscription.payment_provider = 'groble' and subscription.groble_cycle_months is null)
                or subscription.cancel_at_period_end)
        for update skip locked limit 200
    loop
        if v_row.cancel_at_period_end then
            update public.cherry_subscriptions set status = 'ended', status_reason = 'canceled', ended_at = p_now,
                next_check_at = null, updated_at = p_now where id = v_row.id;
        else
            update public.cherry_subscriptions set status = 'past_due', status_reason = 'renewal_required',
                updated_at = p_now where id = v_row.id;
            perform public.cherry_queue_notification(v_row.id, 'subscription_lapsed',
                'lapsed:' || v_row.id::text || ':' || v_row.current_period_end::date::text, '{}'::jsonb);
        end if;
    end loop;
    -- Automatic billing that could not run for a day stops checks instead of leaving the plan open forever.
    for v_row in
        update public.cherry_subscriptions set status = 'past_due', status_reason = 'payment_failed', updated_at = p_now
        where status = 'active' and payment_provider = 'toss' and not cancel_at_period_end
            and current_period_end <= p_now - interval '1 day'
        returning id, current_period_end
    loop
        perform public.cherry_queue_notification(v_row.id, 'payment_failed',
            'billing-late:' || v_row.id::text || ':' || v_row.current_period_end::date::text, '{}'::jsonb);
    end loop;
    update public.cherry_subscriptions set status = 'ended', status_reason = 'payment_lapsed', ended_at = p_now,
        next_check_at = null, updated_at = p_now
    where status = 'past_due' and current_period_end <= p_now - interval '4 days' and groble_cycle_months is null
        -- A charge with an unknown outcome must be settled before the service ends.
        and not exists (select 1 from public.cherry_payments as payment
            where payment.subscription_id = public.cherry_subscriptions.id and payment.status = 'processing');
    -- Groble retries a failed renewal and then announces the end; this closes one whose end was never heard.
    update public.cherry_subscriptions set status = 'ended', status_reason = 'payment_lapsed', ended_at = p_now,
        next_check_at = null, updated_at = p_now
    where status in ('active', 'past_due') and groble_cycle_months is not null
        and current_period_end <= p_now - interval '14 days';
    for v_row in
        select subscription.id, subscription.current_period_end, subscription.price_lock_until
        from public.cherry_subscriptions as subscription
        where subscription.status = 'active' and subscription.payment_provider = 'groble'
            and subscription.groble_cycle_months is null and not subscription.cancel_at_period_end
            and subscription.current_period_end between p_now and p_now + interval '3 days'
    loop
        perform public.cherry_queue_notification(v_row.id, 'renewal_due',
            'renewal:' || v_row.id::text || ':' || v_row.current_period_end::date::text,
            pg_catalog.jsonb_build_object('periodEnd', v_row.current_period_end));
    end loop;
    -- The locked price ends with this period: tell the member before the next charge.
    for v_row in
        select subscription.id, subscription.current_period_end, offer.price_krw
        from public.cherry_subscriptions as subscription
        join public.cherry_offers as offer on offer.code = 'standard'
        where subscription.status = 'active' and not subscription.cancel_at_period_end
            and subscription.payment_provider <> 'grant' and subscription.groble_cycle_months is null
            and (subscription.price_lock_until is null or subscription.price_lock_until <= subscription.current_period_end)
            and subscription.price_krw <> offer.price_krw
            and subscription.current_period_end between p_now and p_now + interval '7 days'
    loop
        perform public.cherry_queue_notification(v_row.id, 'price_change',
            'price:' || v_row.id::text || ':' || v_row.current_period_end::date::text,
            pg_catalog.jsonb_build_object('periodEnd', v_row.current_period_end, 'priceKrw', v_row.price_krw));
    end loop;
    for v_row in
        select subscription.id from public.cherry_subscriptions as subscription
        where subscription.status = 'preparing' and subscription.first_paid_at <= p_now - interval '24 hours'
    loop
        perform public.cherry_queue_notification(v_row.id, 'baseline_delayed', 'baseline-delayed:' || v_row.id::text, '{}'::jsonb);
    end loop;

    if v_settings.monitoring_enabled then
        for v_row in
            select subscription.id from public.cherry_subscriptions as subscription
            where subscription.status = 'active' and subscription.next_check_at <= p_now
                and subscription.current_period_end > p_now
            order by subscription.next_check_at
            for update skip locked limit 500
        loop
            insert into public.cherry_checks (subscription_id, kind, check_date)
            values (v_row.id, 'daily', public.cherry_kst_date(p_now))
            on conflict do nothing;
            update public.cherry_subscriptions set updated_at = p_now,
                next_check_at = public.cherry_next_check_at(v_row.id, p_now, v_settings.check_hour_kst)
            where id = v_row.id;
            v_checks := v_checks + 1;
        end loop;
    end if;
    return pg_catalog.jsonb_build_object('checks', v_checks);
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
    -- Groble renews a recurring subscription by itself; an order here would start a second one.
    if not found or v_subscription.payment_provider = 'grant' or v_subscription.groble_cycle_months is not null then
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

create or replace function public.cherry_member_action(p_user uuid, p_action text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_subscription public.cherry_subscriptions%rowtype;
begin
    select * into v_subscription from public.cherry_subscriptions
    where user_id = p_user and status in ('preparing', 'active', 'past_due') for update;
    if not found then return pg_catalog.jsonb_build_object('outcome', 'not_found'); end if;
    -- Billing that Groble runs is stopped or resumed there, not here.
    if p_action in ('cancel', 'resume') and v_subscription.groble_cycle_months is not null then
        return pg_catalog.jsonb_build_object('outcome', 'groble_managed');
    end if;
    if p_action = 'cancel' and v_subscription.status in ('active', 'past_due') then
        update public.cherry_subscriptions set cancel_at_period_end = true, updated_at = pg_catalog.now()
        where id = v_subscription.id;
        return pg_catalog.jsonb_build_object('outcome', 'done');
    elsif p_action = 'resume' and v_subscription.status = 'active' and v_subscription.payment_provider <> 'grant'
        and v_subscription.current_period_end > pg_catalog.now() then
        update public.cherry_subscriptions set cancel_at_period_end = false, updated_at = pg_catalog.now()
        where id = v_subscription.id;
        return pg_catalog.jsonb_build_object('outcome', 'done');
    elsif p_action = 'cancel_preparing' and v_subscription.status = 'preparing'
        and v_subscription.first_paid_at <= pg_catalog.now() - interval '24 hours' then
        return public.cherry_end_with_refund(v_subscription.id, 'baseline_failed') || pg_catalog.jsonb_build_object('outcome', 'done');
    end if;
    return pg_catalog.jsonb_build_object('outcome', 'not_allowed');
end;
$$;

-- New functions are server-only, like every Cherry function.
do $$
declare
    v_function regprocedure;
begin
    for v_function in select proc.oid::regprocedure from pg_catalog.pg_proc as proc
        join pg_catalog.pg_namespace as space on space.oid = proc.pronamespace
        where space.nspname = 'public' and proc.proname in ('cherry_resolve_plan_offers', 'cherry_begin_plan_checkout',
            'cherry_record_subscription_payment', 'cherry_record_subscription_event', 'cherry_record_subscription_refund',
            'cherry_claim_reservation_by_phone', 'cherry_release_reservation_claim') loop
        execute pg_catalog.format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
        execute pg_catalog.format('grant execute on function %s to service_role', v_function);
    end loop;
end;
$$;
