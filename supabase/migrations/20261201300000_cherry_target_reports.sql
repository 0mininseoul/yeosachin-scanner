-- Cherry target reports. A report from the monitored account stops collection, pending result notices
-- and report access for every subscription of that account in one transaction, before anyone checks
-- who sent it. An operator then confirms (permanent block, prorated refund) or releases (resume).
-- Additive only: new tables and functions, and check constraints that gain a value.
set local lock_timeout = '5s';
set local statement_timeout = '2min';

create table public.cherry_target_reports (
    id uuid primary key default gen_random_uuid(),
    username text not null check (username = lower(username) and char_length(username) between 1 and 30),
    -- Looked up from earlier subscriptions or lookups, so the stop survives a handle change. When neither
    -- knows the handle, the worker looks the profile up once (account_checked_at).
    instagram_id text,
    account_checked_at timestamptz,
    reporter_contact text not null check (char_length(reporter_contact) between 3 and 120),
    reporter_relation text not null check (reporter_relation in ('self', 'proxy')),
    body text not null default '' check (char_length(body) <= 2000),
    ip_hash text,
    status text not null default 'suspended' check (status in ('suspended', 'confirmed', 'released')),
    held_count integer not null default 0 check (held_count >= 0),
    received_at timestamptz not null default now(),
    -- When collection and notices were actually stopped.
    suspended_at timestamptz,
    confirmed_at timestamptz,
    confirmed_by uuid,
    released_at timestamptz,
    released_by uuid,
    resolution_note text check (char_length(resolution_note) <= 500)
);
create index cherry_target_reports_open_username_idx on public.cherry_target_reports (username) where status = 'suspended';
create index cherry_target_reports_open_instagram_idx on public.cherry_target_reports (instagram_id)
    where status = 'suspended' and instagram_id is not null;
create index cherry_target_reports_ip_idx on public.cherry_target_reports (ip_hash, received_at);
create index cherry_target_reports_recent_idx on public.cherry_target_reports (received_at desc);

-- What a subscription was doing before a report stopped it, so a release can put it back.
create table public.cherry_target_holds (
    subscription_id uuid primary key references public.cherry_subscriptions (id) on delete cascade,
    report_id uuid not null references public.cherry_target_reports (id) on delete restrict,
    prior_status text not null check (prior_status in ('preparing', 'active', 'past_due')),
    prior_reason text,
    held_at timestamptz not null default now()
);
create index cherry_target_holds_report_idx on public.cherry_target_holds (report_id);

-- New values for existing checks. The current list is read back and extended, so a value another
-- migration added first (in either order) is kept.
do $$
declare
    v_item record;
    v_definition text;
    v_values text[];
begin
    for v_item in select * from (values
        ('cherry_notifications', 'cherry_notifications_status_check', 'status', 'blocked'),
        ('cherry_notifications', 'cherry_notifications_kind_check', 'kind', 'welcome'),
        ('cherry_refunds', 'cherry_refunds_reason_check', 'reason', 'target_reported')
    ) as item (table_name, constraint_name, column_name, added)
    loop
        select pg_catalog.pg_get_constraintdef(con.oid) into v_definition
        from pg_catalog.pg_constraint as con
        where con.conrelid = ('public.' || v_item.table_name)::regclass and con.conname = v_item.constraint_name;
        if v_definition is null then
            raise exception 'CHERRY_CHECK_MISSING %', v_item.constraint_name;
        end if;
        select pg_catalog.array_agg(found.value[1]) into v_values
        from pg_catalog.regexp_matches(v_definition, '''([^'']+)''', 'g') as found (value);
        if not (v_item.added = any (v_values)) then
            execute pg_catalog.format('alter table public.%I drop constraint %I', v_item.table_name, v_item.constraint_name);
            -- An IN list is stored as ARRAY['a'::text, ...], the same form the original checks have.
            execute pg_catalog.format('alter table public.%I add constraint %I check (%I in (%s))',
                v_item.table_name, v_item.constraint_name, v_item.column_name,
                (select pg_catalog.string_agg(pg_catalog.quote_literal(value), ', ')
                    from pg_catalog.unnest(v_values || v_item.added) as value));
        end if;
    end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Is this account stopped? An open report or a permanent block, by handle or by account id.
