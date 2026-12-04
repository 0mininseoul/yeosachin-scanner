BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

CREATE FUNCTION public.unpublished_paid_relationship_coverage_eligible(p_request uuid)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.earlybird_orders paid
        JOIN public.earlybird_fulfillments fulfillment
          ON (fulfillment.order_id, fulfillment.request_id) = (paid.id, paid.result_request_id)
        JOIN public.analysis_requests request
          ON (request.id, request.user_id) = (paid.result_request_id, paid.user_id)
        JOIN public.users buyer ON (buyer.id, buyer.lifecycle) = (paid.user_id, 'active')
        JOIN auth.users identity ON identity.id = buyer.id AND identity.deleted_at IS NULL
        WHERE request.id = p_request
          AND paid.status IN ('paid', 'analysis_in_progress')
          AND paid.paid_at IS NOT NULL
          AND paid.seller_reference_confirmed_at IS NOT NULL
          AND NOT paid.operator_paid_checkout_pilot
          AND paid.actual_amount_krw BETWEEN 0 AND paid.expected_amount_krw
          AND paid.actual_groble_product_id = paid.expected_groble_product_id
          AND fulfillment.status IN ('manual_review', 'admission_pending', 'retryable_failure')
          AND fulfillment.lease_token IS NULL
          AND fulfillment.lease_expires_at IS NULL
          AND fulfillment.completed_at IS NULL
          AND (request.pipeline_version, request.plan_access_mode_snapshot) = ('v2', 'production')
          AND request.selected_plan_id_snapshot = paid.plan_id
          AND request.preflight_id = paid.preflight_id
          AND (
              lower(request.target_instagram_id) = lower(paid.target_instagram_id)
              OR (request.status = 'failed'
                  AND request.target_instagram_id = 'retained.' || substr(replace(request.id::text, '-', ''), 1, 20)
                  AND EXISTS (
                      SELECT FROM public.analysis_preflights preflight
                      WHERE (preflight.id,preflight.user_id,preflight.consumed_request_id,preflight.admission_selected_plan_id)
                            = (request.preflight_id,paid.user_id,request.id,paid.plan_id)
                        AND preflight.status = 'consumed' AND preflight.pii_scrubbed_at IS NOT NULL
                        AND preflight.target_instagram_id = 'retained.' || substr(replace(preflight.id::text, '-', ''), 1, 20)
                  )
              )
          )
          AND request.status IN ('failed', 'pending')
          AND split_part(request.idempotency_key, '.', 1) = 'earlybird:' || paid.id::text
          AND request.idempotency_key ~ '^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}([.]r[0-9]+)?$'
          AND EXISTS (
              SELECT FROM public.paid_relationship_coverage_rollout rollout
              WHERE rollout.singleton AND rollout.starts_at <= statement_timestamp()
          )
          AND EXISTS (
              SELECT FROM public.earlybird_webhook_events event
              WHERE (event.order_id, event.payment_id, event.product_id, event.amount_krw)
                  = (paid.id, paid.payment_id, paid.expected_groble_product_id, paid.actual_amount_krw)
                AND (event.event_type, event.disposition) = ('payment.completed', 'accepted')
          )
          AND NOT EXISTS (
              SELECT FROM public.earlybird_webhook_events event
              WHERE event.payment_id = paid.payment_id
                AND (event.event_type IN ('payment.refunded', 'payment.cancel_requested')
                     OR event.refunded_at IS NOT NULL OR coalesce(event.refund_amount_krw, 0) > 0)
          )
          AND NOT EXISTS (
              SELECT FROM public.analysis_requests previous
              WHERE previous.user_id = request.user_id
                AND (previous.idempotency_key = 'earlybird:' || paid.id::text
                     OR previous.idempotency_key LIKE 'earlybird:' || paid.id::text || '.r%')
                AND (previous.status = 'completed' OR EXISTS (
                    SELECT FROM public.analysis_v2_result_summaries result WHERE result.request_id = previous.id
                ))
          )
          AND NOT EXISTS (
              SELECT FROM public.paid_result_email_outbox outbox WHERE outbox.order_id = paid.id
          )
          AND NOT EXISTS (
              SELECT FROM public.analysis_pipeline_jobs job
              WHERE job.request_id = request.id AND (job.status = 'processing' OR job.lease_token IS NOT NULL)
          )
    );
$$;

