-- Cherry console "ID 조회" (lookup log): keep every pre-payment account lookup — the ID a visitor typed and the
-- public follower/following counts it found — instead of deleting it after 7 days. Rows still go with the member's
-- account (users FK cascade and cherry_purge_account). Same body as the live function minus that one delete.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

create or replace function public.cherry_retention_batch(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_events jsonb;
    v_subscription uuid;
    v_purged integer := 0;
begin
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', expired.id, 'images', expired.images)), '[]'::jsonb)
    into v_events from (
        select event.id, event.images from public.cherry_mutual_events as event
        where event.images <> '[]'::jsonb and event.detected_at < pg_catalog.now() - interval '30 days'
        order by event.detected_at limit p_limit
    ) as expired;
    for v_subscription in
        select subscription.id from public.cherry_subscriptions as subscription
        where subscription.status = 'ended' and subscription.purged_at is null
            and subscription.ended_at < pg_catalog.now() - interval '30 days'
            and not exists (select 1 from public.cherry_mutual_events as event
                where event.subscription_id = subscription.id and event.images <> '[]'::jsonb)
        limit p_limit for update skip locked
    loop
        perform public.cherry_purge_subscription(v_subscription);
        v_purged := v_purged + 1;
    end loop;
    for v_subscription in
        select subscription.id from public.cherry_subscriptions as subscription
        where subscription.status = 'awaiting_payment' and subscription.updated_at < pg_catalog.now() - interval '7 days'
            and not exists (select 1 from public.cherry_payments as payment
                where payment.subscription_id = subscription.id and payment.status in ('processing', 'review'))
        limit p_limit for update skip locked
    loop
        update public.cherry_payments set status = 'canceled', failure_code = 'abandoned', updated_at = pg_catalog.now()
        where subscription_id = v_subscription and status = 'ready';
        update public.cherry_subscriptions set status = 'ended', status_reason = 'abandoned', ended_at = pg_catalog.now()
        where id = v_subscription;
        perform public.cherry_purge_subscription(v_subscription);
        v_purged := v_purged + 1;
    end loop;
    delete from public.cherry_reservation_claims where not confirmed and locked_until < pg_catalog.now() - interval '7 days';
    return pg_catalog.jsonb_build_object('events', v_events, 'purged', v_purged);
end;
$$;
