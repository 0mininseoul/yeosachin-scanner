BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check
        CHECK (rearm_generation BETWEEN 1 AND 10),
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
                OR (rearm_generation IN (8, 10) AND source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED')
            )
        )
    );

ALTER FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID) RENAME TO paid_coupon_profile_replay_gen9_ready;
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
        WHERE previous.order_id = p_order_id AND previous.rearm_generation = 9
    ) THEN EXISTS (
        SELECT 1 FROM public.earlybird_first15_canary_provider_rearms previous
        JOIN public.earlybird_orders paid_order ON paid_order.id = previous.order_id
        JOIN public.analysis_requests failed ON failed.id = p_source_request_id
            AND failed.preflight_id = previous.rearmed_preflight_id AND failed.user_id = paid_order.user_id
        JOIN public.analysis_v2_failure_receipts receipt ON receipt.request_id = failed.id
        WHERE previous.order_id = p_order_id AND previous.rearm_generation = 9
            AND paid_order.operator_paid_checkout_pilot AND paid_order.plan_id = 'plus'
            AND paid_order.actual_amount_krw = 0 AND paid_order.expected_amount_krw = 10900
            AND failed.pipeline_version = 'v2' AND failed.status = 'failed'
            AND failed.error_message = 'JOB_ATTEMPTS_EXHAUSTED' AND receipt.error_code = failed.error_message
            AND receipt.failed_job_key = 'track:profile-ai:batch:6'
            AND public.paid_coupon_pilot_recovery_hold_until(failed.id) > statement_timestamp()
            AND (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions a WHERE a.request_id = failed.id) = 19
            AND NOT EXISTS (SELECT 1 FROM public.analysis_v2_provider_runs run WHERE run.request_id = failed.id)
            AND NOT EXISTS (SELECT 1 FROM public.analysis_v2_provider_cleanup_intents cleanup
                WHERE cleanup.request_id = failed.id AND cleanup.completed_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM public.analysis_pipeline_jobs job WHERE job.request_id = failed.id
                AND job.status IN ('pending', 'processing', 'retryable'))
            AND NOT EXISTS (SELECT 1 FROM public.analysis_v2_gemini_leases lease WHERE lease.request_id = failed.id
                AND lease.state IN ('leased', 'quarantined'))
            AND NOT EXISTS (SELECT 1 FROM public.vertex_ai_budget_reservations budget
                WHERE budget.run_id = failed.id::TEXT AND budget.order_id = paid_order.id::TEXT
                    AND budget.state <> 'cancelled' AND (budget.state = 'reserved' OR budget.usage_unknown))
            AND (SELECT count(*) = 10 AND count(DISTINCT retry.operation_key) = 10
                    AND count(*) FILTER (WHERE retry.run_id = failed.id::TEXT) = 6
                    AND sum(retry.estimated_cost_usd) <= 0.35
                FROM public.paid_coupon_ai_settled_retry_source(paid_order.id, failed.id) retry)
            AND (SELECT count(*) FROM public.analysis_v2_scheduler_operations op
                WHERE op.request_id = failed.id AND op.job_key = receipt.failed_job_key
                    AND op.status = 'ready' AND op.stage = 'featureAnalysis'
                    AND public.analysis_v2_has_repaired_feature_lineage_v1(
                        op.request_id, op.job_key, op.operation_key, op.result_json->>'resultHash'
                    )) = 2
    ) ELSE public.paid_coupon_profile_replay_gen9_ready(p_order_id, p_source_request_id) END;
$function$;

