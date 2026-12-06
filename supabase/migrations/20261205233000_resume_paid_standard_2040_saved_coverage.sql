BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

CREATE FUNCTION public.paid_standard_2040_saved_coverage_key(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
    SELECT encode(sha256(convert_to('paid-standard-2040-saved-coverage-v1:' || p_request::text, 'UTF8')), 'hex');
$$;

-- Seal the four completed batches and verify the exact roster and the same
-- verified/nonpersonal count used by the paid worker.
CREATE FUNCTION public.paid_standard_2040_saved_coverage_sha(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH batches AS MATERIALIZED (
        SELECT c.batch_key,c.result_hash,c.item_count,c.payload
        FROM public.analysis_v2_ai_scoring_stage_checkpoints c
        JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash,j.completion_token)
            =(c.request_id,c.producer_job_key,c.producer_input_hash,c.producer_claim_token)
        WHERE (c.request_id,c.stage_kind,j.status)=(p_request,'profile_ai_batch','completed')
    ), roster AS MATERIALIZED (
        SELECT x.outcome->>'candidateId' AS candidate_id,x.outcome->>'instagramId' AS username,
               x.outcome->>'status' IN ('verified_female','verified_non_female')
                   OR x.outcome->>'v29FeatureAdmission'='nonpersonal_or_official'
                   OR x.outcome->>'officialScreeningStatus'='corroborated_official' AS determined
        FROM batches b CROSS JOIN LATERAL jsonb_array_elements(b.payload->'outcomes') x(outcome)
    )
    SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(batch_key,result_hash,item_count,
        encode(sha256(convert_to(payload::text,'UTF8')),'hex')) ORDER BY batch_key)::text,'UTF8')),'hex')
    FROM batches
    HAVING array_agg(batch_key ORDER BY batch_key)=ARRAY[0,1,2,3] AND sum(item_count)=115
       AND (SELECT count(*) FROM public.analysis_v2_ai_scoring_stage_checkpoints c
            WHERE (c.request_id,c.stage_kind)=(p_request,'profile_ai_batch'))=4
       AND (SELECT count(*)=115 AND count(DISTINCT candidate_id)=115 AND count(DISTINCT username)=115
                   AND count(*) FILTER (WHERE determined)=61 FROM roster)
       AND (SELECT count(*) FROM public.analysis_v2_mutual_rows m
            WHERE (m.request_id,m.job_key)=(p_request,'track:relationships:collect')
              AND NOT m.is_private AND m.detailed_ordinal IS NOT NULL)=115
       AND (SELECT count(*) FROM public.analysis_v2_candidate_feature_rows f WHERE f.request_id=p_request)=115
       AND NOT EXISTS (SELECT FROM roster r WHERE NOT EXISTS (
           SELECT FROM public.analysis_v2_mutual_rows m
           JOIN public.analysis_v2_candidate_feature_rows f
             ON (f.request_id,f.instagram_id,f.candidate_id)=(m.request_id,m.username,r.candidate_id)
           WHERE (m.request_id,m.job_key,m.username)=(p_request,'track:relationships:collect',r.username)
             AND NOT m.is_private AND m.detailed_ordinal IS NOT NULL));
$$;

