-- A one-off "send now" for queued notices outside 08:00-21:00 (owner, 2026-12-10: the first Alimtalk to the
-- 6-month subscriber who paid at 19:30 goes out tonight). An operator sets cherry_settings.notify_any_hour_until a
-- few minutes ahead; the worker's next claims ignore the night rule until then. Null or past means the night rule.

set local lock_timeout = '5s';

alter table public.cherry_settings add column notify_any_hour_until timestamptz;

CREATE OR REPLACE FUNCTION public.cherry_claim_notifications(p_limit integer, p_lease_seconds integer, p_any_hour boolean DEFAULT false)
 RETURNS SETOF cherry_notifications
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
    if not (select settings.notifications_enabled from public.cherry_settings as settings) then return; end if;
    -- A message that waited must not go out at night, unless an operator opened a short window for it.
    if (pg_catalog.now() at time zone 'Asia/Seoul')::time not between time '08:00' and time '20:59:59' and not p_any_hour
        and not coalesce((select settings.notify_any_hour_until > pg_catalog.now() from public.cherry_settings as settings), false)
    then return; end if;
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
        order by candidate.send_after limit p_limit for update skip locked
    )
    returning message.*;
end;
$function$;
