BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- The approved Standard replay can reach an exact resolver first attempted
-- before its immediate recovery source. Apply the same settlement and
-- response-retention checks to that older resolver identity.
CREATE OR REPLACE FUNCTION public.earlybird_standard_narrative_repeat_missing(
    p_request_id uuid, p_source_id uuid, p_operation_key text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_standard_narrative_replays replay
        JOIN public.earlybird_orders o ON o.id = replay.order_id AND o.result_request_id = p_request_id
        JOIN public.analysis_v2_ai_attempts a ON a.operation_key = p_operation_key AND a.status = 'success'
            AND (a.request_id = replay.source_request_id
                OR (a.request_id = replay.predecessor_request_id AND a.stage = 'genderResolution'
                    AND a.job_key ~ '^track:profile-ai:batch:[0-8]$'))
        JOIN public.vertex_ai_budget_reservations b ON b.run_id = a.request_id::text AND b.order_id = o.id::text
            AND b.operation_key = a.operation_key AND b.attempt = a.attempt
            AND b.model_name = a.model_name AND b.model_location = a.location
        WHERE replay.source_request_id = p_source_id
          AND a.stage IN ('genderResolution','partnerSafety','highRiskNarrative')
          AND a.finish_reason = 'STOP' AND a.usage_complete AND a.terminalized_at IS NOT NULL
          AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd = a.metered_estimated_cost_usd
          AND NOT EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c
              WHERE c.request_id IN (p_request_id,replay.source_request_id,replay.predecessor_request_id)
                AND c.operation_key = a.operation_key)
          AND NOT EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
              WHERE s.request_id IN (p_request_id,replay.source_request_id,replay.predecessor_request_id)
                AND s.operation_key = a.operation_key AND s.status = 'ready' AND s.result_json IS NOT NULL)
          AND NOT EXISTS (SELECT FROM public.vertex_ai_budget_reservations uncertainty
              WHERE uncertainty.run_id IN (replay.source_request_id::text,replay.predecessor_request_id::text)
                AND uncertainty.operation_key = a.operation_key AND uncertainty.state <> 'cancelled'
                AND (uncertainty.state = 'reserved' OR uncertainty.usage_unknown))
    );
$$;

DO $migration$
DECLARE
    match_routine constant regprocedure := 'public.paid_coupon_ai_reuse_matches(uuid,text,text,text,text)';
    checkpoint_routine constant regprocedure :=
        'public.analysis_v2_checkpoint_candidate_features_complete_v26(uuid,text,uuid,text,integer,integer,jsonb)';
    match_definition text := pg_get_functiondef(match_routine);
    checkpoint_definition text := pg_get_functiondef(checkpoint_routine);
    match_signature constant text :=
        'paid_coupon_ai_reuse_matches(p_request_id uuid, p_job_key text, p_operation_key text, p_stage text, p_result_hash text)';
    match_source constant text :=
        'reuse.source_request_id IN (SELECT source.request_id FROM public.paid_coupon_ai_replay_sources(p_request_id) AS source)';
    checkpoint_variable constant text := '    v_existing RECORD;';
    checkpoint_rows constant text := '    SELECT pg_catalog.jsonb_agg(item.value ORDER BY item.value->>''candidateId'')';
    checkpoint_match constant text := $old$AND NOT public.paid_coupon_ai_reuse_matches(
                            p_request_id, p_job_key, item.value->>'featureOperationKey',
                            'featureAnalysis', item.value->>'featureResultHash'
                        )$old$;
