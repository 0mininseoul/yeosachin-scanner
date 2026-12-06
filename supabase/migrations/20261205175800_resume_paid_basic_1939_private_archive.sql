BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- The retained scheduler envelope has no AI result hash for its neutral
-- fallback. Keep the exact archived result array when normalizing its envelope.
CREATE FUNCTION public.paid_basic_1939_private_archive_v1(p_request uuid,p_operation text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT jsonb_build_object('operationKey',old.operation_key,'resultHash',NULL,
                              'source','safe_fallback','results',old.result_json->'results')
    FROM public.earlybird_orders paid
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(paid.id,p_request)
    JOIN public.analysis_requests resumed ON (resumed.id,resumed.user_id,resumed.idempotency_key)
        =(p_request,paid.user_id,'earlybird:'||paid.id::text||'.r1')
    JOIN public.earlybird_vertex_incident_checkpoint_recoveries archive ON archive.order_id=paid.id
    JOIN public.analysis_requests original ON (original.id,original.user_id,original.idempotency_key,original.status)
        =(archive.source_request_id,paid.user_id,'earlybird:'||paid.id::text,'failed')
    JOIN public.analysis_v2_scheduler_operations old ON (old.request_id,old.job_key,old.stage,old.status)
        =(original.id,'track:private-names:batch:0','privateAccountName','ready')
    JOIN public.analysis_v2_ai_attempts original_ai ON (original_ai.request_id,original_ai.job_key,original_ai.operation_key,original_ai.stage,original_ai.attempt)
        =(old.request_id,old.job_key,old.operation_key,old.stage,1)
    JOIN public.vertex_ai_budget_reservations budget ON (budget.run_id,budget.order_id,budget.operation_key,budget.attempt,budget.model_name,budget.model_location)
        =(original.id::text,paid.id::text,original_ai.operation_key,original_ai.attempt,original_ai.model_name,original_ai.location)
    JOIN public.analysis_v2_dag_batch_topology current_batch ON (current_batch.request_id,current_batch.topology_kind,current_batch.batch,current_batch.item_count)
        =(resumed.id,'private_name',0,68)
    WHERE (paid.result_request_id,paid.status,paid.plan_id,paid.expected_amount_krw,paid.actual_amount_krw)
        =(p_request,'analysis_in_progress','basic',3900,3900)
      AND paid.paid_at>=timestamptz '2026-12-02 19:39:51+09' AND paid.paid_at<timestamptz '2026-12-02 19:39:52+09'
      AND (resumed.status,f.status) IN (('failed','manual_review'),('processing','analysis_in_progress'))
      AND resumed.preflight_id=paid.preflight_id AND resumed.policy_versions_snapshot=original.policy_versions_snapshot
      AND public.paid_basic_1939_replay_marker_v1(paid.id,original.id) IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=paid.payment_id
        AND (w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0 OR w.event_type IN ('payment.refunded','payment.cancel_requested')))
      AND old.operation_key=p_operation AND p_operation~'^private-account-name:[a-f0-9]{64}$'
      AND encode(sha256(convert_to(old.operation_key,'UTF8')),'hex')='b32966069093df25cc60b4118af6797c2b91b1f1833852f0edfc8724683082be'
      AND encode(sha256(convert_to(public.analysis_v2_ai_canonical_json_text(old.result_json),'UTF8')),'hex')=
        '56f37cb4df1716baf8595ae12c7941789bd0e193c1cdc0739d7bce0e0c946f3e'
      AND old.result_json->>'source'='safe_fallback' AND old.result_json->>'resultHash' IS NULL
      AND coalesce(old.result_json->>'operationKey',old.operation_key)=old.operation_key
      AND jsonb_array_length(old.result_json->'results')=68
      AND (original_ai.status,original_ai.finish_reason,original_ai.usage_complete,budget.state,budget.usage_unknown)
        =('response_rejected','STOP',true,'settled',false) AND budget.actual_cost_usd IS NOT NULL
      AND encode(sha256(convert_to(jsonb_build_array(to_jsonb(original_ai),to_jsonb(budget))::text,'UTF8')),'hex')=
        'a777765a6381cc9319f44630ccd80c15faa8bf40b6726ea917725931fd0f5c5d'
      AND (SELECT jsonb_agg(person->>'id' ORDER BY person->>'id') FROM jsonb_array_elements(old.result_json->'results') person)
        =(SELECT jsonb_agg(candidate.id ORDER BY candidate.id) FROM public.analysis_v2_mutual_rows m
          CROSS JOIN LATERAL (SELECT public.analysis_v2_result_candidate_id(m.username) AS id) candidate
          WHERE m.request_id=p_request AND m.is_private HAVING count(*)=68 AND count(DISTINCT candidate.id)=68);
