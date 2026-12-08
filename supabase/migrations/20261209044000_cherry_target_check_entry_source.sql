-- Cherry: every ID lookup keeps where its visitor came from (a Meta ad, Threads, Google, ...) for the console's
-- "ID 조회" list. Additive only: the running code never reads the new columns, and older rows stay null
-- ("기록 없음"). Nothing here is a full URL, an address or a user agent:
--   entry_source  a short key for the channel;
--   entry_detail  at most the ad arm and ad content, a utm tag or an unknown referrer host;
--   entry_tags    the visit's own utm_source / utm_medium / utm_campaign / utm_content, the ad arm (v) and the
--                 referrer host (ref), each short, as the landing recorded them.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

alter table public.cherry_target_checks
    add column if not exists entry_source text check (entry_source is null or entry_source in
        ('meta_ad', 'instagram', 'threads', 'google', 'naver', 'daum', 'kakao', 'x', 'everytime', 'facebook',
            'other_referrer', 'direct')),
    add column if not exists entry_detail text check (entry_detail is null or char_length(entry_detail) between 1 and 80),
    add column if not exists entry_tags jsonb check (entry_tags is null or (
        pg_catalog.jsonb_typeof(entry_tags) = 'object'
        and (entry_tags - array['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'v', 'ref']::text[]) = '{}'::jsonb
        and pg_catalog.pg_column_size(entry_tags) <= 1024));
