BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.resume_paid_basic_1939_partner_archive_v1(p_request uuid,p_absent_task_hash text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    seal text;
    marker jsonb;
    next_tracks jsonb;
    now_at timestamptz:=clock_timestamp();
    partner_job constant text:='track:partner-safety:batch:0';
    terminal_code constant text:='ANALYSIS_V2_JOB_HANDLER_FAILED';
    original_failure_hash constant text:='4c4f88144d19dd961151c3d400513e1130a03a01f2029dbcec6073673fe248e5';
    original_cleanup_hash constant text:='e9110aa0adf262fe932bac5a27a71fc0872f7c2f1f1c7447158976cbff3eb16a';
BEGIN
    IF p_request IS NULL OR p_absent_task_hash IS DISTINCT FROM
        '599ac58b2c7377c021e1e69582ec360717329370ddefbdf858403636c3a80f4a' THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;
    SELECT * INTO paid FROM public.earlybird_orders o WHERE o.result_request_id=p_request
        AND (o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('analysis_in_progress','basic',3900,3900)
        AND o.paid_at>=timestamptz '2026-12-02 19:39:51+09' AND o.paid_at<timestamptz '2026-12-02 19:39:52+09'
        FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal:=encode(sha256(convert_to('paid-basic-1939-partner-rearm:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal)) THEN
        RETURN 'already_resumed';
    END IF;
    PERFORM FROM public.earlybird_fulfillments f WHERE (f.order_id,f.request_id,f.status)=(paid.id,p_request,'manual_review')
        AND f.lease_token IS NULL AND f.lease_expires_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR public.paid_basic_1939_reverse_archive_v1(p_request) IS NULL
       OR (SELECT count(*) FROM public.paid_basic_1939_partner_archive_v1(p_request))<>3
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
    THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights pf WHERE (pf.id,pf.user_id,pf.consumed_request_id)=(paid.preflight_id,paid.user_id,p_request)
        AND pf.admission_status='ready' AND pf.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r WHERE (r.id,r.user_id,r.preflight_id,r.idempotency_key,r.status,r.error_message)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1','failed',terminal_code) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request ORDER BY j.job_key FOR UPDATE NOWAIT;
    IF (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request)<>12
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request
           AND (j.status,j.dispatch_state)=('completed','delivered') AND j.lease_token IS NULL AND j.lease_expires_at IS NULL)<>11
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key,j.status,j.dispatch_generation,j.attempt_count)
           =(p_request,'track:reverse-likes:collect','completed',2,2)) THEN RETURN 'blocked'; END IF;
    SELECT * INTO job FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key)=(p_request,partner_job)
        AND (j.status,j.dispatch_state,j.dispatch_generation,j.attempt_count,j.last_error_code)=('failed','delivered',2,1,terminal_code)
        AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
        AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
        AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_absent_task_hash;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO failure FROM public.analysis_v2_failure_receipts f
        WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,partner_job,job.input_hash,terminal_code)
        FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex') IS DISTINCT FROM original_failure_hash
        THEN RETURN 'blocked'; END IF;
    SELECT * INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
        WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
        =(p_request,partner_job,job.input_hash,failure.failed_claim_token,terminal_code) AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex') IS DISTINCT FROM original_cleanup_hash
        THEN RETURN 'blocked'; END IF;
    SELECT * INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT EXISTS (SELECT FROM public.analysis_v2_reverse_like_manifests m WHERE m.request_id=p_request)
       OR NOT EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints m WHERE (m.request_id,m.stage_kind)=(p_request,'reverse_likes'))
       OR EXISTS (SELECT FROM public.analysis_v2_partner_safety_manifests m WHERE m.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints m WHERE m.request_id=p_request
           AND m.stage_kind IN ('partner_safety','final_score','narrative'))
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request AND l.expires_at>now_at)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_request)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=p_request::text)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id=p_request)
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue a WHERE a.request_id=p_request AND a.purged_at IS NULL)
    THEN RETURN 'blocked'; END IF;

    marker:=jsonb_build_object('version',1,'previousTaskHash',p_absent_task_hash,'priorError',terminal_code,
        'priorFailureAt',failure.created_at,'priorCleanupAt',cleanup.completed_at,'priorFailureHash',original_failure_hash,
        'priorCleanupHash',original_cleanup_hash,'priorJobHash',encode(sha256(convert_to(to_jsonb(job)::text,'UTF8')),'hex'));
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
        VALUES ('rearm',seal,'succeeded',now_at,marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));
    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,capacity_acquired_at=now_at,
        capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,next_attempt_at=now_at,updated_at=now_at
        WHERE order_id=paid.id;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,completed_at=NULL,
        current_step='interactions',progress_step='V2 analysis processing' WHERE id=p_request;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;
    next_tracks:=jsonb_set(jsonb_set(progress.tracks,'{interactions,state}','"running"'),'{finalization,state}',
        to_jsonb(CASE WHEN progress.tracks->'finalization'->>'state'='completed' THEN 'completed'
            WHEN (progress.tracks->'finalization'->>'done')::integer>0 THEN 'running' ELSE 'pending' END));
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,active_profile=NULL,eta_range=NULL,
        snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),updated_at=now_at
        WHERE request_id=p_request;

    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,updated_at=now_at WHERE (request_id,job_key)=(p_request,partner_job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,partner_job,job.dispatch_generation,
        job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=3 AND d.dispatch_state='reserved') THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_PARTNER_REARM_DISPATCH_DRIFT';
    END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

REVOKE ALL ON FUNCTION public.resume_paid_basic_1939_partner_archive_v1(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
