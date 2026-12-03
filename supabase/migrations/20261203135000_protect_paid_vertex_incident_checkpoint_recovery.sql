BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- An operator enrolls only the orders verified against the incident and the
-- recovery queue. Enrollment is separate from making an order due.
CREATE TABLE public.earlybird_vertex_incident_checkpoint_recoveries (
    order_id UUID PRIMARY KEY REFERENCES public.earlybird_orders(id) ON DELETE CASCADE,
    source_request_id UUID NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    media_manifest JSONB NOT NULL DEFAULT '[]'::JSONB
        CHECK (jsonb_typeof(media_manifest) = 'array' AND jsonb_array_length(media_manifest) <= 120)
);
ALTER TABLE public.earlybird_vertex_incident_checkpoint_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_vertex_incident_checkpoint_recoveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.earlybird_vertex_incident_checkpoint_recoveries
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.earlybird_vertex_incident_checkpoint_source(p_request_id UUID)
RETURNS UUID LANGUAGE plpgsql STABLE SET search_path = '' AS $function$
DECLARE
    recovery RECORD;
BEGIN
    SELECT enrolled.order_id, enrolled.source_request_id,
           source.user_id = current_request.user_id
             AND paid.user_id = current_request.user_id
             AND source.policy_versions_snapshot = current_request.policy_versions_snapshot
             AND current_request.pipeline_version = 'v2'
             AND current_request.plan_access_mode_snapshot = 'production'
             AND current_request.selected_plan_id_snapshot = paid.plan_id
             AND current_request.status IN ('pending', 'processing')
             AND paid.status = 'analysis_in_progress'
             AND fulfillment.status = 'analysis_in_progress'
             AND fulfillment.capacity_acquired_at IS NOT NULL
             AND fulfillment.request_id = current_request.id
             AND paid.preflight_id = current_request.preflight_id AS valid
      INTO recovery
    FROM public.earlybird_orders paid
    JOIN public.earlybird_vertex_incident_checkpoint_recoveries enrolled ON enrolled.order_id = paid.id
    JOIN public.analysis_requests source ON source.id = enrolled.source_request_id
    JOIN public.analysis_requests current_request ON current_request.id = paid.result_request_id
    JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid.id
    WHERE current_request.id = p_request_id;
    IF NOT FOUND THEN RETURN NULL; END IF;

    IF recovery.valid IS DISTINCT FROM TRUE
       OR NOT public.earlybird_vertex_daily_incident_source_v1(recovery.order_id, recovery.source_request_id) THEN
        RAISE EXCEPTION 'PAID_VERTEX_INCIDENT_CHECKPOINT_LINEAGE_INVALID';
    END IF;
    RETURN recovery.source_request_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.earlybird_vertex_incident_checkpoint_source(UUID)
    FROM PUBLIC, anon, authenticated, service_role;

-- The paid claim already establishes the current lease and its two-slot
-- capacity grant. An enrolled recovery can complete this claim with the
-- original consumed admission counts without fetching the same profile again.
CREATE FUNCTION public.finish_earlybird_vertex_incident_preflight(
    p_preflight_id UUID, p_generation INTEGER, p_claim_token UUID
) RETURNS TEXT LANGUAGE plpgsql SET search_path = '' AS $function$
DECLARE
    recovery RECORD;
    outcome TEXT;
