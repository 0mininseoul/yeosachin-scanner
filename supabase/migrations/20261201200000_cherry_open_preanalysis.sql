-- Cherry 12/1 open, track B: the free pre-analysis keeps an AI account summary, and private accounts
-- collect "tell me when private accounts are supported" requests. Additive only: the running code never
-- reads the new column, table or functions.
set local lock_timeout = '5s';
set local statement_timeout = '2min';

-- Headline and three short points shown on the pre-analysis result. Null when the AI was off, failed or skipped.
alter table public.cherry_target_checks
    add column if not exists analysis jsonb check (analysis is null or pg_catalog.jsonb_typeof(analysis) = 'object');

-- One request per member and account. Sending the support notice later is a separate, confirmed step.
create table if not exists public.cherry_private_requests (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references public.users (id) on delete cascade,
    username text not null check (username = lower(username) and char_length(username) between 1 and 30),
    instagram_id text,
    target_check_id uuid,
    created_at timestamptz not null default now(),
    notified_at timestamptz,
    unique (user_id, username)
);
create index if not exists cherry_private_requests_open_idx on public.cherry_private_requests (created_at)
    where notified_at is null;

create or replace function public.cherry_request_private_support(p_user uuid, p_target_check uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_check public.cherry_target_checks%rowtype;
    v_id uuid;
begin
    -- The lookup ID is the capability, as on the result screen: a lookup already tied to a member is that member's.
    select * into v_check from public.cherry_target_checks
    where id = p_target_check and status = 'done' and result_code = 'private' and expires_at > pg_catalog.now()
        and (user_id is null or user_id = p_user);
    if not found then
        return pg_catalog.jsonb_build_object('outcome', 'not_found');
    end if;
    insert into public.cherry_private_requests (user_id, username, instagram_id, target_check_id)
    values (p_user, v_check.username, v_check.instagram_id, v_check.id)
    on conflict (user_id, username) do nothing
    returning id into v_id;
    return pg_catalog.jsonb_build_object('outcome', 'requested', 'created', v_id is not null);
end;
$$;

create or replace function public.cherry_forget_private_requests(p_user uuid) returns void
language sql security definer set search_path = '' as $$
    delete from public.cherry_private_requests where user_id = p_user
$$;

alter table public.cherry_private_requests enable row level security;
revoke all on table public.cherry_private_requests from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.cherry_private_requests to service_role;
revoke all on function public.cherry_request_private_support(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.cherry_forget_private_requests(uuid) from public, anon, authenticated, service_role;
grant execute on function public.cherry_request_private_support(uuid, uuid) to service_role;
grant execute on function public.cherry_forget_private_requests(uuid) to service_role;
