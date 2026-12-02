BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check CHECK (rearm_generation BETWEEN 1 AND 9),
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
                OR (rearm_generation IN (6, 9) AND source_failure_code = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED')
                OR (rearm_generation = 8 AND source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED')
            )
        )
    );

-- These paid model calls already have definitive settlement. Their audit state
-- did not persist a validated result. Do not modify their original receipts.
CREATE FUNCTION public.paid_coupon_ai_settled_retry_source(p_order_id UUID, p_failed_request_id UUID)
RETURNS SETOF public.vertex_ai_budget_reservations
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
    SELECT b.*
    FROM public.earlybird_first15_canary_provider_rearms rearm
    JOIN public.analysis_requests failed ON failed.id = p_failed_request_id AND failed.preflight_id = rearm.rearmed_preflight_id
    JOIN public.earlybird_orders paid_order ON paid_order.id = rearm.order_id AND paid_order.user_id = failed.user_id
    JOIN public.analysis_v2_failure_receipts receipt ON receipt.request_id = failed.id
    JOIN public.analysis_v2_ai_attempts a ON a.request_id = rearm.source_request_id
    JOIN public.vertex_ai_budget_reservations b ON b.order_id = paid_order.id::TEXT AND b.run_id = a.request_id::TEXT
        AND b.operation_key = a.operation_key AND b.attempt = a.attempt
        AND b.model_name = a.model_name AND b.model_location = a.location
    JOIN public.analysis_v2_scheduler_operations op ON op.request_id = a.request_id AND op.operation_key = a.operation_key
        AND op.stage = a.stage AND op.job_key = a.job_key
    WHERE rearm.order_id = p_order_id AND rearm.rearm_generation = 8
        AND paid_order.operator_paid_checkout_pilot AND paid_order.plan_id = 'plus'
        AND paid_order.actual_amount_krw = 0 AND paid_order.expected_amount_krw = 10900
        AND failed.status = 'failed' AND failed.error_message = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
        AND receipt.error_code = failed.error_message AND receipt.failed_job_key = 'track:profile-ai:batch:5'
        AND public.paid_coupon_pilot_recovery_hold_until(failed.id) > statement_timestamp()
        AND a.attempt = 1 AND a.status = 'reserved' AND a.terminalized_at IS NULL
        AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd > 0
        AND b.actual_cost_usd <= b.estimated_cost_usd
        AND (
            (a.stage = 'featureAnalysis' AND a.job_key IN ('track:profile-ai:batch:1', 'track:profile-ai:batch:2')
                AND b.estimated_cost_usd <= 0.071 AND op.status = 'terminal_unavailable')
            OR
            (a.stage = 'genderTriage' AND a.job_key IN (
                'track:profile-ai:batch:1', 'track:profile-ai:batch:2', 'track:profile-ai:batch:5', 'track:profile-ai:batch:6'
            ) AND b.estimated_cost_usd <= 0.00204 AND op.status = 'ready'
                AND op.result_json->>'operationKey' = a.operation_key
                AND CASE WHEN jsonb_typeof(op.result_json->'results') = 'array' THEN
                    jsonb_array_length(op.result_json->'results') = 1
                    AND op.result_json->'results'->0->>'source' = 'safe_fallback'
                ELSE FALSE END)
        )
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_ai_result_checkpoints cp
            WHERE cp.request_id IN (a.request_id, failed.id) AND cp.operation_key = a.operation_key
        )
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_gemini_leases lease WHERE lease.request_id = a.request_id
                AND lease.operation_key = a.operation_key AND lease.attempt = a.attempt
                AND lease.state IN ('leased', 'quarantined')
        );
$function$;

