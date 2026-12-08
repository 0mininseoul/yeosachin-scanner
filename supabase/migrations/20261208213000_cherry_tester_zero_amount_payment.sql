-- Cherry: a tester's 0원 first payment (a seller's 100% coupon) activates the order, so the owner can test the real
-- Groble payment -> webhook -> activation path without paying. Anyone else's 0원 first payment still goes to review as
-- amount_or_product_mismatch (20261208190000), and a 0원 renewal stays a review event for everyone.
-- The order keeps its listed amount_krw (cherry_payments needs amount_krw > 0); the event row records the 0원 paid.
-- Everything else is the 20261208190000 body unchanged.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

CREATE OR REPLACE FUNCTION public.cherry_record_subscription_payment(p_event_id text, p_order_ref text, p_provider_payment_id text, p_product_id text, p_amount_krw integer, p_paid_at timestamp with time zone, p_billing_reason text, p_round integer, p_next_billing_on date, p_cycle_months integer, p_buyer_phone text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
        or p_amount_krw is null or p_amount_krw < 0 then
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
            elsif (v_first.amount_krw <> p_amount_krw
                    -- A Cherry tester may pay a first order with a 100% coupon to try the real payment path.
                    and not (p_amount_krw = 0
                        and exists (select 1 from public.cherry_settings as settings
                            where v_first.user_id = any (settings.tester_user_ids))))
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
            if p_amount_krw = 0 then
                -- A 0원 round has no payment row to hold it (amount_krw > 0); the event row below keeps it for an operator.
                v_disposition := 'review';
            elsif v_subscription.status = 'ended' or p_amount_krw <> v_subscription.price_krw then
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
$function$;