CREATE FUNCTION public.paid_standard_2040_saved_coverage_for_gates(
    p_request uuid,p_job text,p_batches jsonb
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE
    enrollment public.maintenance_jobs%ROWTYPE;
BEGIN
    IF p_job NOT IN ('coordinator:join:primary-evidence','coordinator:finalize') THEN RETURN p_batches; END IF;
    SELECT m.* INTO enrollment FROM public.maintenance_jobs m
    WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_standard_2040_saved_coverage_key(p_request),'succeeded');
    IF NOT FOUND OR enrollment.content_hash<>encode(sha256(convert_to(enrollment.payload::text,'UTF8')),'hex')
       OR public.paid_standard_2040_target_order(p_request) IS NULL
       OR NOT EXISTS (SELECT FROM public.earlybird_fulfillments f
                      WHERE (f.request_id,f.status)=(p_request,'analysis_in_progress'))
       OR jsonb_array_length(p_batches) IS DISTINCT FROM 4
       OR EXISTS (SELECT FROM jsonb_array_elements(p_batches) b WHERE b ? 'paidGenderReview')
       OR coalesce(enrollment.payload->>'checkpointSha','') !~ '^[a-f0-9]{64}$'
       OR public.paid_standard_2040_saved_coverage_sha(p_request) IS DISTINCT FROM enrollment.payload->>'checkpointSha'
    THEN RETURN p_batches; END IF;

    -- An empty decisions object preserves every saved classification.
    RETURN (SELECT jsonb_agg(b.batch || '{"paidGenderReview":{"rosterSize":115,"minimumDetermined":61,"decisions":{}}}'::jsonb ORDER BY b.ordinal)
            FROM jsonb_array_elements(p_batches) WITH ORDINALITY b(batch,ordinal));
END;
$$;

CREATE FUNCTION public.resume_paid_standard_2040_saved_coverage_v1(
    p_request uuid,p_task_sha text,p_failure_sha text,p_cleanup_sha text,p_checkpoint_sha text
) RETURNS text LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '1s' SET TimeZone = 'UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    now_at timestamptz := clock_timestamp();
    marker_key text;
    marker jsonb;
    next_tracks jsonb;
    primary_job constant text := 'coordinator:join:primary-evidence';
    coverage_error constant text := 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE';
