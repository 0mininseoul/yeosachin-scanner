-- 체리 회원 탈퇴 (owner, 2026-12-19). Until now leaving erased everything Cherry had stored for the member
-- (cherry_purge_account). From here withdrawal ends the subscription, refunds nothing on its own and erases only the
-- name, email and phone number, and the profile pictures stored for the mutual report. The rest stays for the operator,
-- under the same retention rules as any ended subscription.
--
-- A member who leaves while a subscription runs keeps even those three for now: the operator still has to cancel the
-- recurring payment in Groble. They move to their own table, because public.users holds each email and phone number
-- once and the same person may sign up again the same day.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

create table public.cherry_withdrawn_contacts (
    account_id uuid primary key references public.users (id) on delete cascade,
    name text,
    email text,
    phone_number_normalized text,
    created_at timestamptz not null default now()
);
alter table public.cherry_withdrawn_contacts enable row level security;
revoke all on table public.cherry_withdrawn_contacts from public, anon, authenticated, service_role;
-- Rows are written and removed only by the functions below.
grant select on table public.cherry_withdrawn_contacts to service_role;

-- Work an operator still owes a member: a Groble recurring payment nobody has cancelled, or a refund not sent yet.
-- The first rule is the console's 그로블 정기결제 해지 list.
create function public.cherry_operator_work_open(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
    select exists (select 1 from public.cherry_subscriptions as subscription
            where subscription.user_id = p_user and subscription.status = 'ended'
                and subscription.groble_cycle_months is not null and subscription.groble_terminated_at is null
                and not subscription.cancel_at_period_end)
        or exists (select 1 from public.cherry_refunds as refund
            join public.cherry_subscriptions as subscription on subscription.id = refund.subscription_id
            where subscription.user_id = p_user and refund.status in ('pending', 'processing', 'manual_required'))
$$;

-- The Cherry part of an account deletion, run before public.users loses the contacts. Safe to run again.
create function public.cherry_withdraw_account(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_live boolean;
begin
    -- The same lock a checkout takes, so none can open behind this.
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-checkout:' || p_user::text, 0));
    -- Payments before subscriptions, the order a payment webhook locks them in.
    update public.cherry_payments set status = 'canceled', failure_code = 'account_deleted', updated_at = v_now
    where user_id = p_user and status = 'ready';
    perform 1 from public.cherry_subscriptions where user_id = p_user order by id for update;
    v_live := exists (select 1 from public.cherry_subscriptions
        where user_id = p_user and status in ('preparing', 'active', 'paused', 'past_due'));

    update public.cherry_subscriptions set status = 'ended', status_reason = 'account_deleted', ended_at = v_now,
        next_check_at = null, updated_at = v_now
    where user_id = p_user and status <> 'ended';
    update public.cherry_checks as queued set status = 'failed', error_code = 'subscription_ended', finished_at = v_now,
        lease_token = null, lease_expires_at = null
    from public.cherry_subscriptions as subscription
    where subscription.id = queued.subscription_id and subscription.user_id = p_user and queued.status = 'queued';

    if v_live or public.cherry_operator_work_open(p_user) then
        -- A second run after public.users was erased finds only the placeholder address, which is nobody's contact.
        insert into public.cherry_withdrawn_contacts (account_id, name, email, phone_number_normalized)
        select account.id, account.name, account.email, account.phone_number_normalized from public.users as account
        where account.id = p_user and account.email not like 'retired+%@deleted.invalid'
        on conflict (account_id) do nothing;
    end if;

    -- A notice without a recipient is never sent, so nothing reaches a member who left, whatever is queued later.
    update public.cherry_notifications as notice set status = 'canceled', error_code = 'account_deleted'
    from public.cherry_subscriptions as subscription
    where subscription.id = notice.subscription_id and subscription.user_id = p_user and notice.status in ('queued', 'manual');
    update public.cherry_subscriptions set recipient_phone = null, recipient_email = null, updated_at = v_now
    where user_id = p_user and (recipient_phone is not null or recipient_email is not null);

    -- A stored card may not outlive the member: nothing may be charged to it again.
    delete from public.cherry_billing_keys where user_id = p_user;
end;
$$;

-- The contacts go when the last of that work is done, whoever reports it: the operator's 해지 완료 or 환불 완료, or
-- Groble's own webhook. Work is never open for a free pass or a plan already set to stop in Groble, so only the event
-- itself, not its absence, removes a contact.
create function public.cherry_drop_settled_contacts() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
begin
    if tg_table_name = 'cherry_refunds' then
        select subscription.user_id into v_user from public.cherry_subscriptions as subscription where subscription.id = new.subscription_id;
    else
        v_user := new.user_id;
    end if;
    -- Two closing events at once would each still see the other's work open: the second waits here, then looks again.
    perform 1 from public.cherry_withdrawn_contacts where account_id = v_user for update;
    if not public.cherry_operator_work_open(v_user) then
        delete from public.cherry_withdrawn_contacts where account_id = v_user;
    end if;
    return null;
end;
$$;
create trigger cherry_subscriptions_drop_settled_contacts
    after update of cancel_at_period_end, groble_terminated_at on public.cherry_subscriptions
    for each row when (new.status = 'ended' and ((new.cancel_at_period_end and not old.cancel_at_period_end)
        or (new.groble_terminated_at is not null and old.groble_terminated_at is null)))
    execute function public.cherry_drop_settled_contacts();
create trigger cherry_refunds_drop_settled_contacts
    after update of status on public.cherry_refunds
    for each row when (new.status = 'done' and old.status <> 'done')
    execute function public.cherry_drop_settled_contacts();

-- The stored profile pictures of the mutual report, promised to go with the account. Read before the files are deleted,
-- so a failed delete can be tried again; cherry_forget_account_avatars then drops the records.
create function public.cherry_account_avatar_keys(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
    select coalesce(pg_catalog.jsonb_agg(avatar.image_key), '[]'::jsonb)
    from public.cherry_subscriptions as subscription
    join public.cherry_avatars as avatar on avatar.subscription_id = subscription.id
    where subscription.user_id = p_user and avatar.image_key is not null
$$;

revoke all on function public.cherry_operator_work_open(uuid), public.cherry_withdraw_account(uuid),
    public.cherry_drop_settled_contacts(), public.cherry_account_avatar_keys(uuid)
    from public, anon, authenticated, service_role;
grant execute on function public.cherry_operator_work_open(uuid), public.cherry_withdraw_account(uuid),
    public.cherry_account_avatar_keys(uuid) to service_role;

COMMIT;
