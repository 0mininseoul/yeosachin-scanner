BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Reuse the working set and its private, normalized media instead of copying
-- provider datasets on every run. A worker can fail before fulfillment catches up.
CREATE FUNCTION public.analysis_v2_paid_failure_retention_until(p_request_id UUID)
RETURNS TIMESTAMPTZ
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
    SELECT failure.created_at + INTERVAL '168 hours'
    FROM public.analysis_v2_failure_receipts AS failure
    JOIN public.analysis_requests AS request ON request.id = failure.request_id
    JOIN public.earlybird_fulfillments AS fulfillment ON fulfillment.request_id = request.id
    JOIN public.earlybird_orders AS paid_order ON paid_order.id = fulfillment.order_id
    JOIN public.analysis_order_audit_assembly_queue AS audit ON audit.request_id = request.id
    WHERE failure.request_id = p_request_id
      AND failure.created_at > pg_catalog.statement_timestamp() - INTERVAL '168 hours'
      AND request.pipeline_version = 'v2'
      AND request.status = 'failed'
      AND fulfillment.status IN ('analysis_in_progress', 'manual_review')
      AND fulfillment.next_attempt_at < TIMESTAMPTZ '2099-01-01 00:00:00+00'
      AND audit.purged_at IS NULL
      AND paid_order.result_request_id = request.id
      AND paid_order.user_id = request.user_id
      AND paid_order.status IN ('paid', 'analysis_in_progress')
      AND paid_order.disclosure_version = 'earlybird-auto-email-v4'
      AND paid_order.paid_at IS NOT NULL
      AND paid_order.actual_amount_krw >= 0
      AND NOT paid_order.operator_paid_checkout_pilot
      AND EXISTS (
          SELECT 1 FROM public.earlybird_webhook_events AS event
          WHERE event.order_id = paid_order.id
            AND event.payment_id = paid_order.payment_id
            AND event.product_id = paid_order.expected_groble_product_id
            AND event.amount_krw = paid_order.actual_amount_krw
            AND event.event_type = 'payment.completed'
            AND event.disposition = 'accepted'
      );
$$;

CREATE FUNCTION public.analysis_v2_recovery_retention_until(p_request_id UUID)
RETURNS TIMESTAMPTZ
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
    SELECT GREATEST(
        public.paid_coupon_pilot_recovery_hold_until(p_request_id),
        public.analysis_v2_paid_failure_retention_until(p_request_id)
    );
$$;

REVOKE ALL ON FUNCTION public.analysis_v2_paid_failure_retention_until(UUID),
    public.analysis_v2_recovery_retention_until(UUID)
    FROM PUBLIC, anon, authenticated, service_role;

-- Preserve the current cleanup implementations, lock order and service grants.
-- An unexpected routine definition aborts the whole migration.
DO $migration$
DECLARE
    routine RECORD;
    definition TEXT;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.analysis_v2_purge_result_working_set(uuid,boolean)',
         'public.paid_coupon_pilot_recovery_hold_until(p_request_id);',
         'public.analysis_v2_recovery_retention_until(p_request_id);'),
        ('public.analysis_v2_purge_result_working_set(uuid,boolean)',
         $old$last_error_code = 'ANALYSIS_ORDER_AUDIT_PILOT_RETENTION',$old$,
         $new$last_error_code = CASE
                       WHEN public.analysis_v2_paid_failure_retention_until(p_request_id) IS NOT NULL
                           THEN 'ANALYSIS_ORDER_AUDIT_PAID_RECOVERY_RETENTION'
                       ELSE 'ANALYSIS_ORDER_AUDIT_PILOT_RETENTION'
                   END,$new$),
        ('public.claim_analysis_v2_media_artifact_cleanup(integer,integer)',
         'public.paid_coupon_pilot_recovery_hold_until(analysis_request.id) IS NULL',
         'public.analysis_v2_recovery_retention_until(analysis_request.id) IS NULL'),
        ('public.scrub_terminal_analysis_v2_preflights(integer)',
         'public.paid_coupon_pilot_recovery_hold_until(analysis_request.id) IS NULL',
         'public.analysis_v2_recovery_retention_until(analysis_request.id) IS NULL'),
        ('public.purge_expired_analysis_v2_score_audit_evidence(integer)',
         'public.paid_coupon_pilot_recovery_hold_until(request.id) IS NULL',
         'public.analysis_v2_recovery_retention_until(request.id) IS NULL'),
        ('public.purge_failed_analysis_v2_score_audit_sources(integer)',
         $old$        WHERE request.status = 'failed'$old$,
         $new$        WHERE request.status = 'failed'
          AND public.analysis_v2_paid_failure_retention_until(request.id) IS NULL$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(routine.signature::regprocedure);
        IF length(definition) - length(replace(definition, routine.old_text, ''))
            <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_RECOVERY_RETENTION_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
