BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.load_admin_user_order_history(
    p_user_id UUID,
    p_cursor_paid_at TIMESTAMPTZ,
    p_cursor_id UUID,
    p_page_size INTEGER
)
RETURNS JSONB
LANGUAGE SQL STABLE SET search_path = ''
AS $$
    WITH page AS (
        SELECT o.id, o.status, o.plan_id, o.target_instagram_id, o.paid_at, o.actual_amount_krw,
               o.payment_id, o.expected_groble_product_id, o.actual_groble_product_id
        FROM public.earlybird_orders AS o
        WHERE o.user_id = p_user_id
          AND o.paid_at IS NOT NULL
          AND public.admin_console_is_real_order(o.actual_amount_krw, o.expected_amount_krw, o.preflight_id)
          AND (p_cursor_paid_at IS NULL OR (o.paid_at, o.id) < (p_cursor_paid_at, p_cursor_id))
        ORDER BY o.paid_at DESC, o.id DESC
        LIMIT LEAST(GREATEST(p_page_size, 1), 51)
    )
    SELECT pg_catalog.jsonb_build_object('rows', COALESCE(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
            'orderId', o.id,
            'orderStatus', o.status,
            'planId', o.plan_id,
            'targetInstagramId', o.target_instagram_id,
            'paidAt', o.paid_at,
            'paidAmountKrw', o.actual_amount_krw,
            'partiallyRefunded', EXISTS (
                SELECT 1
                FROM public.earlybird_webhook_events AS event
                WHERE event.payment_id = o.payment_id
                  AND event.refund_amount_krw > 0
                  AND event.refund_amount_krw <= o.actual_amount_krw
                  AND event.refunded_at <= pg_catalog.now()
                  AND (
                      (event.order_id = o.id AND event.disposition = 'partial_refund_recorded')
                      OR (
                          event.order_id IS NULL
                          AND event.disposition = 'refund_unmatched'
                          AND event.event_type = 'payment.refunded'
                          AND event.partial_refund IS TRUE
                          AND event.product_id = o.expected_groble_product_id
                          AND event.product_id = o.actual_groble_product_id
                          AND event.amount_krw = o.actual_amount_krw
                      )
                  )
            )
        )
        ORDER BY o.paid_at DESC, o.id DESC
    ), '[]'::JSONB))
    FROM page AS o;
$$;

REVOKE ALL ON FUNCTION public.load_admin_user_order_history(UUID, TIMESTAMPTZ, UUID, INTEGER)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_admin_user_order_history(UUID, TIMESTAMPTZ, UUID, INTEGER)
    TO service_role;

COMMIT;