-- Reuse a validated result first. Permit a bounded new attempt only for a
-- definitively charged operation whose result was never stored.
ALTER FUNCTION public.paid_coupon_ai_settled_retry_source(UUID, UUID) RENAME TO paid_coupon_ai_settled_retry_before_gen10;
CREATE FUNCTION public.paid_coupon_ai_settled_retry_source(p_order_id UUID, p_failed_request_id UUID)
RETURNS SETOF public.vertex_ai_budget_reservations
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
    WITH source AS (
        SELECT previous.source_request_id, failed.id AS failed_id
        FROM public.earlybird_first15_canary_provider_rearms previous
        JOIN public.analysis_requests failed ON failed.id = p_failed_request_id
            AND failed.preflight_id = previous.rearmed_preflight_id
        JOIN public.analysis_v2_failure_receipts receipt ON receipt.request_id = failed.id
        WHERE previous.order_id = p_order_id AND previous.rearm_generation = 9
            AND failed.status = 'failed' AND failed.error_message = 'JOB_ATTEMPTS_EXHAUSTED'
            AND receipt.error_code = failed.error_message AND receipt.failed_job_key = 'track:profile-ai:batch:6'
    )
    SELECT previous.*
    FROM public.paid_coupon_ai_settled_retry_before_gen10(p_order_id, p_failed_request_id) previous
    UNION ALL
    SELECT previous.*
    FROM source
    CROSS JOIN LATERAL public.paid_coupon_ai_settled_retry_before_gen10(p_order_id, source.source_request_id) previous
    WHERE NOT EXISTS (
        SELECT 1 FROM public.analysis_v2_ai_attempts a
        WHERE a.request_id = source.failed_id AND a.operation_key = previous.operation_key
    )
    AND NOT EXISTS (
        SELECT 1 FROM public.analysis_v2_ai_result_checkpoints cp
        WHERE cp.request_id = source.failed_id AND cp.operation_key = previous.operation_key
    )
    UNION ALL
    SELECT budget.*
    FROM source
    JOIN public.analysis_v2_ai_attempts a ON a.request_id = source.failed_id
    JOIN public.vertex_ai_budget_reservations budget ON budget.order_id = p_order_id::TEXT
        AND budget.run_id = a.request_id::TEXT AND budget.operation_key = a.operation_key
        AND budget.attempt = a.attempt AND budget.model_name = a.model_name AND budget.model_location = a.location
    LEFT JOIN public.analysis_v2_scheduler_operations op ON op.request_id = a.request_id AND op.operation_key = a.operation_key
    WHERE budget.state = 'settled' AND NOT budget.usage_unknown
        AND budget.actual_cost_usd > 0 AND budget.actual_cost_usd <= budget.estimated_cost_usd
        AND a.terminalized_at IS NOT NULL
        AND (
            (a.stage = 'featureAnalysis' AND a.job_key IN ('track:profile-ai:batch:5', 'track:profile-ai:batch:11')
                AND a.status IN ('cutoff', 'response_rejected', 'success') AND op.status = 'terminal_unavailable')
            OR (a.stage = 'genderTriage' AND a.job_key = 'track:profile-ai:batch:12'
                AND a.status = 'cutoff' AND op.status = 'terminal_unavailable')
            OR (a.stage = 'genderResolution' AND a.job_key = 'track:profile-ai:batch:4'
                AND a.status = 'cutoff' AND op.request_id IS NULL)
        )
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_ai_result_checkpoints cp
            WHERE cp.request_id = source.failed_id AND cp.operation_key = a.operation_key
        );
$function$;