$$;

-- The ordinary checkpoint still checks the claimed job and the 68 current
-- relationship rows. Only the exact old fallback is accepted without a new attempt.
DO $private_writer$
DECLARE
    routine constant regprocedure := 'public.checkpoint_analysis_v2_private_names(uuid,text,uuid,text,integer,text,text,text,jsonb)'::regprocedure;
    definition text := pg_get_functiondef(routine);
    anchor constant text := '    SELECT topology.item_count INTO v_expected_count';
    addition constant text := $verify$    IF NOT v_verified_recovery_fallback AND p_source='safe_fallback' AND p_ai_result_hash IS NULL
       AND (p_job_key,p_batch)=('track:private-names:batch:0',0)
       AND public.paid_basic_1939_replay_was_registered_v1(p_request_id) THEN
        SELECT EXISTS (
            SELECT FROM public.analysis_v2_scheduler_operations ready
            JOIN public.maintenance_jobs seal ON (seal.kind,seal.target_key_hash,seal.state)=('rearm',
              encode(sha256(convert_to('paid-basic-1939-private-rearm:v1'||chr(10)||p_request_id::text,'UTF8')),'hex'),'succeeded')
            WHERE (ready.request_id,ready.job_key,ready.operation_key,ready.stage,ready.status)
                =(p_request_id,p_job_key,p_operation_key,'privateAccountName','ready')
              AND seal.content_hash=encode(sha256(convert_to(seal.payload::text,'UTF8')),'hex')
              AND seal.payload->>'operationHash'=encode(sha256(convert_to(p_operation_key,'UTF8')),'hex')
              AND ready.result_json=public.paid_basic_1939_private_archive_v1(p_request_id,p_operation_key)
              AND (SELECT jsonb_agg(person ORDER BY person->>'id') FROM jsonb_array_elements(ready.result_json->'results') person)
                =(SELECT jsonb_agg(jsonb_build_object('id',person->>'candidateId','femaleScore',person->'nameFemaleScore',
                     'isName',person->'nameIsName','confidence',person->'nameConfidence') ORDER BY person->>'candidateId')
                   FROM jsonb_array_elements(p_rows) person)
        ) INTO v_verified_recovery_fallback;
    END IF;

$verify$;
BEGIN
    IF cardinality(string_to_array(definition,anchor))<>2 OR strpos(definition,'AND NOT v_verified_recovery_fallback')=0 THEN
        RAISE EXCEPTION 'PAID_BASIC_1939_PRIVATE_WRITER_DRIFT';
    END IF;
    EXECUTE replace(definition,anchor,addition||anchor);
END;
$private_writer$;

-- Cloud Tasks NOT_FOUND and the existing GCS archive are checked by the
-- operator before supplying their opaque fingerprints. No provider is queued.
CREATE FUNCTION public.resume_paid_basic_1939_private_archive_v1(
    p_request uuid,p_absent_tasks jsonb,p_media_digest text
) RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    archive public.earlybird_vertex_incident_checkpoint_recoveries%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    scheduling public.analysis_v2_scheduler_operations%ROWTYPE;
    next_job public.analysis_pipeline_jobs%ROWTYPE;
    proven jsonb;
    identity jsonb;
    marker jsonb;
    seal text;
    next_tracks jsonb;
    entered_at timestamptz:=clock_timestamp();
    private_job constant text:='track:private-names:batch:0';
    group_keys constant text[]:=ARRAY['track:private-names:batch:0','track:profile-ai:batch:0','track:profile-ai:batch:1'];
    completed_keys constant text[]:=ARRAY['coordinator:bootstrap','track:profiles:batch:0','track:profiles:batch:1',
        'track:relationships:collect','track:target-evidence:collect'];
    terminal_code constant text:='ANALYSIS_V2_JOB_HANDLER_FAILED';
