BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.paid_coupon_pilot_recovery_holds
    ADD COLUMN budget_replay_approved_at TIMESTAMPTZ,
    ADD CHECK (budget_replay_approved_at IS NULL OR (
        cutoff_retry_approved_at IS NOT NULL
        AND budget_replay_approved_at >= cutoff_retry_approved_at
        AND budget_replay_approved_at < expires_at
    ));

ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check
        CHECK (rearm_generation BETWEEN 1 AND 7),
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
            )
        )
    );

ALTER FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID)
    RENAME TO paid_coupon_profile_replay_gen6_ready;

-- This one unresolved operation has no reusable result. Keep its original
-- settled-unknown budget row and permit a separate first attempt if needed.
CREATE FUNCTION public.paid_coupon_ai_resolver_retry_source(p_order_id UUID, p_failed_request_id UUID)
RETURNS SETOF public.vertex_ai_budget_reservations
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT budget.*
    FROM public.earlybird_first15_canary_provider_rearms previous
    JOIN public.analysis_requests failed ON failed.id = p_failed_request_id
        AND failed.preflight_id = previous.rearmed_preflight_id
    JOIN public.earlybird_orders paid_order ON paid_order.id = previous.order_id AND paid_order.user_id = failed.user_id
    JOIN public.paid_coupon_pilot_recovery_holds hold ON hold.order_id = paid_order.id
    JOIN public.analysis_v2_failure_receipts failure ON failure.request_id = failed.id
    JOIN public.vertex_ai_budget_reservations budget ON budget.order_id = paid_order.id::TEXT
        AND budget.run_id = failed.id::TEXT AND budget.state = 'settled'
        AND budget.usage_unknown AND budget.actual_cost_usd IS NULL
    JOIN public.analysis_v2_ai_attempts attempt ON attempt.request_id = failed.id
        AND attempt.operation_key = budget.operation_key AND attempt.attempt = budget.attempt
    WHERE previous.order_id = p_order_id AND previous.rearm_generation = 6
        AND paid_order.operator_paid_checkout_pilot AND paid_order.actual_amount_krw = 0
        AND hold.budget_replay_approved_at <= statement_timestamp() AND hold.expires_at > statement_timestamp()
        AND failed.pipeline_version = 'v2' AND failed.status = 'failed'
        AND failed.error_message = 'ANALYSIS_V2_JOB_HANDLER_FAILED' AND failure.error_code = failed.error_message
        AND failure.failed_job_key = 'track:profile-ai:batch:12'
        AND attempt.job_key = 'track:profile-ai:batch:10' AND attempt.stage = 'genderResolution'
        AND attempt.status = 'ambiguous' AND attempt.terminalized_at IS NOT NULL AND attempt.attempt = 1
        AND budget.estimated_cost_usd > 0 AND budget.estimated_cost_usd <= 0.003
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_ai_result_checkpoints result
            WHERE result.request_id = failed.id AND result.operation_key = budget.operation_key
        )
        AND (SELECT count(*) FROM public.vertex_ai_budget_reservations unresolved
             WHERE unresolved.order_id = paid_order.id::TEXT AND unresolved.run_id = failed.id::TEXT
               AND unresolved.state <> 'cancelled' AND (unresolved.state = 'reserved' OR unresolved.usage_unknown)) = 1;
$$;

