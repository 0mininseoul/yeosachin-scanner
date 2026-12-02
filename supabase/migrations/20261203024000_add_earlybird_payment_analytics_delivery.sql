CREATE TABLE public.earlybird_payment_analytics_delivery (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    first_attempt_at timestamptz NOT NULL,
    lease_until timestamptz NOT NULL,
    sent_at timestamptz
);

ALTER TABLE public.earlybird_payment_analytics_delivery ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_payment_analytics_delivery FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.claim_earlybird_payment_analytics(
    p_order_id uuid DEFAULT NULL,
    p_limit integer DEFAULT 25
)
RETURNS TABLE (order_id uuid, user_id uuid, plan_id text, amount_krw integer, paid_at timestamptz, lease_until timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH candidate AS MATERIALIZED (
        SELECT o.id, o.user_id, o.plan_id, o.actual_amount_krw, o.paid_at
        FROM public.earlybird_orders AS o
        JOIN public.users AS u ON u.id = o.user_id
        LEFT JOIN public.earlybird_payment_analytics_delivery AS d ON d.order_id = o.id
        WHERE (p_order_id IS NULL OR o.id = p_order_id)
          AND o.paid_at IS NOT NULL
          AND o.actual_amount_krw > 0
          AND u.traffic_class = 'external'
          AND d.sent_at IS NULL
          AND (d.order_id IS NULL OR (
              d.lease_until <= statement_timestamp()
              -- Stop automatic retries before Amplitude's seven-day dedup window expires.
              AND d.first_attempt_at > statement_timestamp() - interval '6 days'
          ))
          AND EXISTS (
              SELECT 1
              FROM public.earlybird_webhook_events AS e
              WHERE e.order_id = o.id
                AND e.payment_id = o.payment_id
                AND e.amount_krw = o.actual_amount_krw
                AND e.event_type = 'payment.completed'
                AND e.disposition = 'accepted'
                AND (o.paid_at >= timestamptz '2026-12-03 02:19:00+09'
                    OR e.processed_at >= timestamptz '2026-12-03 02:19:00+09')
          )
        ORDER BY o.paid_at, o.id
        LIMIT least(greatest(coalesce(p_limit, 25), 1), 100)
    ), claimed AS (
        INSERT INTO public.earlybird_payment_analytics_delivery AS d
            (order_id, first_attempt_at, lease_until)
        SELECT c.id, statement_timestamp(), statement_timestamp() + interval '1 minute'
        FROM candidate AS c
        ON CONFLICT ON CONSTRAINT earlybird_payment_analytics_delivery_pkey
        DO UPDATE SET lease_until = excluded.lease_until
        WHERE d.sent_at IS NULL
          AND d.lease_until <= statement_timestamp()
          AND d.first_attempt_at > statement_timestamp() - interval '6 days'
        RETURNING d.order_id, d.lease_until
    )
    SELECT c.id, c.user_id, c.plan_id, c.actual_amount_krw, c.paid_at, cl.lease_until
    FROM candidate AS c JOIN claimed AS cl ON cl.order_id = c.id;
$$;

CREATE FUNCTION public.mark_earlybird_payment_analytics_sent(
    p_order_id uuid,
    p_lease_until timestamptz
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH marked AS (
        UPDATE public.earlybird_payment_analytics_delivery AS d
        SET sent_at = statement_timestamp()
        WHERE d.order_id = p_order_id AND d.lease_until = p_lease_until AND d.sent_at IS NULL
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM marked);
$$;

REVOKE ALL ON FUNCTION public.claim_earlybird_payment_analytics(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_earlybird_payment_analytics_sent(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_earlybird_payment_analytics(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_earlybird_payment_analytics_sent(uuid, timestamptz) TO service_role;