-- Apply only the policy metadata when a legacy request is idle. Source receipts,
-- job and content hashes, rows, dispatch state, and prior publication are untouched.
-- Legacy evidence that fails the new limit keeps its old policy on the side.
-- The existing freeze and publication fences reject it until evidence is replaced.
CREATE FUNCTION public.apply_unpublished_paid_relationship_coverage(p_request uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM 1
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments fulfillment
      ON (fulfillment.order_id, fulfillment.request_id) = (paid.id, paid.result_request_id)
    JOIN public.analysis_requests request ON request.id = fulfillment.request_id
    WHERE request.id = p_request
      AND request.relationship_coverage_policy IS NULL
      AND public.unpublished_paid_relationship_coverage_eligible(request.id)
    FOR UPDATE OF paid, fulfillment, request SKIP LOCKED;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    UPDATE public.analysis_requests request
    SET relationship_coverage_policy = 'allow_missing_10_v1'
    WHERE request.id = p_request AND request.relationship_coverage_policy IS NULL;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.unpublished_paid_relationship_coverage_eligible(uuid),
    public.apply_unpublished_paid_relationship_coverage(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_unpublished_paid_relationship_coverage(uuid) TO service_role;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.pin_original_paid_relationship_coverage_policy()',
         $old$            RAISE EXCEPTION 'ANALYSIS_V2_RELATIONSHIP_COVERAGE_POLICY_IMMUTABLE';$old$,
         $new$            IF OLD.relationship_coverage_policy IS NULL
               AND NEW.relationship_coverage_policy = 'allow_missing_10_v1'
               AND public.unpublished_paid_relationship_coverage_eligible(OLD.id) THEN
                UPDATE public.analysis_v2_relationship_sides side
                SET relationship_coverage_policy = NEW.relationship_coverage_policy
                WHERE side.request_id = OLD.id AND side.relationship_coverage_policy IS NULL
                  AND public.analysis_v2_relationship_coverage_met(NEW.relationship_coverage_policy,
                      side.declared_count, side.collected_count);
                RETURN NEW;
            END IF;
            RAISE EXCEPTION 'ANALYSIS_V2_RELATIONSHIP_COVERAGE_POLICY_IMMUTABLE';$new$),
        ('public.pin_original_paid_relationship_coverage_policy()',
         $old$       AND NEW.idempotency_key ~ '^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN$old$,
         $new$       AND NEW.idempotency_key ~ '^earlybird:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}([.]r[1-9][0-9]{0,2})?$' THEN$new$),
        ('public.pin_original_paid_relationship_coverage_policy()',
         $old$           JOIN public.earlybird_orders AS paid ON paid.id = substring(NEW.idempotency_key FROM 11)::uuid$old$,
         $new$           JOIN public.earlybird_orders AS paid
             ON paid.id = split_part(substring(NEW.idempotency_key FROM 11), '.', 1)::uuid$new$),
        ('public.pin_original_paid_relationship_coverage_policy()',
         $old$             AND paid.paid_at >= rollout.starts_at$old$,
         $new$             AND paid.paid_at IS NOT NULL
             AND (NEW.idempotency_key = 'earlybird:' || paid.id::text OR EXISTS (
                 SELECT FROM public.analysis_requests previous
                 WHERE previous.user_id = paid.user_id
                   AND previous.idempotency_key = 'earlybird:' || paid.id::text
                   AND previous.status = 'failed'
                   AND previous.selected_plan_id_snapshot = paid.plan_id
                   AND previous.preflight_id = paid.preflight_id
                   AND lower(NEW.target_instagram_id) = lower(paid.target_instagram_id)
                   AND (
                       lower(previous.target_instagram_id) = lower(paid.target_instagram_id)
                       OR (previous.target_instagram_id = 'retained.' || substr(replace(previous.id::text, '-', ''), 1, 20)
                           AND EXISTS (
                               SELECT FROM public.analysis_preflights preflight
                               WHERE (preflight.id,preflight.user_id,preflight.consumed_request_id,preflight.admission_selected_plan_id)
                                     = (previous.preflight_id,paid.user_id,previous.id,paid.plan_id)
                                 AND preflight.status = 'consumed' AND preflight.pii_scrubbed_at IS NOT NULL
                                 AND preflight.target_instagram_id = 'retained.' || substr(replace(preflight.id::text, '-', ''), 1, 20)
                           )
                       )
                   )
             ))$new$),
        ('public.analysis_v2_relationship_side_json(public.analysis_v2_relationship_sides)',
         $old$ || CASE WHEN public.analysis_v2_basic_0251_coverage_exception($old$,
         $new$ || CASE WHEN p_side.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
        WHEN public.analysis_v2_basic_0251_coverage_exception($new$),
        ('public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)',
         $old$ || CASE WHEN (
              (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected)=('basic',357,356)$old$,
         $new$ || CASE WHEN p_summary.relationship_coverage_policy IS NOT NULL THEN '{}'::jsonb
            WHEN (
              (p_summary.plan_id,p_summary.following_declared,p_summary.following_collected)=('basic',357,356)$new$)
    ) AS patches(signature, original, replacement) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition, patch.original)) <> 2 THEN
            RAISE EXCEPTION 'UNPUBLISHED_PAID_RELATIONSHIP_COVERAGE_ROUTINE_DRIFT %', patch.signature;
        END IF;
        EXECUTE replace(definition, patch.original, patch.replacement);
    END LOOP;
END;
$migration$;

DO $backfill$
DECLARE
    candidate uuid;
BEGIN
    FOR candidate IN
        SELECT request.id
        FROM public.earlybird_orders paid
        JOIN public.earlybird_fulfillments fulfillment
          ON (fulfillment.order_id, fulfillment.request_id) = (paid.id, paid.result_request_id)
        JOIN public.analysis_requests request ON request.id = fulfillment.request_id
        WHERE paid.status IN ('paid', 'analysis_in_progress')
          AND fulfillment.status IN ('manual_review', 'admission_pending', 'retryable_failure')
          AND request.relationship_coverage_policy IS NULL
        ORDER BY paid.paid_at, paid.id
    LOOP
        PERFORM public.apply_unpublished_paid_relationship_coverage(candidate);
    END LOOP;
END;
$backfill$;

COMMIT;
