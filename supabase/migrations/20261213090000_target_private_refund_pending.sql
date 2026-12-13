-- A paid order whose post-payment target re-read found a private or missing account
-- cannot be analysed. Groble offers sellers no refund API, so instead of leaving the
-- order 'paid' in manual review (shown to the buyer and the console as still waiting),
-- move it straight to refund_pending in the same transaction that stops fulfillment:
-- the buyer is told why, the operator gets a refund alert, and Groble's signed
-- payment.refunded webhook closes it as refunded.
--
-- Unchanged: provider outages (three failed reads, ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE)
-- keep TARGET_UNAVAILABLE manual review and its operator recovery RPC; zero-KRW coupon
-- orders and orders no longer 'paid' keep TARGET_UNAVAILABLE without a refund.

BEGIN;

CREATE OR REPLACE FUNCTION public.mark_earlybird_fulfillment_manual_review(
    p_order_id UUID,
    p_error_code TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMP WITH TIME ZONE := pg_catalog.clock_timestamp();
    v_status TEXT;
    v_error_code TEXT := p_error_code;
    v_order public.earlybird_orders%ROWTYPE;
    v_admission_error_code TEXT;
BEGIN
    IF p_order_id IS NULL
       OR p_error_code IS NULL
       OR p_error_code NOT IN (
            'TARGET_UNAVAILABLE',
            'PLAN_NOT_ALLOWED',
            'PAYMENT_STATE',
            'SNAPSHOT_CONFLICT',
            'REQUEST_CONFLICT',
            'ACTIVE_REQUEST_CONFLICT',
            'ATTEMPT_EXHAUSTED'
       ) THEN
        RAISE EXCEPTION USING
            MESSAGE = 'EARLYBIRD_FULFILLMENT_INVALID',
            ERRCODE = 'P0001';
    END IF;

    IF p_error_code = 'TARGET_UNAVAILABLE' THEN
        -- Order before fulfillment: the established paid-order lock order.
        SELECT earlybird_order.* INTO v_order
        FROM public.earlybird_orders AS earlybird_order
        WHERE earlybird_order.id = p_order_id
        FOR UPDATE;
        IF FOUND
           AND v_order.status = 'paid'
           AND v_order.seller_reference_confirmed_at IS NOT NULL
           AND v_order.payment_id IS NOT NULL
           AND v_order.actual_amount_krw IS NOT NULL
           AND v_order.actual_amount_krw > 0
           AND v_order.actual_amount_krw <= v_order.expected_amount_krw
           AND v_order.actual_groble_product_id
                IS NOT DISTINCT FROM v_order.expected_groble_product_id THEN
            SELECT preflight.admission_error_code INTO v_admission_error_code
            FROM public.analysis_preflights AS preflight
            WHERE preflight.id = v_order.preflight_id
              AND preflight.admission_status = 'blocked';
            v_error_code := CASE v_admission_error_code
                WHEN 'ANALYSIS_V2_TARGET_PRIVATE' THEN 'TARGET_PRIVATE'
                WHEN 'ANALYSIS_V2_TARGET_NOT_FOUND' THEN 'TARGET_NOT_FOUND'
                ELSE p_error_code
            END;
        END IF;
    END IF;

    UPDATE public.earlybird_fulfillments AS fulfillment
    SET status = 'manual_review',
        lease_token = NULL,
        lease_expires_at = NULL,
        last_error_code = v_error_code,
        last_error_at = v_now,
        manual_review_at = v_now,
        updated_at = v_now
    WHERE fulfillment.order_id = p_order_id
      AND fulfillment.operator_admitted_at IS NOT NULL
      AND fulfillment.request_id IS NULL
      AND fulfillment.status IN ('admission_pending', 'retryable_failure')
    RETURNING fulfillment.status INTO v_status;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            MESSAGE = 'EARLYBIRD_FULFILLMENT_STATE_INVALID',
            ERRCODE = 'P0001';
    END IF;

    IF v_error_code IN ('TARGET_PRIVATE', 'TARGET_NOT_FOUND') THEN
        UPDATE public.earlybird_orders AS refund_order
        SET status = 'refund_pending',
            updated_at = v_now
        WHERE refund_order.id = p_order_id
          AND refund_order.status = 'paid';
    END IF;
    RETURN v_status;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_earlybird_fulfillment_manual_review(UUID, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mark_earlybird_fulfillment_manual_review(UUID, TEXT)
    TO service_role;

CREATE OR REPLACE FUNCTION public.paid_analysis_alert_candidates_v1()
RETURNS TABLE (order_id uuid, kind text, episode_at timestamptz)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT o.id,
           CASE WHEN f.status = 'manual_review' THEN 'manual_review' ELSE 'slow' END,
           CASE WHEN f.status = 'manual_review' THEN f.manual_review_at ELSE o.paid_at END
    FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON f.order_id = o.id
    WHERE (o.status IN ('paid', 'analysis_in_progress')
           -- A private or missing target moved the order to refund_pending: the operator
           -- still has to refund it in Groble. Once refunded it leaves the list.
           OR (o.status = 'refund_pending'
               AND f.status = 'manual_review'
               AND f.last_error_code IN ('TARGET_PRIVATE', 'TARGET_NOT_FOUND')))
      -- Paid orders, and fully discounted coupon orders that run the same automatic path.
      AND (o.actual_amount_krw > 0
           OR (o.actual_amount_krw = 0 AND o.disclosure_version = 'earlybird-auto-email-v4'))
      AND NOT (f.status = 'manual_review' AND EXISTS (
          SELECT FROM public.paid_order_holds h
          WHERE h.order_id = o.id AND h.released_at IS NULL
            AND h.held_at >= COALESCE(f.manual_review_at, '-infinity'::timestamptz)))
      AND (
          -- Stopped in the last two days, however old the payment, so a resumed order
          -- that stops again alerts again. Old backlogs never flood the channel.
          (f.status = 'manual_review' AND f.manual_review_at > clock_timestamp() - interval '2 days')
          -- Still not done 30 minutes after a payment from the last two days. An automatic
          -- order can also wait in awaiting_operator when its admission call failed.
          OR (o.paid_at > clock_timestamp() - interval '2 days'
              AND o.paid_at < clock_timestamp() - interval '30 minutes'
              AND (f.status IN ('admission_pending', 'analysis_in_progress', 'retryable_failure')
                   OR (f.status = 'awaiting_operator'
                       AND o.disclosure_version = 'earlybird-auto-email-v4')))
      )
$$;

REVOKE ALL ON FUNCTION public.paid_analysis_alert_candidates_v1()
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.load_earlybird_target_refund_reason_v1(p_order_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT fulfillment.last_error_code::TEXT
    FROM public.earlybird_orders AS earlybird_order
    JOIN public.earlybird_fulfillments AS fulfillment
      ON fulfillment.order_id = earlybird_order.id
    WHERE earlybird_order.id = p_order_id
      AND earlybird_order.status IN ('refund_pending', 'refunded')
      AND fulfillment.status = 'manual_review'
      AND fulfillment.last_error_code IN ('TARGET_PRIVATE', 'TARGET_NOT_FOUND')
$$;

REVOKE ALL ON FUNCTION public.load_earlybird_target_refund_reason_v1(UUID)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_earlybird_target_refund_reason_v1(UUID)
    TO service_role;

COMMENT ON FUNCTION public.load_earlybird_target_refund_reason_v1(UUID) IS
    'Why a refund_pending or refunded paid order could not be analysed: TARGET_PRIVATE or TARGET_NOT_FOUND from the post-payment target re-read, else NULL. The owner check stays with the caller.';

COMMIT;
