-- Cherry console "ID 조회": keep every pre-payment account lookup (the ID a visitor typed and the public
-- follower/following counts it found) instead of deleting it after 7 days.
-- * cherry_retention_batch: same body as the live function, except the 7-day delete of cherry_target_checks becomes
--   (a) clearing the AI summary and profile photo URL after 7 days and (b) closing lookups left open for an hour.
--   Rows still go with the member's account (users FK cascade and cherry_purge_account).
-- * cherry_submit_target_report: its fallback that finds an account's Instagram ID from a lookup keeps reading only the
--   last 7 days, as it did while older lookups were deleted (a username may have changed hands since).
-- * Indexes for the per-lookup limit/dedupe counts, the console list and the weekly clean-up, now that rows accumulate.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

create index if not exists cherry_target_checks_created_idx on public.cherry_target_checks (created_at);
create index if not exists cherry_target_checks_username_idx on public.cherry_target_checks (username, created_at);
create index if not exists cherry_target_checks_scrub_idx on public.cherry_target_checks (created_at)
    where analysis is not null or profile_pic_url is not null;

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
    -- Lookups stay (the console's ID log); a week on, only the ID, name and counts are kept.
    update public.cherry_target_checks set analysis = null, profile_pic_url = null
    where created_at < pg_catalog.now() - interval '7 days' and (analysis is not null or profile_pic_url is not null);
    -- The worker gives up on a lookup after 30 minutes; one still open an hour later ended as "확인할 수 없어요".
    update public.cherry_target_checks set status = 'done', result_code = 'unavailable', completed_at = pg_catalog.now(),
        lease_token = null, lease_expires_at = null
    where status in ('queued', 'running') and created_at < pg_catalog.now() - interval '1 hour';
    return pg_catalog.jsonb_build_object('events', v_events, 'purged', v_purged);
end;
$$;

do $patch$
declare
    v_function constant regprocedure := 'public.cherry_submit_target_report(text,text,text,text,text,integer,integer)'::regprocedure;
    v_old constant text := $old$        where lookup.username = v_username and lookup.instagram_id is not null
        order by lookup.created_at desc limit 1$old$;
    v_new constant text := $new$        where lookup.username = v_username and lookup.instagram_id is not null
            and lookup.created_at > v_now - interval '7 days'
        order by lookup.created_at desc limit 1$new$;
    v_definition text := pg_catalog.pg_get_functiondef(v_function);
begin
    if (pg_catalog.length(v_definition) - pg_catalog.length(pg_catalog.replace(v_definition, v_old, ''))) / pg_catalog.length(v_old) <> 1 then
        raise exception 'CHERRY_REPORT_LOOKUP_ANCHOR_NOT_FOUND_ONCE';
    end if;
    execute pg_catalog.replace(v_definition, v_old, v_new);
end
$patch$;
