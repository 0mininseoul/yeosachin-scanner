-- Cherry: an account can be registered with up to 2,000 followers and following together, up from 1,500
-- (owner decision 2026-12-09).
-- * cherry_target_checks.relationship_limit: the limit a lookup was judged against, so the console's ID lookup list
--   can show each account's total against it. The worker writes it on every lookup that found a profile.
-- * Lookups already judged on a found profile (they have counts) were judged against 1,500: the setting's only value
--   so far (created with that default; no migration changed it, and the console's settings action cannot).
-- * cherry_settings.max_relationships = 2000. The monitoring worker's list cap moves from 2,000 to 2,500 in the same
--   change, so a registered account keeps the same 500 of room to grow.
-- No grant or RLS change: the table stays server-only (RLS on without policies, service_role grants only).
set local lock_timeout = '5s';
set local statement_timeout = '1min';

alter table public.cherry_target_checks add column if not exists relationship_limit integer;
do $guard$
begin
    if not exists (
        select 1 from pg_catalog.pg_constraint
        where conrelid = 'public.cherry_target_checks'::regclass and conname = 'cherry_target_checks_relationship_limit_check'
    ) then
        alter table public.cherry_target_checks add constraint cherry_target_checks_relationship_limit_check
            check (relationship_limit between 100 and 5000);
    end if;
end
$guard$;

update public.cherry_target_checks set relationship_limit = 1500
where relationship_limit is null and followers_count is not null;

update public.cherry_settings set max_relationships = 2000, updated_at = pg_catalog.now() where id;
