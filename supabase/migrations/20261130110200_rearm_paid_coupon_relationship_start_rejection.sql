BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Keep the immutable first15 recovery lineage. This same-slot pair can only
-- be written by the fenced recovery below, for one coupon-pilot generation.
ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check CHECK (
        (source_credential_slot, fallback_credential_slot) IN (
            ('senary', 'tertiary'), ('tertiary', 'quinary'),
            ('quinary', 'primary'), ('primary', 'secondary')
        ) OR (
            source_credential_slot = 'secondary'
            AND fallback_credential_slot = 'secondary'
            AND rearm_generation = 1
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
         $old$    v_base_preflight_key TEXT;$old$,
         $new$    v_base_preflight_key TEXT;
    v_coupon_pilot boolean := false;$new$),
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$    SELECT earlybird_order.user_id INTO v_user_id_hint$old$,
         $new$    IF p_fallback_credential_slot = 'secondary' AND EXISTS (
        SELECT 1 FROM public.earlybird_orders
        WHERE id = p_order_id AND operator_paid_checkout_pilot
    ) THEN
        -- Match the admission path's policy -> order -> fulfillment lock order.
        PERFORM 1 FROM public.paid_analysis_capacity_policy
        WHERE singleton AND max_active = 1 FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'PAID_COUPON_RECOVERY_CAPACITY_DISABLED';
        END IF;
    END IF;
    SELECT earlybird_order.user_id INTO v_user_id_hint$new$),
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$old$,
         $new$    v_coupon_pilot := COALESCE(
        v_order.operator_paid_checkout_pilot
        AND v_order.plan_id = 'plus'
        AND v_order.disclosure_version = 'earlybird-auto-email-v4'
        AND v_order.expected_amount_krw = 10900 AND v_order.actual_amount_krw = 0
        AND v_order.concierge_apify_credential_slot = 'secondary'
        AND p_fallback_credential_slot = 'secondary'
        AND v_previous.order_id IS NULL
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
        )
        AND EXISTS (
            SELECT 1 FROM public.analysis_v2_failure_receipts AS receipt
            WHERE receipt.request_id = v_source_request.id
              AND receipt.failed_job_key = 'track:relationships:collect'
              AND receipt.error_code = v_source_request.error_message
        )
        AND (
            SELECT count(*) = 2
               AND count(DISTINCT split_part(run.operation_key, ':', 1)) = 2
               AND bool_and(
                   run.operation_key ~ '^relationship-(followers|following):[a-f0-9]{64}$'
                   AND run.logical_provider = 'apify'
                   AND run.actor_id = 'scraping_solutions/instagram-scraper-followers-following-no-cookies'
                   AND run.credential_slot = 'secondary'
                   AND run.status = 'rejected'
                   AND run.run_id IS NULL AND run.run_started_at IS NULL
                   AND run.actual_usage_usd IS NOT DISTINCT FROM 0
                   AND run.usage_reconciled_at IS NOT NULL
               )
            FROM public.analysis_v2_provider_runs AS run
            WHERE run.request_id = v_source_request.id
              AND run.job_key = 'track:relationships:collect'
        )
        AND EXISTS (
            SELECT 1 FROM public.analysis_v2_provider_runs AS run
            WHERE run.request_id = v_source_request.id
              AND run.job_key = 'track:target-evidence:collect'
              AND run.operation_key ~ '^target-profile:[a-f0-9]{64}$'
              AND run.logical_provider = 'apify'
              AND run.actor_id = 'apify/instagram-profile-scraper'
              AND run.credential_slot = 'secondary'
              AND run.status = 'succeeded'
              AND run.run_id IS NOT NULL AND run.run_started_at IS NOT NULL
              AND run.actual_usage_usd IS NOT NULL AND run.usage_reconciled_at IS NOT NULL
        ),
        false
    );

    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$new$),
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$       OR v_order.plan_id NOT IN ('basic', 'standard')$old$,
         $new$       OR (v_order.plan_id NOT IN ('basic', 'standard') AND NOT v_coupon_pilot)$new$),
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$       OR v_fulfillment.status <> 'analysis_in_progress'$old$,
         $new$       OR (v_fulfillment.status <> 'analysis_in_progress' AND NOT v_coupon_pilot)$new$),
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$       OR (v_order.concierge_apify_credential_slot, p_fallback_credential_slot)
            NOT IN (
                ('senary', 'tertiary'),
                ('tertiary', 'quinary'),
                ('quinary', 'primary'),
                ('primary', 'secondary')
            )$old$,
         $new$       OR (NOT v_coupon_pilot
            AND (v_order.concierge_apify_credential_slot, p_fallback_credential_slot)
                NOT IN (
                    ('senary', 'tertiary'),
                    ('tertiary', 'quinary'),
                    ('quinary', 'primary'),
                    ('primary', 'secondary')
                ))$new$),
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$    SELECT * INTO v_claim
    FROM public.claim_earlybird_fulfillment($old$,
         $new$    IF v_coupon_pilot THEN
        IF public.claim_paid_analysis_capacity_v1(v_order.id) IS DISTINCT FROM 'ready' THEN
            RAISE EXCEPTION 'PAID_COUPON_RECOVERY_CAPACITY_UNAVAILABLE';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM public.earlybird_fulfillments AS admitted
            WHERE admitted.order_id = v_order.id
              AND admitted.capacity_queued_at IS NOT NULL
              AND admitted.capacity_acquired_at > v_fulfillment.capacity_acquired_at
        ) THEN
            RAISE EXCEPTION 'PAID_COUPON_RECOVERY_CAPACITY_NOT_ACQUIRED';
        END IF;
    END IF;
    SELECT * INTO v_claim
    FROM public.claim_earlybird_fulfillment($new$),
        ('public.resolve_analysis_v2_recovery_provider_run_first15(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    IF NOT FOUND THEN RETURN NULL; END IF;
    IF v_source.status <> 'succeeded'$old$,
         $new$    IF NOT FOUND THEN RETURN NULL; END IF;
    -- The verified no-start receipt stays in the old request. The successor
    -- reserves a new run through regular provider admission.
    IF v_order.operator_paid_checkout_pilot
       AND v_rearm.source_credential_slot = v_rearm.fallback_credential_slot
       AND v_rearm.source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR'
       AND p_job_key = 'track:relationships:collect'
       AND p_operation_key ~ '^relationship-(followers|following):[a-f0-9]{64}$'
       AND v_source.status = 'rejected'
       AND v_source.run_id IS NULL AND v_source.run_started_at IS NULL
       AND v_source.actual_usage_usd = 0 AND v_source.usage_reconciled_at IS NOT NULL
       AND v_source.input_hash = p_input_hash
       AND v_source.logical_provider = p_logical_provider
       AND v_source.actor_id = p_actor_id
       AND v_source.credential_slot = p_credential_slot
       AND v_source.max_charge_usd = p_max_charge_usd
    THEN
        RETURN NULL;
    END IF;
    IF v_source.status <> 'succeeded'$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_get_functiondef(routine.signature::regprocedure);
        IF length(definition) - length(replace(definition, routine.old_text, ''))
            <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_RECOVERY_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$recovery$;

COMMIT;
