-- Too-large accounts (more than max_relationships followers + following) join the same waitlist as private ones:
-- the result screen asks a signed-in member to leave a request, and `reason` says which limit the account hit.
set local lock_timeout = '5s';
set local statement_timeout = '2min';

alter table public.cherry_private_requests
    add column if not exists reason text not null default 'private';
alter table public.cherry_private_requests
    drop constraint if exists cherry_private_requests_reason_check;
alter table public.cherry_private_requests
    add constraint cherry_private_requests_reason_check check (reason in ('private', 'too_large'));

create or replace function public.cherry_request_private_support(p_user uuid, p_target_check uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    v_check public.cherry_target_checks%rowtype;
    v_id uuid;
begin
    -- The lookup ID is the capability, as on the result screen: a lookup already tied to a member is that member's.
    select * into v_check from public.cherry_target_checks
    where id = p_target_check and status = 'done' and result_code in ('private', 'too_large') and expires_at > pg_catalog.now()
        and (user_id is null or user_id = p_user);
    if not found then
        return pg_catalog.jsonb_build_object('outcome', 'not_found');
    end if;
    insert into public.cherry_private_requests (user_id, username, instagram_id, target_check_id, reason)
    values (p_user, v_check.username, v_check.instagram_id, v_check.id, v_check.result_code)
    on conflict (user_id, username) do nothing
    returning id into v_id;
    return pg_catalog.jsonb_build_object('outcome', 'requested', 'created', v_id is not null);
end;
$$;
revoke all on function public.cherry_request_private_support(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.cherry_request_private_support(uuid, uuid) to service_role;
