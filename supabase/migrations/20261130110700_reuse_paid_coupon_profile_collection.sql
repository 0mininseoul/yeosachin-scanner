BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.paid_coupon_pilot_recovery_holds
    ADD COLUMN profile_replay_approved_at TIMESTAMPTZ,
    ADD COLUMN reverse_likes_approved_at TIMESTAMPTZ,
    ADD CHECK (profile_replay_approved_at IS NULL OR
        (profile_replay_approved_at >= created_at AND profile_replay_approved_at < expires_at)),
    ADD CHECK (reverse_likes_approved_at IS NULL OR
        (reverse_likes_approved_at >= created_at AND reverse_likes_approved_at < expires_at));

-- The existing rearm ledger remains the only source of request lineage.
ALTER TABLE public.earlybird_first15_canary_provider_rearms
    DROP CONSTRAINT earlybird_first15_canary_provider_rearms_check,
    ADD CONSTRAINT earlybird_first15_canary_provider_rearms_check CHECK (
        (source_credential_slot, fallback_credential_slot) IN (
            ('senary', 'tertiary'), ('tertiary', 'quinary'),
            ('quinary', 'primary'), ('primary', 'secondary')
        ) OR (
            source_credential_slot = 'secondary' AND fallback_credential_slot = 'secondary'
            AND (
                (rearm_generation IN (1, 2) AND source_failure_code = 'SCRAPING_PROVIDER_START_REJECTED_ERROR')
                OR (rearm_generation = 3 AND source_failure_code = 'SCRAPING_SCHEMA_ERROR')
                OR (rearm_generation = 4 AND source_failure_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED')
            )
        )
    );

CREATE FUNCTION public.paid_coupon_profile_replay_provider_key(p_kind TEXT, p_parts TEXT[])
RETURNS TABLE(operation_key TEXT, input_hash TEXT)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT p_kind || ':' || pg_catalog.encode(extensions.digest(
        E'analysis-v2-provider-operation-v1\n' || p_kind || E'\n' || canonical.value, 'sha256'
    ), 'hex'), pg_catalog.encode(extensions.digest(
        E'analysis-v2-provider-input-v1\n' || canonical.value, 'sha256'
    ), 'hex')
    FROM (
        SELECT pg_catalog.string_agg(
            pg_catalog.octet_length(part.value)::TEXT || ':' || part.value, E'\n' ORDER BY part.ordinal
        ) AS value
        FROM pg_catalog.unnest(p_parts) WITH ORDINALITY AS part(value, ordinal)
    ) AS canonical;
$$;

-- Batch 0 was cancelled before any provider reservation. Recreate its exact
-- input from the permanent audit's relationship ordering, with no raw export.
CREATE FUNCTION public.paid_coupon_profile_replay_missing_batch(p_source_request_id UUID)
RETURNS TABLE(operation_key TEXT, input_hash TEXT)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    WITH last_bundle AS (
        SELECT bundle.version
        FROM public.analysis_order_audit_bundles AS bundle
        WHERE bundle.request_id = p_source_request_id
        ORDER BY bundle.version DESC
        LIMIT 1
    ), batch AS (
        SELECT ARRAY(
            SELECT candidate.username::TEXT
            FROM public.analysis_order_audit_candidates AS candidate
            JOIN last_bundle ON last_bundle.version = candidate.version
            WHERE candidate.request_id = p_source_request_id AND NOT candidate.is_private
              AND candidate.mutual_ordinal IS NOT NULL
            ORDER BY candidate.mutual_ordinal
            LIMIT 30
        ) AS usernames
    )
    SELECT expected.operation_key, expected.input_hash
    FROM batch
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
        'profile-fallback', ARRAY['profile-fallback-v2'] || batch.usernames
    ) AS expected
    WHERE pg_catalog.cardinality(batch.usernames) = 30;
$$;

