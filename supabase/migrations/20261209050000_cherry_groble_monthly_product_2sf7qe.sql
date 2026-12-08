-- Cherry 1-month checkout moves to a new Groble product (owner, 2026-12-09).
-- The earlybird 1-month product KEKYDL was registered with a quantity limit by mistake and sold out after one sale;
-- Groble cannot change the quantity of a product that has been sold. The owner made 2SF7QE in the Cherry store with
-- the same settings (정기결제 1개월, 10,000원 with 얼리버드 할인 2,100원 until 2026-12-11 14:00), without a limit.
-- * earlybird_monthly (7,900원 until 12/11 14:00) and regular_monthly (10,000원 from then) start new checkouts there.
-- * Groble's product id is the payment address, so earlybird_monthly's id is 2SF7QE too; a first payment's webhook is
--   checked against it. regular_monthly keeps no id (the id is unique), as before.
-- * KEKYDL stays on the payments already made with it, so its member's renewals, refunds and cancel requests are still
--   recognised (renewals are matched by order reference; refunds and cancels also by cherry_payments.groble_product_id).
set local lock_timeout = '5s';
set local statement_timeout = '1min';

update public.cherry_offers
set groble_payment_address = '2SF7QE', groble_product_id = '2SF7QE', updated_at = pg_catalog.now()
where code = 'earlybird_monthly';

update public.cherry_offers
set groble_payment_address = '2SF7QE', updated_at = pg_catalog.now()
where code = 'regular_monthly';