BEGIN
    IF p_request IS NULL OR EXISTS (SELECT FROM unnest(ARRAY[p_task_sha,p_failure_sha,p_cleanup_sha,p_checkpoint_sha]) h
                                    WHERE coalesce(h,'') !~ '^[a-f0-9]{64}$') THEN RETURN 'blocked'; END IF;

    marker_key := public.paid_standard_2040_saved_coverage_key(p_request);
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',marker_key))
    THEN RETURN 'already_resumed'; END IF;

    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    WHERE o.id=public.paid_standard_2040_target_order(p_request) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    PERFORM FROM public.earlybird_fulfillments f JOIN public.analysis_requests r ON r.id=f.request_id
    WHERE (f.order_id,f.request_id,f.status,r.status,r.error_message)=(paid.id,p_request,'manual_review','failed',coverage_error)
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL AND f.capacity_first_started_at IS NOT NULL
      AND r.idempotency_key='earlybird:' || paid.id::text AND r.relationship_coverage_policy='allow_missing_10_v1'
    FOR UPDATE OF f,r NOWAIT;
    IF NOT FOUND OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR NOT public.paid_standard_2040_details_post_proven(p_request)
       OR public.paid_standard_2040_saved_coverage_sha(p_request) IS DISTINCT FROM p_checkpoint_sha
       OR (SELECT count(*) FROM public.analysis_v2_relationship_sides b JOIN public.analysis_pipeline_jobs j
           ON (j.request_id,j.job_key,j.completion_token)=(b.request_id,b.job_key,b.job_claim_token)
           WHERE (b.request_id,b.job_key,j.status,j.dispatch_generation)=(p_request,'track:relationships:collect','completed',2)
             AND (b.side,b.declared_count,b.collected_count) IN (('followers',523,523),('following',328,328)))<>2
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key<>primary_job
                  AND (j.status<>'completed' OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints c
                  WHERE c.request_id=p_request AND c.stage_kind<>'profile_ai_batch')
       OR EXISTS (SELECT FROM public.analysis_v2_paid_gender_applications a WHERE a.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request AND l.expires_at>now_at)
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s
                  WHERE s.request_id=p_request AND s.status='claimed' AND s.lease_expires_at>now_at)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id=p_request AND r.status IN ('starting','running'))
    THEN RETURN 'blocked'; END IF;

    SELECT j.* INTO job FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.last_error_code)=(p_request,primary_job,'failed',coverage_error)
      AND (j.dispatch_state,j.dispatch_workload_role,j.dispatch_contract_version,j.attempt_count)=('delivered','paid',2,1)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_task_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,job.job_key,job.input_hash,coverage_error)
      AND encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex')=p_failure_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
        =(p_request,job.job_key,job.input_hash,failure.failed_claim_token,coverage_error)
      AND c.completed_at IS NOT NULL AND encode(sha256(convert_to(to_jsonb(c)::text,'UTF8')),'hex')=p_cleanup_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO progress FROM public.analysis_progress_state p
    WHERE (p.request_id,p.status)=(p_request,'failed')
      AND p.tracks->'relationshipAi'->>'stageCode' IN ('RELATIONSHIPS_COLLECTING','EVIDENCE_JOINING') FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    marker := jsonb_build_object('checkpointSha',p_checkpoint_sha,'selected',115,'minimumDetermined',61,
        'priorTaskSha',p_task_sha,'priorFailureSha',p_failure_sha,'priorCleanupSha',p_cleanup_sha,
        'priorErrorCode',coverage_error,'priorFailedAt',failure.created_at,'priorCleanedAt',cleanup.completed_at);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',marker_key,'succeeded',now_at,marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));

    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,
        capacity_acquired_at=now_at,capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,
        last_error_at=NULL,next_attempt_at=now_at,updated_at=now_at WHERE order_id=paid.id;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,completed_at=NULL,
        current_step='relationshipAi',progress_step='V2 analysis processing' WHERE id=p_request;
    -- The active-only target proof must be evaluated after capacity is acquired.
    IF public.paid_standard_2040_relationship_target_sha(p_request) IS NULL THEN
        RAISE EXCEPTION 'PAID_STANDARD_2040_SAVED_TARGET_PROOF_DRIFT';
    END IF;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;

    next_tracks := jsonb_set(jsonb_set(jsonb_set(progress.tracks,'{relationshipAi,state}','"running"'),
        '{interactions,state}',to_jsonb(CASE WHEN progress.tracks->'interactions'->>'state'='completed' THEN 'completed'
            WHEN (progress.tracks->'interactions'->>'done')::integer>0 THEN 'running' ELSE 'pending' END)),
        '{finalization,state}',to_jsonb(CASE WHEN progress.tracks->'finalization'->>'state'='completed' THEN 'completed'
            WHEN (progress.tracks->'finalization'->>'done')::integer>0 THEN 'running' ELSE 'pending' END));
    next_tracks := jsonb_set(next_tracks,'{relationshipAi,stageCode}','"EVIDENCE_JOINING"');
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,active_profile=NULL,
        eta_range=NULL,snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),
        updated_at=now_at WHERE request_id=p_request;

    UPDATE public.analysis_pipeline_jobs j SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,updated_at=now_at WHERE (j.request_id,j.job_key)=(p_request,job.job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,job.job_key,job.dispatch_generation,
        job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=job.dispatch_generation+1 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_SAVED_COVERAGE_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;

REVOKE ALL ON FUNCTION public.paid_standard_2040_saved_coverage_key(uuid),
    public.paid_standard_2040_saved_coverage_sha(uuid),
    public.paid_standard_2040_saved_coverage_for_gates(uuid,text,jsonb),
    public.resume_paid_standard_2040_saved_coverage_v1(uuid,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE
    loader constant regprocedure := 'public.load_analysis_v2_profile_ai_stage_batches(uuid,text,uuid,text)'::regprocedure;
    definition text := pg_get_functiondef(loader);
    anchor constant text := 'RETURN v_result;';
BEGIN
    IF cardinality(string_to_array(definition,anchor))<>2
       OR (strpos(definition,'analysis_v2_assert_scoring_read_job_fence')=0
           AND strpos(definition,'analysis_v2_assert_result_job_fence')=0)
       OR strpos(definition,'analysis_v2_assert_ai_scoring_stage_consumer')=0
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_PROFILE_READER_CONTRACT_DRIFT'; END IF;
    EXECUTE replace(definition,anchor,
        'RETURN public.paid_standard_2040_saved_coverage_for_gates(p_request_id,p_job_key,v_result);');
END;
$migration$;

COMMIT;
