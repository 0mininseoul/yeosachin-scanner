-- The '첫 목록 지연' (baseline_delayed) notice is no longer sent (owner, 2026-12-10): cherry_enqueue_due stops queueing
-- it. The prod definition is otherwise unchanged. No baseline_delayed row existed when this was written.

set local lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.cherry_enqueue_due(p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;
