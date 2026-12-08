-- Cherry: the earlybird discount now runs to 2026-12-11 12:00 KST, when the landing's registration deadline falls
-- (owner decision 2026-12-08), so the list price starts at the same instant instead of at midnight.
-- Only the windows set by 20261208180000 move; a window an operator has changed since is left as it is.
-- cherry_resolve_plan_offers returns offers inside [starts_at, ends_at), so one pair is still on sale at any time.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

update public.cherry_offers set ends_at = '2026-12-11 12:00:00+09', updated_at = now()
where code in ('earlybird_monthly', 'earlybird_6m') and ends_at = '2026-12-11 00:00:00+09';

update public.cherry_offers set starts_at = '2026-12-11 12:00:00+09', updated_at = now()
where code in ('regular_monthly', 'regular_6m') and starts_at = '2026-12-11 00:00:00+09';
