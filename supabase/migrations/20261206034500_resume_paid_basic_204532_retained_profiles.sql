BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '25s';

-- The operator checks Cloud Tasks NOT_FOUND for the five prior deliveries.
-- Pass SHA-256 of their exact names, sorted with C collation and LF joined.
CREATE FUNCTION public.resume_paid_basic_204532_retained_profiles_v1(
    p_request uuid, p_absent_tasks_sha text
) RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    fulfillment public.earlybird_fulfillments%ROWTYPE;
    enrollment public.paid_basic_204532_archive_enrollments%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failed_job public.analysis_pipeline_jobs%ROWTYPE;
    rearm_jobs public.analysis_pipeline_jobs[];
    order_key uuid;
    queue_at timestamptz;
    previous_jobs_sha text;
    stored_tasks_sha text;
    seal_key text;
    seal_payload jsonb;
    next_tracks jsonb;
    now_at timestamptz := clock_timestamp();
    failure_key constant text := 'track:profile-ai:batch:2';
    terminal_code constant text := 'ANALYSIS_V2_JOB_HANDLER_FAILED';
BEGIN
    IF p_request IS NULL OR (p_absent_tasks_sha ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;

    SELECT id INTO order_key FROM public.earlybird_orders
    WHERE result_request_id=p_request
      AND paid_at>=timestamptz '2026-12-02 20:45:32+09' AND paid_at<timestamptz '2026-12-02 20:45:33+09';
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(order_key::text,0)) THEN RETURN 'retry'; END IF;
    SELECT * INTO paid FROM public.earlybird_orders o WHERE o.id=order_key AND o.result_request_id=p_request
      AND (o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.disclosure_version)
          =('analysis_in_progress','basic',3900,3900,'earlybird-auto-email-v4')
      AND NOT o.operator_paid_checkout_pilot AND o.seller_reference_confirmed_at IS NOT NULL
      AND o.actual_groble_product_id=o.expected_groble_product_id FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    seal_key:=encode(sha256(convert_to('paid-basic-204532-retained-profiles-v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs h WHERE (h.kind,h.target_key_hash)=('rearm',seal_key))
    THEN RETURN 'already_resumed'; END IF;
    SELECT * INTO fulfillment FROM public.earlybird_fulfillments f
    WHERE (f.order_id,f.request_id,f.status)=(paid.id,p_request,'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL AND f.next_attempt_at<timestamptz '2099-01-01+00'
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    queue_at:=coalesce(fulfillment.capacity_queued_at,paid.paid_at);
    -- Preserve the site's current paid-first priority and FIFO under the shared slot lock.
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,queue_at,2) THEN RETURN 'waiting'; END IF;
    PERFORM FROM public.analysis_preflights p
    WHERE (p.id,p.user_id,p.consumed_request_id,p.status,p.admission_status)
          =(paid.preflight_id,paid.user_id,p_request,'consumed','ready')
      AND p.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r
    WHERE (r.id,r.user_id,r.preflight_id,r.idempotency_key,r.status,r.error_message,
           r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)
          =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r2',
            'failed',terminal_code,'v2','production','basic')
      AND NOT r.public_display_name_triage FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT * INTO enrollment FROM public.paid_basic_204532_archive_enrollments e
    WHERE (e.order_id,e.preflight_id,e.review_revision)=(paid.id,paid.preflight_id,2);
    IF NOT FOUND OR public.paid_basic_204532_media_seal_matches_v1(enrollment.marker) IS NOT TRUE
       OR (enrollment.marker->'sourceProof') IS DISTINCT FROM
          public.paid_basic_204532_source_proof_v1(paid.id,enrollment.original_request_id,enrollment.source_request_id)
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR public.analysis_v2_recovery_retention_until(p_request) IS NULL
       OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE c.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints c WHERE c.request_id=p_request)
       OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=p_request::text)
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs r WHERE r.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l
           WHERE l.request_id=p_request AND l.state IN ('leased','quarantined') AND l.expires_at>now_at)
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_v2_scheduler_operations s WHERE s.request_id=p_request AND s.status<>'ready')
    THEN RETURN 'blocked'; END IF;

    -- Reconstruct work from six completed profile producers and their exact
    -- topology and DAG receipts. This does not create a missing job.
    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT array_agg(j ORDER BY j.job_key),
           encode(sha256(convert_to(string_agg(j.dispatch_task_name,chr(10) ORDER BY j.dispatch_task_name COLLATE "C"),'UTF8')),'hex'),
           encode(sha256(convert_to(jsonb_agg(to_jsonb(j) ORDER BY j.job_key)::text,'UTF8')),'hex')
      INTO rearm_jobs,stored_tasks_sha,previous_jobs_sha
    FROM public.analysis_v2_dag_batch_topology t
    JOIN public.analysis_v2_dag_batch_topology old ON
        (old.request_id,old.topology_kind,old.batch,old.item_count,old.input_hash)
        =(enrollment.source_request_id,t.topology_kind,t.batch,t.item_count,t.input_hash)
    JOIN public.analysis_v2_dag_batch_results r ON (r.request_id,r.result_kind,r.batch,r.item_count)
        =(t.request_id,'profile_fetch',t.batch,t.item_count)
    JOIN public.analysis_pipeline_jobs producer ON (producer.request_id,producer.job_key,producer.input_hash,producer.status)
        =(r.request_id,r.producer_job_key,r.producer_input_hash,'completed')
    JOIN public.analysis_v2_profile_fetch_batches checkpoint ON (checkpoint.request_id,checkpoint.job_key)
        =(producer.request_id,producer.job_key)
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.track,j.kind,j.batch)
        =(t.request_id,'track:profile-ai:batch:'||t.batch,'profile_ai','ai',t.batch)
    WHERE (t.request_id,t.topology_kind)=(p_request,'profile')
      AND t.batch BETWEEN 0 AND 5 AND t.item_count=CASE WHEN t.batch=5 THEN 1 ELSE 30 END
      AND cardinality(checkpoint.requested_usernames)=t.item_count
      AND j.required_job_keys=ARRAY[producer.job_key::text]
      AND ((j.job_key=failure_key AND (j.status,j.last_error_code)=('failed',terminal_code))
          OR (j.job_key<>failure_key AND (j.status,j.last_error_code)=('cancelled','REQUEST_TERMINATED')))
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
      AND (
          (j.batch=0 AND (j.dispatch_state,j.dispatch_generation,j.attempt_count)=('pending',0,0)
           AND j.dispatch_task_name IS NULL AND j.dispatch_reservation_token IS NULL
           AND j.dispatch_workload_role IS NULL AND j.dispatch_contract_version IS NULL)
          OR (j.batch<>0 AND j.dispatch_generation=1 AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
              AND j.dispatch_task_name IS NOT NULL AND j.dispatch_reservation_token IS NOT NULL
              AND ((j.batch=2 AND (j.dispatch_state,j.attempt_count)=('delivered',1))
                   OR (j.batch<>2 AND (j.dispatch_state,j.attempt_count)=('enqueued',0))))
      );
    IF cardinality(rearm_jobs) IS DISTINCT FROM 6 OR stored_tasks_sha IS DISTINCT FROM p_absent_tasks_sha
       OR (SELECT count(DISTINCT j.dispatch_task_name) FROM unnest(rearm_jobs) j)<>5
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.status<>'completed'
          AND NOT EXISTS (SELECT FROM unnest(rearm_jobs) selected WHERE selected.job_key=j.job_key))
       OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.status='completed')<>11
       OR (SELECT count(*) FROM public.analysis_v2_profile_fetch_batches b WHERE b.request_id=p_request)<>7
       OR NOT EXISTS (SELECT FROM public.analysis_v2_relationship_manifests m WHERE
          (m.request_id,m.job_key,m.mutual_count,m.public_count,m.private_count)
          =(p_request,'track:relationships:collect',294,151,143))
       OR NOT EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m WHERE
          (m.request_id,m.job_key)=(p_request,'track:target-evidence:collect'))
       OR (SELECT count(*) FROM public.analysis_v2_dag_batch_results r
           JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.input_hash,j.status)
               =(r.request_id,r.producer_job_key,r.producer_input_hash,'completed')
           WHERE (r.request_id,r.result_kind)=(p_request,'private_name'))<>2
       OR (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions a WHERE a.request_id=p_request)<>9
       OR (SELECT count(*) FROM public.analysis_v2_recovery_provider_run_adoptions a
           JOIN public.paid_basic_204532_provider_sources_v1(enrollment.original_request_id,enrollment.source_request_id) receipt
             ON (receipt.request_id,receipt.job_key,receipt.operation_key,receipt.run_id)
               =(a.source_request_id,a.source_job_key,a.source_operation_key,a.source_run_id)
           WHERE a.request_id=p_request AND a.job_key=receipt.job_key AND (
               (a.job_key<>'track:target-evidence:collect'
                AND (a.operation_key,a.destination_input_hash)=(receipt.operation_key,receipt.input_hash))
               OR (a.job_key='track:target-evidence:collect' AND EXISTS (
                   SELECT FROM public.analysis_pipeline_jobs target
                   CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('target-profile',
                       ARRAY['target-profile-fresh-v1',target.input_hash,paid.target_instagram_id]) expected
                   WHERE (target.request_id,target.job_key,target.status)=(p_request,a.job_key,'completed')
                     AND (a.operation_key,a.destination_input_hash)=(expected.operation_key,expected.input_hash)
               ))
           ))<>9
    THEN RETURN 'blocked'; END IF;

    SELECT * INTO STRICT failed_job FROM unnest(rearm_jobs) j WHERE j.job_key=failure_key;
    SELECT * INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)
          =(p_request,failure_key,failed_job.input_hash,terminal_code) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
          =(p_request,failure_key,failed_job.input_hash,failure.failed_claim_token,terminal_code)
      AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed'
      AND p.tracks->'relationshipAi'->>'stageCode'='PROFILE_SCREENING' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    seal_payload:=jsonb_build_object('version',1,'absentTasksHash',stored_tasks_sha,'previousJobsHash',previous_jobs_sha,
        'sourceProof',enrollment.marker->'sourceProof','profileDigest',enrollment.marker->>'profileDigest',
        'failureHash',encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex'),
        'cleanupHash',encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex'),
        'failureAt',failure.created_at,'cleanupAt',cleanup.completed_at,'errorCode',terminal_code);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',seal_key,'succeeded',now_at,seal_payload,encode(sha256(convert_to(seal_payload::text,'UTF8')),'hex'));

    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',
        capacity_queued_at=queue_at,capacity_acquired_at=now_at,capacity_waited=true,manual_review_at=NULL,
        last_error_code=NULL,last_error_at=NULL,next_attempt_at=now_at,updated_at=now_at WHERE order_id=paid.id;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,
        completed_at=NULL,current_step='relationshipAi',progress_step='V2 analysis processing' WHERE id=p_request;
    IF NOT EXISTS (SELECT FROM public.paid_basic_204532_archive_scope_v1(p_request)) THEN
        RAISE EXCEPTION 'PAID_BASIC_204532_PROFILE_RESUME_SCOPE_DRIFT';
    END IF;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;

    next_tracks:=jsonb_set(progress.tracks,'{relationshipAi,state}','"running"');
    next_tracks:=jsonb_set(next_tracks,'{interactions,state}',to_jsonb(CASE
        WHEN (progress.tracks->'interactions'->>'done')::integer=(progress.tracks->'interactions'->>'total')::integer
             AND (progress.tracks->'interactions'->>'done')::integer>0 THEN 'completed'
        WHEN (progress.tracks->'interactions'->>'done')::integer>0 THEN 'running' ELSE 'pending' END));
    next_tracks:=jsonb_set(next_tracks,'{finalization,state}',to_jsonb(CASE
        WHEN (progress.tracks->'finalization'->>'done')::integer>0 THEN 'running' ELSE 'pending' END));
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,
        active_profile=NULL,eta_range=NULL,snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint(
            'processing',true,next_tracks,NULL,NULL),updated_at=now_at WHERE request_id=p_request;

    FOREACH job IN ARRAY rearm_jobs LOOP
        UPDATE public.analysis_pipeline_jobs j SET status='pending',last_error_code=NULL,last_error_at=NULL,
            completed_at=NULL,completion_token=NULL,completion_fanout_hash=NULL,recovery_not_before=now_at,updated_at=now_at
        WHERE (j.request_id,j.job_key)=(p_request,job.job_key);
        -- Batch 0 has never been reserved. The normal recovery scan will
        -- dispatch it for the first time with generation 1.
        IF job.dispatch_generation>0 AND NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(
            p_request,job.job_key,job.dispatch_generation,job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
            WHERE d.rearmed AND d.dispatch_generation=job.dispatch_generation+1 AND d.dispatch_state='reserved')
        THEN RAISE EXCEPTION 'PAID_BASIC_204532_PROFILE_RESUME_DISPATCH_DRIFT'; END IF;
    END LOOP;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

REVOKE ALL ON FUNCTION public.resume_paid_basic_204532_retained_profiles_v1(uuid,text)
    FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
