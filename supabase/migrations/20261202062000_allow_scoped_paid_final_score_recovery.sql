BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Only an operator can enroll a particular failed source in an existing recovery hold.
ALTER TABLE public.paid_coupon_pilot_recovery_holds
    ADD COLUMN final_score_source_request_id uuid UNIQUE REFERENCES public.analysis_requests(id) ON DELETE SET NULL;

CREATE FUNCTION public.paid_coupon_final_score_recovery(p_order_id uuid, p_source_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.paid_coupon_pilot_recovery_holds h
        JOIN public.earlybird_orders o ON o.id = h.order_id
        JOIN public.analysis_requests r ON r.id = h.final_score_source_request_id AND r.user_id = o.user_id
        JOIN public.analysis_v2_failure_receipts f ON f.request_id = r.id
        WHERE h.order_id = p_order_id AND h.final_score_source_request_id = p_source_request_id
          AND h.expires_at > statement_timestamp()
          AND o.operator_paid_checkout_pilot AND o.plan_id = 'plus'
          AND o.expected_amount_krw = 10900 AND o.actual_amount_krw = 0
          AND o.disclosure_version = 'earlybird-auto-email-v4'
          AND o.concierge_apify_credential_slot = 'secondary'
          AND o.status IN ('paid','analysis_in_progress')
          AND r.status = 'failed' AND r.error_message = 'JOB_ATTEMPTS_EXHAUSTED'
          AND f.failed_job_key = 'coordinator:join:final-score' AND f.error_code = r.error_message
          AND EXISTS (SELECT 1 FROM public.earlybird_webhook_events e
                      WHERE e.order_id = o.id AND e.payment_id = o.payment_id
                        AND e.product_id = o.expected_groble_product_id AND e.amount_krw = 0
                        AND e.event_type = 'payment.completed' AND e.disposition = 'accepted')
    );
$$;
REVOKE ALL ON FUNCTION public.paid_coupon_final_score_recovery(uuid,uuid)
    FROM PUBLIC, anon, authenticated, service_role;