-- ---------------------------------------------------------------------------
create function public.cherry_target_suspended(p_instagram_id text, p_username text) returns boolean
language sql stable security definer set search_path = '' as $$
    select exists (
        select 1 from public.cherry_target_reports as report
        where report.status = 'suspended'
            and (report.username = pg_catalog.lower(p_username)
                or (p_instagram_id is not null and report.instagram_id = p_instagram_id))
    ) or exists (
        select 1 from public.cherry_target_blocks as block
        where block.username = pg_catalog.lower(p_username)
            or (p_instagram_id is not null and block.instagram_id = p_instagram_id)
    )
$$;

create function public.cherry_subscription_suspended(p_subscription uuid) returns boolean
language sql stable security definer set search_path = '' as $$
    select coalesce((
        select public.cherry_target_suspended(subscription.target_instagram_id, subscription.target_username)
        from public.cherry_subscriptions as subscription where subscription.id = p_subscription
    ), false)
$$;

-- Internal: pause one live subscription for a report and hold back its result notices.
create function public.cherry_hold_subscription(p_subscription uuid, p_report uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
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
    where subscription_id = p_subscription and status = 'queued' and kind in ('new_mutual', 'baseline_ready');
    return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- Report intake (no sign-in). Accepting a report stops the account at once.
-- ---------------------------------------------------------------------------
create function public.cherry_submit_target_report(
    p_username text, p_contact text, p_relation text, p_body text, p_ip_hash text,
    p_ip_daily_limit integer, p_total_daily_limit integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_username text := pg_catalog.lower(pg_catalog.btrim(p_username));
    v_instagram_id text;
    v_report uuid;
    v_subscription uuid;
    v_held integer := 0;
begin
    -- Reports, holds and their resolution run one at a time so a release never misses a new hold.
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-target-reports', 0));
    if (select pg_catalog.count(*) from public.cherry_target_reports
        where ip_hash = p_ip_hash and received_at > v_now - interval '1 day') >= p_ip_daily_limit
        or (select pg_catalog.count(*) from public.cherry_target_reports
            where received_at > v_now - interval '1 day') >= p_total_daily_limit then
        return pg_catalog.jsonb_build_object('outcome', 'limited');
    end if;
    select coalesce((
        select subscription.target_instagram_id from public.cherry_subscriptions as subscription
        where pg_catalog.lower(subscription.target_username) = v_username and subscription.purged_at is null
        order by subscription.created_at desc limit 1
    ), (
        select lookup.instagram_id from public.cherry_target_checks as lookup
        where lookup.username = v_username and lookup.instagram_id is not null
        order by lookup.created_at desc limit 1
    )) into v_instagram_id;
    insert into public.cherry_target_reports (username, instagram_id, reporter_contact, reporter_relation, body, ip_hash,
        received_at, suspended_at)
    values (v_username, v_instagram_id, pg_catalog.btrim(p_contact), p_relation, coalesce(p_body, ''), p_ip_hash, v_now, v_now)
    returning id into v_report;
    for v_subscription in
        select subscription.id from public.cherry_subscriptions as subscription
        where subscription.status in ('preparing', 'active', 'past_due')
            and (pg_catalog.lower(subscription.target_username) = v_username
                or (v_instagram_id is not null and subscription.target_instagram_id = v_instagram_id))
        order by subscription.id
    loop
        if public.cherry_hold_subscription(v_subscription, v_report) then v_held := v_held + 1; end if;
    end loop;
    update public.cherry_target_reports set held_count = v_held where id = v_report;
    return pg_catalog.jsonb_build_object('outcome', 'accepted');
end;
$$;

-- The worker found a subscription that started after the report (or was missed): stop it too.
create function public.cherry_hold_reported_subscription(p_subscription uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_subscription public.cherry_subscriptions%rowtype;
    v_report uuid;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-target-reports', 0));
    select * into v_subscription from public.cherry_subscriptions where id = p_subscription;
    if not found then return pg_catalog.jsonb_build_object('held', false); end if;
    select report.id into v_report from public.cherry_target_reports as report
    where report.status = 'suspended'
        and (report.username = pg_catalog.lower(v_subscription.target_username)
            or (report.instagram_id is not null and report.instagram_id = v_subscription.target_instagram_id))
    order by report.received_at limit 1;
    if v_report is null or not public.cherry_hold_subscription(p_subscription, v_report) then
        return pg_catalog.jsonb_build_object('held', false);
    end if;
    update public.cherry_target_reports set held_count = held_count + 1 where id = v_report;
    return pg_catalog.jsonb_build_object('held', true);
end;
$$;

-- A report under a handle nobody here has seen (the account may have been renamed since it was
-- registered) carries no account id yet. The worker looks the profile up once and records the id here,
-- which stops subscriptions kept under the old handle as well.
create function public.cherry_report_accounts_pending(p_limit integer) returns table (id uuid, username text)
language sql stable security definer set search_path = '' as $$
    select report.id, report.username from public.cherry_target_reports as report
    where report.status = 'suspended' and report.instagram_id is null and report.account_checked_at is null
        and report.received_at > pg_catalog.now() - interval '7 days'
    order by report.received_at limit p_limit
$$;

create function public.cherry_set_report_account(p_report uuid, p_instagram_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_report public.cherry_target_reports%rowtype;
    v_subscription uuid;
    v_held integer := 0;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-target-reports', 0));
    select * into v_report from public.cherry_target_reports where id = p_report for update;
    if not found then return pg_catalog.jsonb_build_object('held', 0); end if;
    update public.cherry_target_reports set account_checked_at = pg_catalog.now(),
        instagram_id = coalesce(instagram_id, nullif(p_instagram_id, ''))
    where id = p_report;
    if v_report.status <> 'suspended' or v_report.instagram_id is not null or coalesce(p_instagram_id, '') = '' then
        return pg_catalog.jsonb_build_object('held', 0);
    end if;
    for v_subscription in
        select subscription.id from public.cherry_subscriptions as subscription
        where subscription.status in ('preparing', 'active', 'past_due') and subscription.target_instagram_id = p_instagram_id
        order by subscription.id
    loop
        if public.cherry_hold_subscription(v_subscription, p_report) then v_held := v_held + 1; end if;
    end loop;
    update public.cherry_target_reports set held_count = held_count + v_held where id = p_report;
    return pg_catalog.jsonb_build_object('held', v_held);
end;
$$;

-- ---------------------------------------------------------------------------
-- Operator resolution
-- ---------------------------------------------------------------------------
-- Confirmed: block the account for every member and end its subscriptions with a prorated refund.
-- Groble refunds stay manual_required for the operator, like every Groble refund.
create function public.cherry_confirm_target_report(p_report uuid, p_operator uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_report public.cherry_target_reports%rowtype;
    v_names text[];
    v_ids text[];
    v_subscription uuid;
    v_result jsonb;
    v_refund integer;
    v_ended integer := 0;
    v_total integer := 0;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-target-reports', 0));
    select * into v_report from public.cherry_target_reports where id = p_report for update;
    if not found or v_report.status <> 'suspended' then
        return pg_catalog.jsonb_build_object('outcome', 'not_allowed');
    end if;
    -- Every open report about the same account is settled together.
    with settled as (
        update public.cherry_target_reports as report set status = 'confirmed', confirmed_at = v_now, confirmed_by = p_operator,
            resolution_note = case when report.id = p_report then nullif(pg_catalog.btrim(p_note), '') else report.resolution_note end
        where report.status = 'suspended'
            and (report.username = v_report.username
                or (v_report.instagram_id is not null and report.instagram_id = v_report.instagram_id))
        returning report.username, report.instagram_id
    )
    select pg_catalog.array_agg(distinct settled.username),
        coalesce(pg_catalog.array_agg(distinct settled.instagram_id) filter (where settled.instagram_id is not null), '{}')
    into v_names, v_ids from settled;

    insert into public.cherry_target_blocks (instagram_id, username, note, created_by)
    values (v_report.instagram_id, v_report.username, pg_catalog.left('신고 본인 확인 ' || p_report::text, 500), p_operator)
    on conflict do nothing;
    update public.cherry_target_blocks set instagram_id = v_report.instagram_id
    where username = v_report.username and instagram_id is null and v_report.instagram_id is not null
        and not exists (select 1 from public.cherry_target_blocks as other where other.instagram_id = v_report.instagram_id);

    for v_subscription in
        select subscription.id from public.cherry_subscriptions as subscription
        where subscription.status in ('preparing', 'active', 'paused', 'past_due')
            and (pg_catalog.lower(subscription.target_username) = any (v_names) or subscription.target_instagram_id = any (v_ids))
        order by subscription.id
    loop
        v_result := public.cherry_end_with_refund(v_subscription, 'target_reported');
        if coalesce((v_result ->> 'ended')::boolean, false) then
            v_refund := coalesce((v_result ->> 'refundKrw')::integer, 0);
            v_ended := v_ended + 1;
            v_total := v_total + v_refund;
            perform public.cherry_queue_notification(v_subscription, 'target_unavailable', 'unavailable:' || v_subscription::text,
                pg_catalog.jsonb_build_object('code', 'blocked', 'refundKrw', v_refund));
        end if;
        delete from public.cherry_target_holds where subscription_id = v_subscription;
    end loop;
    return pg_catalog.jsonb_build_object('outcome', 'done', 'ended', v_ended, 'refundKrw', v_total);
end;
$$;

-- Released (not the owner, or unfounded): once no report about the account is open, held
-- subscriptions go back to what they were doing and their held notices are queued again.
create function public.cherry_release_target_report(p_report uuid, p_operator uuid, p_note text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_report public.cherry_target_reports%rowtype;
    v_hold public.cherry_target_holds%rowtype;
    v_subscription public.cherry_subscriptions%rowtype;
    v_paused interval;
    v_resumed integer := 0;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cherry-target-reports', 0));
    select * into v_report from public.cherry_target_reports where id = p_report for update;
    if not found or v_report.status <> 'suspended' then
        return pg_catalog.jsonb_build_object('outcome', 'not_allowed');
    end if;
    update public.cherry_target_reports set status = 'released', released_at = v_now, released_by = p_operator,
        resolution_note = nullif(pg_catalog.btrim(p_note), '')
    where id = p_report;
    if public.cherry_target_suspended(v_report.instagram_id, v_report.username) then
        return pg_catalog.jsonb_build_object('outcome', 'done', 'resumed', 0);
    end if;
    for v_hold in
        select hold.* from public.cherry_target_holds as hold
        join public.cherry_subscriptions as subscription on subscription.id = hold.subscription_id
        where hold.report_id = p_report
            or pg_catalog.lower(subscription.target_username) = v_report.username
            or (v_report.instagram_id is not null and subscription.target_instagram_id = v_report.instagram_id)
        order by hold.subscription_id
        for update of hold
    loop
        delete from public.cherry_target_holds where subscription_id = v_hold.subscription_id;
        select * into v_subscription from public.cherry_subscriptions where id = v_hold.subscription_id for update;
        -- A subscription that ended meanwhile stays ended, and its held notices stay held.
        continue when v_subscription.status <> 'paused';
        -- The paid time did not run while stopped: every period still open when the hold began is moved
        -- on by the time it was held.
        v_paused := v_now - v_hold.held_at;
        update public.cherry_payments set period_end = period_end + v_paused, updated_at = v_now
        where subscription_id = v_hold.subscription_id and granted and period_end > v_hold.held_at;
        update public.cherry_subscriptions set
            -- A lapsed plan that was paid for during the hold comes back active.
            status = case when v_hold.prior_status = 'past_due' and current_period_end > v_hold.held_at then 'active'
                else v_hold.prior_status end,
            status_reason = case when v_hold.prior_status = 'past_due' and current_period_end > v_hold.held_at then null
                else v_hold.prior_reason end,
            current_period_end = case when current_period_end > v_hold.held_at then current_period_end + v_paused
                else current_period_end end,
            updated_at = v_now
        where id = v_hold.subscription_id;
        -- Notices older than 36 hours are dropped by the next claim, as for any late notice.
        update public.cherry_notifications set status = 'queued', error_code = null
        where subscription_id = v_hold.subscription_id and status = 'blocked' and error_code = 'target_reported';
        v_resumed := v_resumed + 1;
    end loop;
    return pg_catalog.jsonb_build_object('outcome', 'done', 'resumed', v_resumed);
end;
$$;

-- ---------------------------------------------------------------------------
-- Member reads that re-check the stop every time they are opened.
-- ---------------------------------------------------------------------------
-- One page per subscription: the current mutual list, newest mutuals first.
create function public.cherry_mutual_report(p_subscription uuid, p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
    select case
        when public.cherry_target_suspended(subscription.target_instagram_id, subscription.target_username)
            then pg_catalog.jsonb_build_object('suspended', true, 'username', subscription.target_username)
        else pg_catalog.jsonb_build_object('suspended', false, 'username', subscription.target_username,
            'status', subscription.status, 'checkedAt', subscription.last_checked_at, 'baselineAt', subscription.baseline_at,
            'total', counts.total, 'public', counts.total - counts.private, 'private', counts.private,
            'accounts', coalesce(listed.accounts, '[]'::jsonb))
    end
    from public.cherry_subscriptions as subscription
    cross join lateral (
        select pg_catalog.count(*)::integer as total, (pg_catalog.count(*) filter (where relation.is_private))::integer as private
        from public.cherry_relations as relation
        where relation.subscription_id = subscription.id and relation.is_follower and relation.is_following
    ) as counts
    cross join lateral (
        select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('username', relation.username, 'fullName', relation.full_name,
            'isPrivate', relation.is_private)
            order by greatest(relation.follower_new_at, relation.following_new_at) desc nulls last, relation.username) as accounts
        from public.cherry_relations as relation
        where relation.subscription_id = subscription.id and relation.is_follower and relation.is_following
    ) as listed
    where subscription.id = p_subscription and subscription.user_id = p_user and subscription.purged_at is null
        and subscription.status <> 'awaiting_payment'
$$;

create function public.cherry_member_image(p_event uuid, p_index integer, p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
    select pg_catalog.jsonb_build_object('key', event.images -> p_index ->> 'key',
        'suspended', public.cherry_target_suspended(subscription.target_instagram_id, subscription.target_username))
    from public.cherry_mutual_events as event
    join public.cherry_subscriptions as subscription on subscription.id = event.subscription_id
    where event.id = p_event and subscription.user_id = p_user and subscription.purged_at is null
$$;

-- Welcome notice for subscriptions paid in the last day. The worker calls this only when switched on.
create function public.cherry_queue_welcome(p_limit integer) returns integer
language plpgsql security definer set search_path = '' as $$
declare
    v_subscription uuid;
    v_queued integer := 0;
begin
    for v_subscription in
        select subscription.id from public.cherry_subscriptions as subscription
        where subscription.status in ('preparing', 'active') and subscription.payment_provider <> 'grant'
            and subscription.first_paid_at > pg_catalog.now() - interval '1 day'
            and not exists (select 1 from public.cherry_notifications as notice
                where notice.dedupe_key = 'welcome:' || subscription.id::text)
        order by subscription.first_paid_at limit p_limit
    loop
        perform public.cherry_queue_notification(v_subscription, 'welcome', 'welcome:' || v_subscription::text, '{}'::jsonb);
        v_queued := v_queued + 1;
    end loop;
    return v_queued;
end;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: server-only, like every Cherry object. Only this migration's objects are touched.
-- ---------------------------------------------------------------------------
alter table public.cherry_target_reports enable row level security;
alter table public.cherry_target_holds enable row level security;
revoke all on table public.cherry_target_reports, public.cherry_target_holds from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.cherry_target_reports, public.cherry_target_holds to service_role;

revoke all on function public.cherry_target_suspended(text, text), public.cherry_subscription_suspended(uuid),
    public.cherry_hold_subscription(uuid, uuid),
    public.cherry_submit_target_report(text, text, text, text, text, integer, integer),
    public.cherry_hold_reported_subscription(uuid), public.cherry_confirm_target_report(uuid, uuid, text),
    public.cherry_release_target_report(uuid, uuid, text), public.cherry_mutual_report(uuid, uuid),
    public.cherry_member_image(uuid, integer, uuid), public.cherry_queue_welcome(integer),
    public.cherry_report_accounts_pending(integer), public.cherry_set_report_account(uuid, text)
    from public, anon, authenticated, service_role;
grant execute on function public.cherry_target_suspended(text, text), public.cherry_subscription_suspended(uuid),
    public.cherry_submit_target_report(text, text, text, text, text, integer, integer),
    public.cherry_hold_reported_subscription(uuid), public.cherry_confirm_target_report(uuid, uuid, text),
    public.cherry_release_target_report(uuid, uuid, text), public.cherry_mutual_report(uuid, uuid),
    public.cherry_member_image(uuid, integer, uuid), public.cherry_queue_welcome(integer),
    public.cherry_report_accounts_pending(integer), public.cherry_set_report_account(uuid, text)
    to service_role;
