BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Request creation must first validate the complete recovery proof. Once that
-- admission exists, an operation claim can read the recorded parent and hold.
-- Result and exceptional-attempt checks stay specific to the operation.
CREATE OR REPLACE FUNCTION public.paid_coupon_ai_verified_replay_order(p_request_id UUID, p_source_request_id UUID)
RETURNS UUID
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
    SELECT paid_order.id
    FROM public.earlybird_orders AS paid_order
    JOIN public.earlybird_fulfillments AS fulfillment
      ON fulfillment.order_id = paid_order.id AND fulfillment.request_id = p_request_id
    JOIN public.analysis_requests AS destination ON destination.id = p_request_id
    JOIN public.analysis_requests AS source ON source.id = p_source_request_id
    WHERE paid_order.result_request_id = p_request_id
      AND paid_order.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
      AND paid_order.user_id = destination.user_id AND source.user_id = destination.user_id
      AND source.policy_versions_snapshot = destination.policy_versions_snapshot
      AND CASE WHEN EXISTS (
          SELECT 1 FROM public.earlybird_first15_canary_provider_rearms admitted
          WHERE admitted.order_id = paid_order.id AND admitted.rearm_generation = 9
            AND admitted.rearmed_preflight_id = destination.preflight_id AND admitted.source_request_id = source.id
            AND admitted.source_failure_code = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
            AND admitted.source_credential_slot = 'secondary' AND admitted.fallback_credential_slot = 'secondary'
      ) THEN source.pipeline_version = 'v2' AND source.status = 'failed'
          AND source.error_message = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
          AND public.paid_coupon_pilot_recovery_hold_until(source.id) > statement_timestamp()
      ELSE public.paid_coupon_profile_replay_ready(paid_order.id, source.id) END;
$function$;

DO $migration$
DECLARE
    definition TEXT := pg_catalog.pg_get_functiondef('public.paid_coupon_reused_gender_resolution(uuid,text)'::regprocedure);
    previous CONSTANT TEXT := '        AND public.paid_coupon_profile_replay_ready(paid_order.id, rearm.source_request_id)';
BEGIN
    IF length(definition) - length(replace(definition, previous, '')) <> length(previous) THEN
        RAISE EXCEPTION 'PAID_COUPON_RESOLVER_SCOPE_ROUTINE_DRIFT';
    END IF;
    EXECUTE replace(definition, previous,
        '        AND public.paid_coupon_ai_verified_replay_order(destination.id, rearm.source_request_id) = paid_order.id');
END;
$migration$;

COMMIT;
