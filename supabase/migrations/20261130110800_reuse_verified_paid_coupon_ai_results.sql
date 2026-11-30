BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Link an already-paid result to the new scheduler operation without creating
-- a new model attempt or attributing the older charge to the new request.
CREATE TABLE public.paid_coupon_ai_result_reuses (
    request_id UUID NOT NULL,
    operation_key TEXT NOT NULL,
    source_request_id UUID NOT NULL,
    source_attempt SMALLINT NOT NULL,
    PRIMARY KEY (request_id, operation_key),
    FOREIGN KEY (request_id, operation_key)
        REFERENCES public.analysis_v2_scheduler_operations(request_id, operation_key) ON DELETE CASCADE,
    FOREIGN KEY (source_request_id, operation_key, source_attempt)
        REFERENCES public.analysis_v2_ai_attempts(request_id, operation_key, attempt)
);
ALTER TABLE public.paid_coupon_ai_result_reuses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_coupon_ai_result_reuses FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paid_coupon_ai_result_reuses FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.paid_coupon_ai_reusable_result(
    p_request_id UUID, p_source_request_id UUID, p_job_key TEXT, p_operation_key TEXT, p_stage TEXT
)
RETURNS TABLE(payload JSONB, source_attempt SMALLINT)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT scheduler.result_json, attempt.attempt
    FROM public.analysis_v2_scheduler_operations AS scheduler
    JOIN public.analysis_requests AS source_request ON source_request.id = scheduler.request_id
    JOIN public.analysis_requests AS destination ON destination.id = p_request_id
    JOIN public.earlybird_orders AS paid_order ON paid_order.result_request_id = destination.id
    JOIN public.earlybird_fulfillments AS fulfillment
      ON fulfillment.order_id = paid_order.id AND fulfillment.request_id = destination.id
    JOIN public.analysis_v2_ai_attempts AS attempt
      ON attempt.request_id = scheduler.request_id AND attempt.job_key = scheduler.job_key
     AND attempt.operation_key = scheduler.operation_key AND attempt.stage = scheduler.stage
    WHERE scheduler.request_id = p_source_request_id
      AND public.paid_coupon_profile_replay_source(p_request_id) = scheduler.request_id
      AND public.paid_coupon_profile_replay_ready(paid_order.id, scheduler.request_id)
      AND paid_order.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
      AND paid_order.user_id = destination.user_id AND source_request.user_id = destination.user_id
      AND source_request.policy_versions_snapshot = destination.policy_versions_snapshot
      AND scheduler.job_key = p_job_key AND scheduler.operation_key = p_operation_key
      AND scheduler.stage = p_stage AND scheduler.status = 'ready'
      AND scheduler.result_json->>'operationKey' = p_operation_key
      AND attempt.status = 'success' AND attempt.finish_reason = 'STOP' AND attempt.usage_complete
      AND attempt.terminalized_at <= scheduler.completed_at
      AND attempt.metered_estimated_cost_usd IS NOT NULL
      AND EXISTS (
          SELECT 1 FROM public.vertex_ai_budget_reservations AS budget
          WHERE budget.run_id = scheduler.request_id::TEXT AND budget.order_id = paid_order.id::TEXT
            AND budget.operation_key = scheduler.operation_key AND budget.attempt = attempt.attempt
            AND budget.model_name = attempt.model_name AND budget.model_location = attempt.location
            AND budget.state = 'settled' AND NOT budget.usage_unknown
            AND budget.actual_cost_usd = attempt.metered_estimated_cost_usd
      )
      AND CASE p_stage
          WHEN 'featureAnalysis' THEN
              scheduler.result_json->>'source' = 'checkpoint'
              AND pg_catalog.jsonb_typeof(scheduler.result_json->'result'->'features') = 'object'
              AND public.analysis_v2_valid_ai_result_envelope(
                  scheduler.result_json->'result'->'features',
                  public.analysis_v2_ai_canonical_json_text(scheduler.result_json->'result'->'features'),
                  scheduler.result_json->>'resultHash'
              )
          WHEN 'privateAccountName' THEN
              scheduler.result_json->>'source' = 'checkpoint'
              AND pg_catalog.jsonb_typeof(scheduler.result_json->'results') = 'array'
              AND public.analysis_v2_valid_ai_result_envelope(
                  pg_catalog.jsonb_build_object('results', scheduler.result_json->'results'),
                  public.analysis_v2_ai_canonical_json_text(
                      pg_catalog.jsonb_build_object('results', scheduler.result_json->'results')
                  ),
                  scheduler.result_json->>'resultHash'
              )
          WHEN 'genderTriage' THEN CASE
              WHEN pg_catalog.jsonb_typeof(scheduler.result_json->'results') = 'array' THEN
                  pg_catalog.jsonb_array_length(scheduler.result_json->'results') > 0
                  AND NOT EXISTS (
                      SELECT 1
                      FROM pg_catalog.jsonb_array_elements(scheduler.result_json->'results') AS result(value)
                      WHERE result.value->>'source' IS DISTINCT FROM 'checkpoint'
                         OR (result.value->>'accountId') IS NULL
                         OR (result.value->>'accountId') !~ '^account:[a-f0-9]{64}$'
                         OR pg_catalog.jsonb_typeof(result.value->'result'->'assessment') IS DISTINCT FROM 'object'
                  )
                  AND pg_catalog.jsonb_array_length(scheduler.result_json->'results') = (
                      SELECT pg_catalog.count(DISTINCT result.value->>'accountId')
                      FROM pg_catalog.jsonb_array_elements(scheduler.result_json->'results') AS result(value)
                  )
              ELSE FALSE END
          ELSE FALSE
      END
    ORDER BY attempt.attempt
    LIMIT 1;
