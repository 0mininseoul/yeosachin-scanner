BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Follow the same immutable lineage for the single authorized continuation.
ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check CHECK (
        (source_credential_slot, fallback_credential_slot) IN (
            ('senary', 'tertiary'), ('tertiary', 'quinary'),
            ('quinary', 'primary'), ('primary', 'secondary')
        ) OR (
            source_credential_slot = 'secondary'
            AND fallback_credential_slot = 'secondary'
            AND rearm_generation IN (1, 2)
            AND source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
        )
    );

DO $recovery$
DECLARE
    routine record;
    definition text;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$old$,
         $new$    v_coupon_pilot := v_coupon_pilot OR COALESCE(
        v_order.operator_paid_checkout_pilot
        AND v_order.plan_id = 'plus'
        AND v_order.disclosure_version = 'earlybird-auto-email-v4'
        AND v_order.expected_amount_krw = 10900 AND v_order.actual_amount_krw = 0
        AND v_order.concierge_apify_credential_slot = 'secondary'
        AND p_fallback_credential_slot = 'secondary'
        AND v_previous.order_id = v_order.id
        AND v_previous.rearm_generation = 1
        AND v_previous.source_credential_slot = 'secondary'
        AND v_previous.fallback_credential_slot = 'secondary'
        AND v_previous.source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
        AND v_fulfillment.status = 'manual_review'
        AND v_fulfillment.last_error_code = 'ANALYSIS_FAILED'
        AND v_fulfillment.capacity_acquired_at IS NOT NULL
        AND v_source_request.error_message = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
        AND EXISTS (
            SELECT 1 FROM public.earlybird_webhook_events AS e
            WHERE e.order_id = v_order.id AND e.payment_id = v_order.payment_id
              AND e.product_id = v_order.expected_groble_product_id
              AND e.event_type = 'payment.completed' AND e.disposition = 'accepted'
              AND e.amount_krw = 0
        )
        AND EXISTS (
            SELECT 1 FROM public.paid_result_email_recipients AS recipient
            WHERE recipient.order_id = v_order.id
              AND recipient.expires_at > v_now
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
            SELECT 1 FROM public.analysis_v2_failure_receipts AS receipt
            WHERE receipt.request_id = v_source_request.id
              AND receipt.failed_job_key = 'track:target-evidence:collect'
              AND receipt.error_code = v_source_request.error_message
        )
        AND (
            SELECT count(*) = 5
               AND count(DISTINCT split_part(run.operation_key, ':', 1)) = 5
               AND bool_and(
                   run.logical_provider = 'apify' AND run.credential_slot = 'secondary'
                   AND run.terminalized_at IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
                   AND run.actual_usage_usd IS NOT NULL
                   AND CASE
                       WHEN run.operation_key ~ '^relationship-(followers|following):[a-f0-9]{64}$' THEN
                           run.job_key = 'track:relationships:collect' AND run.status = 'aborted'
                           AND run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                           AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL
                       WHEN run.operation_key ~ '^target-comments:[a-f0-9]{64}$' THEN
                           run.job_key = 'track:target-evidence:collect' AND run.status = 'rejected'
                           AND run.actor_id = 'apify/instagram-comment-scraper'
                           AND run.run_id IS NULL AND run.run_started_at IS NULL AND run.actual_usage_usd = 0
                       WHEN run.operation_key ~ '^target-(profile|likers):[a-f0-9]{64}$' THEN
                           run.job_key = 'track:target-evidence:collect' AND run.status = 'succeeded'
                           AND run.actor_id = CASE split_part(run.operation_key, ':', 1)
                               WHEN 'target-profile' THEN 'apify/instagram-profile-scraper'
                               ELSE 'datadoping/instagram-likes-scraper'
                           END
                           AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL
                       ELSE false
                   END
               )
            FROM public.analysis_v2_provider_runs AS run
            WHERE run.request_id = v_source_request.id
        ),
        false
    );

    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$new$),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         $old$              OR (
                  rearm.rearm_generation = 2
                  AND parent_rearm.order_id IS NOT NULL
                  AND parent_rearm.rearm_generation = 1
                  AND parent_rearm.fallback_credential_slot = rearm.source_credential_slot
                  AND rearm.source_credential_slot = 'tertiary'$old$,
         $new$              OR (
                  earlybird_order.operator_paid_checkout_pilot
                  AND rearm.rearm_generation = 2
                  AND rearm.source_credential_slot = 'secondary'
                  AND rearm.fallback_credential_slot = 'secondary'
                  AND rearm.source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
                  AND parent_rearm.rearm_generation = 1
                  AND parent_rearm.source_credential_slot = 'secondary'
                  AND parent_rearm.fallback_credential_slot = 'secondary'
                  AND parent_rearm.source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
                  AND EXISTS (
                      SELECT 1 FROM public.analysis_v2_failure_receipts AS receipt
                      WHERE receipt.request_id = failed_request.id
                        AND receipt.failed_job_key = 'track:target-evidence:collect'
                        AND receipt.error_code = rearm.source_failure_code
                  )
              )
              OR (
                  rearm.rearm_generation = 2
                  AND parent_rearm.order_id IS NOT NULL
                  AND parent_rearm.rearm_generation = 1
                  AND parent_rearm.fallback_credential_slot = rearm.source_credential_slot
                  AND rearm.source_credential_slot = 'tertiary'$new$),
        ('public.resolve_analysis_v2_recovery_provider_run_first15(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    IF v_source.status <> 'succeeded'$old$,
         $new$    -- A cancelled remote relationship run and a rejected comment start
    -- can be replaced after reconciliation. Reuse successful matching evidence.
    IF v_order.operator_paid_checkout_pilot
       AND v_rearm.rearm_generation = 2
       AND v_rearm.source_credential_slot = 'secondary'
       AND v_rearm.fallback_credential_slot = 'secondary'
       AND v_rearm.source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
       AND v_source.actual_usage_usd IS NOT NULL AND v_source.usage_reconciled_at IS NOT NULL
       AND v_source.input_hash = p_input_hash
       AND v_source.logical_provider = p_logical_provider
       AND v_source.actor_id = p_actor_id
       AND v_source.credential_slot = p_credential_slot
       AND v_source.max_charge_usd = p_max_charge_usd
       AND (
           (p_job_key = 'track:relationships:collect'
            AND p_operation_key ~ '^relationship-(followers|following):[a-f0-9]{64}$'
            AND v_source.status = 'aborted'
            AND v_source.run_id IS NOT NULL AND v_source.run_started_at IS NOT NULL)
           OR
           (p_job_key = 'track:target-evidence:collect'
            AND p_operation_key ~ '^target-comments:[a-f0-9]{64}$'
            AND v_source.status = 'rejected' AND v_source.actual_usage_usd = 0
            AND v_source.run_id IS NULL AND v_source.run_started_at IS NULL)
       )
    THEN
        RETURN NULL;
    END IF;
    IF v_source.status <> 'succeeded'$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_get_functiondef(routine.signature::regprocedure);
        IF length(definition) - length(replace(definition, routine.old_text, ''))
            <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_COMMENT_RECOVERY_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$recovery$;

COMMIT;