CREATE FUNCTION public.paid_coupon_profile_replay_ready(p_order_id UUID, p_source_request_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.earlybird_orders AS paid_order
        JOIN public.analysis_requests AS source_request
          ON source_request.id = p_source_request_id AND source_request.user_id = paid_order.user_id
        JOIN public.earlybird_first15_canary_provider_rearms AS parent
          ON parent.order_id = paid_order.id AND parent.rearmed_preflight_id = source_request.preflight_id
        JOIN public.paid_coupon_pilot_recovery_holds AS hold ON hold.order_id = paid_order.id
        WHERE paid_order.id = p_order_id
          AND paid_order.operator_paid_checkout_pilot
          AND paid_order.disclosure_version = 'earlybird-auto-email-v4'
          AND paid_order.plan_id = 'plus'
          AND paid_order.expected_amount_krw = 10900
          AND paid_order.actual_amount_krw = 0
          AND paid_order.concierge_apify_credential_slot = 'secondary'
          AND hold.expires_at > pg_catalog.statement_timestamp()
          AND hold.profile_replay_approved_at <= pg_catalog.statement_timestamp()
          AND parent.rearm_generation = 3
          AND parent.source_failure_code = 'SCRAPING_SCHEMA_ERROR'
          AND parent.source_credential_slot = 'secondary' AND parent.fallback_credential_slot = 'secondary'
          AND source_request.pipeline_version = 'v2'
          AND source_request.status = 'failed'
          AND source_request.error_message = 'ANALYSIS_V2_JOB_HANDLER_FAILED'
          AND EXISTS (
              SELECT 1 FROM public.earlybird_webhook_events AS event
              WHERE event.order_id = paid_order.id AND event.payment_id = paid_order.payment_id
                AND event.product_id = paid_order.expected_groble_product_id
                AND event.event_type = 'payment.completed' AND event.disposition = 'accepted'
                AND event.amount_krw = 0
          )
          AND EXISTS (
              SELECT 1 FROM public.analysis_v2_failure_receipts AS receipt
              WHERE receipt.request_id = source_request.id
                AND receipt.failed_job_key = 'track:profile-ai:batch:6'
                AND receipt.error_code = source_request.error_message
          )
          AND EXISTS (
              SELECT 1 FROM public.analysis_pipeline_jobs AS job
              WHERE job.request_id = source_request.id AND job.job_key = 'track:profiles:batch:0'
                AND job.status = 'cancelled' AND job.last_error_code = 'ANALYSIS_V2_EVIDENCE_PERSISTENCE_ERROR'
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.analysis_v2_provider_runs AS run
              WHERE run.request_id = source_request.id
                AND (run.job_key = 'track:profiles:batch:0'
                     OR run.status IN ('starting', 'running')
                     OR (run.run_id IS NOT NULL AND
                         (run.actual_usage_usd IS NULL OR run.usage_reconciled_at IS NULL)))
          )
          AND 13 = (
              SELECT pg_catalog.count(DISTINCT run.job_key)
              FROM public.analysis_v2_provider_runs AS run
              WHERE run.request_id = source_request.id
                AND run.job_key ~ '^track:profiles:batch:([1-9]|1[0-3])$'
                AND run.logical_provider = 'apify' AND run.actor_id = 'apify/instagram-profile-scraper'
                AND run.credential_slot = 'secondary' AND run.status = 'succeeded'
                AND run.terminalized_at IS NOT NULL AND run.run_id IS NOT NULL
                AND run.operation_key ~ '^profile-fallback:[a-f0-9]{64}$'
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.analysis_v2_provider_cleanup_intents AS cleanup
              WHERE cleanup.request_id = source_request.id AND cleanup.completed_at IS NULL
          )
          AND EXISTS (SELECT 1 FROM public.paid_coupon_profile_replay_missing_batch(source_request.id))
    );
$$;

-- Retain the restriction after the hold expires. An expired hold can prevent
-- new admission but can never enable an unapproved provider start.
CREATE FUNCTION public.paid_coupon_profile_replay_source(p_request_id UUID)
RETURNS UUID
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT rearm.source_request_id
    FROM public.analysis_requests AS request
    JOIN public.earlybird_first15_canary_provider_rearms AS rearm
      ON rearm.rearmed_preflight_id = request.preflight_id
    JOIN public.earlybird_orders AS paid_order ON paid_order.id = rearm.order_id
    WHERE request.id = p_request_id AND request.pipeline_version = 'v2'
      AND request.user_id = paid_order.user_id AND request.selected_plan_id_snapshot = 'plus'
      AND rearm.rearm_generation = 4 AND rearm.source_credential_slot = 'secondary'
      AND rearm.fallback_credential_slot = 'secondary'
      AND rearm.source_failure_code = 'ANALYSIS_V2_JOB_HANDLER_FAILED';
$$;