BEGIN
    SELECT paid.id AS order_id, enrolled.source_request_id,
           current_preflight.target_instagram_id AS target,
           original.admission_target_followers_count AS followers,
           original.admission_target_following_count AS following,
           original.status = 'consumed'
            AND original.consumed_request_id = source.id
            AND original.admission_status = 'ready'
            AND original.admission_selected_plan_id = paid.plan_id
            AND original.admission_refreshed_at IS NOT NULL
            AND original.access_mode = 'production'
            AND original.user_id = paid.user_id
            AND current_preflight.user_id = paid.user_id
            AND current_preflight.access_mode = 'production'
            AND current_preflight.target_instagram_id = paid.target_instagram_id
            AND current_preflight.policy_versions_snapshot = source.policy_versions_snapshot
            AND current_preflight.admission_selected_plan_id = paid.plan_id
            AND fulfillment.request_id IS NULL
            AND fulfillment.capacity_acquired_at IS NOT NULL
            AND fulfillment.status IN ('admission_pending', 'retryable_failure')
            AND paid.status = 'paid' AND paid.result_request_id IS NULL AS valid
      INTO recovery
    FROM public.earlybird_orders paid
    JOIN public.earlybird_vertex_incident_checkpoint_recoveries enrolled ON enrolled.order_id = paid.id
    JOIN public.earlybird_fulfillments fulfillment ON fulfillment.order_id = paid.id
    JOIN public.analysis_preflights current_preflight ON current_preflight.id = paid.preflight_id
    JOIN public.analysis_requests source ON source.id = enrolled.source_request_id
    JOIN public.analysis_preflights original ON original.id = source.preflight_id
    WHERE current_preflight.id = p_preflight_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF recovery.valid IS DISTINCT FROM TRUE OR recovery.followers IS NULL OR recovery.following IS NULL
       OR NOT public.earlybird_vertex_daily_incident_source_v1(recovery.order_id, recovery.source_request_id) THEN
        RAISE EXCEPTION 'PAID_VERTEX_INCIDENT_ADMISSION_PROOF_INVALID';
    END IF;
    SELECT result.admission_status INTO STRICT outcome
    FROM public.complete_analysis_v2_preflight_admission(
        p_preflight_id, p_generation, p_claim_token, recovery.target,
        recovery.followers, recovery.following, FALSE
    ) result;
    RETURN outcome;
END;
$function$;

REVOKE ALL ON FUNCTION public.finish_earlybird_vertex_incident_preflight(UUID, INTEGER, UUID)
    FROM PUBLIC, anon, authenticated, service_role;

-- Bind a retained Dataset to the current lease. A new paid start is allowed
-- only for an operation with no overlapping successful evidence, or the exact
-- identity of a settled aborted operation.
CREATE FUNCTION public.resolve_earlybird_vertex_incident_provider(
    p_request_id UUID, p_source_request_id UUID, p_job_key TEXT, p_claim_token UUID,
    p_operation_key TEXT, p_input_hash TEXT, p_logical_provider TEXT,
    p_actor_id TEXT, p_credential_slot TEXT, p_max_charge_usd NUMERIC
) RETURNS JSONB LANGUAGE plpgsql SET search_path = '' AS $function$
DECLARE
    original public.analysis_v2_provider_runs%ROWTYPE;
    current_input_hash TEXT;
    source_input_hash TEXT := p_input_hash;
    source_operation_key TEXT := p_operation_key;
    source_job_input_hash TEXT;
    paid_target TEXT;