CREATE FUNCTION public.paid_coupon_profile_replay_ready(p_order_id UUID, p_source_request_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT public.paid_coupon_profile_replay_gen6_ready(p_order_id, p_source_request_id)
        OR (
            EXISTS (
                SELECT 1 FROM public.earlybird_first15_canary_provider_rearms previous
                JOIN public.analysis_requests failed ON failed.id = p_source_request_id
                    AND failed.preflight_id = previous.rearmed_preflight_id
                WHERE previous.order_id = p_order_id AND previous.rearm_generation = 6
                    AND public.paid_coupon_profile_replay_gen6_ready(p_order_id, previous.source_request_id)
            )
            AND (SELECT count(*) FROM public.paid_coupon_ai_resolver_retry_source(p_order_id, p_source_request_id)) = 1
            AND (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions adoption
                WHERE adoption.request_id = p_source_request_id) = 19
            AND NOT EXISTS (
                SELECT 1 FROM public.analysis_v2_provider_runs run WHERE run.request_id = p_source_request_id
            )
            AND NOT EXISTS (
                SELECT 1 FROM public.analysis_v2_provider_cleanup_intents cleanup
                WHERE cleanup.request_id = p_source_request_id AND cleanup.completed_at IS NULL
            )
            AND NOT EXISTS (
                SELECT 1 FROM public.analysis_pipeline_jobs job
                WHERE job.request_id = p_source_request_id AND job.status IN ('pending', 'processing', 'retryable')
            )
            AND EXISTS (
                SELECT 1 FROM public.analysis_pipeline_jobs job
                WHERE job.request_id = p_source_request_id AND job.job_key = 'track:target-evidence:collect'
                    AND job.status = 'completed'
            )
        );
$$;

-- The resolver does not use scheduler result rows. Validate the original
-- checkpoint and cost directly, and give the candidate validator that proof.
CREATE FUNCTION public.paid_coupon_reused_gender_resolution(p_request_id UUID, p_operation_key TEXT)
RETURNS SETOF public.analysis_v2_ai_result_checkpoints
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT result.*
    FROM public.analysis_requests destination
    JOIN public.earlybird_first15_canary_provider_rearms rearm ON rearm.rearmed_preflight_id = destination.preflight_id
    JOIN public.earlybird_orders paid_order ON paid_order.id = rearm.order_id
        AND paid_order.result_request_id = destination.id AND paid_order.user_id = destination.user_id
    JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid_order.id
        AND fulfillment.request_id = destination.id
    CROSS JOIN LATERAL public.paid_coupon_ai_replay_sources(destination.id) ancestor
    JOIN public.analysis_requests source_request ON source_request.id = ancestor.request_id
        AND source_request.user_id = destination.user_id
    JOIN public.analysis_v2_ai_result_checkpoints result ON result.request_id = source_request.id
        AND result.operation_key = p_operation_key
    JOIN public.analysis_v2_ai_attempts attempt ON attempt.request_id = result.request_id
        AND attempt.operation_key = result.operation_key AND attempt.attempt = result.attempt
        AND attempt.job_key = result.job_key AND attempt.stage = result.stage
    JOIN public.vertex_ai_budget_reservations budget ON budget.order_id = paid_order.id::TEXT
        AND budget.run_id = result.request_id::TEXT AND budget.operation_key = result.operation_key
        AND budget.attempt = result.attempt
    WHERE destination.id = p_request_id AND destination.status = 'processing'
        AND destination.policy_versions_snapshot = source_request.policy_versions_snapshot
        AND rearm.rearm_generation = 7 AND rearm.source_credential_slot = 'secondary'
        AND rearm.fallback_credential_slot = 'secondary'
        AND paid_order.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
        AND public.paid_coupon_profile_replay_ready(paid_order.id, rearm.source_request_id)
        AND result.stage = 'genderResolution' AND result.cache_scope = 'request' AND result.source = 'generated'
        AND attempt.status = 'success' AND attempt.finish_reason = 'STOP' AND attempt.usage_complete
        AND budget.state = 'settled' AND NOT budget.usage_unknown
        AND budget.actual_cost_usd = attempt.metered_estimated_cost_usd
        AND budget.model_name = result.model_name AND budget.model_location = attempt.location
        AND EXISTS (
            SELECT 1 FROM public.analysis_pipeline_jobs job
            WHERE job.request_id = destination.id AND job.job_key = result.job_key
        )
    ORDER BY ancestor.priority
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID),
    public.paid_coupon_ai_resolver_retry_source(UUID, UUID),
    public.paid_coupon_reused_gender_resolution(UUID, TEXT)
FROM PUBLIC, anon, authenticated, service_role;

