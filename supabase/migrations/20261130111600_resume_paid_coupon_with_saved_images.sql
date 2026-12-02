BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check CHECK (rearm_generation BETWEEN 1 AND 8),
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check CHECK (
        (rearm_generation <= 4 AND (source_credential_slot, fallback_credential_slot) IN (
            ('senary', 'tertiary'), ('tertiary', 'quinary'), ('quinary', 'primary'), ('primary', 'secondary')
        )) OR (
            source_credential_slot = 'secondary' AND fallback_credential_slot = 'secondary'
            AND (
                (rearm_generation IN (1, 2) AND source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR')
                OR (rearm_generation = 3 AND source_failure_code = 'SCRAPING_SCHEMA_ERROR')
                OR (rearm_generation IN (4, 5, 7) AND source_failure_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED')
                OR (rearm_generation = 6 AND source_failure_code = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED')
                OR (rearm_generation = 8 AND source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED')
            )
        )
    );

-- Retain the previous unresolved reservation and count it against the order.
-- If this exact, resultless operation is needed, permit one new scoped attempt.
CREATE FUNCTION public.paid_coupon_ai_image_retry_source(p_order_id UUID, p_failed_request_id UUID)
RETURNS SETOF public.vertex_ai_budget_reservations
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
    SELECT budget.*
    FROM public.earlybird_first15_canary_provider_rearms previous
    JOIN public.analysis_requests failed ON failed.id = p_failed_request_id
        AND failed.preflight_id = previous.rearmed_preflight_id
    JOIN public.earlybird_orders paid_order ON paid_order.id = previous.order_id AND paid_order.user_id = failed.user_id
    JOIN public.paid_coupon_pilot_recovery_holds hold ON hold.order_id = paid_order.id
    JOIN public.analysis_v2_failure_receipts failure ON failure.request_id = failed.id
    JOIN public.vertex_ai_budget_reservations budget ON budget.order_id = paid_order.id::TEXT
        AND budget.run_id = failed.id::TEXT AND budget.state = 'reserved'
        AND budget.usage_unknown AND budget.actual_cost_usd IS NULL
    JOIN public.analysis_v2_ai_attempts attempt ON attempt.request_id = failed.id
        AND attempt.operation_key = budget.operation_key AND attempt.attempt = budget.attempt
    WHERE previous.order_id = p_order_id AND previous.rearm_generation = 7
        AND hold.budget_replay_approved_at <= statement_timestamp()
        AND hold.expires_at > GREATEST(statement_timestamp(), hold.created_at + INTERVAL '12 hours')
        AND paid_order.operator_paid_checkout_pilot AND paid_order.plan_id = 'plus'
        AND paid_order.actual_amount_krw = 0 AND paid_order.expected_amount_krw = 10900
        AND failed.status = 'failed' AND failed.pipeline_version = 'v2'
        AND failed.error_message = 'JOB_ATTEMPTS_EXHAUSTED' AND failure.error_code = failed.error_message
        AND failure.failed_job_key = 'track:profile-ai:batch:4'
        AND attempt.job_key = 'track:profile-ai:batch:6' AND attempt.stage = 'featureAnalysis'
        AND attempt.status = 'reserved' AND attempt.terminalized_at IS NULL AND attempt.attempt = 1
        AND budget.estimated_cost_usd BETWEEN 0.0679 AND 0.068
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_ai_result_checkpoints result
            WHERE result.request_id = failed.id AND result.operation_key = budget.operation_key
        );
$function$;

ALTER FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID) RENAME TO paid_coupon_profile_replay_gen7_ready;

CREATE FUNCTION public.paid_coupon_profile_replay_ready(p_order_id UUID, p_source_request_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM public.earlybird_first15_canary_provider_rearms previous
        JOIN public.analysis_requests failed ON failed.id = p_source_request_id
            AND failed.preflight_id = previous.rearmed_preflight_id
        WHERE previous.order_id = p_order_id AND previous.rearm_generation = 7
    ) THEN (
        public.paid_coupon_pilot_recovery_hold_until(p_source_request_id) > statement_timestamp()
        AND (SELECT count(*) FROM public.paid_coupon_ai_image_retry_source(p_order_id, p_source_request_id)) = 1
        AND (
            SELECT count(*) FROM public.vertex_ai_budget_reservations unresolved
            WHERE unresolved.order_id = p_order_id::TEXT AND unresolved.run_id = p_source_request_id::TEXT
              AND unresolved.state <> 'cancelled' AND (unresolved.state = 'reserved' OR unresolved.usage_unknown)
        ) = 1
        AND (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions a
             WHERE a.request_id = p_source_request_id) = 19
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_source_request_id
        )
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_pipeline_jobs job
            WHERE job.request_id = p_source_request_id AND job.status IN ('pending', 'processing', 'retryable')
        )
        AND EXISTS (
            SELECT 1 FROM public.analysis_v2_profile_fetch_batches batch
            WHERE batch.request_id = p_source_request_id AND batch.job_key = 'track:profiles:batch:4'
        )
    ) ELSE public.paid_coupon_profile_replay_gen7_ready(p_order_id, p_source_request_id) END;
