-- Profile pictures for the mutual report: every mutual account's and the registered account's, copied into the
-- private image bucket (cherry/v1/…) and kept for as long as the subscription is kept. The provider's picture links
-- expire within days, so a check notes the links it read (cherry_note_avatars) and the worker copies each new
-- picture (cherry_claim_avatars → cherry_settle_avatars). A picture is stored again only when it changes.
-- Deletion: account deletion through cherry_account_image_keys, and 30 days after a subscription ends through the
-- worker's avatar retention (cherry_avatar_retention → cherry_drop_avatars) before the subscription is purged.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

create table public.cherry_avatars (
    subscription_id uuid not null references public.cherry_subscriptions (id) on delete cascade,
    instagram_id text not null check (instagram_id ~ '^[1-9][0-9]{0,30}$'),
    -- The provider's link to the latest picture seen; dropped once that picture is stored or given up on.
    source_url text check (source_url is null or (pg_catalog.char_length(source_url) <= 2048 and source_url like 'https://%')),
    -- The picture's file name in that link: a new picture comes with a new one.
    source_anchor text not null check (pg_catalog.char_length(source_anchor) between 1 and 200),
    source_expires_at timestamptz,
    image_key text check (image_key is null or image_key ~ '^cherry/v1/[0-9a-f]{32}/[0-9a-f]{32}\.webp$'),
    stored_anchor text,
    attempts smallint not null default 0,
    next_attempt_at timestamptz not null default pg_catalog.now(),
    updated_at timestamptz not null default pg_catalog.now(),
    primary key (subscription_id, instagram_id)
);
create index cherry_avatars_pending_idx on public.cherry_avatars (next_attempt_at) where source_url is not null;

-- A check's picture links. Only the registered account and current mutuals are kept; a picture already stored
-- is left alone, and one given up on (3 failed copies) waits for a new picture.
create function public.cherry_note_avatars(p_subscription uuid, p_items jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
    v_count integer;
begin
    if pg_catalog.jsonb_typeof(p_items) is distinct from 'array' or pg_catalog.jsonb_array_length(p_items) > 6000 then
        raise exception using errcode = '22023', message = 'CHERRY_AVATARS_INVALID';
    end if;
    with item as (
        select distinct on (element ->> 'id') element ->> 'id' as instagram_id, element ->> 'url' as url,
            element ->> 'anchor' as anchor,
            case when element ->> 'expires_at' ~ '^\d{4}-\d{2}-\d{2}T' then (element ->> 'expires_at')::timestamptz end as expires_at
        from pg_catalog.jsonb_array_elements(p_items) as element
        where element ->> 'id' ~ '^[1-9][0-9]{0,30}$' and element ->> 'url' like 'https://%'
            and pg_catalog.char_length(element ->> 'url') <= 2048
            and pg_catalog.char_length(element ->> 'anchor') between 1 and 200
    ), wanted as (
        select item.* from item
        join public.cherry_subscriptions as subscription on subscription.id = p_subscription
        where subscription.purged_at is null and (item.instagram_id = subscription.target_instagram_id
            or exists (select 1 from public.cherry_relations as relation
                where relation.subscription_id = p_subscription and relation.instagram_id = item.instagram_id
                    and relation.is_follower and relation.is_following))
    ), upserted as (
        insert into public.cherry_avatars as avatar (subscription_id, instagram_id, source_url, source_anchor, source_expires_at)
        select p_subscription, wanted.instagram_id, wanted.url, wanted.anchor, wanted.expires_at from wanted
        on conflict (subscription_id, instagram_id) do update set
            source_url = excluded.source_url, source_anchor = excluded.source_anchor, source_expires_at = excluded.source_expires_at,
            attempts = case when avatar.source_anchor = excluded.source_anchor then avatar.attempts else 0 end,
            next_attempt_at = case when avatar.source_anchor = excluded.source_anchor then avatar.next_attempt_at else pg_catalog.now() end,
            updated_at = pg_catalog.now()
        where avatar.stored_anchor is distinct from excluded.source_anchor
            and (avatar.source_anchor is distinct from excluded.source_anchor or avatar.attempts < 3)
        returning 1
    )
    select pg_catalog.count(*)::integer into v_count from upserted;
    return v_count;
end;
$$;

-- Pictures to copy now, leased for 10 minutes. Ended subscriptions get no new pictures.
create function public.cherry_claim_avatars(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_rows jsonb;
begin
    with due as (
        select avatar.subscription_id, avatar.instagram_id from public.cherry_avatars as avatar
        join public.cherry_subscriptions as subscription on subscription.id = avatar.subscription_id
        where avatar.source_url is not null and avatar.next_attempt_at <= pg_catalog.now()
            and (avatar.source_expires_at is null or avatar.source_expires_at > pg_catalog.now())
            and subscription.purged_at is null and subscription.status not in ('awaiting_payment', 'ended')
        order by avatar.next_attempt_at
        limit least(greatest(coalesce(p_limit, 0), 0), 500)
        for update of avatar skip locked
    ), claimed as (
        update public.cherry_avatars as avatar
        set next_attempt_at = pg_catalog.now() + interval '10 minutes', attempts = avatar.attempts + 1
        from due where avatar.subscription_id = due.subscription_id and avatar.instagram_id = due.instagram_id
        returning avatar.subscription_id, avatar.instagram_id, avatar.source_url, avatar.source_anchor
    )
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('subscriptionId', claimed.subscription_id,
        'instagramId', claimed.instagram_id, 'url', claimed.source_url, 'anchor', claimed.source_anchor)), '[]'::jsonb)
    into v_rows from claimed;
    return v_rows;
