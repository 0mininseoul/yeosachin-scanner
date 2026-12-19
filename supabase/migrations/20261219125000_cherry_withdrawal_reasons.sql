-- Why a member left Cherry (owner, 2026-12-19): asked on the last sheet of 회원 탈퇴 and read in the console's user
-- detail. One row per account, in the words the member chose or wrote; no row means they left it blank. The account row
-- outlives the withdrawal (its contacts are erased), so the reason stays with it for a year (privacy policy, article 3).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

create table public.cherry_withdrawal_reasons (
    account_id uuid primary key references public.users (id) on delete cascade,
    reason text not null check (pg_catalog.char_length(reason) between 1 and 500),
    created_at timestamptz not null default now()
);
alter table public.cherry_withdrawal_reasons enable row level security;
revoke all on table public.cherry_withdrawal_reasons from public, anon, authenticated, service_role;
grant select, insert on table public.cherry_withdrawal_reasons to service_role;

-- The daily clean-up also drops reasons older than that. The rest of the function stays as it is.
do $patch$
declare
    v_function constant regprocedure := 'public.cherry_retention_batch(integer)'::regprocedure;
    v_old constant text := $old$    return pg_catalog.jsonb_build_object('events', v_events, 'purged', v_purged);$old$;
    v_new constant text := $new$    delete from public.cherry_withdrawal_reasons where created_at < pg_catalog.now() - interval '1 year';
    return pg_catalog.jsonb_build_object('events', v_events, 'purged', v_purged);$new$;
    v_definition text := pg_catalog.pg_get_functiondef(v_function);
begin
    if (pg_catalog.length(v_definition) - pg_catalog.length(pg_catalog.replace(v_definition, v_old, ''))) / pg_catalog.length(v_old) <> 1 then
        raise exception 'CHERRY_RETENTION_ANCHOR_NOT_FOUND_ONCE';
    end if;
    execute pg_catalog.replace(v_definition, v_old, v_new);
end
$patch$;

COMMIT;