BEGIN
    IF NOT public.analysis_v2_valid_provider_operation_key(p_operation_key)
       OR p_input_hash !~ '^[0-9a-f]{64}$'
       OR p_logical_provider IS DISTINCT FROM 'apify'
       OR p_actor_id IS NULL OR p_credential_slot IS NULL
       OR p_max_charge_usd IS NULL OR p_max_charge_usd NOT BETWEEN 0 AND 100000 THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_INVALID';
    END IF;

    SELECT job.input_hash INTO current_input_hash FROM public.analysis_pipeline_jobs job
    WHERE job.request_id = p_request_id AND job.job_key = p_job_key
      AND job.status = 'processing' AND job.lease_token = p_claim_token
      AND job.lease_expires_at > clock_timestamp() AND job.dispatch_workload_role = 'paid'
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_FENCE_MISMATCH'; END IF;

    -- Target-profile operation hashes include the request-specific job input.
    -- Recompute both sides with the same verified target and original job.
    IF p_job_key = 'track:target-evidence:collect' AND p_operation_key LIKE 'target-profile:%' THEN
        SELECT paid.target_instagram_id INTO STRICT paid_target
        FROM public.earlybird_orders paid
        JOIN public.analysis_requests destination
          ON destination.id = paid.result_request_id AND destination.target_instagram_id = paid.target_instagram_id
        WHERE destination.id = p_request_id;
        SELECT job.input_hash INTO STRICT source_job_input_hash
        FROM public.analysis_pipeline_jobs job
        WHERE job.request_id = p_source_request_id AND job.job_key = p_job_key
          AND job.status IN ('completed', 'cancelled');
        IF NOT EXISTS (
            SELECT FROM public.paid_coupon_profile_replay_provider_key(
                'target-profile', ARRAY['target-profile-fresh-v1', current_input_hash, paid_target]
            ) expected
            WHERE expected.operation_key = p_operation_key AND expected.input_hash = p_input_hash
        ) THEN RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE'; END IF;
        SELECT original_key.operation_key, original_key.input_hash INTO STRICT source_operation_key, source_input_hash
        FROM public.paid_coupon_profile_replay_provider_key(
            'target-profile', ARRAY['target-profile-fresh-v1', source_job_input_hash, paid_target]
        ) original_key;
    END IF;

    SELECT prior.* INTO original FROM public.analysis_v2_provider_runs prior
    WHERE prior.request_id = p_source_request_id
      AND prior.job_key = p_job_key AND prior.operation_key = source_operation_key;
    IF NOT FOUND THEN
        IF EXISTS (
            SELECT FROM public.analysis_v2_provider_runs prior
            WHERE prior.request_id = p_source_request_id AND prior.status = 'succeeded'
              AND (prior.input_hash = p_input_hash OR prior.operation_key = p_operation_key
                  OR (prior.job_key = p_job_key AND split_part(prior.operation_key, ':', 1) = split_part(p_operation_key, ':', 1)))
        ) THEN
            RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
        END IF;
        RETURN NULL;
    END IF;
    IF original.input_hash IS DISTINCT FROM source_input_hash
       OR original.logical_provider IS DISTINCT FROM p_logical_provider
       OR original.actor_id IS DISTINCT FROM p_actor_id
       OR original.run_id IS NULL OR original.run_started_at IS NULL OR original.terminalized_at IS NULL
       OR original.actual_usage_usd IS NULL OR original.usage_reconciled_at IS NULL THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
    END IF;
    IF original.status = 'aborted' AND original.credential_slot = p_credential_slot
       AND original.max_charge_usd = p_max_charge_usd THEN
        RETURN NULL;
    END IF;
    IF original.status <> 'succeeded' THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
    END IF;

    INSERT INTO public.analysis_v2_recovery_provider_run_adoptions (
        request_id, job_key, operation_key, source_request_id, source_job_key,
        source_run_id, source_operation_key, destination_input_hash
    ) VALUES (
        p_request_id, p_job_key, p_operation_key, original.request_id, original.job_key,
        original.run_id, original.operation_key, p_input_hash
    ) ON CONFLICT (request_id, job_key, operation_key) DO NOTHING;
    IF NOT EXISTS (
        SELECT FROM public.analysis_v2_recovery_provider_run_adoptions accepted
        WHERE accepted.request_id = p_request_id AND accepted.job_key = p_job_key
          AND accepted.operation_key = p_operation_key AND accepted.destination_input_hash = p_input_hash
          AND accepted.source_request_id = original.request_id AND accepted.source_job_key = original.job_key
          AND accepted.source_run_id = original.run_id AND accepted.source_operation_key = original.operation_key
    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_IDENTITY_CONFLICT';
    END IF;
    RETURN jsonb_build_object(
        'sourceRequestId', original.request_id, 'sourceJobKey', original.job_key,
        'operationKey', p_operation_key, 'inputHash', p_input_hash,
        'logicalProvider', original.logical_provider, 'actorId', original.actor_id,
        'credentialSlot', original.credential_slot, 'maxChargeUsd', original.max_charge_usd,
        'runId', original.run_id, 'actualUsageUsd', original.actual_usage_usd,
        'usageReconciledAt', original.usage_reconciled_at
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_earlybird_vertex_incident_provider(UUID, UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.load_earlybird_vertex_incident_profile_media(
    p_request_id UUID, p_job_key TEXT, p_claim_token UUID
) RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $function$
DECLARE
    source_id UUID := public.earlybird_vertex_incident_checkpoint_source(p_request_id);
    media JSONB;
    expected_triage JSONB;
    paid_order_id UUID;
BEGIN
    IF source_id IS NULL OR p_job_key !~ '^track:profile-ai:batch:[0-9]+$' OR NOT EXISTS (
        SELECT FROM public.analysis_pipeline_jobs job
        WHERE job.request_id = p_request_id AND job.job_key = p_job_key
          AND job.status = 'processing' AND job.lease_token = p_claim_token
          AND job.lease_expires_at > statement_timestamp() AND job.dispatch_workload_role = 'paid'
    ) THEN RAISE EXCEPTION 'PAID_VERTEX_INCIDENT_MEDIA_FENCE_INVALID'; END IF;
    SELECT recovery.media_manifest, recovery.order_id INTO STRICT media, paid_order_id
    FROM public.earlybird_vertex_incident_checkpoint_recoveries recovery
    WHERE recovery.source_request_id = source_id;
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'accountId', member.value->>'accountId',
        'operationKey', operation.operation_key,
        'artifactKeys', (
            SELECT jsonb_agg(encode(extensions.digest(convert_to(
                'analysis-v2-media-artifact-key:v1' || chr(10) || btrim(media_id.value), 'UTF8'
            ), 'sha256'), 'hex') ORDER BY media_id.ordinal)
            FROM jsonb_array_elements_text(member.value->'result'->'analyzedSelectionIds')
                WITH ORDINALITY AS media_id(value, ordinal)
        )
    )), '[]'::JSONB) INTO expected_triage
    FROM public.analysis_v2_scheduler_operations operation
    CROSS JOIN LATERAL public.paid_coupon_ai_reusable_operation(
        p_request_id, paid_order_id, p_job_key, operation.operation_key, 'genderTriage'
    ) witness
    CROSS JOIN LATERAL jsonb_array_elements(witness.payload->'results') member(value)
    WHERE operation.request_id = source_id AND operation.job_key = p_job_key
      AND operation.stage = 'genderTriage' AND operation.status = 'ready';
    IF EXISTS (
        SELECT FROM public.analysis_v2_ai_attempts prior
        WHERE prior.request_id = source_id AND prior.job_key = p_job_key
          AND prior.stage = 'genderTriage' AND prior.status IN ('success', 'reserved', 'ambiguous')
          AND NOT EXISTS (
              SELECT FROM jsonb_array_elements(expected_triage) retained(value)
              WHERE retained.value->>'operationKey' = prior.operation_key
          )
    ) THEN RAISE EXCEPTION 'PAID_VERTEX_INCIDENT_TRIAGE_SOURCE_UNAVAILABLE'; END IF;
    RETURN jsonb_build_object(
        'sourceRequestId', source_id, 'revisions', media, 'triage', expected_triage
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.load_earlybird_vertex_incident_profile_media(UUID, TEXT, UUID)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.load_earlybird_vertex_incident_profile_media(UUID, TEXT, UUID) TO service_role;

-- Shared by the model attempt and monetary reservation entry points.
CREATE FUNCTION public.assert_earlybird_vertex_incident_model_not_repeated(
    p_request_id UUID, p_operation_key TEXT
) RETURNS VOID LANGUAGE plpgsql STABLE SET search_path = '' AS $function$
DECLARE
    source_id UUID := public.earlybird_vertex_incident_checkpoint_source(p_request_id);
BEGIN
    IF source_id IS NOT NULL AND (
        EXISTS (
            SELECT FROM public.analysis_v2_ai_attempts prior
            WHERE prior.request_id = source_id AND prior.operation_key = p_operation_key
              AND prior.status IN ('success', 'reserved', 'ambiguous')
        ) OR EXISTS (
            SELECT FROM public.vertex_ai_budget_reservations prior
            WHERE prior.run_id = source_id::TEXT AND prior.operation_key = p_operation_key
              AND prior.state <> 'cancelled' AND (prior.state = 'reserved' OR prior.usage_unknown)
        )
    ) THEN RAISE EXCEPTION 'ANALYSIS_V2_AI_RESULT_REPLAY_BLOCKED'; END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_earlybird_vertex_incident_model_not_repeated(UUID, TEXT)
    FROM PUBLIC, anon, authenticated, service_role;

-- Reuse the existing scheduler's evidence verification, ready-row insertion and
-- provenance receipt. Its lookup verifies the exact operation and stage,
-- accepted original response, and settled and attributable Vertex charge.
DO $migration$
DECLARE
    change RECORD;
    definition TEXT;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_ai_runtime_policy_v1(uuid)',
         $old$    )
    FROM public.analysis_requests r$old$,
         $new$    ) || CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL
        THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END
    FROM public.analysis_requests r$new$),
        ('public.claim_analysis_v2_preflight_admission_v4(uuid,integer,integer,uuid,uuid,integer,text,smallint)',
         $old$    v_result RECORD;$old$,
         $new$    v_result RECORD;
    v_recovery_outcome TEXT;$new$),
        ('public.claim_analysis_v2_preflight_admission_v4(uuid,integer,integer,uuid,uuid,integer,text,smallint)',
         $old$    RETURN QUERY SELECT v_result.claimed, v_result.admission_status,$old$,
         $new$    IF v_result.claimed THEN
        v_recovery_outcome := public.finish_earlybird_vertex_incident_preflight(
            p_preflight_id, p_admission_generation, p_claim_token
        );
        IF v_recovery_outcome IS NOT NULL THEN
            RETURN QUERY SELECT FALSE, v_recovery_outcome, NULL::TEXT, v_result.analysis_entry_channel,
                v_result.access_mode, v_result.order_scoped_credential_slot;
            RETURN;
        END IF;
    END IF;
    RETURN QUERY SELECT v_result.claimed, v_result.admission_status,$new$),
        ('public.paid_coupon_profile_replay_load_adoption(uuid,text,uuid,text,text)',
         $old$    IF public.paid_coupon_profile_replay_source(p_request_id) IS NULL THEN RETURN NULL; END IF;$old$,
         $new$    IF public.paid_coupon_profile_replay_source(p_request_id) IS NULL
        AND public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NULL THEN RETURN NULL; END IF;$new$),
        ('public.paid_coupon_profile_replay_load_adoption(uuid,text,uuid,text,text)',
         $old$        p_provider_input_hash, 'apify', v_run_id, 'secondary'$old$,
         $new$        p_provider_input_hash, 'apify', v_run_id,
        CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL THEN (
            SELECT source.credential_slot FROM public.analysis_v2_provider_runs source
            WHERE source.request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id)
              AND source.run_id = v_run_id AND source.status = 'succeeded'
        ) ELSE 'secondary' END$new$),
        ('public.paid_coupon_ai_replay_sources(uuid)',
         $old$SELECT source.request_id, source.priority FROM source WHERE source.request_id IS NOT NULL;$old$,
         $new$SELECT source.request_id, source.priority FROM source WHERE source.request_id IS NOT NULL
    UNION ALL
    SELECT incident.request_id, 0 FROM (SELECT public.earlybird_vertex_incident_checkpoint_source(p_request_id) AS request_id) incident
    WHERE incident.request_id IS NOT NULL;$new$),
        ('public.paid_coupon_ai_verified_replay_order(uuid,uuid)',
         $old$      AND CASE WHEN EXISTS ($old$,
         $new$      AND CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) = p_source_request_id THEN TRUE
      WHEN EXISTS ($new$),
        ('public.claim_analysis_v2_scheduler_operation(uuid,text,uuid,text,text,uuid,integer)',
         $old$        v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
         $new$        v_coupon_source := COALESCE(public.paid_coupon_profile_replay_source(p_request_id),
            public.earlybird_vertex_incident_checkpoint_source(p_request_id));$new$),
        ('public.reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)',
         $old$        v_coupon_source := public.paid_coupon_ai_assert_replay_scope(v_run_id::UUID, v_operation_key);$old$,
         $new$        PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(v_run_id::UUID, v_operation_key);
        v_coupon_source := public.paid_coupon_ai_assert_replay_scope(v_run_id::UUID, v_operation_key);$new$),
        ('public.reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)',
         $old$    INSERT INTO public.analysis_v2_ai_attempts ($old$,
         $new$    PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);
    INSERT INTO public.analysis_v2_ai_attempts ($new$),
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$THEN '{"paidCouponScoreRecovery":true}'::JSONB ELSE '{}'::JSONB END;$old$,
         $new$THEN '{"paidCouponScoreRecovery":true}'::JSONB ELSE '{}'::JSONB END
        || CASE WHEN public.earlybird_vertex_incident_checkpoint_source(p_request_id) IS NOT NULL
            THEN '{"paidVertexIncidentRecovery":true}'::JSONB ELSE '{}'::JSONB END;$new$),
        ('public.resolve_analysis_v2_recovery_provider_run(uuid,text,uuid,text,text,text,text,text,numeric)',
         $old$    v_fulfillment public.earlybird_fulfillments%ROWTYPE;
BEGIN$old$,
         $new$    v_fulfillment public.earlybird_fulfillments%ROWTYPE;
    v_incident_source UUID := public.earlybird_vertex_incident_checkpoint_source(p_request_id);
BEGIN
    IF v_incident_source IS NOT NULL THEN
        RETURN public.resolve_earlybird_vertex_incident_provider(
            p_request_id, v_incident_source, p_job_key, p_claim_token,
            p_operation_key, p_input_hash, p_logical_provider, p_actor_id, p_credential_slot, p_max_charge_usd
        );
    END IF;$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    RETURN public.analysis_v2_reserve_provider_run_internal($old$,
         $new$    IF EXISTS (
        SELECT FROM public.analysis_v2_provider_runs prior
        WHERE prior.request_id = public.earlybird_vertex_incident_checkpoint_source(p_request_id)
          AND prior.status = 'succeeded'
          AND (prior.operation_key = p_operation_key OR prior.input_hash = p_input_hash
               OR (p_job_key = 'track:target-evidence:collect' AND prior.job_key = p_job_key
                   AND p_operation_key LIKE 'target-profile:%' AND prior.operation_key LIKE 'target-profile:%'))
    ) THEN
        RAISE EXCEPTION 'ANALYSIS_V2_PROVIDER_RUN_ADOPTION_SOURCE_UNAVAILABLE';
    END IF;
    RETURN public.analysis_v2_reserve_provider_run_internal($new$)
    ) AS changes(signature, old_text, new_text) LOOP
        definition := pg_catalog.pg_get_functiondef(change.signature::regprocedure);
        IF length(definition) - length(replace(definition, change.old_text, '')) <> length(change.old_text) THEN
            RAISE EXCEPTION 'PAID_VERTEX_INCIDENT_RECOVERY_ROUTINE_DRIFT %', change.signature;
        END IF;
        EXECUTE replace(definition, change.old_text, change.new_text);
    END LOOP;
END;
$migration$;

COMMIT;
