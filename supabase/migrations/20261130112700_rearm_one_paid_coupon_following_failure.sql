BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $recovery$
DECLARE
    definition text;
    slot_check text;
    change record;
    expected_matches integer;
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
            CHECK ((%s) OR (rearm_generation = 2
                AND source_credential_slot = ''secondary''
                AND fallback_credential_slot = ''secondary''
                AND source_failure_code = ''SCRAPING_INCOMPLETE_ERROR''))',
        slot_check
    );

    FOR change IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$old$,
         $new$    -- A second generation is available only for the explicitly held coupon order.
    v_coupon_pilot := v_coupon_pilot OR COALESCE(
        v_order.operator_paid_checkout_pilot
        AND v_order.plan_id = 'plus'
        AND v_order.disclosure_version = 'earlybird-auto-email-v4'
        AND v_order.expected_amount_krw = 10900 AND v_order.actual_amount_krw = 0
        AND v_order.concierge_apify_credential_slot = 'secondary'
        AND p_fallback_credential_slot = 'secondary'
        AND v_previous.order_id = v_order.id AND v_previous.rearm_generation = 1
        AND v_previous.source_credential_slot = 'secondary'
        AND v_previous.fallback_credential_slot = 'secondary'
        AND v_previous.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
        AND v_fulfillment.status = 'manual_review'
        AND v_fulfillment.last_error_code = 'ANALYSIS_FAILED'
        AND v_fulfillment.capacity_acquired_at IS NOT NULL
        AND v_source_request.error_message = 'SCRAPING_INCOMPLETE_ERROR'
        AND EXISTS (
            SELECT 1 FROM public.paid_coupon_pilot_recovery_holds AS hold
            WHERE hold.order_id = v_order.id AND hold.expires_at > v_now
        )
        AND EXISTS (
            SELECT 1 FROM public.earlybird_webhook_events AS event
            WHERE event.order_id = v_order.id AND event.payment_id = v_order.payment_id
              AND event.product_id = v_order.expected_groble_product_id
              AND event.event_type = 'payment.completed' AND event.disposition = 'accepted'
              AND event.amount_krw = 0
        )
        AND EXISTS (
            SELECT 1 FROM public.paid_result_email_recipients AS recipient
            WHERE recipient.order_id = v_order.id AND recipient.expires_at > v_now
        )
        AND NOT EXISTS (
            SELECT 1 FROM public.paid_result_email_outbox AS email
            WHERE email.order_id = v_order.id
        )
        AND NOT EXISTS (
            SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS cleanup
            WHERE cleanup.request_id IN (v_source_request.id, v_previous.source_request_id)
              AND cleanup.completed_at IS NULL
        )
        AND EXISTS (
            SELECT 1 FROM public.analysis_v2_failure_receipts AS failure
            WHERE failure.request_id = v_source_request.id
              AND failure.failed_job_key = 'track:relationships:collect'
              AND failure.error_code = 'SCRAPING_INCOMPLETE_ERROR'
        )
        AND (
            SELECT count(*) = 1 AND bool_and(
                run.job_key = 'track:relationships:collect'
                AND run.status = 'succeeded'
                AND run.logical_provider = 'apify'
                AND run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                AND run.credential_slot = 'secondary'
                AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL
                AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
                AND EXISTS (
                    SELECT 1 FROM public.analysis_v2_relationship_provider_identity(
                        'following', v_order.target_instagram_id,
                        v_source_preflight.admission_target_following_count, v_order.plan_id, TRUE
                    ) AS replacement
                    WHERE replacement.operation_key = run.operation_key
                      AND replacement.input_hash = run.input_hash
                )
            )
            FROM public.analysis_v2_provider_runs AS run
            WHERE run.request_id = v_source_request.id
        )
        AND (
            SELECT count(*) = 2 AND count(DISTINCT split_part(adoption.operation_key, ':', 1)) = 2
            FROM public.analysis_v2_recovery_provider_run_adoptions AS adoption
            JOIN public.analysis_v2_provider_runs AS original
              ON original.request_id = adoption.source_request_id
             AND original.job_key = adoption.source_job_key
             AND original.operation_key = adoption.source_operation_key
             AND original.run_id = adoption.source_run_id
            WHERE adoption.request_id = v_source_request.id
              AND adoption.source_request_id = v_previous.source_request_id
              AND adoption.job_key = 'track:relationships:collect'
              AND adoption.operation_key ~ '^relationship-(followers|following):[a-f0-9]{64}$'
              AND original.operation_key = adoption.operation_key
              AND original.input_hash = adoption.destination_input_hash
              AND original.status = 'succeeded' AND original.credential_slot = 'secondary'
              AND original.actual_usage_usd IS NOT NULL AND original.usage_reconciled_at IS NOT NULL
        ),
        false
    );

    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$new$),
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$CASE WHEN v_coupon_pilot AND v_rearm_generation = 1
                  AND v_source_request.error_message = 'SCRAPING_INCOMPLETE_ERROR'$old$,
         $new$CASE WHEN v_coupon_pilot AND v_rearm_generation IN (1, 2)
                  AND v_source_request.error_message = 'SCRAPING_INCOMPLETE_ERROR'$new$),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         $old$              OR (
                  earlybird_order.operator_paid_checkout_pilot
                  AND rearm.rearm_generation = 2
                  AND rearm.source_credential_slot = 'secondary'
                  AND rearm.fallback_credential_slot = 'secondary'
                  AND rearm.source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'$old$,
         $new$              OR (
                  earlybird_order.operator_paid_checkout_pilot
                  AND rearm.rearm_generation = 2
                  AND rearm.source_credential_slot = 'secondary'
                  AND rearm.fallback_credential_slot = 'secondary'
                  AND rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
                  AND parent_rearm.rearm_generation = 1
                  AND parent_rearm.source_credential_slot = 'secondary'
                  AND parent_rearm.fallback_credential_slot = 'secondary'
                  AND parent_rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
                  AND EXISTS (
                      SELECT 1 FROM public.analysis_v2_failure_receipts AS receipt
                      WHERE receipt.request_id = failed_request.id
                        AND receipt.failed_job_key = 'track:relationships:collect'
                        AND receipt.error_code = rearm.source_failure_code
                  )
              )
              OR (
                  earlybird_order.operator_paid_checkout_pilot
                  AND rearm.rearm_generation = 2
                  AND rearm.source_credential_slot = 'secondary'
                  AND rearm.fallback_credential_slot = 'secondary'
                  AND rearm.source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'$new$),
        ('public.resolve_analysis_v2_recovery_provider_run_first15(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    v_allow_replacement BOOLEAN := FALSE;$old$,
         $new$    v_allow_replacement BOOLEAN := FALSE;
    v_second_following_recovery BOOLEAN := FALSE;
    v_provider_source_request_id UUID;$new$),
        ('public.resolve_analysis_v2_recovery_provider_run_first15(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    SELECT provider_run.* INTO v_source
    FROM public.analysis_v2_provider_runs AS provider_run
    WHERE provider_run.request_id = v_rearm.source_request_id$old$,
         $new$    v_provider_source_request_id := v_rearm.source_request_id;
    v_second_following_recovery := v_order.operator_paid_checkout_pilot
        AND v_order.plan_id = 'plus' AND v_rearm.rearm_generation = 2
        AND v_rearm.source_credential_slot = 'secondary'
        AND v_rearm.fallback_credential_slot = 'secondary'
        AND v_rearm.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR';
    IF v_second_following_recovery
       AND p_job_key IN ('track:relationships:collect', 'track:target-evidence:collect') THEN
        SELECT parent.source_request_id INTO STRICT v_provider_source_request_id
        FROM public.earlybird_first15_canary_provider_rearms AS parent
        WHERE parent.order_id = v_rearm.order_id AND parent.rearm_generation = 1
          AND parent.rearmed_preflight_id = v_rearm.source_preflight_id
          AND parent.source_failure_code = 'SCRAPING_INCOMPLETE_ERROR'
          AND parent.source_credential_slot = 'secondary'
          AND parent.fallback_credential_slot = 'secondary';

        IF p_job_key = 'track:relationships:collect'
           AND p_actor_id = 'apify/instagram-followers-following-scraper' THEN
            IF NOT EXISTS (
                SELECT 1 FROM public.analysis_preflights AS preflight
                CROSS JOIN LATERAL public.analysis_v2_relationship_provider_identity(
                    'following', v_order.target_instagram_id,
                    preflight.admission_target_following_count, v_order.plan_id, TRUE
                ) AS replacement
                WHERE preflight.id = v_rearm.rearmed_preflight_id
                  AND replacement.operation_key = p_operation_key
                  AND replacement.input_hash = p_input_hash
                  AND preflight.admission_target_following_count BETWEEN 1 AND 1200
                  AND p_max_charge_usd = preflight.admission_target_following_count * 0.002
            ) THEN
                RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
            END IF;
            RETURN NULL;
        END IF;
    END IF;
    SELECT provider_run.* INTO v_source
    FROM public.analysis_v2_provider_runs AS provider_run
    WHERE provider_run.request_id = v_provider_source_request_id$new$),
        ('public.resolve_analysis_v2_recovery_provider_run_first15(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    IF v_source.request_id IS NULL THEN
        IF v_order.operator_paid_checkout_pilot AND v_order.plan_id = 'plus'$old$,
         $new$    IF v_source.request_id IS NULL THEN
        IF v_second_following_recovery AND p_job_key = 'track:relationships:collect' THEN
            RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
        END IF;
        IF v_order.operator_paid_checkout_pilot AND v_order.plan_id = 'plus'$new$),
        ('public.resolve_analysis_v2_recovery_provider_run_first15(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$             OR p_operation_key ~ '^relationship-following:[a-f0-9]{64}$');$old$,
         $new$             OR p_operation_key ~ '^relationship-following:[a-f0-9]{64}$')
        AND (NOT v_second_following_recovery
             OR p_operation_key ~ '^relationship-following:[a-f0-9]{64}$');$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_get_functiondef(change.signature::regprocedure);
        expected_matches := CASE WHEN change.old_text LIKE 'CASE WHEN v_coupon_pilot%' THEN 2 ELSE 1 END;
        IF length(definition) - length(replace(definition, change.old_text, ''))
            <> length(change.old_text) * expected_matches
        THEN
            RAISE EXCEPTION 'PAID_COUPON_SECOND_FOLLOWING_REARM_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, change.old_text, change.new_text);
    END LOOP;
END;
$recovery$;

COMMIT;