end;
$$;

-- The copies' outcomes: a key when stored, none when the copy failed (retried later, given up after 3 tries).
create function public.cherry_settle_avatars(p_items jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
    v_count integer;
begin
    if pg_catalog.jsonb_typeof(p_items) is distinct from 'array' then
        raise exception using errcode = '22023', message = 'CHERRY_AVATARS_INVALID';
    end if;
    with item as (
        select (element ->> 'subscriptionId')::uuid as subscription_id, element ->> 'instagramId' as instagram_id,
            element ->> 'anchor' as anchor, nullif(element ->> 'key', '') as key
        from pg_catalog.jsonb_array_elements(p_items) as element
    ), updated as (
        update public.cherry_avatars as avatar set
            image_key = coalesce(item.key, avatar.image_key),
            stored_anchor = case when item.key is not null then item.anchor else avatar.stored_anchor end,
            source_url = case
                when item.key is not null and avatar.source_anchor = item.anchor then null
                when item.key is null and avatar.attempts >= 3 then null
                else avatar.source_url end,
            attempts = case when item.key is not null and avatar.source_anchor = item.anchor then 0 else avatar.attempts end,
            next_attempt_at = case when item.key is null
                then pg_catalog.now() + interval '15 minutes' * avatar.attempts else pg_catalog.now() end,
            updated_at = pg_catalog.now()
        from item
        where avatar.subscription_id = item.subscription_id and avatar.instagram_id = item.instagram_id
            and (item.key is null or item.key ~ '^cherry/v1/[0-9a-f]{32}/[0-9a-f]{32}\.webp$')
        returning 1
    )
    select pg_catalog.count(*)::integer into v_count from updated;
    return v_count;
end;
$$;

-- Pictures whose subscription is purged, or ended 30 days ago (when cherry_retention_batch purges it).
create function public.cherry_avatar_retention(p_limit integer) returns jsonb
language sql stable security definer set search_path = '' as $$
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('subscriptionId', expired.subscription_id,
        'instagramId', expired.instagram_id, 'key', expired.image_key)), '[]'::jsonb)
    from (
        select avatar.subscription_id, avatar.instagram_id, avatar.image_key from public.cherry_avatars as avatar
        join public.cherry_subscriptions as subscription on subscription.id = avatar.subscription_id
        where subscription.purged_at is not null
            or (subscription.status = 'ended' and subscription.ended_at < pg_catalog.now() - interval '30 days')
        limit least(greatest(coalesce(p_limit, 0), 0), 1000)
    ) as expired
$$;

