-- Cherry: the earlybird prices no longer end at 2026-12-11 14:00 KST (owner, 2026-12-11).
-- The landing and the plan card now count down to a registration deadline that moves to the next day's 14:00 KST
-- each day, and the owner keeps the earlybird prices (1 month 7,900원, 6 months 39,000원) with it. Their Groble
-- products 2SF7QE and VFVdLk now carry the discount with no period, so they keep charging those amounts.
-- * earlybird_monthly and earlybird_6m lose their end.
-- * regular_monthly and regular_6m stay as they are (on sale from 12/11 14:00): cherry_resolve_plan_offers keeps the
--   cheaper offer for each term, so the earlybird ones are what an everyone-audience member is offered. Ending the
--   earlybird later is one ends_at again.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

update public.cherry_offers set ends_at = null, updated_at = pg_catalog.now()
where code in ('earlybird_monthly', 'earlybird_6m');
