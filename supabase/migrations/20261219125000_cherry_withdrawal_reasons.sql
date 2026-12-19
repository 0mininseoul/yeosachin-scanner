-- Why a member left Cherry (owner, 2026-12-19): asked on the last sheet of 회원 탈퇴 and read in the console's user
-- detail. One row per account, in the words the member chose or wrote; no row means they left it blank. The account row
-- outlives the withdrawal (its contacts are erased), so the reason stays with it.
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

COMMIT;