CREATE FUNCTION public.paid_coupon_profile_replay_allow_new(
    p_source_request_id UUID, p_job_key TEXT, p_operation_key TEXT,
    p_input_hash TEXT, p_logical_provider TEXT, p_actor_id TEXT,
    p_credential_slot TEXT, p_max_charge_usd NUMERIC
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT p_job_key = 'track:profiles:batch:0'
       AND p_logical_provider = 'apify'
       AND p_actor_id = 'apify/instagram-profile-scraper'
       AND p_credential_slot = 'secondary'
       AND p_max_charge_usd > 0 AND p_max_charge_usd <= 0.078
       AND EXISTS (
           SELECT 1 FROM public.paid_coupon_profile_replay_missing_batch(p_source_request_id) AS expected
           WHERE expected.operation_key = p_operation_key AND expected.input_hash = p_input_hash
       );
$$;

CREATE FUNCTION public.paid_coupon_profile_replay_resolve(
    p_request_id UUID, p_job_key TEXT, p_claim_token UUID, p_operation_key TEXT,
    p_input_hash TEXT, p_logical_provider TEXT, p_actor_id TEXT,
    p_credential_slot TEXT, p_max_charge_usd NUMERIC
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_source_request_id UUID := public.paid_coupon_profile_replay_source(p_request_id);
    v_request public.analysis_requests%ROWTYPE;
    v_job public.analysis_pipeline_jobs%ROWTYPE;
    v_order_id UUID;
    v_source public.analysis_v2_provider_runs%ROWTYPE;
    v_expected_key TEXT := p_operation_key;
    v_expected_hash TEXT := p_input_hash;
    v_target TEXT;
    v_source_job_hash TEXT;
BEGIN
    IF v_source_request_id IS NULL THEN RETURN NULL; END IF;

    SELECT request.* INTO v_request
    FROM public.analysis_requests AS request WHERE request.id = p_request_id FOR UPDATE;
    SELECT job.* INTO v_job
    FROM public.analysis_pipeline_jobs AS job
    WHERE job.request_id = p_request_id AND job.job_key = p_job_key FOR UPDATE;
    SELECT paid_order.id, paid_order.target_instagram_id INTO v_order_id, v_target
    FROM public.earlybird_orders AS paid_order
    JOIN public.earlybird_fulfillments AS fulfillment ON fulfillment.order_id = paid_order.id
    WHERE paid_order.result_request_id = p_request_id AND fulfillment.request_id = p_request_id
      AND paid_order.preflight_id = v_request.preflight_id AND paid_order.user_id = v_request.user_id
      AND paid_order.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
      AND paid_order.target_instagram_id = v_request.target_instagram_id;

    IF v_order_id IS NULL
       OR v_request.status IS DISTINCT FROM 'processing'
       OR v_job.status IS DISTINCT FROM 'processing' OR v_job.lease_token IS DISTINCT FROM p_claim_token
       OR v_job.lease_expires_at IS NULL OR v_job.lease_expires_at <= pg_catalog.clock_timestamp()
       OR public.paid_coupon_profile_replay_ready(v_order_id, v_source_request_id) IS NOT TRUE THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_FENCE_MISMATCH';
    END IF;

    IF public.paid_coupon_profile_replay_allow_new(
        v_source_request_id, p_job_key, p_operation_key, p_input_hash,
        p_logical_provider, p_actor_id, p_credential_slot, p_max_charge_usd
    ) IS TRUE THEN RETURN NULL; END IF;

    IF p_job_key = 'track:target-evidence:collect' AND p_operation_key LIKE 'target-profile:%' THEN
        -- Same buyer and Instagram profile. Check the input and operation hashes
        -- on both request-scoped job identities before bridging them.
        IF NOT EXISTS (
            SELECT 1 FROM public.paid_coupon_profile_replay_provider_key(
                'target-profile', ARRAY['target-profile-fresh-v1', v_job.input_hash::TEXT, v_target]
            ) AS expected
            WHERE expected.operation_key = p_operation_key AND expected.input_hash = p_input_hash
        ) THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;
        SELECT job.input_hash INTO v_source_job_hash
        FROM public.analysis_pipeline_jobs AS job
        WHERE job.request_id = v_source_request_id AND job.job_key = p_job_key AND job.status = 'completed';
        IF v_source_job_hash IS NULL THEN
            RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
        END IF;
        SELECT expected.operation_key, expected.input_hash INTO v_expected_key, v_expected_hash
        FROM public.paid_coupon_profile_replay_provider_key(
            'target-profile', ARRAY['target-profile-fresh-v1', v_source_job_hash, v_target]
        ) AS expected;
    ELSIF NOT (
        (p_job_key = 'track:relationships:collect'
            AND p_operation_key ~ '^relationship-(followers|following):[a-f0-9]{64}$')
        OR (p_job_key = 'track:target-evidence:collect'
            AND p_operation_key ~ '^target-(likers|comments):[a-f0-9]{64}$')
        OR (p_job_key ~ '^track:profiles:batch:([1-9]|1[0-3])$'
            AND p_operation_key ~ '^profile-fallback:[a-f0-9]{64}$')
    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
    END IF;

    SELECT run.* INTO v_source
    FROM public.analysis_v2_provider_runs AS run
    WHERE run.job_key = p_job_key AND run.operation_key = v_expected_key
      AND run.input_hash = v_expected_hash
      AND (run.request_id = v_source_request_id OR EXISTS (
          SELECT 1
          FROM public.analysis_v2_recovery_provider_run_adoptions AS adoption
          JOIN public.earlybird_first15_canary_provider_rearms AS parent
            ON parent.order_id = v_order_id AND parent.source_request_id = adoption.source_request_id
          WHERE adoption.request_id = v_source_request_id AND adoption.job_key = p_job_key
            AND adoption.operation_key = v_expected_key AND adoption.destination_input_hash = v_expected_hash
            AND adoption.source_request_id = run.request_id AND adoption.source_job_key = run.job_key
            AND adoption.source_operation_key = run.operation_key AND adoption.source_run_id = run.run_id
      ))
    ORDER BY (run.request_id = v_source_request_id) DESC
    LIMIT 1;
    IF v_source.request_id IS NULL OR v_source.status IS DISTINCT FROM 'succeeded'
       OR v_source.run_started_at IS NULL OR v_source.terminalized_at IS NULL
       OR v_source.run_id IS NULL OR v_source.usage_reconciled_at IS NULL OR v_source.actual_usage_usd IS NULL
       OR v_source.logical_provider IS DISTINCT FROM p_logical_provider
       OR v_source.actor_id IS DISTINCT FROM p_actor_id
       OR v_source.credential_slot IS DISTINCT FROM 'secondary'
       OR v_source.credential_slot IS DISTINCT FROM p_credential_slot
       OR v_source.max_charge_usd IS DISTINCT FROM p_max_charge_usd
       OR EXISTS (
           SELECT 1 FROM public.analysis_v2_provider_runs AS direct
           WHERE direct.request_id = p_request_id AND direct.job_key = p_job_key AND direct.operation_key = p_operation_key
       ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
    END IF;

    INSERT INTO public.analysis_v2_recovery_provider_run_adoptions(
        request_id, job_key, operation_key, destination_input_hash,
        source_request_id, source_job_key, source_operation_key, source_run_id
    ) VALUES (
        p_request_id, p_job_key, p_operation_key, p_input_hash,
        v_source.request_id, v_source.job_key, v_source.operation_key, v_source.run_id
    ) ON CONFLICT (request_id, job_key, operation_key) DO NOTHING;
    IF NOT EXISTS (
        SELECT 1 FROM public.analysis_v2_recovery_provider_run_adoptions AS adoption
        WHERE adoption.request_id = p_request_id AND adoption.job_key = p_job_key
          AND adoption.operation_key = p_operation_key AND adoption.destination_input_hash = p_input_hash
          AND adoption.source_request_id = v_source.request_id AND adoption.source_job_key = v_source.job_key
          AND adoption.source_operation_key = v_source.operation_key AND adoption.source_run_id = v_source.run_id
    ) THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_IDENTITY_CONFLICT'; END IF;

    RETURN pg_catalog.jsonb_build_object(
        'sourceRequestId', v_source.request_id, 'sourceJobKey', v_source.job_key,
        'operationKey', p_operation_key, 'inputHash', p_input_hash,
        'logicalProvider', v_source.logical_provider, 'actorId', v_source.actor_id,
        'credentialSlot', v_source.credential_slot, 'maxChargeUsd', v_source.max_charge_usd,
        'runId', v_source.run_id, 'actualUsageUsd', v_source.actual_usage_usd,
        'usageReconciledAt', v_source.usage_reconciled_at
    );
END;
$$;

CREATE FUNCTION public.paid_coupon_profile_replay_load_adoption(
    p_request_id UUID, p_job_key TEXT, p_claim_token UUID,
    p_operation_key TEXT, p_provider_input_hash TEXT
)
RETURNS public.analysis_v2_provider_runs
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_source public.analysis_v2_provider_runs%ROWTYPE;
    v_run_id TEXT;
BEGIN
    IF public.paid_coupon_profile_replay_source(p_request_id) IS NULL THEN RETURN NULL; END IF;
    SELECT adoption.source_run_id INTO v_run_id
    FROM public.analysis_v2_recovery_provider_run_adoptions AS adoption
    WHERE adoption.request_id = p_request_id AND adoption.job_key = p_job_key
      AND adoption.operation_key = p_operation_key AND adoption.destination_input_hash = p_provider_input_hash;
    IF v_run_id IS NULL THEN RETURN NULL; END IF;
    v_source := public.analysis_v2_load_provider_evidence_source(
        p_request_id, p_job_key, p_claim_token, p_operation_key,
        p_provider_input_hash, 'apify', v_run_id, 'secondary'
    );
    RETURN v_source;
END;
$$;

REVOKE ALL ON FUNCTION public.paid_coupon_profile_replay_provider_key(TEXT, TEXT[]),
    public.paid_coupon_profile_replay_missing_batch(UUID),
    public.paid_coupon_profile_replay_ready(UUID, UUID),
    public.paid_coupon_profile_replay_source(UUID),
    public.paid_coupon_profile_replay_allow_new(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC),
    public.paid_coupon_profile_replay_resolve(UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC),
    public.paid_coupon_profile_replay_load_adoption(UUID, TEXT, UUID, TEXT, TEXT)
FROM PUBLIC, anon, authenticated, service_role;

DO $replay$
DECLARE
    routine RECORD;
    definition TEXT;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.rearm_earlybird_first15_canary_provider_failure(uuid,uuid,text)',
         $old$    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$old$,
         $new$    v_coupon_pilot := v_coupon_pilot OR COALESCE(
        p_fallback_credential_slot = 'secondary'
        AND v_fulfillment.status = 'manual_review' AND v_fulfillment.last_error_code = 'ANALYSIS_FAILED'
        AND v_fulfillment.capacity_acquired_at IS NOT NULL
        AND public.paid_coupon_profile_replay_ready(v_order.id, v_source_request.id)
        AND EXISTS (
            SELECT 1 FROM public.paid_result_email_recipients AS recipient
            WHERE recipient.order_id = v_order.id AND recipient.expires_at > v_now
        )
        AND NOT EXISTS (
            SELECT 1 FROM public.paid_result_email_outbox AS email WHERE email.order_id = v_order.id
        ), FALSE
    );

    IF v_order.id IS NULL
       OR v_fulfillment.order_id IS NULL$new$),
        ('public.earlybird_first15_canary_provider_rearm_request_ready(uuid,uuid,uuid)',
         $old$          AND (
              (
                  rearm.rearm_generation = 1$old$,
         $new$          AND (
              (rearm.rearm_generation = 4
               AND public.paid_coupon_profile_replay_ready(rearm.order_id, rearm.source_request_id))
              OR (
                  rearm.rearm_generation = 1$new$),
        ('public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
         $old$          AND rearm.rearm_generation IN (2, 3)$old$,
         $new$          AND (rearm.rearm_generation IN (2, 3) OR (
              rearm.rearm_generation = 4
              AND public.paid_coupon_profile_replay_ready(rearm.order_id, rearm.source_request_id)
          ))$new$),
        ('public.resolve_analysis_v2_recovery_provider_run(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    SELECT request.* INTO v_request$old$,
         $new$    IF public.paid_coupon_profile_replay_source(p_request_id) IS NOT NULL THEN
        RETURN public.paid_coupon_profile_replay_resolve(
            p_request_id, p_job_key, p_claim_token, p_operation_key, p_input_hash,
            p_logical_provider, p_actor_id, p_credential_slot, p_max_charge_usd
        );
    END IF;
    SELECT request.* INTO v_request$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$DECLARE v_spent NUMERIC;
BEGIN$old$,
         $new$DECLARE v_spent NUMERIC;
DECLARE v_coupon_source UUID;
BEGIN$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    SELECT policy.* INTO v_policy FROM public.analysis_v2_provider_execution_policies$old$,
         $new$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);
    IF v_coupon_source IS NOT NULL AND (
        pg_catalog.current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted')
        OR (public.paid_coupon_profile_replay_allow_new(
            v_coupon_source, p_job_key, p_operation_key, p_input_hash,
            p_logical_provider, p_actor_id, p_credential_slot, p_max_charge_usd
        ) IS NOT TRUE
        AND NOT (
            p_job_key = 'track:reverse-likes:collect'
            AND p_operation_key ~ '^candidate-likers:[a-f0-9]{64}$'
            AND p_input_hash ~ '^[a-f0-9]{64}$'
            AND p_logical_provider = 'apify' AND p_actor_id = 'datadoping/instagram-likes-scraper'
            AND p_credential_slot = 'secondary'
            AND p_max_charge_usd > 0 AND p_max_charge_usd <= 1.55
            AND EXISTS (
                SELECT 1 FROM public.earlybird_orders AS paid_order
                JOIN public.paid_coupon_pilot_recovery_holds AS hold ON hold.order_id = paid_order.id
                WHERE paid_order.result_request_id = p_request_id
                  AND hold.reverse_likes_approved_at <= pg_catalog.statement_timestamp()
                  AND hold.expires_at > pg_catalog.statement_timestamp()
            )
        ))
        OR EXISTS (
            SELECT 1 FROM public.analysis_v2_provider_runs AS run
            WHERE run.request_id = p_request_id AND run.job_key = p_job_key
              AND (run.operation_key IS DISTINCT FROM p_operation_key
                   OR run.input_hash IS DISTINCT FROM p_input_hash)
        )
        OR NOT EXISTS (
            SELECT 1 FROM public.earlybird_orders AS paid_order
            JOIN public.earlybird_fulfillments AS fulfillment ON fulfillment.order_id = paid_order.id
            WHERE paid_order.result_request_id = p_request_id AND fulfillment.request_id = p_request_id
              AND paid_order.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
              AND public.paid_coupon_profile_replay_ready(paid_order.id, v_coupon_source)
        )
    ) THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;
    SELECT policy.* INTO v_policy FROM public.analysis_v2_provider_execution_policies$new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$        ));
END;$old$,
         $new$        )) || CASE WHEN public.paid_coupon_profile_replay_source(p_request_id) IS NOT NULL
            THEN '{"paidCouponProfileReplay":true}'::JSONB ELSE '{}'::JSONB END;
END;$new$),
        ('public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    v_provider public.analysis_v2_provider_runs%ROWTYPE;$old$,
         $new$    v_provider public.analysis_v2_provider_runs%ROWTYPE;
    v_adopted BOOLEAN := FALSE;$new$),
        ('public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$    SELECT batch.*
    INTO v_batch$old$,
         $new$    IF v_provider.request_id IS NULL THEN
        v_provider := public.paid_coupon_profile_replay_load_adoption(
            p_request_id, p_job_key, p_claim_token, p_operation_key, p_provider_input_hash
        );
        v_adopted := v_provider.request_id IS NOT NULL;
    END IF;
    SELECT batch.*
    INTO v_batch$new$),
        ('public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
         $old$       OR v_provider.input_hash IS DISTINCT FROM p_provider_input_hash
       OR v_provider.job_claim_token IS DISTINCT FROM p_claim_token$old$,
         $new$       OR (NOT v_adopted AND (
           v_provider.input_hash IS DISTINCT FROM p_provider_input_hash
           OR v_provider.job_claim_token IS DISTINCT FROM p_claim_token
       ))$new$),
        ('public.load_analysis_v2_profile_fetch_checkpoint_for_retry(uuid,text,uuid,text,text,text)',
         $old$    IF v_provider.request_id IS NULL
       OR v_provider.input_hash IS DISTINCT FROM p_provider_input_hash$old$,
         $new$    IF v_provider.request_id IS NULL THEN
        v_provider := public.paid_coupon_profile_replay_load_adoption(
            p_request_id, p_job_key, p_claim_token, p_operation_key, p_provider_input_hash
        );
    END IF;
    IF v_provider.request_id IS NULL
       OR (v_provider.request_id = p_request_id AND v_provider.input_hash IS DISTINCT FROM p_provider_input_hash)$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(routine.signature::REGPROCEDURE);
        IF length(definition) - length(replace(definition, routine.old_text, ''))
            <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_PROFILE_REPLAY_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;
END;
$replay$;

COMMIT;