BEGIN
    IF p_request IS NULL OR jsonb_typeof(p_absent_tasks) IS DISTINCT FROM 'object'
       OR coalesce(p_media_digest,'')!~'^[a-f0-9]{64}$'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_absent_tasks) k) IS DISTINCT FROM group_keys
       OR EXISTS (SELECT FROM jsonb_each_text(p_absent_tasks) pair WHERE coalesce(pair.value,'')!~'^[a-f0-9]{64}$') THEN
        RETURN 'blocked';
    END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;
    SELECT * INTO paid FROM public.earlybird_orders o WHERE o.result_request_id=p_request
        AND (o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('analysis_in_progress','basic',3900,3900)
        AND o.paid_at>=timestamptz '2026-12-02 19:39:51+09' AND o.paid_at<timestamptz '2026-12-02 19:39:52+09'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal:=encode(sha256(convert_to('paid-basic-1939-private-rearm:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal)) THEN
        RETURN 'already_resumed';
    END IF;
    SELECT * INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id,f.request_id,f.status)=(paid.id,p_request,'manual_review') AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    IF public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries rs WHERE rs.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id) THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights pf WHERE (pf.id,pf.user_id,pf.consumed_request_id)=(paid.preflight_id,paid.user_id,p_request)
        AND pf.admission_status='ready' AND pf.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO request_row FROM public.analysis_requests r
    WHERE (r.id,r.user_id,r.preflight_id,r.idempotency_key,r.status,r.error_message)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1','failed',terminal_code) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO archive FROM public.earlybird_vertex_incident_checkpoint_recoveries a WHERE a.order_id=paid.id FOR SHARE NOWAIT;
    IF NOT FOUND OR jsonb_array_length(archive.media_manifest) IS DISTINCT FROM 53
       OR public.paid_basic_1939_replay_marker_v1(paid.id,archive.source_request_id)->>'mediaDigest' IS DISTINCT FROM p_media_digest
       OR encode(sha256(convert_to(archive.media_manifest::text,'UTF8')),'hex') IS DISTINCT FROM p_media_digest THEN RETURN 'blocked'; END IF;

    -- Only the failed private-name job and the two never-started profile AI deliveries move.
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request ORDER BY j.job_key FOR UPDATE NOWAIT;
    IF (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request)<>8
       OR (SELECT array_agg(j.job_key::text ORDER BY j.job_key) FROM public.analysis_pipeline_jobs j
           WHERE j.request_id=p_request AND (j.status,j.dispatch_state,j.dispatch_generation,j.attempt_count)=('completed','delivered',1,1))
           IS DISTINCT FROM completed_keys
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key=ANY(group_keys)
           AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=(1,'paid',2)
           AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
           AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_absent_tasks->>j.job_key
           AND (CASE WHEN j.job_key=private_job THEN (j.status,j.dispatch_state,j.attempt_count,j.last_error_code)=('failed','delivered',1,terminal_code)
                  ELSE (j.status,j.dispatch_state,j.attempt_count,j.last_error_code)=('cancelled','enqueued',0,'REQUEST_TERMINATED') END))<>3
    THEN RETURN 'blocked'; END IF;
    SELECT * INTO STRICT job FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key)=(p_request,private_job);
    IF p_absent_tasks IS DISTINCT FROM '{
        "track:private-names:batch:0":"4ea8c62fd62478f2549eb707839d15e74d534d16f1cdd389914d4be890039eb7",
        "track:profile-ai:batch:0":"5f0a9d021c4f3ce2717def96b3a033cb105ee0cf2a8db563c4d0ef56130c18ca",
        "track:profile-ai:batch:1":"d9b1efedf65255b230c5508b18954b881da83fcafa7f76b66c75f21946a99169"
    }'::jsonb THEN RETURN 'blocked'; END IF;
    SELECT * INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,private_job,job.input_hash,terminal_code) FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex') IS DISTINCT FROM
        '6986ce8c53b1ff86d0022885282706f15be6d48c364cebe73092f6dff1438fde' THEN RETURN 'blocked'; END IF;
    SELECT * INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
       =(p_request,private_job,job.input_hash,failure.failed_claim_token,terminal_code) AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex') IS DISTINCT FROM
        '4e67ab3a1090d1b71f769838120e8a95bcddbe4f9db8126e8a79bc2cf6a51d86' THEN RETURN 'blocked'; END IF;
    SELECT * INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    IF (SELECT count(*) FROM public.analysis_v2_relationship_manifests r WHERE (r.request_id,r.job_key)=(p_request,'track:relationships:collect'))<>1
       OR (SELECT count(*) FROM public.analysis_v2_target_evidence_manifests r WHERE (r.request_id,r.job_key)=(p_request,'track:target-evidence:collect'))<>1
       OR (SELECT count(*) FROM public.analysis_v2_profile_fetch_batches p WHERE p.request_id=p_request
            AND p.job_key IN ('track:profiles:batch:0','track:profiles:batch:1'))<>2
       OR (SELECT count(DISTINCT p.username) FROM public.analysis_v2_profile_fetch_outcomes p WHERE p.request_id=p_request
            AND p.job_key IN ('track:profiles:batch:0','track:profiles:batch:1') AND p.status='success' AND p.profile_snapshot IS NOT NULL)<>37
       OR EXISTS (SELECT FROM public.analysis_v2_private_name_manifests p WHERE p.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request AND l.expires_at>entered_at)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_request)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=p_request::text)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs p WHERE p.request_id=p_request
            AND (p.status<>'succeeded' OR p.run_id IS NULL OR NOT EXISTS (
              SELECT FROM public.analysis_v2_provider_runs old WHERE old.request_id=archive.source_request_id
                AND (old.logical_provider,old.actor_id,old.run_id,old.status)=(p.logical_provider,p.actor_id,p.run_id,'succeeded')
                AND old.usage_reconciled_at IS NOT NULL)))
       OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue a WHERE a.request_id=p_request AND a.purged_at IS NULL)
    THEN RETURN 'blocked'; END IF;
    SELECT * INTO scheduling FROM public.analysis_v2_scheduler_operations s
    WHERE (s.request_id,s.job_key,s.stage,s.status)=(p_request,private_job,'privateAccountName','claimed')
      AND encode(sha256(convert_to(s.operation_key,'UTF8')),'hex')='b32966069093df25cc60b4118af6797c2b91b1f1833852f0edfc8724683082be'
      AND s.lease_expires_at<=entered_at AND s.result_json IS NULL AND s.completed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id=p_request
       AND s.operation_key<>scheduling.operation_key AND s.status='claimed' AND s.lease_expires_at>entered_at) THEN RETURN 'blocked'; END IF;
    proven:=public.paid_basic_1939_private_archive_v1(p_request,scheduling.operation_key);
    IF proven IS NULL THEN RETURN 'blocked'; END IF;

    SELECT jsonb_object_agg(j.job_key,encode(sha256(convert_to(to_jsonb(j)::text,'UTF8')),'hex')) INTO identity
    FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key=ANY(group_keys);
    marker:=jsonb_build_object('version',1,'operationHash',encode(sha256(convert_to(scheduling.operation_key,'UTF8')),'hex'),
       'originalPayloadHash','56f37cb4df1716baf8595ae12c7941789bd0e193c1cdc0739d7bce0e0c946f3e',
       'mediaDigest',p_media_digest,'privateCount',68,'priorTasks',p_absent_tasks,'priorJobHashes',identity,
       'priorSchedulerHash',encode(sha256(convert_to(to_jsonb(scheduling)::text,'UTF8')),'hex'),
       'priorError',terminal_code,'priorFailureAt',failure.created_at,'priorCleanupAt',cleanup.completed_at,
       'priorFailureHash',encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex'),
       'priorCleanupHash',encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex'));
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',seal,'succeeded',entered_at,marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));
    UPDATE public.analysis_v2_scheduler_operations SET status='ready',result_json=proven,completed_at=entered_at,updated_at=entered_at
        WHERE (request_id,operation_key,status)=(p_request,scheduling.operation_key,'claimed');
    IF NOT FOUND THEN RAISE EXCEPTION 'PAID_BASIC_1939_PRIVATE_SCHEDULER_FENCE_FAILED'; END IF;

    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,
        capacity_acquired_at=entered_at,capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,
        next_attempt_at=entered_at,updated_at=entered_at WHERE order_id=paid.id;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,
        completed_at=NULL,current_step='relationshipAi',progress_step='V2 analysis processing' WHERE id=p_request;
    -- The terminal working rows are singletons. Their historical seals are retained above.
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;
    next_tracks:=jsonb_set(jsonb_set(jsonb_set(progress.tracks,'{relationshipAi,state}','"running"'),'{interactions,state}',
        to_jsonb(CASE WHEN progress.tracks->'interactions'->>'state'='completed' THEN 'completed'
          WHEN (progress.tracks->'interactions'->>'done')::integer>0 THEN 'running' ELSE 'pending' END)),
        '{finalization,state}',to_jsonb(CASE WHEN progress.tracks->'finalization'->>'state'='completed' THEN 'completed'
          WHEN (progress.tracks->'finalization'->>'done')::integer>0 THEN 'running' ELSE 'pending' END));
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,
        active_profile=NULL,eta_range=NULL,snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),
        updated_at=entered_at WHERE request_id=p_request;

    FOR next_job IN SELECT * FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key=ANY(group_keys)
        ORDER BY j.job_key LOOP
        UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
             completion_token=NULL,completion_fanout_hash=NULL,updated_at=entered_at
        WHERE (request_id,job_key)=(p_request,next_job.job_key);
        IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,next_job.job_key,next_job.dispatch_generation,
            next_job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation=2 AND d.dispatch_state='reserved') THEN
            RAISE EXCEPTION 'PAID_BASIC_1939_PRIVATE_REARM_DISPATCH_DRIFT';
        END IF;
    END LOOP;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'retry';
END;
$$;

REVOKE ALL ON FUNCTION public.paid_basic_1939_private_archive_v1(uuid,text),
    public.resume_paid_basic_1939_private_archive_v1(uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
