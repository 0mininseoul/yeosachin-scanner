-- 2026-12-11: a buyer was refunded and then paid again on the Groble page of the
-- same order (its seller reference). The order still held the refunded payment,
-- so the new payment stopped at ambiguous_buyer and no analysis started.
-- The owner wants order -> refund -> order again to run normally.
--
-- When a payment names a refunded order whose analysis never started, and the
-- buyer is the order's own verified Kakao phone with no other open checkout for
-- this product, reopen that order (payment_pending, previous payment cleared)
-- before matching. The unchanged acceptance below then takes the new payment
-- exactly as for a first payment: amount and product checks, result email,
-- paid evidence and fulfillment. The refunded payment stays in the webhook
-- events. Anything less certain keeps today's ambiguous_buyer path.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $reopen$
DECLARE
    definition text := pg_get_functiondef('public.finalize_earlybird_groble_payment_reconciliation_aware(uuid,boolean,text,text,text,timestamptz,text,text,text,text,text,text,integer,timestamptz)'::regprocedure);
    before_text constant text := $before$    SELECT pg_catalog.count(*)::INTEGER
    INTO v_reconciliation_history_count$before$;
    after_text constant text := $after$    -- Reopen a refunded, never-analyzed order for a new payment on its own
    -- seller reference (owner, 2026-12-11). The product lock above serializes
    -- this with checkout creation, which reopens the same way.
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

-- The same order can also be paid again from the plan screen: checkout on the
-- same preflight used to raise EARLYBIRD_ORDER_CONFLICT for a refunded order.
-- A refunded order on the same plan, product and verified phone whose analysis
-- never started now passes every normal checkout check (latest preflight,
-- price snapshot, plan, other open checkouts) and is reopened in place of a new
-- row, keeping its seller reference so the buyer pays on the same Groble order.
DO $checkout$
DECLARE
    definition text := pg_get_functiondef('public.create_earlybird_checkout(uuid,uuid,text,text,integer,text,text,text,timestamptz)'::regprocedure);
    change record;
BEGIN
    FOR change IN
        SELECT *
        FROM (VALUES
            (
                $before$    v_legacy_disclosure BOOLEAN := FALSE;
BEGIN$before$,
                $after$    v_legacy_disclosure BOOLEAN := FALSE;
    v_reopen_order_id UUID;
BEGIN$after$
            ),
            (
                $before$            RAISE EXCEPTION 'EARLYBIRD_CHECKOUT_CANCELLED_UNRESOLVED_LINEAGE:SUPERSEDED_LINEAGE';
        END IF;
        RAISE EXCEPTION 'EARLYBIRD_ORDER_CONFLICT';
    END IF;$before$,
                $after$            RAISE EXCEPTION 'EARLYBIRD_CHECKOUT_CANCELLED_UNRESOLVED_LINEAGE:SUPERSEDED_LINEAGE';
        END IF;
        IF v_existing.status <> 'refunded'
           OR v_existing.result_request_id IS NOT NULL
           OR v_existing.checkout_blocked_at IS NOT NULL
           OR EXISTS (
               SELECT 1
               FROM public.earlybird_fulfillments AS fulfillment
               WHERE fulfillment.order_id = v_existing.id
           )
           OR EXISTS (
               SELECT 1
               FROM public.earlybird_checkout_reconciliations AS reconciliation
               WHERE reconciliation.order_id = v_existing.id
           ) THEN
            RAISE EXCEPTION 'EARLYBIRD_ORDER_CONFLICT';
        END IF;
        -- Refunded before any analysis: reopen it after the checks below.
        v_reopen_order_id := v_existing.id;
    END IF;$after$
            ),
            (
                $before$    INSERT INTO public.earlybird_orders (
        user_id, preflight_id, target_instagram_id, target_followers_count,$before$,
                $after$    IF v_reopen_order_id IS NOT NULL THEN
        UPDATE public.earlybird_orders AS reopened
        SET status = 'payment_pending',
            payment_id = NULL,
            actual_groble_product_id = NULL,
            actual_amount_krw = NULL,
            paid_at = NULL,
            due_at = NULL,
            plan_sequence = NULL,
            seller_reference_confirmed_at = NULL,
            pricing_version = p_pricing_version,
            expected_amount_krw = p_expected_amount_krw,
            disclosure_version = p_disclosure_version,
            disclosure_text = p_disclosure_text,
            disclosure_accepted_at = p_disclosure_accepted_at,
            updated_at = pg_catalog.clock_timestamp()
        WHERE reopened.id = v_reopen_order_id
          AND reopened.status = 'refunded'
          AND reopened.result_request_id IS NULL
        RETURNING reopened.id INTO v_order_id;
        IF v_order_id IS NULL THEN
            RAISE EXCEPTION 'EARLYBIRD_ORDER_CONFLICT';
        END IF;
        RETURN QUERY SELECT v_order_id, TRUE;
        RETURN;
    END IF;

    INSERT INTO public.earlybird_orders (
        user_id, preflight_id, target_instagram_id, target_followers_count,$after$
            )
        ) AS changes(before_text, after_text)
    LOOP
        IF (length(definition) - length(replace(definition, change.before_text, ''))) / length(change.before_text) <> 1 THEN
            RAISE EXCEPTION 'REOPEN_REFUNDED_CHECKOUT_DRIFT';
        END IF;
        definition := replace(definition, change.before_text, change.after_text);
    END LOOP;
    EXECUTE definition;
END;
$checkout$;

COMMIT;