DO $replay$
DECLARE
    routine RECORD;
    definition TEXT;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$v_rearm_generation NOT BETWEEN 1 AND 6$old$,
         $new$v_rearm_generation NOT BETWEEN 1 AND 7$new$),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         $old$(rearm.rearm_generation IN (4, 5, 6)$old$,
         $new$(rearm.rearm_generation IN (4, 5, 6, 7)$new$),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         $old$(rearm.rearm_generation = 6
               AND public.paid_coupon_profile_replay_ready$old$,
         $new$(rearm.rearm_generation IN (6, 7)
               AND public.paid_coupon_profile_replay_ready$new$),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         $old$rearm.rearm_generation IN (4, 5, 6)$old$,
         $new$rearm.rearm_generation IN (4, 5, 6, 7)$new$),
        ('public.paid_coupon_profile_replay_source(uuid)',
         $old$rearm.rearm_generation IN (4, 5, 6)$old$,
         $new$rearm.rearm_generation IN (4, 5, 6, 7)$new$),
        ('public.paid_coupon_ai_cutoff_retry_source(uuid,uuid)',
         $old$AND unresolved.run_id IS DISTINCT FROM paid_order.result_request_id::TEXT$old$,
         $new$AND unresolved.run_id = original.source_request_id::TEXT$new$),
        ('public.paid_coupon_ai_replay_sources(uuid)',
         $old$source.priority < 2$old$,
         $new$source.priority < 3$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$v_coupon_source := public.paid_coupon_ai_assert_replay_scope(p_request_id, p_operation_key);$old$,
         $new$v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$            END IF;
        END IF;
        INSERT INTO public.analysis_v2_scheduler_operations ($old$,
         $new$            END IF;
            PERFORM public.paid_coupon_ai_assert_replay_scope(p_request_id, p_operation_key);
        END IF;
        INSERT INTO public.analysis_v2_scheduler_operations ($new$),
        ('public.paid_coupon_ai_assert_replay_scope(uuid,text)',
         $old$              WHERE allowed.reservation_key = budget.reservation_key AND allowed.operation_key = p_operation_key
          )$old$,
         $new$              WHERE allowed.reservation_key = budget.reservation_key AND allowed.operation_key = p_operation_key
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.paid_coupon_ai_resolver_retry_source(v_order_id, v_source) AS allowed
              WHERE allowed.reservation_key = budget.reservation_key AND allowed.operation_key = p_operation_key
          )$new$),
        ('public.paid_coupon_ai_assert_replay_scope(uuid,text)',
         $old$          AND attempt.status IN ('reserved', 'ambiguous')$old$,
         $new$          AND attempt.status IN ('reserved', 'ambiguous')
          AND NOT EXISTS (
              SELECT 1 FROM public.paid_coupon_ai_resolver_retry_source(v_order_id, v_source) AS allowed
              WHERE allowed.run_id = attempt.request_id::TEXT AND allowed.operation_key = attempt.operation_key
                 AND allowed.attempt = attempt.attempt
          )$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$           CROSS JOIN LATERAL public.paid_coupon_ai_cutoff_retry_source(
               paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)
           ) AS allowed$old$,
         $new$           CROSS JOIN LATERAL (
               SELECT * FROM public.paid_coupon_ai_cutoff_retry_source(
                   paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)
               )
               UNION ALL
               SELECT * FROM public.paid_coupon_ai_resolver_retry_source(
                   paid_order.id, public.paid_coupon_profile_replay_source(v_run_id::UUID)
               )
           ) AS allowed$new$),
        ('public.load_analysis_v2_ai_preparation(uuid,text)',
         $old$    SELECT COALESCE(
        pg_catalog.jsonb_agg(public.analysis_v2_ai_attempt_json(ai_attempt) ORDER BY ai_attempt.attempt),$old$,
         $new$    IF p_operation_key LIKE 'gender-resolution:%' THEN
        SELECT result.* INTO v_checkpoint
        FROM public.paid_coupon_reused_gender_resolution(p_request_id, p_operation_key) result;
        IF FOUND THEN
            v_checkpoint.request_id := p_request_id;
            RETURN pg_catalog.jsonb_build_object(
                'checkpoint', public.analysis_v2_ai_result_checkpoint_json(v_checkpoint), 'attempts', NULL
            );
        END IF;
    END IF;

    SELECT COALESCE(
        pg_catalog.jsonb_agg(public.analysis_v2_ai_attempt_json(ai_attempt) ORDER BY ai_attempt.attempt),$new$),
        ('public.analysis_v2_validate_candidate_gender_resolution()',
         $old$        IF v_profile_job_key IS NULL OR NOT EXISTS ($old$,
         $new$        IF v_profile_job_key IS NULL OR (NOT EXISTS ($new$),
        ('public.analysis_v2_validate_candidate_gender_resolution()',
         $old$        ) THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_GENDER_RESOLUTION_RESULT_FENCE_MISMATCH',$old$,
         $new$        ) AND NOT EXISTS (
            SELECT 1 FROM public.paid_coupon_reused_gender_resolution(
                NEW.request_id, NEW.gender_resolution_operation_key
            ) result
            WHERE result.job_key = v_profile_job_key AND result.result_hash = NEW.gender_resolution_result_hash
        )) THEN
            RAISE EXCEPTION USING
                MESSAGE = 'ANALYSIS_V2_GENDER_RESOLUTION_RESULT_FENCE_MISMATCH',$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(routine.signature::REGPROCEDURE);
        IF length(definition) - length(replace(definition, routine.old_text, '')) <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_BUDGET_REPLAY_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$replay$;

COMMIT;
