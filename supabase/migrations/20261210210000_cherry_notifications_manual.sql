-- Cherry notices go out as Alimtalk only (owner, 2026-12-10). A notice that cannot go out as Alimtalk (no template
-- for a text-only notice, Kakao refused it, or Kakao later reported it undelivered) becomes 'manual': the worker never
-- claims it again, and the operator texts it by hand from the console, as with every notice while 알림 발송 is off.

set local lock_timeout = '5s';

-- delivery_checked_at: when the worker settled whether an Alimtalk it handed over reached the member (delivered,
-- handed back as 'manual', or 'unconfirmed' after two hours). A re-sent notice clears it, so it is asked about again.
alter table public.cherry_notifications
    drop constraint cherry_notifications_status_check,
    add constraint cherry_notifications_status_check check (status in
        ('queued', 'sending', 'sent', 'failed', 'unconfirmed', 'canceled', 'blocked', 'manual')),
    add column delivery_checked_at timestamptz;

create index cherry_notifications_alimtalk_unchecked_idx on public.cherry_notifications (sent_at)
    where status = 'sent' and channel = 'alimtalk' and delivery_checked_at is null;

-- A reported account holds its manual texts too, and a rebuilt report replaces its manual text like a queued one.
CREATE OR REPLACE FUNCTION public.cherry_hold_subscription(p_subscription uuid, p_report uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
    v_subscription public.cherry_subscriptions%rowtype;
begin
    select * into v_subscription from public.cherry_subscriptions where id = p_subscription for update;
    if not found or v_subscription.status not in ('preparing', 'active', 'past_due') then return false; end if;
    insert into public.cherry_target_holds (subscription_id, report_id, prior_status, prior_reason)
    values (p_subscription, p_report, v_subscription.status, v_subscription.status_reason)
    on conflict (subscription_id) do nothing;
    -- Checks are only claimed for preparing and active subscriptions, so this stops collection.
    update public.cherry_subscriptions set status = 'paused', status_reason = 'target_reported', updated_at = pg_catalog.now()
    where id = p_subscription;
    -- Only notices that carry what was observed. Stop and refund notices still go out.
    update public.cherry_notifications set status = 'blocked', error_code = 'target_reported'
    where subscription_id = p_subscription and status in ('queued', 'manual') and kind in ('new_mutual', 'baseline_ready');
    return true;
end;
$function$;

CREATE OR REPLACE FUNCTION public.cherry_finish_report(p_report uuid, p_lease uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
    v_report public.cherry_reports%rowtype;
begin
    update public.cherry_reports set status = 'ready', ready_at = pg_catalog.now(), lease_token = null, lease_expires_at = null
    where id = p_report and status = 'building' and lease_token = p_lease returning * into v_report;
    if not found then return false; end if;
    -- A second look before the first notice went out replaces it.
    update public.cherry_notifications set status = 'canceled', error_code = 'replaced'
    where report_id = v_report.id and kind = 'new_mutual' and status in ('queued', 'manual');
    perform public.cherry_queue_notification(v_report.subscription_id, 'new_mutual',
        'report:' || v_report.id::text || ':' || v_report.new_count::text,
        pg_catalog.jsonb_build_object('count', v_report.new_count, 'confirmed', (select pg_catalog.count(*)
            from public.cherry_mutual_events as event where event.report_id = v_report.id and event.certainty = 'confirmed')),
        v_report.id);
    return true;
end;
$function$;
