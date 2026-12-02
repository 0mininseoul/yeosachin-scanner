BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Validate the immediate source once before examining operation evidence from
-- the retained ancestry. The scope is rechecked on every claim transaction.
CREATE FUNCTION public.paid_coupon_ai_verified_replay_order(p_request_id UUID, p_source_request_id UUID)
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
      AND public.paid_coupon_profile_replay_ready(paid_order.id, source.id);
$function$;

-- Reuse the existing per-stage evidence and unresolved-attempt rules. The new
-- private routines take the scope verified by the claim; they are not RPCs.
DO $migration$
DECLARE
    definition TEXT;
    change RECORD;
BEGIN
    definition := pg_catalog.pg_get_functiondef(
        'public.paid_coupon_ai_reusable_result(uuid,uuid,text,text,text)'::regprocedure
    );
    IF position('p_source_request_id uuid' IN definition) = 0
        OR position('RETURNS TABLE(payload jsonb, source_attempt smallint)' IN definition) = 0
        OR position($old$    WHERE scheduler.request_id = p_source_request_id
      AND scheduler.request_id IN (SELECT source.request_id FROM public.paid_coupon_ai_replay_sources(p_request_id) AS source)
      AND public.paid_coupon_profile_replay_ready(
          paid_order.id, public.paid_coupon_profile_replay_source(p_request_id)
      )$old$ IN definition) = 0
        OR position('    ORDER BY attempt.attempt' IN definition) = 0 THEN
        RAISE EXCEPTION 'PAID_COUPON_SCHEDULER_RESULT_ROUTINE_DRIFT';
    END IF;
    definition := replace(definition, 'public.paid_coupon_ai_reusable_result(', 'public.paid_coupon_ai_reusable_operation(');
    definition := replace(definition, 'p_source_request_id uuid', 'p_verified_order_id uuid');
    definition := replace(definition, 'RETURNS TABLE(payload jsonb, source_attempt smallint)',
        'RETURNS TABLE(payload jsonb, source_attempt smallint, evidence_request_id uuid)');
    definition := replace(definition, $old$    SELECT scheduler.result_json, attempt.attempt
    FROM public.analysis_v2_scheduler_operations AS scheduler$old$,
        $new$    SELECT scheduler.result_json, attempt.attempt, ancestor.request_id
    FROM public.paid_coupon_ai_replay_sources(p_request_id) AS ancestor
    JOIN public.analysis_v2_scheduler_operations AS scheduler ON scheduler.request_id = ancestor.request_id
      AND scheduler.operation_key = p_operation_key$new$);
    definition := replace(definition, $old$    WHERE scheduler.request_id = p_source_request_id
      AND scheduler.request_id IN (SELECT source.request_id FROM public.paid_coupon_ai_replay_sources(p_request_id) AS source)
      AND public.paid_coupon_profile_replay_ready(
          paid_order.id, public.paid_coupon_profile_replay_source(p_request_id)
      )$old$, '    WHERE paid_order.id = p_verified_order_id');
    definition := replace(definition, '    ORDER BY attempt.attempt', '    ORDER BY ancestor.priority, attempt.attempt');
    EXECUTE definition;

    definition := pg_catalog.pg_get_functiondef(
        'public.paid_coupon_ai_assert_replay_scope(uuid,text)'::regprocedure
    );
    IF position('p_request_id uuid, p_operation_key text' IN definition) = 0
        OR position('DECLARE' IN definition) = 0
        OR position('    IF v_order_id IS NULL OR EXISTS (' IN definition) = 0 THEN
        RAISE EXCEPTION 'PAID_COUPON_SCHEDULER_GUARD_ROUTINE_DRIFT';
    END IF;
    definition := replace(definition, 'public.paid_coupon_ai_assert_replay_scope(', 'public.paid_coupon_ai_assert_replay_budget_history(');
    definition := replace(definition, 'p_request_id uuid, p_operation_key text',
        'p_request_id uuid, p_operation_key text, v_source uuid, v_order_id uuid');
    definition := substring(definition, 1, position('DECLARE' IN definition)-1)
        || E'BEGIN\n' || substring(definition FROM position('    IF v_order_id IS NULL OR EXISTS (' IN definition));
    EXECUTE definition;

    FOR change IN SELECT * FROM (VALUES
        ($old$    v_coupon_evidence_source UUID;$old$,
         $new$    v_coupon_evidence_source UUID;
    v_coupon_order UUID;$new$),
        ($old$            SELECT previous.payload, previous.source_attempt, source.request_id
              INTO v_coupon_payload, v_coupon_attempt, v_coupon_evidence_source
            FROM public.paid_coupon_ai_replay_sources(p_request_id) AS source
            CROSS JOIN LATERAL public.paid_coupon_ai_reusable_result(
                p_request_id, source.request_id, p_job_key, p_operation_key, p_stage
            ) AS previous
            ORDER BY source.priority
            LIMIT 1;$old$,
         $new$            v_coupon_order := public.paid_coupon_ai_verified_replay_order(p_request_id, v_coupon_source);
            IF v_coupon_order IS NULL THEN
                RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED';
            END IF;
            SELECT previous.payload, previous.source_attempt, previous.evidence_request_id
              INTO v_coupon_payload, v_coupon_attempt, v_coupon_evidence_source
            FROM public.paid_coupon_ai_reusable_operation(
                p_request_id, v_coupon_order, p_job_key, p_operation_key, p_stage
            ) AS previous;$new$),
        ($old$            PERFORM public.paid_coupon_ai_assert_replay_scope(p_request_id, p_operation_key);$old$,
         $new$            PERFORM public.paid_coupon_ai_assert_replay_budget_history(
                p_request_id, p_operation_key, v_coupon_source, v_coupon_order
            );$new$)
    ) AS changes(old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(
            'public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)'::regprocedure
        );
        IF length(definition) - length(replace(definition, change.old_text, '')) <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_SCHEDULER_CLAIM_ROUTINE_DRIFT';
        END IF;
        EXECUTE replace(definition, change.old_text, change.new_text);
    END LOOP;
END;
$migration$;

CREATE OR REPLACE FUNCTION public.paid_coupon_ai_assert_replay_scope(p_request_id UUID, p_operation_key TEXT)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $function$
DECLARE
    v_source UUID := public.paid_coupon_profile_replay_source(p_request_id);
BEGIN
    IF v_source IS NULL THEN RETURN NULL; END IF;
    RETURN public.paid_coupon_ai_assert_replay_budget_history(
        p_request_id, p_operation_key, v_source,
        public.paid_coupon_ai_verified_replay_order(p_request_id, v_source)
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.paid_coupon_ai_verified_replay_order(UUID, UUID),
    public.paid_coupon_ai_reusable_operation(UUID, UUID, TEXT, TEXT, TEXT),
    public.paid_coupon_ai_assert_replay_budget_history(UUID, TEXT, UUID, UUID)
FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
