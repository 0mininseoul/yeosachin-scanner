BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- First analyses share the front of the queue and keep its existing FIFO key.
-- A failed original request still identifies a recovery after a rearm clears
-- the order's result link. Keep the previously designated order among recoveries.
CREATE FUNCTION public.paid_analysis_queue_sort_at_v2(p_order_id uuid)
RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT coalesce((
        SELECT CASE
            WHEN priority.order_id IS NOT NULL THEN priority.paid_at
            WHEN EXISTS (
                SELECT FROM public.analysis_requests request
                WHERE request.id = paid.result_request_id AND request.user_id = paid.user_id
                  AND request.status = 'failed'
            ) OR EXISTS (
                SELECT FROM public.analysis_requests request
                WHERE request.idempotency_key = 'earlybird:' || paid.id::text
                  AND request.user_id = paid.user_id AND request.status = 'failed'
            ) THEN 'infinity'::timestamptz
            ELSE '-infinity'::timestamptz
        END
        FROM public.earlybird_orders paid
        LEFT JOIN public.paid_analysis_priority_recoveries priority ON priority.order_id = paid.id
        WHERE paid.id = p_order_id
    ), '-infinity'::timestamptz);
$$;
REVOKE ALL ON FUNCTION public.paid_analysis_queue_sort_at_v2(uuid)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE VIEW public.due_paid_analysis_queue_v1 AS
SELECT f.order_id, f.capacity_queued_at,
       public.paid_analysis_queue_sort_at_v2(f.order_id) AS priority_sort_at
FROM public.earlybird_fulfillments f
JOIN public.earlybird_orders o ON o.id = f.order_id
WHERE o.status = 'paid' AND f.status IN ('awaiting_operator', 'admission_pending', 'retryable_failure')
  AND f.capacity_queued_at IS NOT NULL AND f.capacity_acquired_at IS NULL
  AND f.next_attempt_at <= statement_timestamp();

-- Keep existing slot, lease and retry predicates and move every caller to the
-- same sort key. The admin's hypothetical next payment is ranked as a first analysis.
DO $migration$
DECLARE
    patch record;
    definition text;
    room_sort constant text :=
        $old$coalesce((SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id = p_order_id),
                     'infinity'::timestamptz)$old$;
    numbers_sort constant text :=
        $old$coalesce((SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id = p_order_id),
                 'infinity'::timestamptz)$old$;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.paid_analysis_capacity_has_room_v1(uuid,timestamptz,integer)',
         room_sort, 'public.paid_analysis_queue_sort_at_v2(p_order_id)'),
        ('public.paid_analysis_queue_numbers_v1(uuid,timestamptz,integer)',
         numbers_sort, 'public.paid_analysis_queue_sort_at_v2(p_order_id)'),
        ('public.list_signed_paid_analysis_admissions_v1(integer)',
         '(SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id=f.order_id) NULLS LAST',
         'public.paid_analysis_queue_sort_at_v2(f.order_id)'),
        ('public.list_recoverable_earlybird_fulfillments(integer)',
         '(SELECT p.paid_at FROM public.paid_analysis_priority_recoveries p WHERE p.order_id=c.order_id) NULLS LAST',
         'CASE WHEN c.waiting THEN public.paid_analysis_queue_sort_at_v2(c.order_id) END')
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF length(definition) - length(replace(definition, patch.before_text, '')) <> length(patch.before_text) THEN
            RAISE EXCEPTION 'PAID_ANALYSIS_QUEUE_PRIORITY_DEFINITION_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.before_text, patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
