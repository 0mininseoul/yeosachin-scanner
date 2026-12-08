-- The landing a Cherry member last came through (남친 bf / 짝남 crush / 전남친 ex), written by the start screen.
-- Unlike `variant` (the first visit's ad arm, kept for ad reporting) it also counts organic /ex and ?concept=
-- visits. It only picks the wording and link preview of the member's texts (`?a=` on their links).
-- Additive and nullable: the app reads it best effort, so code may ship before or after this migration.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

alter table public.cherry_members
    add column page_variant text check (page_variant in ('bf', 'crush', 'ex'));
