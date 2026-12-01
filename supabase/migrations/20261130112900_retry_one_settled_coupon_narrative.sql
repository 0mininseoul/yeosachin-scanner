BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- A single operator-approved call for the settled response lost before the
-- narrative repair RPC was installed. Keep the original attempt and charge.
CREATE FUNCTION public.can_retry_settled_coupon_narrative(
    p_request_id uuid, p_operation_key text
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.earlybird_orders AS paid_order
        JOIN public.earlybird_fulfillments AS fulfillment ON fulfillment.order_id = paid_order.id
        JOIN public.paid_coupon_pilot_recovery_holds AS hold ON hold.order_id = paid_order.id
        JOIN public.earlybird_first15_canary_provider_rearms AS rearm ON rearm.order_id = paid_order.id
        JOIN public.analysis_preflights AS preflight ON preflight.id = rearm.rearmed_preflight_id
        JOIN public.analysis_requests AS request ON request.id = preflight.consumed_request_id
        JOIN public.analysis_v2_ai_attempts AS source ON source.request_id = request.id
        JOIN public.vertex_ai_budget_reservations AS charge ON charge.run_id = request.id::text
            AND charge.operation_key = source.operation_key AND charge.attempt = source.attempt
        WHERE paid_order.result_request_id = p_request_id AND request.id = p_request_id
          AND paid_order.operator_paid_checkout_pilot AND paid_order.plan_id = 'plus'
          AND paid_order.target_instagram_id = 'yo0orami'
          AND paid_order.paid_at >= timestamptz '2026-11-30 21:58:45+09'
          AND paid_order.paid_at < timestamptz '2026-11-30 21:58:46+09'
          AND paid_order.disclosure_version = 'earlybird-auto-email-v4'
          AND paid_order.expected_amount_krw = 10900 AND paid_order.actual_amount_krw = 0
          AND paid_order.status = 'analysis_in_progress'
          AND fulfillment.request_id = request.id
          AND fulfillment.status = 'analysis_in_progress' AND fulfillment.capacity_acquired_at IS NOT NULL
          AND hold.expires_at > pg_catalog.statement_timestamp()
          AND rearm.rearm_generation = 2 AND rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
          AND request.user_id = paid_order.user_id AND request.pipeline_version = 'v2'
          AND request.status = 'processing' AND request.policy_versions_snapshot->>'aiStage' = 'ai-stage-policy-v2.11'
          AND source.operation_key = p_operation_key AND source.stage = 'highRiskNarrative'
          AND source.job_key = 'track:narratives:batch:0' AND source.attempt = 1
          AND source.status = 'reserved' AND source.terminalized_at IS NULL
          AND charge.order_id = paid_order.id::text AND charge.state = 'settled'
          AND NOT charge.usage_unknown AND charge.actual_cost_usd = 0.01309
          AND EXISTS (
              SELECT 1 FROM public.earlybird_webhook_events AS event
              WHERE event.order_id = paid_order.id AND event.payment_id = paid_order.payment_id
                AND event.product_id = paid_order.expected_groble_product_id
                AND event.event_type = 'payment.completed' AND event.disposition = 'accepted'
                AND event.amount_krw = 0
          )
          AND (SELECT count(*) FROM public.analysis_v2_ai_attempts AS narrative
               WHERE narrative.request_id = request.id AND narrative.job_key = source.job_key) = 2
          AND EXISTS (
              SELECT 1 FROM public.analysis_v2_ai_result_checkpoints AS saved
              WHERE saved.request_id = request.id AND saved.job_key = source.job_key
                AND saved.stage = source.stage AND saved.operation_key <> source.operation_key
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.analysis_v2_ai_result_checkpoints AS saved
              WHERE saved.request_id = request.id AND saved.operation_key = source.operation_key
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.analysis_v2_gemini_leases AS lease
              WHERE lease.request_id = request.id AND lease.operation_key = source.operation_key
                AND lease.attempt = 1 AND lease.expires_at > pg_catalog.statement_timestamp()
          )
    );
$$;

REVOKE ALL ON FUNCTION public.can_retry_settled_coupon_narrative(uuid, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_retry_settled_coupon_narrative(uuid, text) TO service_role;

DO $migration$
DECLARE
    routine constant regprocedure := 'public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)';
    anchor constant text := $old$           OR v_previous.status <> 'rate_limited'$old$;
    replacement constant text := $new$           OR (
               v_previous.status <> 'rate_limited'
               AND NOT (p_attempt = 2 AND v_previous.status = 'reserved'
                   AND public.can_retry_settled_coupon_narrative(p_request_id, p_operation_key))
           )
           OR (p_attempt > 2 AND EXISTS (
               SELECT 1 FROM public.analysis_v2_ai_attempts AS original
               WHERE original.request_id = p_request_id AND original.operation_key = p_operation_key
                 AND original.attempt = 1 AND original.status = 'reserved'
           ))$new$;
    definition text := pg_catalog.pg_get_functiondef(routine);
BEGIN
    IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
        <> pg_catalog.length(anchor) THEN
        RAISE EXCEPTION 'COUPON_NARRATIVE_RETRY_ATTEMPT_FENCE_DRIFT';
    END IF;
    EXECUTE pg_catalog.replace(definition, anchor, replacement);
END;
$migration$;

COMMIT;
