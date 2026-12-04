BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='25s';

-- Preserve the verified same-request rearm slot order. All ordinary admissions
-- still receive the payment/previous admission timestamp from the existing trigger.
DO $migration$
DECLARE
    definition text:=pg_get_functiondef('public.register_paid_analysis_capacity_v1()'::regprocedure);
    old text:=$old$        SELECT COALESCE(o.paid_at, NEW.operator_admitted_at) INTO NEW.capacity_queued_at
        FROM public.earlybird_orders o
        WHERE o.id = NEW.order_id AND o.status = 'paid' AND o.plan_id IN ('basic', 'standard', 'plus');$old$;
    replacement text:=$new$        IF TG_OP <> 'UPDATE' OR OLD.status IS DISTINCT FROM 'manual_review'
           OR NEW.status IS DISTINCT FROM 'admission_pending'
           OR NEW.request_id IS DISTINCT FROM OLD.request_id
           OR NOT EXISTS (
                SELECT FROM public.earlybird_standard_0956_profile_rearms marker
                WHERE (marker.order_id,marker.request_id,marker.queued_at)
                    =(NEW.order_id,NEW.request_id,NEW.capacity_queued_at)
                  AND marker.resumed_at IS NULL
                  AND (
                    EXISTS (SELECT FROM public.earlybird_standard_235047_scope(marker.request_id) scope
                            WHERE scope.order_id=marker.order_id)
                    OR EXISTS (SELECT FROM public.earlybird_standard_235008_scope(marker.request_id) scope
                               WHERE scope.order_id=marker.order_id)
                  )
           )
        THEN
            SELECT COALESCE(o.paid_at, NEW.operator_admitted_at) INTO NEW.capacity_queued_at
            FROM public.earlybird_orders o
            WHERE o.id = NEW.order_id AND o.status = 'paid' AND o.plan_id IN ('basic', 'standard', 'plus');
        END IF;$new$;
BEGIN
    IF cardinality(string_to_array(definition,old))<>2
    THEN RAISE EXCEPTION 'PAID_STANDARD_REARM_QUEUE_TRIGGER_DRIFT'; END IF;
    EXECUTE replace(definition,old,replacement);
END;
$migration$;

-- Correct only the verified enrollment that hit the trigger before this fix.
-- Updating the queue column alone leaves its order, state and first start intact.
UPDATE public.earlybird_fulfillments f
SET capacity_queued_at=marker.queued_at
FROM public.earlybird_standard_0956_profile_rearms marker
JOIN public.earlybird_orders o ON o.id=marker.order_id AND o.result_request_id=marker.request_id
WHERE (f.order_id,f.request_id)=(marker.order_id,marker.request_id)
  AND o.paid_at>=timestamptz '2026-12-02 23:50:47+09' AND o.paid_at<timestamptz '2026-12-02 23:50:48+09'
  AND f.status='admission_pending' AND f.capacity_queued_at=o.paid_at
  AND marker.resumed_at IS NULL AND marker.queued_at>o.paid_at
  AND f.capacity_first_started_at<marker.queued_at AND f.capacity_waited
  AND f.capacity_acquired_at IS NULL AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
  AND public.earlybird_standard_235047_rearm_ready(o.id,marker.request_id) IS TRUE
  AND public.earlybird_standard_235047_rearm_tasks(marker.request_id)=marker.task_fingerprint;

COMMIT;
