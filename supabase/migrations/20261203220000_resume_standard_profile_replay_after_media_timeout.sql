BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.earlybird_standard_narrative_replays ADD COLUMN triage_by_job jsonb;

CREATE FUNCTION public.prepare_earlybird_standard_replay_triage(p_source_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
    -- Compute only the identity map used by the media reader. The scheduler
    -- still independently verifies any reused model response at claim time.
    WITH source AS (
        SELECT order_id, media_by_job FROM public.earlybird_standard_narrative_replays WHERE source_request_id = p_source_id
    ), saved AS MATERIALIZED (
        SELECT op.job_key, op.operation_key, member.value->>'accountId' AS account_id,
               (SELECT jsonb_agg(encode(extensions.digest(convert_to(
                  'analysis-v2-media-artifact-key:v1' || chr(10) || btrim(selections.value),'UTF8'),'sha256'),'hex') ORDER BY selections.ordinal)
                FROM jsonb_array_elements_text(member.value->'result'->'analyzedSelectionIds')
                  WITH ORDINALITY selections(value,ordinal)) AS keys
        FROM source
        JOIN public.analysis_v2_scheduler_operations op ON op.request_id = p_source_id
          AND op.stage = 'genderTriage' AND op.status = 'ready'
          AND op.result_json->>'operationKey' = op.operation_key
        CROSS JOIN LATERAL jsonb_array_elements(op.result_json->'results') member(value)
        WHERE EXISTS (
            SELECT FROM public.analysis_v2_ai_attempts a JOIN public.vertex_ai_budget_reservations b
              ON b.run_id = a.request_id::text AND b.order_id = source.order_id::text
             AND b.operation_key = a.operation_key AND b.attempt = a.attempt
             AND b.model_name = a.model_name AND b.model_location = a.location
            WHERE a.request_id = p_source_id AND a.job_key = op.job_key AND a.operation_key = op.operation_key
              AND a.stage = 'genderTriage' AND a.status = 'success' AND a.finish_reason = 'STOP'
              AND a.usage_complete AND a.terminalized_at IS NOT NULL
              AND b.state = 'settled' AND NOT b.usage_unknown AND b.actual_cost_usd = a.metered_estimated_cost_usd
        )
    ), validated AS (
        SELECT s.* FROM saved s CROSS JOIN source
        WHERE s.account_id ~ '^account:[a-f0-9]{64}$' AND s.operation_key ~ '^gender-triage:[a-f0-9]{64}$'
          AND (SELECT count(*) FROM jsonb_array_elements(source.media_by_job->s.job_key) images
               WHERE images->>'stage' = 'triage' AND images->'artifactKeys' = s.keys) = 1
    ), batches AS (
        SELECT job_key, jsonb_agg(jsonb_build_object('accountId',account_id,'operationKey',operation_key,'artifactKeys',keys)
            ORDER BY account_id) AS entries
        FROM validated GROUP BY job_key
    )
    SELECT CASE WHEN (SELECT count(*) FROM saved) = 251
       AND (SELECT count(DISTINCT (job_key,account_id)) FROM validated) = 251
       AND (SELECT count(DISTINCT operation_key) FROM validated) = 128
       AND (SELECT count(*) FROM batches) = 9
       THEN (SELECT jsonb_object_agg(job_key,entries) FROM batches) END;
$$;

REVOKE ALL ON FUNCTION public.prepare_earlybird_standard_replay_triage(uuid)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    routine constant regprocedure := 'public.load_earlybird_vertex_incident_profile_media(uuid,text,uuid)';
    definition text := pg_get_functiondef(routine);
    before_lookup constant text := '    SELECT COALESCE(jsonb_agg(jsonb_build_object(';
    after_lookup constant text := '    IF EXISTS (
        SELECT FROM public.analysis_v2_ai_attempts prior';
BEGIN
    IF length(definition) - length(replace(definition,before_lookup,'')) <> length(before_lookup)
       OR length(definition) - length(replace(definition,after_lookup,'')) <> length(after_lookup)
    THEN RAISE EXCEPTION 'PAID_STANDARD_MEDIA_LOOKUP_ROUTINE_DRIFT'; END IF;
    definition := replace(definition,before_lookup,$new$    SELECT replay.triage_by_job->p_job_key INTO expected_triage
    FROM public.earlybird_standard_narrative_replays replay WHERE replay.source_request_id = source_id;
    IF FOUND THEN
        IF expected_triage IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_MEDIA_MAP_UNAVAILABLE'; END IF;
    ELSE
$new$ || before_lookup);
    EXECUTE replace(definition,after_lookup,'    END IF;' || chr(10) || after_lookup);
END;
$migration$;

CREATE TABLE public.earlybird_standard_profile_rearms (
    order_id uuid PRIMARY KEY REFERENCES public.earlybird_standard_narrative_replays(order_id) ON DELETE CASCADE,
    request_id uuid NOT NULL UNIQUE REFERENCES public.analysis_requests(id) ON DELETE CASCADE,
    failure public.analysis_v2_failure_receipts NOT NULL,
    cleanup public.analysis_v2_provider_cleanup_intents NOT NULL,
    task_fingerprint text NOT NULL CHECK (task_fingerprint ~ '^[0-9a-f]{64}$'),
    queued_at timestamptz NOT NULL,
    resumed_at timestamptz
);
ALTER TABLE public.earlybird_standard_profile_rearms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.earlybird_standard_profile_rearms FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.earlybird_standard_profile_rearms FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.earlybird_standard_profile_task_fingerprint(p_request_id uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN count(*) = 9 AND count(j.dispatch_task_name) = 9 THEN encode(extensions.digest(convert_to(
        string_agg(j.job_key || ':' || j.dispatch_generation || ':' || j.dispatch_task_name, chr(10) ORDER BY j.job_key),
        'UTF8'),'sha256'),'hex') END
    FROM public.analysis_pipeline_jobs j WHERE j.request_id = p_request_id AND j.job_key ~ '^track:profile-ai:batch:[0-8]$'
      AND j.status IN ('failed','cancelled') AND j.dispatch_state IN ('delivered','enqueued')
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND j.dispatch_workload_role = 'paid' AND j.dispatch_contract_version = 2;
$$;

CREATE FUNCTION public.enqueue_earlybird_standard_profile_rearm(p_order_id uuid, p_task_fingerprint text)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' AS $$
DECLARE
    paid public.earlybird_orders;
    f public.earlybird_fulfillments;
    replay public.earlybird_standard_narrative_replays;
    failure public.analysis_v2_failure_receipts;
    cleanup public.analysis_v2_provider_cleanup_intents;
    expected_triage jsonb;
    now_at timestamptz := clock_timestamp();
BEGIN
    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id = p_order_id) THEN RETURN false; END IF;
    SELECT * INTO STRICT replay FROM public.earlybird_standard_narrative_replays WHERE order_id = p_order_id;
    expected_triage := public.prepare_earlybird_standard_replay_triage(replay.source_request_id);
    IF expected_triage IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_MEDIA_MAP_NOT_VERIFIED'; END IF;
    PERFORM 1 FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_CAPACITY_DISABLED'; END IF;
    SELECT * INTO STRICT paid FROM public.earlybird_orders WHERE id = p_order_id FOR UPDATE NOWAIT;
    SELECT * INTO STRICT f FROM public.earlybird_fulfillments WHERE order_id = paid.id FOR UPDATE NOWAIT;
    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h WHERE h.order_id = paid.id) THEN RETURN false; END IF;
    SELECT * INTO STRICT failure FROM public.analysis_v2_failure_receipts r WHERE r.request_id = paid.result_request_id;
    SELECT * INTO STRICT cleanup FROM public.analysis_v2_provider_cleanup_intents c WHERE c.request_id = paid.result_request_id;
    IF paid.status <> 'analysis_in_progress' OR f.status <> 'manual_review' OR f.lease_token IS NOT NULL
       OR f.request_id IS DISTINCT FROM paid.result_request_id
       OR NOT public.earlybird_standard_narrative_replay_proven(paid.id,replay.source_request_id)
       OR NOT EXISTS (SELECT FROM public.analysis_requests r WHERE r.id = paid.result_request_id
           AND r.idempotency_key = 'earlybird:' || paid.id::text || '.r2' AND r.status = 'failed'
           AND r.error_message = failure.error_code AND r.preflight_id = paid.preflight_id AND r.user_id = paid.user_id)
       OR failure.failed_job_key <> 'track:profile-ai:batch:3' OR failure.error_code <> 'ANALYSIS_V2_JOB_HANDLER_FAILED'
       OR (cleanup.failed_job_key,cleanup.failed_job_input_hash,cleanup.failed_claim_token,cleanup.error_code) IS DISTINCT FROM
          (failure.failed_job_key,failure.failed_job_input_hash,failure.failed_claim_token,failure.error_code)
       OR cleanup.completed_at IS NULL
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = paid.result_request_id
           AND j.job_key = failure.failed_job_key AND j.input_hash = failure.failed_job_input_hash AND j.status = 'failed')
       OR p_task_fingerprint IS NULL OR p_task_fingerprint IS DISTINCT FROM public.earlybird_standard_profile_task_fingerprint(paid.result_request_id)
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id = paid.result_request_id AND j.status = 'completed') <> 16
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = paid.result_request_id
           AND j.status <> 'completed' AND j.job_key !~ '^track:profile-ai:batch:[0-8]$')
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id = paid.result_request_id AND j.job_key ~ '^track:profile-ai:batch:[0-8]$'
           AND j.last_error_code IS DISTINCT FROM CASE WHEN j.job_key = failure.failed_job_key THEN failure.error_code ELSE 'REQUEST_TERMINATED' END)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id = paid.result_request_id::text
           AND b.state <> 'cancelled' AND (b.state = 'reserved' OR b.usage_unknown))
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id = paid.result_request_id AND l.expires_at > now_at)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l
           WHERE l.request_id = paid.result_request_id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
           WHERE s.request_id = paid.result_request_id AND s.status = 'claimed')
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q
           WHERE q.request_id = paid.result_request_id AND q.purged_at IS NULL)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id = paid.result_request_id)
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id = paid.result_request_id)
       OR EXISTS (SELECT FROM public.analysis_results s WHERE s.request_id = paid.result_request_id)
    THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_REARM_NOT_ELIGIBLE'; END IF;

    UPDATE public.earlybird_standard_narrative_replays SET triage_by_job = expected_triage WHERE order_id = paid.id;
    INSERT INTO public.earlybird_standard_profile_rearms(order_id,request_id,failure,cleanup,task_fingerprint,queued_at)
    VALUES (paid.id,paid.result_request_id,failure,cleanup,p_task_fingerprint,now_at);
    UPDATE public.earlybird_orders SET status = 'paid', updated_at = now_at WHERE id = paid.id;
    UPDATE public.earlybird_fulfillments SET status = 'admission_pending', next_attempt_at = now_at,
        manual_review_at = NULL, updated_at = now_at WHERE order_id = paid.id;
    UPDATE public.earlybird_fulfillments SET capacity_queued_at = now_at, capacity_waited = true
    WHERE order_id = paid.id AND capacity_acquired_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_QUEUE_NOT_READY'; END IF;
    RETURN true;
