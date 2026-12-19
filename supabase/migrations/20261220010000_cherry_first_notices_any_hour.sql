-- The first two notices of a new subscription, '구독 시작' (welcome) and the first list (baseline_ready), go out at any
-- hour for two hours after the first payment (owner, 2026-12-20): a member who just paid is waiting for them. Every
-- other notice, and a first list that took longer, still waits for the morning. Notices already queued keep the time
-- they were given.

set local lock_timeout = '5s';

create function public.cherry_first_notice_now(p_kind text, p_first_paid_at timestamptz, p_at timestamptz) returns boolean
language sql immutable set search_path = '' as $$
    select p_kind in ('welcome', 'baseline_ready')
        and coalesce(p_at < p_first_paid_at + interval '2 hours', false)
$$;
revoke all on function public.cherry_first_notice_now(text, timestamptz, timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.cherry_first_notice_now(text, timestamptz, timestamptz) to service_role;

create or replace function public.cherry_queue_notification(
    p_subscription uuid, p_kind text, p_dedupe text, p_payload jsonb, p_report uuid default null
) returns void
language sql security definer set search_path = '' as $$
    insert into public.cherry_notifications (subscription_id, kind, dedupe_key, payload, report_id, send_after)
    select p_subscription, p_kind, p_dedupe, p_payload, p_report,
        case when public.cherry_first_notice_now(p_kind, (select subscription.first_paid_at
                from public.cherry_subscriptions as subscription where subscription.id = p_subscription), pg_catalog.now())
            then pg_catalog.now()
            else public.cherry_notify_at(pg_catalog.now(), settings.notify_hour_kst) end
    from public.cherry_settings as settings
    on conflict (dedupe_key) do nothing
$$;

create or replace function public.cherry_claim_notifications(p_limit integer, p_lease_seconds integer, p_any_hour boolean default false)
returns setof public.cherry_notifications
language plpgsql security definer set search_path = '' as $$
declare
    v_night boolean;
begin
    if not (select settings.notifications_enabled from public.cherry_settings as settings) then return; end if;
    -- At night only a new member's first notices go out, unless an operator opened a short window for the rest.
    v_night := (pg_catalog.now() at time zone 'Asia/Seoul')::time not between time '08:00' and time '20:59:59' and not p_any_hour
        and not coalesce((select settings.notify_any_hour_until > pg_catalog.now() from public.cherry_settings as settings), false);
    -- The worker stopped after the provider call may have happened: never send it twice.
    update public.cherry_notifications set status = 'unconfirmed', error_code = 'lease_expired', lease_token = null
    where status = 'sending' and lease_expires_at < pg_catalog.now();
    update public.cherry_notifications set status = 'canceled', error_code = 'expired'
    where status = 'queued' and send_after < pg_catalog.now() - interval '36 hours';
    return query
    update public.cherry_notifications as message set status = 'sending', attempts = message.attempts + 1,
        lease_token = pg_catalog.gen_random_uuid(),
        lease_expires_at = pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds)
    where message.id in (
        select candidate.id from public.cherry_notifications as candidate
        where candidate.status = 'queued' and candidate.send_after <= pg_catalog.now()
            and (not v_night or public.cherry_first_notice_now(candidate.kind, (select subscription.first_paid_at
                from public.cherry_subscriptions as subscription where subscription.id = candidate.subscription_id), pg_catalog.now()))
        order by candidate.send_after limit p_limit for update skip locked
    )
    returning message.*;
end;
$$;