$$;

CREATE FUNCTION public.paid_coupon_ai_reuse_matches(
    p_request_id UUID, p_job_key TEXT, p_operation_key TEXT, p_stage TEXT, p_result_hash TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.paid_coupon_ai_result_reuses AS reuse
        JOIN public.analysis_v2_scheduler_operations AS current_operation
          ON current_operation.request_id = reuse.request_id
         AND current_operation.operation_key = reuse.operation_key
        JOIN public.analysis_v2_scheduler_operations AS original
          ON original.request_id = reuse.source_request_id AND original.operation_key = reuse.operation_key
        WHERE reuse.request_id = p_request_id AND reuse.operation_key = p_operation_key
          AND reuse.source_request_id = public.paid_coupon_profile_replay_source(p_request_id)
          AND current_operation.job_key = p_job_key AND original.job_key = p_job_key
          AND current_operation.stage = p_stage AND original.stage = p_stage
          AND current_operation.status = 'ready' AND original.status = 'ready'
          AND current_operation.result_json = original.result_json
          AND current_operation.result_json->>'resultHash' = p_result_hash
    );
$$;

CREATE FUNCTION public.paid_coupon_ai_assert_replay_scope(p_request_id UUID, p_operation_key TEXT)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_source UUID := public.paid_coupon_profile_replay_source(p_request_id);
    v_order_id UUID;
