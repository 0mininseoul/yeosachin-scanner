-- Cherry: every ID lookup keeps where its visitor came from (a Meta ad, Threads, Google, ...) for the console's
-- "ID 조회" list. Additive only: the running code never reads the new columns, and older rows stay null
-- ("기록 없음"). The source is a short key; the detail holds at most the ad arm and ad content, a utm tag or a
-- referrer host, never a full URL, an address or a user agent.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

alter table public.cherry_target_checks
    add column if not exists entry_source text check (entry_source is null or entry_source in
        ('meta_ad', 'instagram', 'threads', 'google', 'naver', 'daum', 'kakao', 'x', 'everytime', 'facebook',
            'other_referrer', 'direct')),
    add column if not exists entry_detail text check (entry_detail is null or char_length(entry_detail) between 1 and 80);
