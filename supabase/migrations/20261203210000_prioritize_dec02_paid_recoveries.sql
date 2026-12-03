BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- Freeze the operator-approved recovery cohort. Membership changes dispatch
-- order only after the existing fulfillment path has made an order runnable.
CREATE TABLE public.paid_analysis_priority_recoveries (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    paid_at timestamptz NOT NULL
);
ALTER TABLE public.paid_analysis_priority_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_analysis_priority_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_analysis_priority_recoveries FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.paid_analysis_priority_recoveries (order_id, paid_at)
SELECT o.id, o.paid_at
FROM public.earlybird_orders o
JOIN public.earlybird_fulfillments f ON f.order_id = o.id
WHERE o.paid_at >= timestamptz '2026-12-02 00:00:00+09'
  AND o.paid_at < timestamptz '2026-12-03 00:00:00+09'
  AND o.status IN ('paid', 'analysis_in_progress')
  AND o.actual_amount_krw > 0
  AND o.disclosure_version = 'earlybird-auto-email-v4'
  AND NOT o.operator_paid_checkout_pilot
  AND (f.status = 'manual_review' OR EXISTS (
      SELECT FROM public.earlybird_paid_checkpoint_recovery_enrollments e WHERE e.order_id = o.id
  ) OR EXISTS (
      SELECT FROM public.paid_narrative_recoveries e WHERE e.order_id = o.id
  ))
  AND EXISTS (
      SELECT FROM public.earlybird_webhook_events e
      WHERE e.order_id = o.id AND e.payment_id = o.payment_id
        AND e.product_id = o.expected_groble_product_id AND e.amount_krw = o.actual_amount_krw
        AND e.event_type = 'payment.completed' AND e.disposition = 'accepted'
  )
  AND NOT EXISTS (
      SELECT FROM public.earlybird_webhook_events e
      WHERE e.payment_id = o.payment_id AND (e.event_type IN ('payment.refunded', 'payment.cancel_requested')
        OR e.refunded_at IS NOT NULL OR coalesce(e.refund_amount_krw, 0) > 0)
  );

CREATE VIEW public.due_paid_analysis_queue_v1 AS
SELECT f.order_id, f.capacity_queued_at,
       coalesce(priority.paid_at, 'infinity'::timestamptz) AS priority_sort_at
FROM public.earlybird_fulfillments f
JOIN public.earlybird_orders o ON o.id = f.order_id
LEFT JOIN public.paid_analysis_priority_recoveries priority ON priority.order_id = f.order_id
WHERE o.status = 'paid' AND f.status IN ('awaiting_operator', 'admission_pending', 'retryable_failure')
  AND f.capacity_queued_at IS NOT NULL AND f.capacity_acquired_at IS NULL
  AND f.next_attempt_at <= statement_timestamp();
REVOKE ALL ON public.due_paid_analysis_queue_v1 FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.paid_analysis_capacity_has_room_v1(
    p_order_id uuid, p_queued_at timestamptz, p_limit integer
) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH available AS MATERIALIZED (
        SELECT public.paid_analysis_capacity_available_v1(p_limit) AS slots
    )
    SELECT slots > 0 AND NOT EXISTS (
        SELECT FROM public.due_paid_analysis_queue_v1 other
        WHERE p_queued_at IS NOT NULL AND (other.priority_sort_at, other.capacity_queued_at, other.order_id) < (
            coalesce((SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id = p_order_id),
                     'infinity'::timestamptz), p_queued_at, p_order_id
        )
        OFFSET greatest(0, slots - 1)
    ) FROM available;
$$;

CREATE OR REPLACE FUNCTION public.paid_analysis_queue_numbers_v1(
    p_order_id uuid, p_queued_at timestamptz, p_limit integer
) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'queuePosition', count(*) + 1,
        'peopleAhead', count(*) + p_limit - public.paid_analysis_capacity_available_v1(p_limit)
    )
    FROM public.due_paid_analysis_queue_v1 other
    WHERE p_queued_at IS NOT NULL AND (other.priority_sort_at, other.capacity_queued_at, other.order_id) < (
        coalesce((SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id = p_order_id),
                 'infinity'::timestamptz), p_queued_at, p_order_id
    );
$$;

-- Preserve the current production selectors except for their queue sort key.
-- In-flight capacity, lease ownership and retry eligibility stay authoritative.
DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.list_signed_paid_analysis_admissions_v1(integer)',
         '    ORDER BY f.capacity_queued_at,f.order_id',
         '    ORDER BY (SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id=f.order_id) NULLS LAST, f.capacity_queued_at,f.order_id'),
        ('public.list_recoverable_earlybird_fulfillments(integer)',
         'PARTITION BY c.waiting ORDER BY c.capacity_queued_at, c.order_id',
         'PARTITION BY c.waiting ORDER BY (SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id=c.order_id) NULLS LAST, c.capacity_queued_at, c.order_id')
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF length(definition) - length(replace(definition, patch.before_text, '')) <> length(patch.before_text) THEN
            RAISE EXCEPTION 'PAID_RECOVERY_PRIORITY_QUEUE_DEFINITION_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.before_text, patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