BEGIN
    IF cardinality(string_to_array(match_definition,match_signature)) <> 2
       OR cardinality(string_to_array(match_definition,match_source)) <> 2
       OR cardinality(string_to_array(checkpoint_definition,checkpoint_variable)) <> 2
       OR cardinality(string_to_array(checkpoint_definition,checkpoint_rows)) <> 2
       OR cardinality(string_to_array(checkpoint_definition,checkpoint_match)) <> 2
    THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_REUSE_ROUTINE_DRIFT'; END IF;

    -- Keep the exact ready-row equality, stage, job and result-hash proof.
    -- The fenced feature checkpoint supplies sources verified once per batch.
    EXECUTE replace(replace(match_definition,match_signature,
        'analysis_v2_feature_reuse_matches(p_request_id uuid, p_job_key text, p_operation_key text, p_stage text, p_result_hash text, p_verified_sources uuid[])'),
        match_source,'reuse.source_request_id = ANY(p_verified_sources)');

    checkpoint_definition := replace(checkpoint_definition,checkpoint_variable,
        checkpoint_variable || chr(10) || '    v_verified_reuse_sources uuid[] := ARRAY[]::uuid[];');
    checkpoint_definition := replace(checkpoint_definition,checkpoint_rows,$new$    IF EXISTS (
        SELECT 1 FROM public.paid_coupon_ai_result_reuses reuse
        JOIN public.analysis_v2_scheduler_operations current_operation
          ON (current_operation.request_id,current_operation.operation_key) = (reuse.request_id,reuse.operation_key)
        WHERE reuse.request_id = p_request_id AND current_operation.job_key = p_job_key
          AND current_operation.stage = 'featureAnalysis'
    ) THEN
        v_verified_reuse_sources := ARRAY(
            SELECT source.request_id FROM public.paid_coupon_ai_replay_sources(p_request_id) source
        );
    END IF;$new$ || chr(10) || chr(10) || checkpoint_rows);
    EXECUTE replace(checkpoint_definition,checkpoint_match,$new$AND NOT public.analysis_v2_feature_reuse_matches(
                            p_request_id, p_job_key, item.value->>'featureOperationKey',
                            'featureAnalysis', item.value->>'featureResultHash', v_verified_reuse_sources
                        )$new$);
END;
$migration$;

REVOKE ALL ON FUNCTION public.analysis_v2_feature_reuse_matches(uuid,text,text,text,text,uuid[])
    FROM PUBLIC, anon, authenticated, service_role;

-- Keep both failure receipts. At most one profile rearm can be pending, and
-- the second rearm is reserved for this verified later batch-6 failure.
ALTER TABLE public.earlybird_standard_profile_rearms
    ADD COLUMN rearm_no smallint NOT NULL DEFAULT 1 CHECK (rearm_no IN (1,2)),
    DROP CONSTRAINT earlybird_standard_profile_rearms_pkey,
    DROP CONSTRAINT earlybird_standard_profile_rearms_request_id_key,
    ADD PRIMARY KEY (order_id,rearm_no),
    ADD UNIQUE (request_id,rearm_no);
CREATE UNIQUE INDEX earlybird_standard_profile_one_pending_rearm
    ON public.earlybird_standard_profile_rearms(order_id) WHERE resumed_at IS NULL;

DO $migration$
DECLARE
    patch record;
    definition text;
