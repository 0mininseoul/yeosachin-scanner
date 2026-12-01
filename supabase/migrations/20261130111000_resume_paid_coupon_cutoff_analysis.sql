BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Allow the operator to finish the exact coupon pilot with one fresh meter for
-- the missing result. The old cutoff and its unresolved budget stay in place.
ALTER TABLE public.paid_coupon_pilot_recovery_holds
    ADD COLUMN cutoff_retry_approved_at TIMESTAMPTZ,
    ADD CHECK (cutoff_retry_approved_at IS NULL OR (
        final_replay_approved_at IS NOT NULL
        AND cutoff_retry_approved_at >= final_replay_approved_at
        AND cutoff_retry_approved_at < expires_at
    ));

ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check
        CHECK (rearm_generation BETWEEN 1 AND 6),
    DROP CONSTRAINT earlybird_first15_canary_provider_rea_source_failure_code_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rea_source_failure_code_check CHECK (
        source_failure_code IN (
            'SCRAPING_INCOMPLETE_ERROR', 'SCRAPING_PROVIDER_QUOTA_ERROR',
            'SCRAPING_PROVIDER_START_REJECTED_ERROR', 'ANALYSIS_V2_JOB_HANDLER_FAILED',
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR', 'JOB_ATTEMPTS_EXHAUSTED'
        ) OR (
            source_credential_slot = 'secondary' AND fallback_credential_slot = 'secondary'
            AND ((rearm_generation = 3 AND source_failure_code = 'SCRAPING_SCHEMA_ERROR')
                OR (rearm_generation = 6 AND source_failure_code = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'))
        )
    ),
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check CHECK (
        (rearm_generation <= 4 AND (source_credential_slot, fallback_credential_slot) IN (
            ('senary', 'tertiary'), ('tertiary', 'quinary'), ('quinary', 'primary'), ('primary', 'secondary')
        )) OR (
            source_credential_slot = 'secondary' AND fallback_credential_slot = 'secondary'
            AND (
                (rearm_generation IN (1, 2) AND source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR')
                OR (rearm_generation = 3 AND source_failure_code = 'SCRAPING_SCHEMA_ERROR')
                OR (rearm_generation IN (4, 5) AND source_failure_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED')
                OR (rearm_generation = 6 AND source_failure_code = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED')
            )
        )
    );

ALTER FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID)
    RENAME TO paid_coupon_profile_replay_gen5_ready;

CREATE FUNCTION public.paid_coupon_ai_cutoff_retry_source(p_order_id UUID, p_failed_request_id UUID)
RETURNS SETOF public.vertex_ai_budget_reservations
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT budget.*
    FROM public.earlybird_first15_canary_provider_rearms AS previous
    JOIN public.analysis_requests AS failed ON failed.id = p_failed_request_id
        AND failed.preflight_id = previous.rearmed_preflight_id
    JOIN public.earlybird_orders AS paid_order ON paid_order.id = previous.order_id AND paid_order.user_id = failed.user_id
    JOIN public.paid_coupon_pilot_recovery_holds AS hold ON hold.order_id = paid_order.id
    JOIN public.analysis_v2_failure_receipts AS failure ON failure.request_id = failed.id
    JOIN public.earlybird_first15_canary_provider_rearms AS original ON original.order_id = previous.order_id
        AND original.rearm_generation = 4
    JOIN public.vertex_ai_budget_reservations AS budget ON budget.order_id = paid_order.id::TEXT
        AND budget.run_id = original.source_request_id::TEXT
    JOIN public.analysis_v2_ai_attempts AS attempt ON attempt.request_id = original.source_request_id
        AND attempt.operation_key = budget.operation_key AND attempt.attempt = budget.attempt
    WHERE previous.order_id = p_order_id AND previous.rearm_generation = 5
        AND paid_order.operator_paid_checkout_pilot AND paid_order.actual_amount_krw = 0
        AND hold.cutoff_retry_approved_at <= statement_timestamp() AND hold.expires_at > statement_timestamp()
        AND failed.pipeline_version = 'v2' AND failed.status = 'failed'
        AND failed.error_message = 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
        AND failure.error_code = failed.error_message AND failure.failed_job_key = 'track:profile-ai:batch:5'
        AND attempt.job_key = failure.failed_job_key AND attempt.stage = 'featureAnalysis'
        AND attempt.status = 'cutoff' AND attempt.terminalized_at IS NOT NULL AND attempt.attempt = 1
        AND budget.state = 'reserved' AND budget.usage_unknown AND budget.actual_cost_usd IS NULL
        AND budget.estimated_cost_usd > 0 AND budget.estimated_cost_usd <= 0.075
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_ai_result_checkpoints AS result
            WHERE result.request_id = original.source_request_id AND result.operation_key = budget.operation_key
        )
        AND (SELECT count(*) FROM public.vertex_ai_budget_reservations AS unresolved
            WHERE unresolved.order_id = budget.order_id AND unresolved.state <> 'cancelled'
                AND (unresolved.state = 'reserved' OR unresolved.usage_unknown)
                AND unresolved.run_id <> paid_order.result_request_id::TEXT) = 1
        AND NOT EXISTS (
            SELECT 1 FROM public.vertex_ai_budget_reservations AS failed_run_budget
            WHERE failed_run_budget.run_id = failed.id::TEXT AND failed_run_budget.operation_key = budget.operation_key
        );
$$;

CREATE FUNCTION public.paid_coupon_profile_replay_ready(p_order_id UUID, p_source_request_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT public.paid_coupon_profile_replay_gen5_ready(p_order_id, p_source_request_id)
        OR (
            EXISTS (
                SELECT 1 FROM public.earlybird_first15_canary_provider_rearms AS previous
                JOIN public.analysis_requests AS failed ON failed.id = p_source_request_id
                    AND failed.preflight_id = previous.rearmed_preflight_id
                WHERE previous.order_id = p_order_id AND previous.rearm_generation = 5
                    AND public.paid_coupon_profile_replay_gen5_ready(p_order_id, previous.source_request_id)
            )
            AND (SELECT count(*) FROM public.paid_coupon_ai_cutoff_retry_source(p_order_id, p_source_request_id)) = 1
            AND (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions AS adoption
                WHERE adoption.request_id = p_source_request_id) = 19
            AND NOT EXISTS (
                SELECT 1 FROM public.analysis_v2_provider_runs AS run WHERE run.request_id = p_source_request_id
            )
            AND NOT EXISTS (
                SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS cleanup
                WHERE cleanup.request_id = p_source_request_id AND cleanup.completed_at IS NULL
            )
            AND NOT EXISTS (
                SELECT 1 FROM public.analysis_pipeline_jobs AS job
                WHERE job.request_id = p_source_request_id AND job.status IN ('pending', 'processing', 'retryable')
            )
            AND EXISTS (
                SELECT 1 FROM public.analysis_pipeline_jobs AS job
                WHERE job.request_id = p_source_request_id AND job.job_key = 'track:target-evidence:collect'
                    AND job.status = 'completed'
            )
        );
$$;

-- Reuse can point directly at the original settled attempt, even if the
-- newest lineage already reused that result without creating a new attempt.
CREATE FUNCTION public.paid_coupon_ai_replay_sources(p_request_id UUID)
RETURNS TABLE(request_id UUID, priority INTEGER)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    WITH RECURSIVE source(request_id, priority) AS (
        SELECT public.paid_coupon_profile_replay_source(p_request_id), 0
        UNION ALL
        SELECT public.paid_coupon_profile_replay_source(source.request_id), source.priority + 1
        FROM source WHERE source.priority < 2 AND source.request_id IS NOT NULL
    )
    SELECT source.request_id, source.priority FROM source WHERE source.request_id IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID),
    public.paid_coupon_ai_cutoff_retry_source(UUID, UUID),
    public.paid_coupon_ai_replay_sources(UUID)
FROM PUBLIC, anon, authenticated, service_role;

DO $replay$
DECLARE
    routine RECORD;
    definition TEXT;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$v_rearm_generation NOT BETWEEN 1 AND 5$old$,
         $new$v_rearm_generation NOT BETWEEN 1 AND 6$new$),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         $old$(rearm.rearm_generation IN (4, 5)$old$,
         $new$(rearm.rearm_generation IN (4, 5, 6)$new$),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         $old$rearm.rearm_generation IN (4, 5)$old$,
         $new$rearm.rearm_generation IN (4, 5, 6)$new$),
        ('public.paid_coupon_profile_replay_source(uuid)',
         $old$rearm.rearm_generation IN (4, 5)$old$,
         $new$rearm.rearm_generation IN (4, 5, 6)$new$),
        ('public.paid_coupon_profile_replay_source(uuid)',
         $old$      AND rearm.source_failure_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED';$old$,
         $new$      AND rearm.source_failure_code = CASE WHEN rearm.rearm_generation = 6
          THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED' ELSE 'ANALYSIS_V2_JOB_HANDLER_FAILED' END;$new$),
        ('public.paid_coupon_ai_reusable_result(uuid,uuid,text,text,text)',
         $old$      AND (
          scheduler.request_id = public.paid_coupon_profile_replay_source(p_request_id)
          OR scheduler.request_id = public.paid_coupon_profile_replay_source(
              public.paid_coupon_profile_replay_source(p_request_id)
          )
      )$old$,
         $new$      AND scheduler.request_id IN (SELECT source.request_id FROM public.paid_coupon_ai_replay_sources(p_request_id) AS source)$new$),
        ('public.paid_coupon_ai_reuse_matches(uuid,text,text,text,text)',
         $old$          AND (
              reuse.source_request_id = public.paid_coupon_profile_replay_source(p_request_id)
              OR reuse.source_request_id = public.paid_coupon_profile_replay_source(
                  public.paid_coupon_profile_replay_source(p_request_id)
              )
          )$old$,
         $new$          AND reuse.source_request_id IN (SELECT source.request_id FROM public.paid_coupon_ai_replay_sources(p_request_id) AS source)$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$            FROM (VALUES (
                v_coupon_source, 0
            ), (
                public.paid_coupon_profile_replay_source(v_coupon_source), 1
            )) AS source(request_id, priority)$old$,
         $new$            FROM public.paid_coupon_ai_replay_sources(p_request_id) AS source$new$),
        ('public.paid_coupon_ai_assert_replay_scope(uuid,text)',
         $old$          AND (budget.state = 'reserved' OR budget.usage_unknown)$old$,
         $new$          AND (budget.state = 'reserved' OR budget.usage_unknown)
          AND NOT EXISTS (
              SELECT 1 FROM public.paid_coupon_ai_cutoff_retry_source(v_order_id, v_source) AS allowed
              WHERE allowed.reservation_key = budget.reservation_key AND allowed.operation_key = p_operation_key
          )$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$    SELECT reservation.*
      INTO v_existing$old$,
         $new$    IF v_run_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       AND EXISTS (
           SELECT 1 FROM public.earlybird_orders AS paid_order
           CROSS JOIN LATERAL public.paid_coupon_ai_cutoff_retry_source(
               paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)
           ) AS allowed
           WHERE paid_order.result_request_id = v_run_id::UUID AND paid_order.operator_paid_checkout_pilot
               AND allowed.operation_key = v_operation_key
               AND (v_order_id <> paid_order.id::TEXT OR p_attempt <> 1
                   OR p_reservation_key <> v_run_id || ':' || v_operation_key || ':1'
                   OR p_estimated_cost_usd > allowed.estimated_cost_usd
                   OR v_model_name <> allowed.model_name OR v_location <> allowed.model_location
                   OR p_route <> allowed.route)
       ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED';
    END IF;
    SELECT reservation.*
      INTO v_existing$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(routine.signature::REGPROCEDURE);
        IF length(definition) - length(replace(definition, routine.old_text, '')) <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_CUTOFF_REPLAY_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$replay$;

COMMIT;
