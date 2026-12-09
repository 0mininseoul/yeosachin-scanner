-- Cherry: signed-out ID lookups from before browsers were recorded (20261209150000) go to the member who made a lookup
-- from the same salted IP within an hour of them (owner, 2026-12-10). Since #1134 a sign-in claims the signed-out
-- lookups of its own browser; older ones carry no browser, and members leave no sign-in IP anywhere, so a member's own
-- lookup on the same IP is the only evidence. On 2026-12-10 that matched 9 of 193 such lookups, each to exactly one
-- member (8 members), all within an hour; an IP that two members used links nothing.
-- Written as a rule, not as row and member IDs, so no member ID is kept in the repository. Only rows still without
-- a member and without a browser, made before the browser cookie shipped, are touched.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

do $$
declare
    v_linked integer;
begin
    with evidence as (
        select visitor.id, pg_catalog.min(member.user_id::text) as member_id, pg_catalog.count(distinct member.user_id) as members
        from public.cherry_target_checks visitor
        join public.cherry_target_checks member
            on member.ip_hash = visitor.ip_hash and member.user_id is not null
            and member.created_at between visitor.created_at - interval '1 hour' and visitor.created_at + interval '1 hour'
        where visitor.user_id is null and visitor.browser_id is null and visitor.ip_hash is not null
            and visitor.ip_hash not like 'operator:%' and visitor.created_at < timestamptz '2026-12-09 23:05:00+09'
        group by visitor.id
    )
    update public.cherry_target_checks c set user_id = evidence.member_id::uuid
    from evidence
    where c.id = evidence.id and evidence.members = 1 and c.user_id is null;
    get diagnostics v_linked = row_count;
    if v_linked > 9 then
        raise exception 'CHERRY_LOOKUP_IP_LINK_UNEXPECTED: % lookups would be linked', v_linked;
    end if;
    raise notice 'cherry lookups linked to a member by IP: %', v_linked;
end $$;