END;
$$;

CREATE FUNCTION public.resume_queued_earlybird_standard_profile_rearm(p_order_id uuid)
RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    scope public.earlybird_standard_profile_rearms;
    task public.analysis_pipeline_jobs;
    progress public.analysis_progress_state;
    next_tracks jsonb;
    granted_capacity integer;
    now_at timestamptz := clock_timestamp();
BEGIN
    SELECT max_active INTO granted_capacity FROM public.paid_analysis_capacity_policy WHERE singleton FOR UPDATE;
    IF granted_capacity IS NULL THEN RETURN 'waiting'; END IF;
    PERFORM 1 FROM public.earlybird_orders WHERE id = p_order_id AND status = 'paid' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'ineligible'; END IF;
    PERFORM 1 FROM public.earlybird_fulfillments WHERE order_id = p_order_id AND status = 'admission_pending'
        AND lease_token IS NULL AND capacity_acquired_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'ineligible'; END IF;
    SELECT * INTO STRICT scope FROM public.earlybird_standard_profile_rearms h WHERE h.order_id = p_order_id FOR UPDATE NOWAIT;
    IF scope.resumed_at IS NOT NULL THEN RETURN 'ineligible'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(p_order_id,scope.queued_at,granted_capacity) THEN RETURN 'waiting'; END IF;

    PERFORM 1 FROM public.earlybird_orders o JOIN public.analysis_preflights p ON p.id = o.preflight_id
    WHERE o.id = p_order_id AND o.result_request_id = scope.request_id AND p.consumed_request_id = scope.request_id
      AND p.admission_status = 'ready' AND p.pii_scrubbed_at IS NULL FOR UPDATE OF p NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_ADMISSION_DRIFT'; END IF;
    PERFORM 1 FROM public.analysis_requests r WHERE r.id = scope.request_id AND r.status = 'failed'
      AND r.error_message = (scope.failure).error_code FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_REQUEST_DRIFT'; END IF;
    SELECT * INTO STRICT progress FROM public.analysis_progress_state p WHERE p.request_id = scope.request_id
      AND p.status = 'failed' AND p.tracks->'relationshipAi'->>'stageCode' = 'PROFILE_SCREENING' FOR UPDATE NOWAIT;
    IF NOT EXISTS (SELECT FROM public.earlybird_standard_narrative_replays replay WHERE replay.order_id = p_order_id
        AND replay.triage_by_job IS NOT NULL AND public.earlybird_standard_narrative_replay_proven(p_order_id,replay.source_request_id))
       OR scope.task_fingerprint IS DISTINCT FROM public.earlybird_standard_profile_task_fingerprint(scope.request_id)
       OR NOT EXISTS (SELECT FROM public.earlybird_fulfillments f WHERE f.order_id = p_order_id
          AND f.request_id = scope.request_id AND f.capacity_queued_at = scope.queued_at)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_failure_receipts f WHERE f = scope.failure)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_provider_cleanup_intents c WHERE c = scope.cleanup)
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue q WHERE q.request_id = scope.request_id AND q.purged_at IS NULL)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id = scope.request_id AND l.state <> 'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id = scope.request_id AND s.status = 'claimed')
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.status IN ('pending','processing')
          AND r.user_id = (SELECT old.user_id FROM public.analysis_requests old WHERE old.id = scope.request_id))
    THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_REARM_PROOF_DRIFT'; END IF;

    -- Restore the slot and request before rotating the fenced Cloud Tasks
    -- generations. Completed jobs, provider evidence and AI attempts stay put.
    UPDATE public.earlybird_fulfillments SET capacity_acquired_at = now_at, status = 'analysis_in_progress',
        last_error_code = NULL, last_error_at = NULL, next_attempt_at = now_at, updated_at = now_at WHERE order_id = p_order_id;
    UPDATE public.earlybird_orders SET status = 'analysis_in_progress', updated_at = now_at WHERE id = p_order_id;
    UPDATE public.analysis_requests SET status = 'processing', background_processing = true, error_message = NULL,
        completed_at = NULL, current_step = 'relationshipAi', progress_step = 'V2 analysis processing' WHERE id = scope.request_id;

    DELETE FROM public.analysis_v2_provider_cleanup_intents WHERE request_id = scope.request_id;
    DELETE FROM public.analysis_v2_failure_receipts WHERE request_id = scope.request_id;
    next_tracks := jsonb_set(jsonb_set(jsonb_set(progress.tracks,'{relationshipAi,state}','"running"'),
        '{interactions,state}',to_jsonb(CASE WHEN (progress.tracks->'interactions'->>'done')::integer > 0 THEN 'running' ELSE 'pending' END)),
        '{finalization,state}',to_jsonb(CASE WHEN (progress.tracks->'finalization'->>'done')::integer > 0 THEN 'running' ELSE 'pending' END));
    UPDATE public.analysis_progress_state SET status = 'processing', background_processing = true,
        revision = progress.revision + 1, progress_bp = public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),
        tracks = next_tracks, active_profile = NULL, eta_range = NULL,
        snapshot_fingerprint = public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),
        updated_at = now_at WHERE request_id = scope.request_id;

    FOR task IN SELECT * FROM public.analysis_pipeline_jobs j WHERE j.request_id = scope.request_id
        AND j.job_key ~ '^track:profile-ai:batch:[0-8]$' ORDER BY j.job_key FOR UPDATE NOWAIT LOOP
        UPDATE public.analysis_pipeline_jobs SET status = 'pending', last_error_code = NULL, last_error_at = NULL,
            completed_at = NULL, completion_token = NULL, completion_fanout_hash = NULL, updated_at = now_at
        WHERE request_id = task.request_id AND job_key = task.job_key;
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(task.request_id,task.job_key,task.dispatch_generation,
            task.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) r WHERE r.rearmed)
        THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_DISPATCH_DRIFT'; END IF;
    END LOOP;
    UPDATE public.earlybird_standard_profile_rearms SET resumed_at = now_at WHERE order_id = p_order_id;
    -- The recovery sweep dispatches the reserved generations. The ordinary
    -- fulfillment caller must not attempt admission for the consumed preflight.
    RETURN 'ineligible';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

