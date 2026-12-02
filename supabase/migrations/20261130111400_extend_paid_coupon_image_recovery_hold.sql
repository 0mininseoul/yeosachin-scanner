BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.paid_coupon_pilot_recovery_holds
    DROP CONSTRAINT paid_coupon_pilot_recovery_holds_check,
    ADD CONSTRAINT paid_coupon_pilot_recovery_holds_check CHECK (
        expires_at > created_at AND (
            expires_at <= created_at + INTERVAL '12 hours'
            OR (budget_replay_approved_at IS NOT NULL AND expires_at <= created_at + INTERVAL '18 hours')
        )
    );

-- Allow the failed image batch to be recovered from the already authorized
-- checkout. Keep the original timestamps of all recovery approvals.
DO $retention$
DECLARE
    v_updated INTEGER;
BEGIN
    UPDATE public.paid_coupon_pilot_recovery_holds AS hold
       SET expires_at = hold.created_at + INTERVAL '18 hours'
      FROM public.earlybird_orders AS paid_order
      JOIN public.earlybird_fulfillments AS fulfillment ON fulfillment.order_id = paid_order.id
      JOIN public.analysis_requests AS request ON request.id = paid_order.result_request_id
      JOIN public.analysis_v2_failure_receipts AS failure ON failure.request_id = request.id
      JOIN public.earlybird_first15_canary_provider_rearms AS rearm
        ON rearm.order_id = paid_order.id AND rearm.rearmed_preflight_id = request.preflight_id
     WHERE hold.order_id = paid_order.id
       AND hold.budget_replay_approved_at IS NOT NULL
       AND hold.expires_at BETWEEN statement_timestamp() AND hold.created_at + INTERVAL '12 hours'
       AND rearm.rearm_generation = 7
       AND paid_order.operator_paid_checkout_pilot
       AND paid_order.plan_id = 'plus'
       AND paid_order.disclosure_version = 'earlybird-auto-email-v4'
       AND paid_order.expected_amount_krw = 10900 AND paid_order.actual_amount_krw = 0
       AND fulfillment.request_id = request.id AND fulfillment.status = 'manual_review'
       AND request.user_id = paid_order.user_id AND request.status = 'failed'
       AND failure.failed_job_key = 'track:profile-ai:batch:4'
       AND failure.error_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED'
       AND EXISTS (
           SELECT 1 FROM public.earlybird_webhook_events AS event
           WHERE event.order_id = paid_order.id AND event.payment_id = paid_order.payment_id
             AND event.product_id = paid_order.expected_groble_product_id
             AND event.event_type = 'payment.completed' AND event.disposition = 'accepted'
             AND event.amount_krw = 0
       );
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated > 1 THEN
        RAISE EXCEPTION 'PAID_COUPON_IMAGE_RETENTION_SCOPE_DRIFT';
    END IF;
END;
$retention$;

COMMIT;
