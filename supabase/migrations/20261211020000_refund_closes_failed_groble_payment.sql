-- A Groble payment that the webhook could not accept (payment_failed: price or
-- product mismatch) keeps its money until the operator refunds it on Groble.
-- That full refund used to stop at refund_mismatch and leave the order on
-- payment_failed, so the console kept showing '결제 실패' after the refund
-- (2026-12-11, Basic paid at the list price after the time deal ended).
-- A full refund of the order's own payment now closes it as refunded, whether
-- the refund arrives after the payment (finalize_earlybird_groble_refund) or
-- before it (finalize_earlybird_groble_payment_refund_aware), and the orders
-- already left behind are closed the same way.
--
-- The refund-first path also now requires the order to hold that very payment.
-- It used to match an order by id, product and amount only, so a replayed
-- payment that had been recorded against an order without becoming its
-- payment (ambiguous_buyer) could close that order with someone else's refund.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $refund$
DECLARE
    definition text := pg_get_functiondef('public.finalize_earlybird_groble_refund(text,text,text,timestamptz,text,text,integer,integer,boolean,timestamptz)'::regprocedure);
    before_text constant text := $before$    IF v_order.status IN ('paid', 'refund_pending', 'analysis_in_progress', 'completed') THEN$before$;
    after_text constant text := $after$    IF v_order.status IN ('paid', 'refund_pending', 'analysis_in_progress', 'completed', 'payment_failed') THEN$after$;
BEGIN
    IF (length(definition) - length(replace(definition, before_text, ''))) / length(before_text) <> 1 THEN
        RAISE EXCEPTION 'REFUND_CLOSES_FAILED_PAYMENT_DRIFT';
    END IF;
    EXECUTE replace(definition, before_text, after_text);
END;
$refund$;

DO $refund_first$
DECLARE
    definition text := pg_get_functiondef('public.finalize_earlybird_groble_payment_refund_aware(uuid,boolean,text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz)'::regprocedure);
    change record;
BEGIN
    FOR change IN
        SELECT *
        FROM (VALUES
            (
                $before$    WHERE earlybird_order.id = v_result.order_id
      AND earlybird_order.expected_groble_product_id = p_product_id$before$,
                $after$    WHERE earlybird_order.id = v_result.order_id
      AND earlybird_order.payment_id = p_payment_id
      AND earlybird_order.expected_groble_product_id = p_product_id$after$
            ),
            (
                $before$    IF NOT FOUND OR v_order.status NOT IN (
        'paid', 'refund_pending', 'analysis_in_progress', 'completed', 'refunded'
    ) THEN$before$,
                $after$    IF NOT FOUND OR v_order.status NOT IN (
        'paid', 'refund_pending', 'analysis_in_progress', 'completed', 'refunded',
        'payment_failed'
    ) THEN$after$
            )
        ) AS changes(before_text, after_text)
    LOOP
        IF (length(definition) - length(replace(definition, change.before_text, ''))) / length(change.before_text) <> 1 THEN
            RAISE EXCEPTION 'REFUND_CLOSES_FAILED_PAYMENT_DRIFT';
        END IF;
        definition := replace(definition, change.before_text, change.after_text);
    END LOOP;
    EXECUTE definition;
END;
$refund_first$;

-- Close the failed payments whose full refund was already recorded as
-- refund_mismatch only because of their status, with the same product and
-- amount checks the refund finalizer applies, and attach that refund evidence.
WITH closed AS (
    UPDATE public.earlybird_orders AS failed_order
    SET status = 'refunded',
        updated_at = pg_catalog.clock_timestamp()
    WHERE failed_order.status = 'payment_failed'
      AND failed_order.payment_id IS NOT NULL
      AND failed_order.actual_groble_product_id = failed_order.expected_groble_product_id
      AND EXISTS (
          SELECT 1
          FROM public.earlybird_webhook_events AS refund_event
          WHERE refund_event.event_type = 'payment.refunded'
            AND refund_event.payment_id = failed_order.payment_id
            AND refund_event.order_id = failed_order.id
            AND refund_event.product_id = failed_order.actual_groble_product_id
            AND refund_event.amount_krw = failed_order.actual_amount_krw
            AND refund_event.refund_amount_krw = failed_order.actual_amount_krw
            AND refund_event.partial_refund IS FALSE
            AND refund_event.disposition = 'refund_mismatch'
      )
    RETURNING failed_order.id, failed_order.payment_id,
        failed_order.actual_groble_product_id, failed_order.actual_amount_krw
)
UPDATE public.earlybird_webhook_events AS refund_event
SET disposition = 'refunded'
FROM closed
WHERE refund_event.event_type = 'payment.refunded'
  AND refund_event.payment_id = closed.payment_id
  AND refund_event.order_id = closed.id
  AND refund_event.product_id = closed.actual_groble_product_id
  AND refund_event.amount_krw = closed.actual_amount_krw
  AND refund_event.refund_amount_krw = closed.actual_amount_krw
  AND refund_event.partial_refund IS FALSE
  AND refund_event.disposition = 'refund_mismatch';

COMMIT;
