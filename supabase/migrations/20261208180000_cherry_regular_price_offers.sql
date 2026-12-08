-- Cherry: the earlybird discount ends at 2026-12-11 00:00 KST (earlybird_* ends_at) and the
-- list price is sold from then on: 1 month 10,000원, 6 months 60,000원.
-- Groble keeps the same two products and payment pages; only their price returns to the list price on 12-11. So the
-- regular offers reuse the earlybird payment addresses, and an address no longer has to belong to a single offer.
-- cherry_resolve_plan_offers only returns offers inside [starts_at, ends_at), so exactly one pair is on sale at a time.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

alter table public.cherry_offers drop constraint if exists cherry_offers_groble_payment_address_key;

-- Already set in production by the operator on 12-08; repeated here so every database ends the earlybird the same way.
update public.cherry_offers set ends_at = '2026-12-11 00:00:00+09', updated_at = now()
where code in ('earlybird_monthly', 'earlybird_6m') and ends_at is null;

insert into public.cherry_offers (code, name, price_krw, audience, lock_months, billing_months, active, starts_at, ends_at,
    groble_payment_address)
values
    ('regular_monthly', '정가 1개월 구독', 10000, 'everyone', null, 1, true, '2026-12-11 00:00:00+09', null, 'KEKYDL'),
    ('regular_6m', '정가 6개월 구독', 60000, 'everyone', null, 6, true, '2026-12-11 00:00:00+09', null, 'VFVdLk')
on conflict (code) do nothing;
