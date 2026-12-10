-- 2026-12-11: a buyer was refunded and then paid again on the Groble page of the
-- same order (its seller reference). The order still held the refunded payment,
-- so the new payment stopped at ambiguous_buyer and no analysis started.
-- The owner wants order -> refund -> order again to run normally.
--
-- When a payment names a refunded order that never had an accepted payment or
-- analysis, and the buyer is the order's own verified Kakao phone with no other
-- open checkout for this product, reopen that order (payment_pending, previous
-- payment cleared) before matching. The unchanged acceptance below then takes
-- the new payment exactly as a first payment: amount and product checks,
-- result email, paid evidence and fulfillment. The refunded payment stays in
-- the webhook events. Anything less certain keeps today's ambiguous_buyer path.
-- An order that was accepted once (paid evidence, payment alert) stays closed.
-- Reordering from the site uses a new preflight and a new order, as before.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $reopen$
DECLARE
    definition text := pg_get_functiondef('public.finalize_earlybird_groble_payment_reconciliation_aware(uuid,boolean,text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz)'::regprocedure);
    before_text constant text := $before$    SELECT pg_catalog.count(*)::INTEGER
    INTO v_reconciliation_history_count$before$;
    after_text constant text := $after$    -- Reopen a refunded order for a new payment on its own seller reference
    -- (owner, 2026-12-11). Duplicate checks and the payment and product locks
    -- above run first; the product lock also serializes checkout creation.
    IF p_referenced_order_id IS NOT NULL
       AND p_buyer_phone_normalized IS NOT NULL THEN
        UPDATE public.earlybird_orders AS reopened
        SET status = 'payment_pending',
            payment_id = NULL,
            actual_groble_product_id = NULL,
            actual_amount_krw = NULL,
            paid_at = NULL,
            due_at = NULL,
            plan_sequence = NULL,
            seller_reference_confirmed_at = NULL,
            updated_at = pg_catalog.clock_timestamp()
        WHERE reopened.id = p_referenced_order_id
          AND reopened.status = 'refunded'
          AND reopened.result_request_id IS NULL
          AND reopened.checkout_blocked_at IS NULL
          AND reopened.expected_groble_product_id = p_product_id
          AND reopened.buyer_match_policy = 'verified_kakao_phone'
          AND reopened.expected_buyer_phone_verification_source = 'kakao_rest_api'
          AND reopened.expected_buyer_phone_verified_at IS NOT NULL
          AND reopened.expected_buyer_phone_number_normalized = p_buyer_phone_normalized
          AND NOT EXISTS (
              SELECT 1
              FROM public.earlybird_webhook_events AS accepted_payment
              WHERE accepted_payment.order_id = reopened.id
                AND accepted_payment.event_type = 'payment.completed'
                AND accepted_payment.disposition = 'accepted'
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.account_paid_evidence AS evidence
              WHERE evidence.order_id = reopened.id
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.earlybird_fulfillments AS fulfillment
              WHERE fulfillment.order_id = reopened.id
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.earlybird_checkout_reconciliations AS reconciliation
              WHERE reconciliation.order_id = reopened.id
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.earlybird_orders AS other_live
              WHERE other_live.id <> reopened.id
                AND other_live.status IN ('payment_pending', 'cancelled')
                AND other_live.payment_id IS NULL
                AND other_live.expected_groble_product_id = p_product_id
                AND (
                    other_live.expected_buyer_phone_number_normalized
                        = p_buyer_phone_normalized
                    OR (
                        other_live.buyer_match_policy = 'legacy_email'
                        AND EXISTS (
                            SELECT 1
                            FROM public.users AS buyer
                            WHERE buyer.id = other_live.user_id
                              AND pg_catalog.lower(pg_catalog.btrim(buyer.email))
                                = pg_catalog.lower(pg_catalog.btrim(p_buyer_email))
                        )
                    )
                )
          );
    END IF;

    SELECT pg_catalog.count(*)::INTEGER
    INTO v_reconciliation_history_count$after$;
BEGIN
    IF (length(definition) - length(replace(definition, before_text, ''))) / length(before_text) <> 1 THEN
        RAISE EXCEPTION 'REOPEN_REFUNDED_ORDER_DRIFT';
    END IF;
    EXECUTE replace(definition, before_text, after_text);
END;
$reopen$;

COMMIT;