REVOKE ALL ON FUNCTION public.earlybird_standard_profile_task_fingerprint(uuid),
    public.enqueue_earlybird_standard_profile_rearm(uuid,text), public.resume_queued_earlybird_standard_profile_rearm(uuid)
    FROM PUBLIC, anon, authenticated, service_role;

DO $migration$
DECLARE
    claim regprocedure := 'public.claim_paid_analysis_capacity_v1(uuid)';
    retention regprocedure := 'public.analysis_v2_recovery_retention_until(uuid)';
    definition text;
    entry constant text := E'\nBEGIN\n';
    anchor constant text := '        public.analysis_v2_paid_failure_retention_until(p_request_id),';
BEGIN
    definition := pg_get_functiondef(claim);
    IF length(definition) - length(replace(definition,entry,'')) <> length(entry)
    THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_CAPACITY_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(definition,entry,entry || $guard$    IF EXISTS (SELECT FROM public.earlybird_standard_profile_rearms h
        WHERE h.order_id = p_order_id AND h.resumed_at IS NULL) THEN
        RETURN public.resume_queued_earlybird_standard_profile_rearm(p_order_id);
    END IF;
$guard$);
    definition := pg_get_functiondef(retention);
    IF length(definition) - length(replace(definition,anchor,'')) <> length(anchor)
    THEN RAISE EXCEPTION 'PAID_STANDARD_PROFILE_RETENTION_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(definition,anchor,anchor || $guard$
        (SELECT (h.failure).created_at + interval '168 hours'
         FROM public.earlybird_standard_profile_rearms h JOIN public.earlybird_orders o ON o.id = h.order_id
         WHERE h.request_id = p_request_id AND h.resumed_at IS NULL AND o.status = 'paid'
           AND (h.failure).created_at + interval '168 hours' > statement_timestamp()),$guard$);
END;
$migration$;

COMMIT;
