BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- A held, signed coupon pilot may adopt both original datasets once their
-- charges settle. The relationship worker still verifies each dataset and
-- can open only its existing fixed replacement for an incomplete side.
DO $migration$
DECLARE
    definition text;
    slot_check text;
    change record;
BEGIN
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT slot_check
    FROM pg_constraint
    WHERE conrelid = 'public.earlybird_first15_canary_provider_rearms'::regclass
      AND conname = 'earlybird_first15_canary_provider_rearms_check';

    ALTER TABLE public.earlybird_first15_canary_provider_rearms
        DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check;
    EXECUTE format(
        'ALTER TABLE public.earlybird_first15_canary_provider_rearms
            ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check
            CHECK ((%s) OR (rearm_generation = 1
                AND source_credential_slot = ''secondary''
                AND fallback_credential_slot = ''secondary''
                AND source_failure_code = ''SCRAPING_INCOMPLETE_ERROR''))',
        slot_check
    );

    definition := pg_get_functiondef(
        'public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)'::regprocedure
    );
    FOR change IN SELECT * FROM (VALUES
        (
            $old$        AND v_previous.order_id IS NULL
        AND v_fulfillment.status = 'manual_review'
        AND v_fulfillment.last_error_code = 'ANALYSIS_FAILED'
        AND v_fulfillment.capacity_acquired_at IS NOT NULL
        AND v_source_request.error_message = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'$old$,
            $new$        AND v_previous.order_id IS NULL
        AND v_fulfillment.status = 'manual_review'
        AND v_fulfillment.last_error_code = 'ANALYSIS_FAILED'
        AND v_fulfillment.capacity_acquired_at IS NOT NULL
        AND (
            v_source_request.error_message = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
            OR (v_source_request.error_message = 'SCRAPING_INCOMPLETE_ERROR' AND EXISTS (
                SELECT 1 FROM public.paid_coupon_pilot_recovery_holds AS hold
                WHERE hold.order_id = v_order.id AND hold.expires_at > v_now
            ))
        )$new$
        ),
        (
            $old$                   AND run.status = 'rejected'
                   AND run.run_id IS NULL AND run.run_started_at IS NULL
                   AND run.actual_usage_usd IS NOT DISTINCT FROM 0
                   AND run.usage_reconciled_at IS NOT NULL$old$,
            $new$                   AND run.usage_reconciled_at IS NOT NULL
                   AND (
                       (v_source_request.error_message = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
                        AND run.status = 'rejected'
                        AND run.run_id IS NULL AND run.run_started_at IS NULL
                        AND run.actual_usage_usd IS NOT DISTINCT FROM 0)
                       OR
                       (v_source_request.error_message = 'SCRAPING_INCOMPLETE_ERROR'
                        AND run.status = 'succeeded'
                        AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL
                        AND run.actual_usage_usd IS NOT NULL
                        AND EXISTS (
                            SELECT 1 FROM public.analysis_v2_relationship_provider_identity(
                                CASE WHEN run.operation_key LIKE 'relationship-followers:%'
                                    THEN 'followers' ELSE 'following' END,
                                v_order.target_instagram_id,
                                CASE WHEN run.operation_key LIKE 'relationship-followers:%'
                                    THEN v_source_preflight.admission_target_followers_count
                                    ELSE v_source_preflight.admission_target_following_count END,
                                v_order.plan_id, FALSE
                            ) AS expected
                            WHERE expected.operation_key = run.operation_key
                              AND expected.input_hash = run.input_hash
                        ))
                   )$new$
        ),
        (
            $old$        v_order.target_followers_count, v_order.target_following_count, FALSE,$old$,
            $new$        CASE WHEN v_coupon_pilot AND v_rearm_generation = 1
                  AND v_source_request.error_message = 'SCRAPING_INCOMPLETE_ERROR'
            THEN v_source_preflight.admission_target_followers_count
            ELSE v_order.target_followers_count END,
        CASE WHEN v_coupon_pilot AND v_rearm_generation = 1
                  AND v_source_request.error_message = 'SCRAPING_INCOMPLETE_ERROR'
            THEN v_source_preflight.admission_target_following_count
            ELSE v_order.target_following_count END, FALSE,$new$
        )
    ) AS changes(old_text, new_text) LOOP
        IF length(definition) - length(replace(definition, change.old_text, ''))
            <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_RELATIONSHIP_REARM_ROUTINE_DRIFT';
        END IF;
        definition := replace(definition, change.old_text, change.new_text);
    END LOOP;
    EXECUTE definition;

    definition := pg_get_functiondef(
        'public.resolve_analysis_v2_recovery_provider_run_first15(uuid,text,uuid,text,text,text,text,text,numeric)'::regprocedure
    );
    FOR change IN SELECT * FROM (VALUES (
        $old$    IF v_source.request_id IS NULL THEN RETURN NULL; END IF;$old$,
        $new$    IF v_source.request_id IS NULL THEN
        IF v_order.operator_paid_checkout_pilot AND v_order.plan_id = 'plus'
           AND v_rearm.rearm_generation = 1
           AND v_rearm.source_credential_slot = 'secondary'
           AND v_rearm.fallback_credential_slot = 'secondary'
           AND v_rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
           AND p_job_key = 'track:relationships:collect'
           AND NOT EXISTS (
               SELECT 1 FROM public.analysis_preflights AS preflight
               CROSS JOIN LATERAL public.analysis_v2_relationship_provider_identity(
                   'following', v_order.target_instagram_id,
                   preflight.admission_target_following_count, v_order.plan_id, TRUE
               ) AS replacement
               WHERE preflight.id = v_rearm.rearmed_preflight_id
                 AND replacement.operation_key = p_operation_key
                 AND replacement.input_hash = p_input_hash
           )
        THEN
            RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
        END IF;
        RETURN NULL;
    END IF;$new$
    ), (
        $old$    v_allow_replacement := v_rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
        AND p_job_key = 'track:relationships:collect';$old$,
        $new$    v_allow_replacement := v_rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
        AND p_job_key = 'track:relationships:collect'
        AND (NOT (v_order.operator_paid_checkout_pilot AND v_order.plan_id = 'plus'
                AND v_rearm.rearm_generation = 1
                AND v_rearm.source_credential_slot = 'secondary'
                AND v_rearm.fallback_credential_slot = 'secondary')
             OR p_operation_key ~ '^relationship-following:[a-f0-9]{64}$');$new$
    )) AS changes(old_text, new_text) LOOP
        IF length(definition) - length(replace(definition, change.old_text, ''))
            <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_RELATIONSHIP_ADOPTION_ROUTINE_DRIFT';
        END IF;
        definition := replace(definition, change.old_text, change.new_text);
    END LOOP;
    EXECUTE definition;
END;
$migration$;

COMMIT;
