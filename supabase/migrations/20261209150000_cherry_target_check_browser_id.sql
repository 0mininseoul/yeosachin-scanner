-- Cherry: each ID lookup keeps the random ID of the browser it came from (the first-party cookie cherry_bid, set by
-- the lookup route; nothing in it is an address, a user agent or a device fingerprint), so the console can count
-- lookups per person: a member by account, a visitor by browser, and a lookup from before this column by its salted
-- IP hash. Additive only: older rows stay null, and the running code never reads the column until the console does.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

alter table public.cherry_target_checks add column if not exists browser_id uuid;
