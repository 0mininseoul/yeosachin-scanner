BEGIN;

CREATE FUNCTION public.load_earlybird_final_analysis_failures(
    p_order_ids UUID[],
    p_user_id UUID,
    p_request_id UUID
)
RETURNS TABLE(order_id UUID, outcome TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT o.id, CASE WHEN o.actual_amount_krw > 0 THEN 'refund_required' ELSE 'no_charge' END
    FROM public.earlybird_orders AS o
    JOIN public.earlybird_fulfillments AS f ON f.order_id = o.id
    JOIN public.analysis_requests AS r ON r.id = o.result_request_id
    WHERE pg_catalog.cardinality(p_order_ids) BETWEEN 1 AND 50
      AND o.id = ANY(p_order_ids)
      AND (p_user_id IS NULL OR o.user_id = p_user_id)
      AND (p_request_id IS NULL OR r.id = p_request_id)
      AND o.status = 'analysis_in_progress'
      AND o.disclosure_version = 'earlybird-auto-email-v4'
      AND o.payment_id IS NOT NULL AND o.paid_at IS NOT NULL
      AND o.seller_reference_confirmed_at IS NOT NULL
      AND o.actual_groble_product_id = o.expected_groble_product_id
      AND o.actual_amount_krw BETWEEN 0 AND o.expected_amount_krw
      AND f.request_id = r.id AND f.status = 'manual_review' AND f.last_error_code = 'ANALYSIS_FAILED'
      AND r.user_id = o.user_id AND r.pipeline_version = 'v2' AND r.status = 'failed'
      AND r.current_step = 'failed'
      AND EXISTS (
          SELECT 1 FROM public.earlybird_webhook_events AS event
          WHERE event.order_id = o.id AND event.payment_id = o.payment_id
            AND event.product_id = o.expected_groble_product_id
            AND event.event_type = 'payment.completed' AND event.disposition = 'accepted'
            AND event.amount_krw = o.actual_amount_krw
      )
      AND EXISTS (
          SELECT 1 FROM public.analysis_v2_failure_receipts AS failure
          WHERE failure.request_id = r.id
      )
      AND NOT EXISTS (
          SELECT 1 FROM public.analysis_pipeline_jobs AS job
          WHERE job.request_id = r.id AND job.status IN ('pending', 'processing', 'retryable')
      )
      AND NOT EXISTS (
          SELECT 1 FROM public.paid_coupon_pilot_recovery_holds AS hold
          WHERE hold.order_id = o.id AND hold.expires_at > pg_catalog.statement_timestamp()
      );
$$;

REVOKE ALL ON FUNCTION public.load_earlybird_final_analysis_failures(UUID[], UUID, UUID)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.load_earlybird_final_analysis_failures(UUID[], UUID, UUID)
TO service_role;

COMMIT;