BEGIN
    FOR patch IN SELECT * FROM (VALUES
        ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
         $old$    expected_triage jsonb;$old$,
         $new$    expected_triage jsonb;
    prior_resumed_at timestamptz;$new$),
        ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
         $old$WHERE h.order_id = p_order_id) THEN RETURN false;$old$,
         $new$WHERE h.order_id = p_order_id AND (h.resumed_at IS NULL OR h.rearm_no = 2)) THEN RETURN false;$new$),
        ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
         $old$WHERE h.order_id = paid.id) THEN RETURN false; END IF;$old$,
         $new$WHERE h.order_id = paid.id AND (h.resumed_at IS NULL OR h.rearm_no = 2)) THEN RETURN false; END IF;
    SELECT h.resumed_at INTO prior_resumed_at FROM public.earlybird_standard_profile_rearms h
    WHERE h.order_id = paid.id AND h.request_id = f.request_id AND h.rearm_no = 1;
    IF prior_resumed_at IS NULL AND EXISTS (
        SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id = paid.id
    ) THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_REARM_REQUEST_DRIFT'; END IF;$new$),
        ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
         $old$       OR failure.failed_job_key <> 'track:profile-ai:batch:3' OR failure.error_code <> 'ANALYSIS_V2_JOB_HANDLER_FAILED'$old$,
         $new$       OR failure.failed_job_key <> (CASE WHEN prior_resumed_at IS NULL
            THEN 'track:profile-ai:batch:3' ELSE 'track:profile-ai:batch:6' END)
       OR failure.error_code <> 'ANALYSIS_V2_JOB_HANDLER_FAILED'
       OR (prior_resumed_at IS NOT NULL AND f.capacity_acquired_at IS NOT NULL
           AND f.capacity_acquired_at IS DISTINCT FROM prior_resumed_at)
       OR (prior_resumed_at IS NOT NULL AND failure.created_at <= prior_resumed_at)$new$),
        ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
         $old$           AND j.last_error_code IS DISTINCT FROM CASE WHEN j.job_key = failure.failed_job_key THEN failure.error_code ELSE 'REQUEST_TERMINATED' END)$old$,
         $new$           AND CASE WHEN j.job_key = failure.failed_job_key THEN j.last_error_code IS DISTINCT FROM failure.error_code
               ELSE j.last_error_code IS DISTINCT FROM 'REQUEST_TERMINATED'
                    AND (prior_resumed_at IS NULL OR j.last_error_code IS DISTINCT FROM 'ANALYSIS_V2_RESULT_PERSISTENCE_ERROR') END)$new$),
        ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
         $old$    INSERT INTO public.earlybird_standard_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at)
    VALUES (paid.id,paid.result_request_id,failure,cleanup,p_task_fingerprint,now_at);$old$,
         $new$    INSERT INTO public.earlybird_standard_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at,rearm_no)
    VALUES (paid.id,paid.result_request_id,failure,cleanup,p_task_fingerprint,now_at,
        CASE WHEN prior_resumed_at IS NULL THEN 1 ELSE 2 END);$new$),
        ('public.enqueue_earlybird_standard_profile_rearm(uuid,text)',
         $old$    UPDATE public.earlybird_fulfillments SET capacity_queued_at = now_at, capacity_waited = true
    WHERE order_id = paid.id AND capacity_acquired_at IS NULL;$old$,
         $new$    UPDATE public.earlybird_fulfillments SET capacity_queued_at = now_at, capacity_waited = true, capacity_acquired_at = NULL
    WHERE order_id = paid.id AND (capacity_acquired_at IS NULL OR capacity_acquired_at = prior_resumed_at);$new$),
        ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    SELECT * INTO STRICT scope FROM public.earlybird_standard_profile_rearms h WHERE h.order_id = p_order_id FOR UPDATE NOWAIT;$old$,
         $new$    SELECT * INTO STRICT scope FROM public.earlybird_standard_profile_rearms h
    WHERE h.order_id = p_order_id AND h.resumed_at IS NULL FOR UPDATE NOWAIT;$new$),
        ('public.resume_queued_earlybird_standard_profile_rearm(uuid)',
         $old$    UPDATE public.earlybird_standard_profile_rearms SET resumed_at = now_at WHERE order_id = p_order_id;$old$,
         $new$    UPDATE public.earlybird_standard_profile_rearms SET resumed_at = now_at
    WHERE order_id = p_order_id AND rearm_no = scope.rearm_no;$new$)
    ) AS patches(signature, before_text, after_text) LOOP
        definition := pg_get_functiondef(patch.signature::regprocedure);
        IF cardinality(string_to_array(definition,patch.before_text)) <> 2
        THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_REARM_ROUTINE_DRIFT %', patch.signature; END IF;
        EXECUTE replace(definition,patch.before_text,patch.after_text);
    END LOOP;
END;
$migration$;

COMMIT;