$function$;

CREATE FUNCTION public.get_paid_coupon_profile_image_source_v1(p_request_id UUID, p_job_key TEXT, p_claim_token UUID)
RETURNS UUID
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $function$
    SELECT rearm.source_request_id
    FROM public.analysis_requests request
    JOIN public.earlybird_first15_canary_provider_rearms rearm ON rearm.rearmed_preflight_id = request.preflight_id
    JOIN public.earlybird_orders paid_order
      ON paid_order.id = rearm.order_id AND paid_order.result_request_id = request.id AND paid_order.user_id = request.user_id
    JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid_order.id AND fulfillment.request_id = request.id
    JOIN public.analysis_pipeline_jobs job ON job.request_id = request.id AND job.job_key = p_job_key
    JOIN public.analysis_requests source ON source.id = rearm.source_request_id
        AND source.user_id = request.user_id AND source.policy_versions_snapshot = request.policy_versions_snapshot
    WHERE request.id = p_request_id AND request.status = 'processing'
        AND job.status = 'processing' AND job.lease_token = p_claim_token AND job.lease_expires_at > statement_timestamp()
        AND p_job_key ~ '^track:profile-ai:batch:[0-9]+$'
        AND rearm.rearm_generation = 8 AND rearm.source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED'
        AND paid_order.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
        AND public.paid_coupon_pilot_recovery_hold_until(source.id) > statement_timestamp();
$function$;

REVOKE ALL ON FUNCTION public.paid_coupon_ai_image_retry_source(UUID, UUID),
    public.paid_coupon_profile_replay_ready(UUID, UUID),
    public.get_paid_coupon_profile_image_source_v1(UUID, TEXT, UUID)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_paid_coupon_profile_image_source_v1(UUID, TEXT, UUID) TO service_role;

DO $migration$
DECLARE
    change RECORD;
    definition TEXT;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         'v_rearm_generation NOT BETWEEN 1 AND 7', 'v_rearm_generation NOT BETWEEN 1 AND 8'),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         'rearm.rearm_generation IN (4, 5, 6, 7)', 'rearm.rearm_generation IN (4, 5, 6, 7, 8)'),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         'rearm.rearm_generation IN (6, 7)', 'rearm.rearm_generation IN (6, 7, 8)'),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         'rearm.rearm_generation IN (4, 5, 6, 7)', 'rearm.rearm_generation IN (4, 5, 6, 7, 8)'),
        ('public.paid_coupon_profile_replay_source(uuid)',
         'rearm.rearm_generation IN (4, 5, 6, 7)', 'rearm.rearm_generation IN (4, 5, 6, 7, 8)'),
        ('public.paid_coupon_profile_replay_source(uuid)',
         $old$CASE WHEN rearm.rearm_generation = 6
          THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED' ELSE 'ANALYSIS_V2_JOB_HANDLER_FAILED' END$old$,
         $new$CASE rearm.rearm_generation
          WHEN 6 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
          WHEN 8 THEN 'JOB_ATTEMPTS_EXHAUSTED'
          ELSE 'ANALYSIS_V2_JOB_HANDLER_FAILED' END$new$),
        ('public.paid_coupon_ai_replay_sources(uuid)', 'source.priority < 3', 'source.priority < 4'),
        ('public.paid_coupon_reused_gender_resolution(uuid,text)',
         'rearm.rearm_generation = 7 AND rearm.source_credential_slot', 'rearm.rearm_generation IN (7, 8) AND rearm.source_credential_slot'),
        ('public.paid_coupon_ai_assert_replay_budget_history(uuid,text,uuid,uuid)',
         $old$    ) OR EXISTS (
        SELECT 1 FROM public.earlybird_first15_canary_provider_rearms$old$,
         $new$          AND NOT EXISTS (
              SELECT 1 FROM public.paid_coupon_ai_image_retry_source(v_order_id, v_source) AS allowed
              WHERE allowed.reservation_key = budget.reservation_key AND allowed.operation_key = p_operation_key
          )
    ) OR EXISTS (
        SELECT 1 FROM public.earlybird_first15_canary_provider_rearms$new$),
        ('public.paid_coupon_ai_assert_replay_budget_history(uuid,text,uuid,uuid)',
         $old$    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED';$old$,
         $new$          AND NOT EXISTS (
              SELECT 1 FROM public.paid_coupon_ai_image_retry_source(v_order_id, v_source) AS allowed
              WHERE allowed.run_id = attempt.request_id::TEXT AND allowed.operation_key = attempt.operation_key
                 AND allowed.attempt = attempt.attempt
          )
    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED';$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$               SELECT * FROM public.paid_coupon_ai_resolver_retry_source(
                   paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)
               )
           ) AS allowed$old$,
         $new$               SELECT * FROM public.paid_coupon_ai_resolver_retry_source(
                   paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)
               )
               UNION ALL
               SELECT * FROM public.paid_coupon_ai_image_retry_source(
                   paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)
               )
           ) AS allowed$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(change.signature::REGPROCEDURE);
        IF length(definition) - length(replace(definition, change.old_text, '')) <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_IMAGE_REPLAY_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, change.old_text, change.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
