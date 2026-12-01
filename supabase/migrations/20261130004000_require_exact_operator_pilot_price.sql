BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_orders ADD CONSTRAINT operator_paid_checkout_pilot_exact_price
    CHECK (NOT operator_paid_checkout_pilot OR (
        expected_amount_krw IS NOT DISTINCT FROM 10900 AND actual_amount_krw IS NOT DISTINCT FROM 10900
    ));

COMMIT;