REVOKE ALL ON FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID),
    public.paid_coupon_ai_settled_retry_source(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    change RECORD;
    definition TEXT;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         'v_rearm_generation NOT BETWEEN 1 AND 9', 'v_rearm_generation NOT BETWEEN 1 AND 10'),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         'rearm.rearm_generation IN (4, 5, 6, 7, 8, 9)', 'rearm.rearm_generation IN (4, 5, 6, 7, 8, 9, 10)'),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         'rearm.rearm_generation IN (6, 7, 8, 9)', 'rearm.rearm_generation IN (6, 7, 8, 9, 10)'),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         'rearm.rearm_generation IN (4, 5, 6, 7, 8, 9)', 'rearm.rearm_generation IN (4, 5, 6, 7, 8, 9, 10)'),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         $old$        IF v_request_generation >= c_max_request_generations THEN$old$,
         $new$        IF v_request_generation >= c_max_request_generations AND NOT (
            v_request_generation = c_max_request_generations AND v_first15_rearm_ready AND EXISTS (
                SELECT 1 FROM public.earlybird_first15_canary_provider_rearms admitted
                WHERE admitted.order_id = v_order.id AND admitted.rearmed_preflight_id = v_preflight.id
                    AND admitted.rearm_generation = 10 AND admitted.source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED'
            )
        ) THEN$new$),
        ('public.paid_coupon_profile_replay_source(uuid)',
         'rearm.rearm_generation IN (4, 5, 6, 7, 8, 9)', 'rearm.rearm_generation IN (4, 5, 6, 7, 8, 9, 10)'),
        ('public.paid_coupon_profile_replay_source(uuid)',
         $old$          WHEN 9 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'$old$,
         $new$          WHEN 9 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
          WHEN 10 THEN 'JOB_ATTEMPTS_EXHAUSTED'$new$),
        ('public.paid_coupon_ai_replay_sources(uuid)', 'source.priority < 5', 'source.priority < 6'),
        ('public.paid_coupon_reused_gender_resolution(uuid,text)',
         'rearm.rearm_generation IN (7, 8, 9)', 'rearm.rearm_generation IN (7, 8, 9, 10)'),
        ('public.get_paid_coupon_profile_image_source_v1(uuid,text,uuid)',
         $old$(8, 'JOB_ATTEMPTS_EXHAUSTED'), (9, 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED')$old$,
         $new$(8, 'JOB_ATTEMPTS_EXHAUSTED'), (9, 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'), (10, 'JOB_ATTEMPTS_EXHAUSTED')$new$),
        ('public.paid_coupon_ai_verified_replay_order(uuid,uuid)',
         $old$          WHERE admitted.order_id = paid_order.id AND admitted.rearm_generation = 9
            AND admitted.rearmed_preflight_id = destination.preflight_id AND admitted.source_request_id = source.id
            AND admitted.source_failure_code = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'$old$,
         $new$          WHERE admitted.order_id = paid_order.id
            AND admitted.rearmed_preflight_id = destination.preflight_id AND admitted.source_request_id = source.id
            AND (admitted.rearm_generation, admitted.source_failure_code) IN (
                (9, 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'), (10, 'JOB_ATTEMPTS_EXHAUSTED')
            )
            AND admitted.source_failure_code = source.error_message$new$),
        ('public.paid_coupon_ai_verified_replay_order(uuid,uuid)',
         $old$          AND source.error_message = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
$old$, ''),
        ('public.paid_coupon_ai_assert_replay_budget_history(uuid,text,uuid,uuid)',
         $old$    IF v_order_id IS NULL OR EXISTS ($old$,
         $new$    IF v_order_id IS NULL OR EXISTS (
        SELECT 1 FROM public.earlybird_first15_canary_provider_rearms admitted
        JOIN public.analysis_requests current_request ON current_request.preflight_id = admitted.rearmed_preflight_id
        JOIN public.vertex_ai_budget_reservations prior ON prior.order_id = v_order_id::TEXT
            AND prior.run_id = v_source::TEXT AND prior.operation_key = p_operation_key
        WHERE admitted.order_id = v_order_id AND admitted.rearm_generation = 10
            AND current_request.id = p_request_id
            AND prior.state = 'settled' AND prior.actual_cost_usd > 0
            AND NOT EXISTS (
                SELECT 1 FROM public.paid_coupon_ai_settled_retry_source(v_order_id, v_source) allowed
                WHERE allowed.reservation_key = prior.reservation_key
            )
    ) OR EXISTS ($new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$                  AND hold.reverse_likes_approved_at <= pg_catalog.statement_timestamp()
                  AND hold.expires_at > pg_catalog.statement_timestamp()$old$,
         $new$                  AND hold.reverse_likes_approved_at <= pg_catalog.statement_timestamp()
                  AND hold.expires_at > pg_catalog.statement_timestamp()
                  AND NOT EXISTS (
                      SELECT 1 FROM public.earlybird_first15_canary_provider_rearms ancestor
                      JOIN public.analysis_v2_provider_runs prior ON prior.request_id = ancestor.source_request_id
                          AND prior.job_key = 'track:reverse-likes:collect'
                      WHERE ancestor.order_id = paid_order.id
                  )$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(change.signature::regprocedure);
        IF length(definition) - length(replace(definition, change.old_text, '')) <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_STORAGE_REPAIR_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, change.old_text, change.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
