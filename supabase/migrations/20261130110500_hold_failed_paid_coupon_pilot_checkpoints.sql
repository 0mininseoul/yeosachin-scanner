BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.paid_coupon_pilot_recovery_holds (
    order_id UUID PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '12 hours')
);
ALTER TABLE public.paid_coupon_pilot_recovery_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_coupon_pilot_recovery_holds FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_coupon_pilot_recovery_holds
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.paid_coupon_pilot_recovery_hold_until(p_request_id UUID)
RETURNS TIMESTAMPTZ
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT hold.expires_at
    FROM public.analysis_requests AS request
    JOIN public.earlybird_orders AS paid_order
      ON paid_order.user_id = request.user_id
    JOIN public.paid_coupon_pilot_recovery_holds AS hold ON hold.order_id = paid_order.id
    WHERE request.id = p_request_id
      AND request.pipeline_version = 'v2'
      AND request.status = 'failed'
      AND hold.expires_at > pg_catalog.statement_timestamp()
      AND paid_order.operator_paid_checkout_pilot
      AND paid_order.plan_id = 'plus'
      AND paid_order.disclosure_version = 'earlybird-auto-email-v4'
      AND paid_order.expected_amount_krw = 10900
      AND paid_order.actual_amount_krw = 0
      AND paid_order.status NOT IN ('cancelled', 'refund_pending', 'refunded')
      AND (paid_order.result_request_id = request.id OR EXISTS (
          SELECT 1 FROM public.earlybird_first15_canary_provider_rearms AS rearm
          WHERE rearm.order_id = paid_order.id AND rearm.source_request_id = request.id
      ))
      AND EXISTS (
          SELECT 1 FROM public.earlybird_webhook_events AS event
          WHERE event.order_id = paid_order.id AND event.payment_id = paid_order.payment_id
            AND event.product_id = paid_order.expected_groble_product_id
            AND event.event_type = 'payment.completed' AND event.disposition = 'accepted'
            AND event.amount_krw = 0
      )
    ORDER BY hold.expires_at DESC
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.paid_coupon_pilot_recovery_hold_until(UUID)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    routine RECORD;
    definition TEXT;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.analysis_v2_purge_result_working_set(uuid,boolean)',
         $old$    v_request_status TEXT;
BEGIN$old$,
         $new$    v_request_status TEXT;
    v_recovery_hold_until TIMESTAMPTZ;
BEGIN$new$),
        ('public.analysis_v2_purge_result_working_set(uuid,boolean)',
         $old$    PERFORM public.analysis_v2_purge_result_working_set_exact($old$,
         $new$    IF v_request_status = 'failed' THEN
        v_recovery_hold_until := public.paid_coupon_pilot_recovery_hold_until(p_request_id);
        IF v_recovery_hold_until IS NOT NULL THEN
            -- Use the existing recovery queue to finish the fenced purge after the hold.
            -- A completed audit bundle remains readable during the delay.
            UPDATE public.analysis_order_audit_assembly_queue
               SET status = 'failed',
                   next_attempt_at = v_recovery_hold_until,
                   last_error_code = 'ANALYSIS_ORDER_AUDIT_PILOT_RETENTION',
                   lease_token = NULL,
                   lease_expires_at = NULL,
                   updated_at = pg_catalog.clock_timestamp()
             WHERE request_id = p_request_id AND purged_at IS NULL;
            RETURN;
        END IF;
    END IF;

    PERFORM public.analysis_v2_purge_result_working_set_exact($new$),
        ('public.claim_analysis_v2_media_artifact_cleanup(integer,integer)',
         $old$          AND analysis_request.status IN ('completed', 'failed')
          AND ($old$,
         $new$          AND analysis_request.status IN ('completed', 'failed')
          AND public.paid_coupon_pilot_recovery_hold_until(analysis_request.id) IS NULL
          AND ($new$),
        ('public.scrub_terminal_analysis_v2_preflights(integer)',
         $old$          AND preflight.pii_scrubbed_at IS NULL$old$,
         $new$          AND preflight.pii_scrubbed_at IS NULL
          AND public.paid_coupon_pilot_recovery_hold_until(analysis_request.id) IS NULL$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(routine.signature::regprocedure);
        IF length(definition) - length(replace(definition, routine.old_text, ''))
            <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_PILOT_RETENTION_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
