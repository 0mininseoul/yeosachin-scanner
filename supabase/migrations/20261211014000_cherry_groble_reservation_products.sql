-- Cherry reservation checkouts move to new Groble products (owner, 2026-12-11).
-- The reservation products EkE6Vv (1 month) and KVEWDL (6 months) sold their discount as a time deal that ended
-- 2026-12-10 23:59, so their pages now charge the list price (10,000원 / 60,000원) and Groble no longer lets them be
-- edited. The owner made 4CtXBV (정기결제 1개월, 10,000원 with a fixed 5,100원 discount = 4,900원) and qfuUSP
-- (정기결제 6개월, 60,000원 with a fixed 33,000원 discount = 27,000원), with no discount period and no quantity limit.
-- * Groble's product id is the payment address, so each offer's id moves with its address; a first payment's webhook
--   is checked against it.
-- * EkE6Vv and KVEWDL stay on the payments already made with them, so renewals, refunds and cancel requests of those
--   members are still recognised (renewals by order reference; refunds and cancels also by
--   cherry_payments.groble_product_id). An open order on an old product is replaced by cherry_begin_plan_checkout
--   the next time its member starts checkout, because its product id no longer matches the offer.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

update public.cherry_offers
set groble_payment_address = '4CtXBV', groble_product_id = '4CtXBV', updated_at = pg_catalog.now()
where code = 'reservation';

update public.cherry_offers
set groble_payment_address = 'qfuUSP', groble_product_id = 'qfuUSP', updated_at = pg_catalog.now()
where code = 'reservation_6m';