BEGIN
    IF v_source IS NULL THEN RETURN NULL; END IF;
    SELECT paid_order.id INTO v_order_id
    FROM public.earlybird_orders AS paid_order
    JOIN public.earlybird_fulfillments AS fulfillment
      ON fulfillment.order_id = paid_order.id AND fulfillment.request_id = p_request_id
    JOIN public.analysis_requests AS destination ON destination.id = p_request_id
    JOIN public.analysis_requests AS source ON source.id = v_source
    WHERE paid_order.result_request_id = p_request_id
      AND paid_order.status = 'analysis_in_progress' AND fulfillment.status = 'analysis_in_progress'
      AND paid_order.user_id = destination.user_id AND source.user_id = destination.user_id
      AND source.policy_versions_snapshot = destination.policy_versions_snapshot
      AND public.paid_coupon_profile_replay_ready(paid_order.id, source.id);
    IF v_order_id IS NULL OR EXISTS (
        SELECT 1 FROM public.vertex_ai_budget_reservations AS budget
        WHERE budget.order_id = v_order_id::TEXT AND budget.run_id <> p_request_id::TEXT
          AND budget.operation_key = p_operation_key AND budget.state <> 'cancelled'
          AND (budget.state = 'reserved' OR budget.usage_unknown)
    ) OR EXISTS (
        SELECT 1 FROM public.earlybird_first15_canary_provider_rearms AS rearm
        JOIN public.analysis_v2_ai_attempts AS attempt ON attempt.request_id = rearm.source_request_id
        WHERE rearm.order_id = v_order_id AND attempt.operation_key = p_operation_key
          AND attempt.status IN ('reserved', 'ambiguous')
    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED';
    END IF;
    RETURN v_source;
END;
$$;

REVOKE ALL ON FUNCTION public.paid_coupon_ai_reusable_result(UUID, UUID, TEXT, TEXT, TEXT),
    public.paid_coupon_ai_reuse_matches(UUID, TEXT, TEXT, TEXT, TEXT),
    public.paid_coupon_ai_assert_replay_scope(UUID, TEXT)
FROM PUBLIC, anon, authenticated, service_role;

DO $replay$
DECLARE
    routine RECORD;
    definition TEXT;
BEGIN
    FOR routine IN SELECT * FROM (VALUES
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$    v_has_result BOOLEAN := FALSE;$old$,
         $new$    v_has_result BOOLEAN := FALSE;
    v_coupon_source UUID;
    v_coupon_payload JSONB;
    v_coupon_attempt SMALLINT;$new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$    IF NOT FOUND THEN
        INSERT INTO public.analysis_v2_scheduler_operations ($old$,
         $new$    IF NOT FOUND THEN
        v_coupon_source := public.paid_coupon_ai_assert_replay_scope(p_request_id, p_operation_key);
        IF v_coupon_source IS NOT NULL THEN
            SELECT previous.payload, previous.source_attempt INTO v_coupon_payload, v_coupon_attempt
            FROM public.paid_coupon_ai_reusable_result(
                p_request_id, v_coupon_source, p_job_key, p_operation_key, p_stage
            ) AS previous;
            IF FOUND THEN
                IF v_job.lease_expires_at <= pg_catalog.clock_timestamp() THEN
                    RAISE EXCEPTION 'ANALYSIS_V2_JOB_LEASE_FENCE_MISMATCH';
                END IF;
                INSERT INTO public.analysis_v2_scheduler_operations (
                    request_id, job_key, operation_key, stage, status, claim_token, lease_expires_at,
                    result_json, completed_at
                ) VALUES (
                    p_request_id, p_job_key, p_operation_key, p_stage, 'ready', p_operation_claim_token,
                    v_job.lease_expires_at, v_coupon_payload, v_now
                ) ON CONFLICT (request_id, operation_key) DO NOTHING RETURNING * INTO v_operation;
                IF FOUND THEN
                    INSERT INTO public.paid_coupon_ai_result_reuses (
                        request_id, operation_key, source_request_id, source_attempt
                    ) VALUES (p_request_id, p_operation_key, v_coupon_source, v_coupon_attempt);
                    RETURN QUERY SELECT 'ready'::TEXT, NULL::UUID, FALSE, v_coupon_payload, NULL::TIMESTAMPTZ;
                    RETURN;
                END IF;
            END IF;
        END IF;
        INSERT INTO public.analysis_v2_scheduler_operations ($new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$    v_order_id := COALESCE(v_order_id, v_run_id);$old$,
         $new$    v_order_id := COALESCE(v_order_id, v_run_id);
    IF v_run_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
        PERFORM public.paid_coupon_ai_assert_replay_scope(v_run_id::UUID, v_operation_key);
    END IF;$new$),
        ('public.analysis_v2_checkpoint_candidate_features_complete_v26(uuid,text,uuid,text,integer,integer,jsonb)',
         $old$                              AND ai_result.result_hash = item.value->>'featureResultHash'
                        )$old$,
         $new$                              AND ai_result.result_hash = item.value->>'featureResultHash'
                        )
                        AND NOT public.paid_coupon_ai_reuse_matches(
                            p_request_id, p_job_key, item.value->>'featureOperationKey',
                            'featureAnalysis', item.value->>'featureResultHash'
                        )$new$),
        ('public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)',
         $old$                  AND ai_result.result_hash = p_ai_result_hash
            )$old$,
         $new$                  AND ai_result.result_hash = p_ai_result_hash
            )
            AND NOT public.paid_coupon_ai_reuse_matches(
                p_request_id, p_job_key, p_operation_key, 'privateAccountName', p_ai_result_hash
            )$new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(routine.signature::REGPROCEDURE);
        IF length(definition) - length(replace(definition, routine.old_text, ''))
            <> length(routine.old_text) THEN
            RAISE EXCEPTION 'PAID_COUPON_AI_REPLAY_ROUTINE_DRIFT %', routine.signature;
        END IF;
        EXECUTE replace(definition, routine.old_text, routine.new_text);
    END LOOP;

    definition := pg_catalog.pg_get_functiondef(
        'public.analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)'::REGPROCEDURE
    );
    IF length(definition) - length(replace(definition, $old$    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    -- featureAnalysis checkpoints contain the raw validated model response.
    v_features := v_feature_ai.result_json;$old$, '')) = length($old$    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    -- featureAnalysis checkpoints contain the raw validated model response.
    v_features := v_feature_ai.result_json;$old$) THEN
        EXECUTE replace(definition, $old$    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    -- featureAnalysis checkpoints contain the raw validated model response.
    v_features := v_feature_ai.result_json;$old$, $new$    IF FOUND THEN
        v_features := v_feature_ai.result_json;
    ELSE
        SELECT scheduler.result_json->'result'->'features' INTO v_features
        FROM public.analysis_v2_candidate_feature_manifests AS manifest
        JOIN public.analysis_v2_scheduler_operations AS scheduler
          ON scheduler.request_id = manifest.request_id AND scheduler.job_key = manifest.producer_job_key
         AND scheduler.operation_key = v_feature.feature_operation_key
        WHERE manifest.request_id = v_feature.request_id AND manifest.batch = v_feature.batch
          AND public.paid_coupon_ai_reuse_matches(
              manifest.request_id, manifest.producer_job_key, v_feature.feature_operation_key,
              'featureAnalysis', v_feature.feature_result_hash
          );
        IF NOT FOUND THEN RETURN FALSE; END IF;
    END IF;$new$);
    ELSE
        -- Environments that already deployed the deterministic repair fallback
        -- can share the same scheduler lookup, with an independent proof.
        IF length(definition) - length(replace(definition, $old$          AND public.analysis_v2_has_repaired_feature_lineage_v1(
              manifest.request_id, manifest.producer_job_key,
              v_feature.feature_operation_key, v_feature.feature_result_hash
          );$old$, '')) <> length($old$          AND public.analysis_v2_has_repaired_feature_lineage_v1(
              manifest.request_id, manifest.producer_job_key,
              v_feature.feature_operation_key, v_feature.feature_result_hash
          );$old$) THEN
            RAISE EXCEPTION 'PAID_COUPON_AI_REPLAY_PARTNER_PROOF_DRIFT';
        END IF;
        EXECUTE replace(definition, $old$          AND public.analysis_v2_has_repaired_feature_lineage_v1(
              manifest.request_id, manifest.producer_job_key,
              v_feature.feature_operation_key, v_feature.feature_result_hash
          );$old$, $new$          AND (
              public.analysis_v2_has_repaired_feature_lineage_v1(
                  manifest.request_id, manifest.producer_job_key,
                  v_feature.feature_operation_key, v_feature.feature_result_hash
              )
              OR public.paid_coupon_ai_reuse_matches(
                  manifest.request_id, manifest.producer_job_key, v_feature.feature_operation_key,
                  'featureAnalysis', v_feature.feature_result_hash
              )
          );$new$);
    END IF;
END;
$replay$;

COMMIT;