-- Forgets pictures whose stored copies are already deleted.
create function public.cherry_drop_avatars(p_items jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
    v_count integer;
begin
    if pg_catalog.jsonb_typeof(p_items) is distinct from 'array' then
        raise exception using errcode = '22023', message = 'CHERRY_AVATARS_INVALID';
    end if;
    with dropped as (
        delete from public.cherry_avatars as avatar
        using pg_catalog.jsonb_array_elements(p_items) as element
        where avatar.subscription_id = (element ->> 'subscriptionId')::uuid and avatar.instagram_id = element ->> 'instagramId'
        returning 1
    )
    select pg_catalog.count(*)::integer into v_count from dropped;
    return v_count;
end;
$$;

-- One stored picture of the member's own report: the registered account's or a mutual's.
create function public.cherry_member_avatar(p_subscription uuid, p_instagram text, p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
    select pg_catalog.jsonb_build_object('key', avatar.image_key,
        'suspended', public.cherry_target_suspended(subscription.target_instagram_id, subscription.target_username))
    from public.cherry_subscriptions as subscription
    join public.cherry_avatars as avatar on avatar.subscription_id = subscription.id and avatar.instagram_id = p_instagram
    where subscription.id = p_subscription and subscription.user_id = p_user and subscription.purged_at is null
        and subscription.status <> 'awaiting_payment'
$$;

-- The report now names the registered account by its display name and carries each picture's version
-- (it changes with the picture, so the browser may keep a copy).
create or replace function public.cherry_mutual_report(p_subscription uuid, p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
    select case
        when public.cherry_target_suspended(subscription.target_instagram_id, subscription.target_username)
            then pg_catalog.jsonb_build_object('suspended', true, 'username', subscription.target_username)
        else pg_catalog.jsonb_build_object('suspended', false, 'username', subscription.target_username,
            'fullName', subscription.target_full_name, 'instagramId', subscription.target_instagram_id,
            'avatar', (select pg_catalog.left(pg_catalog.md5(avatar.stored_anchor), 10) from public.cherry_avatars as avatar
                where avatar.subscription_id = subscription.id and avatar.instagram_id = subscription.target_instagram_id
                    and avatar.image_key is not null),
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
            'isPrivate', relation.is_private, 'instagramId', relation.instagram_id,
            'avatar', case when avatar.image_key is not null then pg_catalog.left(pg_catalog.md5(avatar.stored_anchor), 10) end)
            order by greatest(relation.follower_new_at, relation.following_new_at) desc nulls last, relation.username) as accounts
        from public.cherry_relations as relation
        left join public.cherry_avatars as avatar
            on avatar.subscription_id = relation.subscription_id and avatar.instagram_id = relation.instagram_id
        where relation.subscription_id = subscription.id and relation.is_follower and relation.is_following
    ) as listed
    where subscription.id = p_subscription and subscription.user_id = p_user and subscription.purged_at is null
        and subscription.status <> 'awaiting_payment'
$$;

-- Account deletion removes the stored pictures too.
create or replace function public.cherry_account_image_keys(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
    select coalesce(pg_catalog.jsonb_agg(keys.key), '[]'::jsonb) from (
        select image ->> 'key' as key
        from public.cherry_subscriptions as subscription
        join public.cherry_mutual_events as event on event.subscription_id = subscription.id
        cross join lateral pg_catalog.jsonb_array_elements(event.images) as image
        where subscription.user_id = p_user and image ? 'key'
        union all
        select avatar.image_key
        from public.cherry_subscriptions as subscription
        join public.cherry_avatars as avatar on avatar.subscription_id = subscription.id
        where subscription.user_id = p_user and avatar.image_key is not null
    ) as keys
$$;

-- Unchanged from 20261208150000 except that a subscription with pictures waits for the avatar retention.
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
            -- Profile pictures go first too (the worker's avatar retention), so no stored key outlives its record.
            and not exists (select 1 from public.cherry_avatars as avatar where avatar.subscription_id = subscription.id)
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

-- Privileges: server-only, like every Cherry object.
alter table public.cherry_avatars enable row level security;
revoke all on table public.cherry_avatars from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.cherry_avatars to service_role;
revoke all on function public.cherry_note_avatars(uuid, jsonb), public.cherry_claim_avatars(integer),
    public.cherry_settle_avatars(jsonb), public.cherry_avatar_retention(integer), public.cherry_drop_avatars(jsonb),
    public.cherry_member_avatar(uuid, text, uuid)
    from public, anon, authenticated, service_role;
grant execute on function public.cherry_note_avatars(uuid, jsonb), public.cherry_claim_avatars(integer),
    public.cherry_settle_avatars(jsonb), public.cherry_avatar_retention(integer), public.cherry_drop_avatars(jsonb),
    public.cherry_member_avatar(uuid, text, uuid)
    to service_role;
