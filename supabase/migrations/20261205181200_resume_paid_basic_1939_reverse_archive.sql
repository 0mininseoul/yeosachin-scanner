BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- The six original settled collection receipts are already sealed together.
CREATE FUNCTION public.paid_basic_1939_reverse_archive_v1(p_request uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT jsonb_build_object('operationKey',r.operation_key,'inputHash',r.input_hash,
        'actorId',r.actor_id,'credentialSlot',r.credential_slot,'runId',r.run_id,'maxChargeUsd',r.max_charge_usd)
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
    JOIN public.analysis_requests resumed ON (resumed.id,resumed.user_id,resumed.preflight_id,resumed.idempotency_key)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1')
    JOIN public.earlybird_vertex_incident_checkpoint_recoveries source ON source.order_id=paid.id
    JOIN public.analysis_requests original ON (original.id,original.user_id,original.idempotency_key,original.status)
        =(source.source_request_id,paid.user_id,'earlybird:'||paid.id::text,'failed')
    CROSS JOIN LATERAL (SELECT public.paid_basic_1939_replay_marker_v1(paid.id,source.source_request_id) AS marker) proof
    JOIN public.analysis_v2_provider_runs r ON (r.request_id,r.job_key,r.logical_provider,r.status)
        =(source.source_request_id,'track:reverse-likes:collect','apify','succeeded')
    WHERE (paid.result_request_id,paid.status,paid.plan_id,paid.actual_amount_krw)=(p_request,'analysis_in_progress','basic',3900)
      AND paid.paid_at>=timestamptz '2026-12-02 19:39:51+09' AND paid.paid_at<timestamptz '2026-12-02 19:39:52+09'
      AND (resumed.status,f.status) IN (('failed','manual_review'),('processing','analysis_in_progress'))
      AND original.policy_versions_snapshot=resumed.policy_versions_snapshot
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
        AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0 OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
      AND r.operation_key~'^candidate-likers:[a-f0-9]{64}$'
      AND r.run_id IS NOT NULL AND r.actual_usage_usd IS NOT NULL AND r.usage_reconciled_at IS NOT NULL
      AND public.paid_basic_1939_provider_digest_v1(source.source_request_id)=proof.marker->>'providerDigest'
      AND encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex')=
          '948ae168f20fcccb02a5809dd2c1a8322a06ecf61bbf1b2bfbc82f140080d7da'
      AND (SELECT count(*) FROM public.analysis_v2_preliminary_score_rows p WHERE p.request_id=p_request)=12
      AND (SELECT count(*) FROM public.analysis_v2_preliminary_score_rows p WHERE p.request_id=p_request
        AND p.verification_shortlist_rank IS NOT NULL)=10;
$$;

CREATE FUNCTION public.load_paid_basic_1939_reverse_archive_v1(
    p_request_id uuid,p_job_key text,p_claim_token uuid,p_job_input_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
    job public.analysis_pipeline_jobs%ROWTYPE;
    archived jsonb;
BEGIN
    IF NOT public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN RETURN NULL; END IF;
    job:=public.analysis_v2_assert_result_job_fence(p_request_id,p_job_key,p_claim_token,p_job_input_hash);
    IF (job.job_key,job.dispatch_generation,job.attempt_count) IS DISTINCT FROM ('track:reverse-likes:collect',2,2)
       OR NOT EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash,m.state)=('rearm',
          encode(sha256(convert_to('paid-basic-1939-reverse-rearm:v1'||chr(10)||p_request_id::text,'UTF8')),'hex'),'succeeded')
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')) THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_REVERSE_ARCHIVE_CLAIM_DRIFT';
    END IF;
    archived:=public.paid_basic_1939_reverse_archive_v1(p_request_id);
    IF archived IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_1939_REVERSE_ARCHIVE_UNAVAILABLE'; END IF;
    RETURN archived;
END;
$$;

CREATE FUNCTION public.resume_paid_basic_1939_reverse_archive_v1(p_request uuid,p_absent_tasks jsonb,p_media_digest text)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    next_job public.analysis_pipeline_jobs%ROWTYPE;
    resume_marker jsonb;
    identity jsonb;
    seal text;
    next_tracks jsonb;
    now_at timestamptz:=clock_timestamp();
    reverse_job constant text:='track:reverse-likes:collect';
    partner_job constant text:='track:partner-safety:batch:0';
    recovered_keys constant text[]:=ARRAY[partner_job,reverse_job];
    terminal_code constant text:='ANALYSIS_V2_JOB_HANDLER_FAILED';
BEGIN
    IF p_request IS NULL OR jsonb_typeof(p_absent_tasks) IS DISTINCT FROM 'object'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_absent_tasks) k) IS DISTINCT FROM recovered_keys
       OR p_absent_tasks->>reverse_job IS DISTINCT FROM '9626cd31ab76c9b770f48820e76dd66e15744438e716b57494b48d3dc195747f'
       OR p_absent_tasks->>partner_job IS DISTINCT FROM 'fd842c1c244a1e45da218a76efd8ab31afbaf2a14a0f31913a6bf54bc6d3ea7d'
       OR coalesce(p_media_digest,'')!~'^[a-f0-9]{64}$' THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;
    SELECT * INTO paid FROM public.earlybird_orders o WHERE o.result_request_id=p_request
        AND (o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('analysis_in_progress','basic',3900,3900)
        AND o.paid_at>=timestamptz '2026-12-02 19:39:51+09' AND o.paid_at<timestamptz '2026-12-02 19:39:52+09'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal:=encode(sha256(convert_to('paid-basic-1939-reverse-rearm:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal)) THEN
        RETURN 'already_resumed';
    END IF;
    PERFORM FROM public.earlybird_fulfillments f WHERE (f.order_id,f.request_id,f.status)=(paid.id,p_request,'manual_review')
        AND f.lease_token IS NULL AND f.lease_expires_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries rs WHERE rs.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
           AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0 OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
       OR NOT EXISTS (SELECT FROM public.earlybird_vertex_incident_checkpoint_recoveries a WHERE a.order_id=paid.id
           AND public.paid_basic_1939_replay_marker_v1(paid.id,a.source_request_id)->>'mediaDigest'=p_media_digest)
       OR public.paid_basic_1939_reverse_archive_v1(p_request) IS NULL THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights pf WHERE (pf.id,pf.user_id,pf.consumed_request_id)=(paid.preflight_id,paid.user_id,p_request)
        AND pf.admission_status='ready' AND pf.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r
    WHERE (r.id,r.user_id,r.preflight_id,r.idempotency_key,r.status,r.error_message)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1','failed',terminal_code) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request ORDER BY j.job_key FOR UPDATE NOWAIT;
    IF (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request)<>12
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request
           AND (j.status,j.dispatch_state)=('completed','delivered') AND j.lease_token IS NULL AND j.lease_expires_at IS NULL)<>10
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key=ANY(recovered_keys)
           AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(1,'paid',2)
           AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
           AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_absent_tasks->>j.job_key
           AND (CASE WHEN j.job_key=reverse_job THEN (j.status,j.dispatch_state,j.attempt_count,j.last_error_code)=('failed','delivered',1,terminal_code)
                 ELSE (j.status,j.dispatch_state,j.attempt_count,j.last_error_code)=('cancelled','enqueued',0,'REQUEST_TERMINATED') END))<>2
       THEN RETURN 'blocked'; END IF;
    SELECT * INTO STRICT job FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key)=(p_request,reverse_job);
    SELECT * INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,reverse_job,job.input_hash,terminal_code) FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex') IS DISTINCT FROM
        '679a710439249d77094da1f95598ca0dc89e82aad5ea94aff119f7654a178165' THEN RETURN 'blocked'; END IF;
    SELECT * INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
       =(p_request,reverse_job,job.input_hash,failure.failed_claim_token,terminal_code) AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex') IS DISTINCT FROM
        'f076ef5ede03a78f5984f89055ac5e598834cdadb215f4f3321e0ea25f7cdb21' THEN RETURN 'blocked'; END IF;
    SELECT * INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF (SELECT count(*) FROM public.analysis_v2_ai_scoring_stage_checkpoints p WHERE p.request_id=p_request
         AND p.stage_kind IN ('profile_ai_batch','primary_join','screening'))<>4
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints p WHERE p.request_id=p_request
         AND p.stage_kind IN ('reverse_likes','partner_safety','final_score','narrative'))
       OR EXISTS (SELECT FROM public.analysis_v2_reverse_like_manifests p WHERE p.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_reverse_like_rows p WHERE p.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request AND l.expires_at>now_at)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_request)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=p_request::text)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs p WHERE p.request_id=p_request AND p.job_key=reverse_job)
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue a WHERE a.request_id=p_request AND a.purged_at IS NULL)
    THEN RETURN 'blocked'; END IF;

    SELECT jsonb_object_agg(j.job_key,encode(sha256(convert_to(to_jsonb(j)::text,'UTF8')),'hex')) INTO identity
    FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key=ANY(recovered_keys);
    resume_marker:=jsonb_build_object('version',1,'priorTasks',p_absent_tasks,'priorJobHashes',identity,
       'priorError',terminal_code,'priorFailureAt',failure.created_at,'priorCleanupAt',cleanup.completed_at,
       'priorFailureHash',encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex'),
       'priorCleanupHash',encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex'),
       'mediaDigest',p_media_digest);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',seal,'succeeded',now_at,resume_marker,encode(sha256(convert_to(resume_marker::text,'UTF8')),'hex'));
    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,
        capacity_acquired_at=now_at,capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,
        next_attempt_at=now_at,updated_at=now_at WHERE order_id=paid.id;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,
        completed_at=NULL,current_step='interactions',progress_step='V2 analysis processing' WHERE id=p_request;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;
    next_tracks:=jsonb_set(jsonb_set(progress.tracks,'{interactions,state}','"running"'),
        '{finalization,state}',to_jsonb(CASE WHEN progress.tracks->'finalization'->>'state'='completed' THEN 'completed'
          WHEN (progress.tracks->'finalization'->>'done')::integer>0 THEN 'running' ELSE 'pending' END));
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,
        active_profile=NULL,eta_range=NULL,snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),
        updated_at=now_at WHERE request_id=p_request;

    FOR next_job IN SELECT * FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key=ANY(recovered_keys)
        ORDER BY j.job_key LOOP
        UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
             completion_token=NULL,completion_fanout_hash=NULL,updated_at=now_at
        WHERE (request_id,job_key)=(p_request,next_job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,next_job.job_key,next_job.dispatch_generation,
            next_job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation=2 AND d.dispatch_state='reserved') THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_REVERSE_REARM_DISPATCH_DRIFT';
        END IF;
    END LOOP;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;
REVOKE ALL ON FUNCTION public.paid_basic_1939_reverse_archive_v1(uuid),
    public.load_paid_basic_1939_reverse_archive_v1(uuid,text,uuid,text),
    public.resume_paid_basic_1939_reverse_archive_v1(uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.load_paid_basic_1939_reverse_archive_v1(uuid,text,uuid,text) TO service_role;
COMMIT;