ALTER FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID) RENAME TO paid_coupon_profile_replay_gen8_ready;
CREATE FUNCTION public.paid_coupon_profile_replay_ready(p_order_id UUID, p_source_request_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM public.earlybird_first15_canary_provider_rearms rearm
        JOIN public.analysis_requests failed ON failed.id = p_source_request_id
            AND failed.preflight_id = rearm.rearmed_preflight_id
        WHERE rearm.order_id = p_order_id AND rearm.rearm_generation = 8
    ) THEN (
        (SELECT count(*) = 7 AND sum(r.estimated_cost_usd) <= 0.15
         FROM public.paid_coupon_ai_settled_retry_source(p_order_id, p_source_request_id) r)
        AND (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions a WHERE a.request_id = p_source_request_id) = 19
        AND NOT EXISTS (SELECT 1 FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_source_request_id)
        AND NOT EXISTS (SELECT 1 FROM public.analysis_pipeline_jobs job WHERE job.request_id = p_source_request_id
            AND job.status IN ('pending', 'processing', 'retryable'))
        AND NOT EXISTS (SELECT 1 FROM public.vertex_ai_budget_reservations b
            WHERE b.run_id = p_source_request_id::TEXT AND b.order_id = p_order_id::TEXT
              AND b.state <> 'cancelled' AND (b.state = 'reserved' OR b.usage_unknown))
    ) ELSE public.paid_coupon_profile_replay_gen8_ready(p_order_id, p_source_request_id) END;
$function$;

REVOKE ALL ON FUNCTION public.paid_coupon_ai_settled_retry_source(UUID, UUID),
    public.paid_coupon_profile_replay_ready(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    change RECORD;
    definition TEXT;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         'v_rearm_generation NOT BETWEEN 1 AND 8','v_rearm_generation NOT BETWEEN 1 AND 9'),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         'rearm.rearm_generation IN (4, 5, 6, 7, 8)','rearm.rearm_generation IN (4, 5, 6, 7, 8, 9)'),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         'rearm.rearm_generation IN (6, 7, 8)','rearm.rearm_generation IN (6, 7, 8, 9)'),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         'rearm.rearm_generation IN (4, 5, 6, 7, 8)','rearm.rearm_generation IN (4, 5, 6, 7, 8, 9)'),
        ('public.paid_coupon_profile_replay_source(uuid)',
         'rearm.rearm_generation IN (4, 5, 6, 7, 8)','rearm.rearm_generation IN (4, 5, 6, 7, 8, 9)'),
        ('public.paid_coupon_profile_replay_source(uuid)',
         $old$          WHEN 8 THEN 'JOB_ATTEMPTS_EXHAUSTED'$old$,
         $new$          WHEN 8 THEN 'JOB_ATTEMPTS_EXHAUSTED'
          WHEN 9 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'$new$),
        ('public.paid_coupon_ai_replay_sources(uuid)','source.priority < 4','source.priority < 5'),
        ('public.paid_coupon_reused_gender_resolution(uuid,text)','rearm.rearm_generation IN (7, 8)','rearm.rearm_generation IN (7, 8, 9)'),
        ('public.get_paid_coupon_profile_image_source_v1(uuid,text,uuid)',
         $old$        AND rearm.rearm_generation = 8 AND rearm.source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED'$old$,
         $new$        AND (rearm.rearm_generation, rearm.source_failure_code) IN (
            (8, 'JOB_ATTEMPTS_EXHAUSTED'), (9, 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED')
        )$new$),
        ('public.paid_coupon_ai_assert_replay_budget_history(uuid,text,uuid,uuid)',
         $old$    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED';$old$,
         $new$          AND NOT EXISTS (
              SELECT 1 FROM public.paid_coupon_ai_settled_retry_source(v_order_id, v_source) AS allowed
              WHERE allowed.run_id = attempt.request_id::TEXT AND allowed.operation_key = attempt.operation_key
                 AND allowed.attempt = attempt.attempt
          )
    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED';$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$               SELECT * FROM public.paid_coupon_ai_image_retry_source(
                   paid_order.id, v_coupon_source
               )
           ) AS allowed$old$,
         $new$               SELECT * FROM public.paid_coupon_ai_image_retry_source(
                   paid_order.id, v_coupon_source
               )
               UNION ALL
               SELECT * FROM public.paid_coupon_ai_settled_retry_source(paid_order.id, v_coupon_source)
           ) AS allowed$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(change.signature::regprocedure);
        IF length(definition) - length(replace(definition, change.old_text, '')) <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_SETTLED_RETRY_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, change.old_text, change.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