-- Preserve the full existing constraint and all historical generation rules.
DO $constraint$
DECLARE existing text;
BEGIN
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT existing FROM pg_constraint
    WHERE conrelid = 'public.earlybird_first15_canary_provider_rearms'::regclass
      AND conname = 'earlybird_first15_canary_provider_rearms_check';
    ALTER TABLE public.earlybird_first15_canary_provider_rearms
        DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check;
    EXECUTE format('ALTER TABLE public.earlybird_first15_canary_provider_rearms
        ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check CHECK ((%s) OR (
        rearm_generation = 1 AND source_failure_code = ''JOB_ATTEMPTS_EXHAUSTED''
        AND source_credential_slot = ''secondary'' AND fallback_credential_slot = ''secondary''))', existing);
END;
$constraint$;

-- Patch only the dispatch predicates of the existing fenced recovery functions.
DO $patch$
DECLARE item record; definition text;
BEGIN
    FOR item IN SELECT * FROM (VALUES
    ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
     $a$    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$a$,
     $b$    v_coupon_pilot := v_coupon_pilot OR (
        v_previous.order_id IS NULL AND p_fallback_credential_slot = 'secondary'
        AND v_fulfillment.status = 'manual_review' AND v_fulfillment.last_error_code = 'ANALYSIS_FAILED'
        AND public.paid_coupon_final_score_recovery(v_order.id, v_source_request.id)
    );
    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$b$),
    ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
     $a$              (rearm.rearm_generation IN (4, 5, 6, 7, 8, 9, 10)$a$,
     $b$              (rearm.rearm_generation = 1 AND rearm.source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED'
               AND public.paid_coupon_final_score_recovery(rearm.order_id, rearm.source_request_id))
              OR (rearm.rearm_generation IN (4, 5, 6, 7, 8, 9, 10)$b$),
    ('public.paid_coupon_profile_replay_ready(uuid,uuid)',
     $a$    SELECT CASE WHEN EXISTS ($a$,
     $b$    SELECT CASE WHEN public.paid_coupon_final_score_recovery(p_order_id,p_source_request_id)
        THEN TRUE WHEN EXISTS ($b$),
    ('public.paid_coupon_profile_replay_source(uuid)',
     $a$      AND rearm.rearm_generation IN (4, 5, 6, 7, 8, 9, 10) AND rearm.source_credential_slot = 'secondary'
      AND rearm.fallback_credential_slot = 'secondary'
      AND rearm.source_failure_code = CASE rearm.rearm_generation
          WHEN 6 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
          WHEN 8 THEN 'JOB_ATTEMPTS_EXHAUSTED'
          WHEN 9 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
          WHEN 10 THEN 'JOB_ATTEMPTS_EXHAUSTED'
          ELSE 'ANALYSIS_V2_JOB_HANDLER_FAILED' END$a$,
     $b$      AND ((rearm.rearm_generation = 1 AND rearm.source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED'
            AND rearm.source_credential_slot = 'secondary' AND rearm.fallback_credential_slot = 'secondary'
            AND public.paid_coupon_final_score_recovery(rearm.order_id,rearm.source_request_id))
        OR (rearm.rearm_generation IN (4, 5, 6, 7, 8, 9, 10) AND rearm.source_credential_slot = 'secondary'
      AND rearm.fallback_credential_slot = 'secondary'
      AND rearm.source_failure_code = CASE rearm.rearm_generation
          WHEN 6 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
          WHEN 8 THEN 'JOB_ATTEMPTS_EXHAUSTED'
          WHEN 9 THEN 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'
          WHEN 10 THEN 'JOB_ATTEMPTS_EXHAUSTED'
          ELSE 'ANALYSIS_V2_JOB_HANDLER_FAILED' END))$b$),
    ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
     $a$THEN '{"paidCouponProfileReplay":true}'::JSONB ELSE '{}'::JSONB END;$a$,
     $b$THEN '{"paidCouponProfileReplay":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN EXISTS (SELECT 1 FROM public.earlybird_first15_canary_provider_rearms a
            JOIN public.analysis_requests r ON r.preflight_id = a.rearmed_preflight_id
            WHERE r.id = p_request_id AND a.rearm_generation = 1 AND a.source_failure_code = 'JOB_ATTEMPTS_EXHAUSTED'
              AND public.paid_coupon_final_score_recovery(a.order_id,a.source_request_id))
           THEN '{"paidCouponScoreRecovery":true}'::JSONB ELSE '{}'::JSONB END;$b$),
    ('public.paid_coupon_profile_replay_allow_new(uuid,text,text,text,text,text,text,numeric)',
     $a$       AND public.paid_coupon_profile_replay_source(p_source_request_id) IS NULL$a$,
     $b$       AND public.paid_coupon_profile_replay_source(p_source_request_id) IS NULL
       AND NOT EXISTS (
           SELECT 1 FROM public.paid_coupon_pilot_recovery_holds h
           WHERE h.final_score_source_request_id = p_source_request_id
             AND public.paid_coupon_final_score_recovery(h.order_id,p_source_request_id)
       )$b$),
    ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
     $a$WHERE ancestor.order_id = paid_order.id$a$,
     $b$WHERE ancestor.order_id = paid_order.id
                        AND NOT COALESCE((
                            hold.final_score_source_request_id = ancestor.source_request_id
                            AND public.paid_coupon_final_score_recovery(paid_order.id, ancestor.source_request_id)
                            AND prior.status = 'succeeded' AND prior.run_id IS NOT NULL
                            AND prior.actual_usage_usd IS NOT NULL AND prior.usage_reconciled_at IS NOT NULL
                            AND prior.operation_key <> p_operation_key AND prior.input_hash <> p_input_hash
                        ), FALSE)$b$),
    ('public.paid_coupon_profile_replay_resolve(uuid,text,uuid,text,text,text,text,text,numeric)',
     $a$    IF public.paid_coupon_profile_replay_allow_new($a$,
     $b$    -- Matching shortlist inputs reuse the settled Dataset. A different set of
    -- posts needs the existing approved, metered reverse-likes path.
    IF p_job_key = 'track:reverse-likes:collect'
       AND public.paid_coupon_final_score_recovery(v_order_id,v_source_request_id)
       AND NOT EXISTS (SELECT 1 FROM public.analysis_v2_provider_runs original
           WHERE original.request_id = v_source_request_id AND original.job_key = p_job_key
             AND original.operation_key = p_operation_key AND original.input_hash = p_input_hash)
    THEN RETURN NULL; END IF;
    IF public.paid_coupon_profile_replay_allow_new($b$),
    ('public.paid_coupon_profile_replay_resolve(uuid,text,uuid,text,text,text,text,text,numeric)',
     $a$    ELSIF NOT (
        (p_job_key = 'track:relationships:collect'$a$,
     $b$    ELSIF NOT (
        (p_job_key = 'track:reverse-likes:collect' AND p_operation_key ~ '^candidate-likers:[a-f0-9]{64}$'
         AND public.paid_coupon_final_score_recovery(v_order_id,v_source_request_id))
        OR (p_job_key = 'track:relationships:collect'$b$)
    ) AS patches(signature, old_text, new_text) LOOP
        definition := pg_get_functiondef(item.signature::regprocedure);
        IF length(definition) - length(replace(definition,item.old_text,'')) <> length(item.old_text) THEN
            RAISE EXCEPTION 'FINAL_SCORE_RECOVERY_ROUTINE_DRIFT %', item.signature;
        END IF;
        EXECUTE replace(definition,item.old_text,item.new_text);
    END LOOP;
END;
$patch$;
COMMIT;
