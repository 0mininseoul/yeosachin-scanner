BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The new profile batch already ran. This recovery must read its settled
-- Dataset and may only start the still-unstarted, approved likes operation.
ALTER TABLE public.paid_coupon_pilot_recovery_holds
    ADD COLUMN final_replay_approved_at TIMESTAMPTZ,
    ADD CHECK (final_replay_approved_at IS NULL OR
        (profile_replay_approved_at IS NOT NULL
         AND final_replay_approved_at >= profile_replay_approved_at AND final_replay_approved_at < expires_at));

ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_rearm_generation_check
        CHECK (rearm_generation BETWEEN 1 AND 5),
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check CHECK (
        (rearm_generation <= 4 AND (source_credential_slot, fallback_credential_slot) IN (
            ('senary', 'tertiary'), ('tertiary', 'quinary'),
            ('quinary', 'primary'), ('primary', 'secondary')
        )) OR (
            source_credential_slot = 'secondary' AND fallback_credential_slot = 'secondary'
            AND (
                (rearm_generation IN (1, 2) AND source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR')
                OR (rearm_generation = 3 AND source_failure_code = 'SCRAPING_SCHEMA_ERROR')
                OR (rearm_generation IN (4, 5) AND source_failure_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED')
            )
        )
    );

ALTER FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID)
    RENAME TO paid_coupon_profile_replay_gen4_ready;

CREATE FUNCTION public.paid_coupon_profile_replay_ready(p_order_id UUID, p_source_request_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT public.paid_coupon_profile_replay_gen4_ready(p_order_id, p_source_request_id)
        OR EXISTS (
            SELECT 1
            FROM public.earlybird_orders AS paid_order
            JOIN public.paid_coupon_pilot_recovery_holds AS hold ON hold.order_id = paid_order.id
            JOIN public.analysis_requests AS source
              ON source.id = p_source_request_id AND source.user_id = paid_order.user_id
            JOIN public.earlybird_first15_canary_provider_rearms AS parent
              ON parent.order_id = paid_order.id AND parent.rearmed_preflight_id = source.preflight_id
            WHERE paid_order.id = p_order_id
              AND hold.final_replay_approved_at <= pg_catalog.statement_timestamp()
              AND hold.expires_at > pg_catalog.statement_timestamp()
              AND parent.rearm_generation = 4 AND parent.source_failure_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED'
              AND parent.source_credential_slot = 'secondary' AND parent.fallback_credential_slot = 'secondary'
              AND source.pipeline_version = 'v2' AND source.status = 'failed'
              AND source.error_message = 'ANALYSIS_V2_JOB_HANDLER_FAILED'
              AND public.paid_coupon_profile_replay_gen4_ready(paid_order.id, parent.source_request_id)
              AND EXISTS (
                  SELECT 1 FROM public.analysis_v2_failure_receipts AS receipt
                  WHERE receipt.request_id = source.id AND receipt.failed_job_key = 'track:profiles:batch:4'
                    AND receipt.error_code = source.error_message
              )
              AND EXISTS (
                  SELECT 1 FROM public.analysis_pipeline_jobs AS job
                  WHERE job.request_id = source.id AND job.job_key = 'track:target-evidence:collect'
                    AND job.status = 'completed'
              )
              AND (
                  SELECT pg_catalog.count(*) = 1 AND pg_catalog.bool_and(
                      run.job_key = 'track:profiles:batch:0' AND run.logical_provider = 'apify'
                      AND run.actor_id = 'apify/instagram-profile-scraper'
                      AND run.credential_slot = 'secondary' AND run.status = 'succeeded'
                      AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL AND run.terminalized_at IS NOT NULL
                      AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
                      AND run.max_charge_usd > 0 AND run.max_charge_usd <= 0.078
                      AND EXISTS (
                          SELECT 1
                          FROM public.paid_coupon_profile_replay_missing_batch(parent.source_request_id) AS expected
                          WHERE expected.operation_key = run.operation_key AND expected.input_hash = run.input_hash
                      )
                  )
                  FROM public.analysis_v2_provider_runs AS run WHERE run.request_id = source.id
              )
              AND (SELECT pg_catalog.count(*) FROM public.analysis_v2_recovery_provider_run_adoptions AS adoption
                   WHERE adoption.request_id = source.id) = 18
              AND NOT EXISTS (
                  SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS cleanup
                  WHERE cleanup.request_id = source.id AND cleanup.completed_at IS NULL
              )
              AND NOT EXISTS (
                  SELECT 1 FROM public.analysis_pipeline_jobs AS job
                  WHERE job.request_id = source.id AND job.status IN ('pending', 'processing', 'retryable')
              )
        );
$$;

REVOKE ALL ON FUNCTION public.paid_coupon_profile_replay_ready(UUID, UUID)
    FROM PUBLIC, anon, authenticated, service_role;

DO $replay$
DECLARE
    routine RECORD;
    definition TEXT;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$v_rearm_generation NOT BETWEEN 1 AND 4$old$,
         $new$v_rearm_generation NOT BETWEEN 1 AND 5$new$),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         $old$(rearm.rearm_generation = 4
               AND public.paid_coupon_profile_replay_ready$old$,
         $new$(rearm.rearm_generation IN (4, 5)
               AND public.paid_coupon_profile_replay_ready$new$),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         $old$rearm.rearm_generation = 4
              AND public.paid_coupon_profile_replay_ready$old$,
         $new$rearm.rearm_generation IN (4, 5)
              AND public.paid_coupon_profile_replay_ready$new$),
        ('public.paid_coupon_profile_replay_source(uuid)',
         $old$rearm.rearm_generation = 4 AND rearm.source_credential_slot$old$,
         $new$rearm.rearm_generation IN (4, 5) AND rearm.source_credential_slot$new$),
        ('public.paid_coupon_profile_replay_allow_new(uuid,text,text,text,text,text,text,numeric)',
         $old$       AND p_max_charge_usd > 0 AND p_max_charge_usd <= 0.078
       AND EXISTS ($old$,
         $new$       AND p_max_charge_usd > 0 AND p_max_charge_usd <= 0.078
       AND public.paid_coupon_profile_replay_source(p_source_request_id) IS NULL
       AND EXISTS ($new$),
        ('public.paid_coupon_profile_replay_resolve(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$        OR (p_job_key ~ '^track:profiles:batch:([1-9]|1[0-3])$'$old$,
         $new$        OR (p_job_key ~ '^track:profiles:batch:([0-9]|1[0-3])$'$new$),
        ('public.paid_coupon_profile_replay_resolve(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    WHERE run.job_key = p_job_key AND run.operation_key = v_expected_key
      AND run.input_hash = v_expected_hash
      AND (run.request_id = v_source_request_id OR EXISTS ($old$,
         $new$    WHERE run.job_key = p_job_key
      AND ((run.request_id = v_source_request_id AND run.operation_key = v_expected_key
            AND run.input_hash = v_expected_hash) OR EXISTS ($new$),
        ('public.paid_coupon_ai_reusable_result(uuid,uuid,text,text,text)',
         $old$    WHERE scheduler.request_id = p_source_request_id
      AND public.paid_coupon_profile_replay_source(p_request_id) = scheduler.request_id
      AND public.paid_coupon_profile_replay_ready(paid_order.id, scheduler.request_id)$old$,
         $new$    WHERE scheduler.request_id = p_source_request_id
      AND (
          scheduler.request_id = public.paid_coupon_profile_replay_source(p_request_id)
          OR scheduler.request_id = public.paid_coupon_profile_replay_source(
              public.paid_coupon_profile_replay_source(p_request_id)
          )
      )
      AND public.paid_coupon_profile_replay_ready(
          paid_order.id, public.paid_coupon_profile_replay_source(p_request_id)
      )$new$),
        ('public.paid_coupon_ai_reuse_matches(uuid,text,text,text,text)',
         $old$          AND reuse.source_request_id = public.paid_coupon_profile_replay_source(p_request_id)$old$,
         $new$          AND (
              reuse.source_request_id = public.paid_coupon_profile_replay_source(p_request_id)
              OR reuse.source_request_id = public.paid_coupon_profile_replay_source(
                  public.paid_coupon_profile_replay_source(p_request_id)
              )
          )$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$    v_coupon_attempt SMALLINT;$old$,
         $new$    v_coupon_attempt SMALLINT;
    v_coupon_evidence_source UUID;$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$            SELECT previous.payload, previous.source_attempt INTO v_coupon_payload, v_coupon_attempt
            FROM public.paid_coupon_ai_reusable_result(
                p_request_id, v_coupon_source, p_job_key, p_operation_key, p_stage
            ) AS previous;$old$,
         $new$            SELECT previous.payload, previous.source_attempt, source.request_id
              INTO v_coupon_payload, v_coupon_attempt, v_coupon_evidence_source
            FROM (VALUES (
                v_coupon_source, 0
            ), (
                public.paid_coupon_profile_replay_source(v_coupon_source), 1
            )) AS source(request_id, priority)
            CROSS JOIN LATERAL public.paid_coupon_ai_reusable_result(
                p_request_id, source.request_id, p_job_key, p_operation_key, p_stage
            ) AS previous
            ORDER BY source.priority
            LIMIT 1;$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$                    ) VALUES (p_request_id, p_operation_key, v_coupon_source, v_coupon_attempt);$old$,
         $new$                    ) VALUES (p_request_id, p_operation_key, v_coupon_evidence_source, v_coupon_attempt);$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(routine.signature::REGPROCEDURE);
        IF length(definition) - length(replace(definition, routine.old_text, ''))
            <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_SAVED_BATCH_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$replay$;

COMMIT;
