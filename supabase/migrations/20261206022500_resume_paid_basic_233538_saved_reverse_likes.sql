BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_basic_233538_reverse_rearm_key_v1(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    SELECT encode(sha256(convert_to('paid-basic-233538-reverse-rearm:v1'||chr(10)||p_request::text,'UTF8')),'hex');
$$;

-- Metering is independent of replay. Only the owner admission compares the full row snapshot.
CREATE FUNCTION public.paid_basic_233538_reverse_binding_sha_v1(p_run public.analysis_v2_provider_runs)
RETURNS text LANGUAGE sql STABLE STRICT SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to((to_jsonb(p_run)-
        ARRAY['actual_usage_usd','usage_reconciled_at','updated_at'])::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.load_paid_basic_233538_saved_reverse_v1(
    p_request uuid,p_job text,p_claim uuid,p_input_hash text
) RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
    job public.analysis_pipeline_jobs%ROWTYPE;
    receipt jsonb;
BEGIN
    job:=public.analysis_v2_assert_result_job_fence(p_request,p_job,p_claim,p_input_hash);
    IF (job.job_key,job.dispatch_generation,job.attempt_count,job.claim_workload_role,job.claim_contract_version)
         IS DISTINCT FROM ('track:reverse-likes:collect',2,2,'paid',2) THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_SAVED_REVERSE_CLAIM_DRIFT';
    END IF;

    SELECT jsonb_build_object('savedCurrentCollection',true,'operationKey',r.operation_key,'inputHash',r.input_hash,
        'actorId',r.actor_id,'credentialSlot',r.credential_slot,'runId',r.run_id,'maxChargeUsd',r.max_charge_usd,
        'datasetIdHash',m.payload->>'datasetIdHash','likerRowsHash',m.payload->>'likerRowsHash')
      INTO receipt
    FROM public.paid_basic_233538_replay_scope_v1(p_request) scope
    JOIN public.maintenance_jobs m ON (m.kind,m.target_key_hash,m.state)
        =('rearm',public.paid_basic_233538_reverse_rearm_key_v1(p_request),'succeeded')
    JOIN public.analysis_v2_provider_runs r ON (r.request_id,r.job_key,r.logical_provider,r.status)
        =(p_request,p_job,'apify','succeeded')
    JOIN public.analysis_v2_ai_scoring_stage_checkpoints c ON (c.request_id,c.stage_kind)
        =(p_request,'screening')
    WHERE m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
      AND (m.payload->>'jobInputHash',m.payload->>'screeningHash')=(p_input_hash,c.result_hash)
      AND m.payload->>'priorReplayHash'=encode(sha256(convert_to(scope.marker::text,'UTF8')),'hex')
      AND m.payload->>'providerBindingHash'=public.paid_basic_233538_reverse_binding_sha_v1(r)
      AND r.run_id IS NOT NULL
      AND (SELECT count(*) FROM public.analysis_v2_provider_runs x WHERE (x.request_id,x.job_key)=(p_request,p_job))=1;
    IF receipt IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_233538_SAVED_REVERSE_RECEIPT_DRIFT'; END IF;
    RETURN receipt;
END;
$$;

-- The owner passes the hash of the absent Cloud Task name, the UTC provider row
-- snapshot, and the external Apify run/dataset read proof. No raw proof is stored.
CREATE FUNCTION public.resume_paid_basic_233538_saved_reverse_likes_v1(
    p_request uuid,p_absent_task_sha text,p_provider_row_sha text,p_dataset_proof_sha text,
    p_dataset_id_sha text,p_liker_rows_sha text
) RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    paid public.earlybird_orders%ROWTYPE;
    request_row public.analysis_requests%ROWTYPE;
    job public.analysis_pipeline_jobs%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    provider_run public.analysis_v2_provider_runs%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    original_marker jsonb;
    screening_hash text;
    seal_key text;
    seal_payload jsonb;
    next_tracks jsonb;
    now_at timestamptz:=clock_timestamp();
    reverse_job constant text:='track:reverse-likes:collect';
    terminal_code constant text:='ANALYSIS_V2_JOB_HANDLER_FAILED';
BEGIN
    IF p_request IS NULL OR (
        p_absent_task_sha~'^[a-f0-9]{64}$' AND p_provider_row_sha~'^[a-f0-9]{64}$'
        AND p_dataset_proof_sha~'^[a-f0-9]{64}$' AND p_dataset_id_sha~'^[a-f0-9]{64}$'
        AND p_liker_rows_sha~'^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'waiting'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'retry'; END IF;

    SELECT * INTO paid FROM public.earlybird_orders o WHERE o.result_request_id=p_request
      AND (o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)=('analysis_in_progress','basic',3900,3900)
      AND o.paid_at>=timestamptz '2026-12-02 23:35:38+09' AND o.paid_at<timestamptz '2026-12-02 23:35:39+09'
      AND NOT o.operator_paid_checkout_pilot AND o.seller_reference_confirmed_at IS NOT NULL
      AND o.actual_groble_product_id=o.expected_groble_product_id
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    seal_key:=public.paid_basic_233538_reverse_rearm_key_v1(p_request);
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',seal_key)) THEN
        RETURN 'already_resumed';
    END IF;
    PERFORM FROM public.earlybird_fulfillments f WHERE (f.order_id,f.request_id,f.status)=(paid.id,p_request,'manual_review')
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;

    PERFORM FROM public.analysis_preflights pf
    WHERE (pf.id,pf.user_id,pf.consumed_request_id)=(paid.preflight_id,paid.user_id,p_request)
      AND pf.admission_status='ready' AND pf.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO request_row FROM public.analysis_requests r
    WHERE (r.id,r.user_id,r.preflight_id,r.idempotency_key,r.status,r.error_message)
      =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1','failed',terminal_code)
      AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot)=('v2','production','basic')
      AND NOT r.public_display_name_triage
      AND (r.target_instagram_id,r.exclusion_decision_snapshot,r.excluded_instagram_id) IS NOT DISTINCT FROM
          (paid.target_instagram_id,paid.exclusion_decision,paid.excluded_instagram_id)
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT public.paid_basic_233538_replay_marker_v1(paid.id,original.id)
      INTO original_marker
    FROM public.earlybird_vertex_incident_checkpoint_recoveries a
    JOIN public.analysis_requests original ON
      (original.id,original.user_id,original.idempotency_key,original.status)
      =(a.source_request_id,paid.user_id,'earlybird:'||paid.id::text,'failed')
    JOIN public.analysis_pipeline_jobs j ON (j.request_id,j.job_key,j.status,j.attempt_count)
      =(original.id,reverse_job,'cancelled',0)
    WHERE a.order_id=paid.id AND original.policy_versions_snapshot=request_row.policy_versions_snapshot
      AND NOT EXISTS (SELECT FROM public.analysis_v2_provider_runs p WHERE (p.request_id,p.job_key)=(original.id,reverse_job));
    IF original_marker IS NULL OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
      OR NOT EXISTS (SELECT FROM public.earlybird_webhook_events w
           WHERE (w.order_id,w.payment_id,w.product_id,w.amount_krw,w.disposition,w.event_type)
           =(paid.id,paid.payment_id,paid.expected_groble_product_id,3900,'accepted','payment.completed'))
      OR EXISTS (SELECT FROM public.earlybird_orders o WHERE o.payment_id=paid.payment_id AND o.id<>paid.id)
      OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
      OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request)
      OR EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id=p_request)
      OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
    THEN RETURN 'blocked'; END IF;

    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request ORDER BY j.job_key FOR UPDATE NOWAIT;
    SELECT * INTO job FROM public.analysis_pipeline_jobs j WHERE (j.request_id,j.job_key)=(p_request,reverse_job)
      AND (j.status,j.dispatch_state,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version,
           j.attempt_count,j.last_error_code)=('failed','delivered',1,'paid',2,1,terminal_code)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_absent_task_sha;
    IF NOT FOUND OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request)<>10
      OR (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request
          AND (j.status,j.dispatch_state)=('completed','delivered') AND j.lease_token IS NULL AND j.lease_expires_at IS NULL)<>9
    THEN RETURN 'blocked'; END IF;

    SELECT * INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,reverse_job,job.input_hash,terminal_code)
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
      =(p_request,reverse_job,job.input_hash,failure.failed_claim_token,terminal_code) AND c.completed_at IS NOT NULL
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO provider_run FROM public.analysis_v2_provider_runs p
    WHERE (p.request_id,p.job_key,p.job_claim_token,p.logical_provider,p.status)
      =(p_request,reverse_job,failure.failed_claim_token,'apify','succeeded')
      AND p.operation_key~'^candidate-likers:[a-f0-9]{64}$'
      AND p.run_id IS NOT NULL AND p.run_started_at IS NOT NULL AND p.terminalized_at<=failure.created_at
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(provider_run)::text,'UTF8')),'hex') IS DISTINCT FROM p_provider_row_sha
      OR (SELECT count(*) FROM public.analysis_v2_provider_runs p WHERE (p.request_id,p.job_key)=(p_request,reverse_job))<>1
      OR EXISTS (SELECT FROM public.analysis_v2_provider_runs p WHERE p.request_id=p_request AND p.status IN ('starting','running'))
    THEN RETURN 'blocked'; END IF;

    SELECT * INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed' FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT c.result_hash INTO screening_hash FROM public.analysis_v2_ai_scoring_stage_checkpoints c
      WHERE (c.request_id,c.stage_kind)=(p_request,'screening');
    IF screening_hash IS NULL OR (SELECT count(*) FROM public.analysis_v2_ai_scoring_stage_checkpoints c
         WHERE c.request_id=p_request AND c.stage_kind IN ('profile_ai_batch','primary_join','screening','partner_safety'))<>4
      OR EXISTS (SELECT FROM public.analysis_v2_ai_scoring_stage_checkpoints c
         WHERE c.request_id=p_request AND c.stage_kind IN ('reverse_likes','final_score','narrative'))
      OR (SELECT count(*) FROM public.analysis_v2_candidate_feature_rows c WHERE c.request_id=p_request)<>19
      OR (SELECT count(*) FROM public.analysis_v2_partner_safety_rows c WHERE c.request_id=p_request)<>5
      OR (SELECT count(*) FROM public.analysis_v2_relationship_rows c WHERE c.request_id=p_request)<>172
      OR EXISTS (SELECT FROM public.analysis_v2_reverse_like_manifests c WHERE c.request_id=p_request)
      OR EXISTS (SELECT FROM public.analysis_v2_reverse_like_rows c WHERE c.request_id=p_request)
      OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
      OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request
         AND l.state IN ('leased','quarantined') AND l.expires_at>now_at)
      OR (SELECT jsonb_agg(a.operation_key ORDER BY a.operation_key)
          FROM public.analysis_v2_ai_attempts a WHERE
          (a.request_id,a.job_key,a.stage,a.attempt)=(p_request,'track:partner-safety:batch:0','partnerSafety',1)
          AND a.terminalized_at IS NOT NULL AND a.status NOT IN ('reserved','ambiguous'))
         IS DISTINCT FROM original_marker->'partnerOperations'
      OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue a WHERE a.request_id=p_request AND a.purged_at IS NULL)
    THEN RETURN 'blocked'; END IF;

    seal_payload:=jsonb_build_object('version',1,'oldTaskHash',p_absent_task_sha,'providerRowHash',p_provider_row_sha,
        'providerBindingHash',public.paid_basic_233538_reverse_binding_sha_v1(provider_run),'datasetProofHash',p_dataset_proof_sha,
        'datasetIdHash',p_dataset_id_sha,'likerRowsHash',p_liker_rows_sha,
        'priorReplayHash',encode(sha256(convert_to(original_marker::text,'UTF8')),'hex'),
        'jobInputHash',job.input_hash,'screeningHash',screening_hash,
        'priorJobHash',encode(sha256(convert_to(to_jsonb(job)::text,'UTF8')),'hex'),
        'priorFailureHash',encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex'),
        'priorCleanupHash',encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex'),
        'priorError',terminal_code,'priorFailureAt',failure.created_at,'priorCleanupAt',cleanup.completed_at);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',seal_key,'succeeded',now_at,seal_payload,encode(sha256(convert_to(seal_payload::text,'UTF8')),'hex'));

    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,
        capacity_acquired_at=now_at,capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,
        next_attempt_at=now_at,updated_at=now_at WHERE order_id=paid.id;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,
        completed_at=NULL,current_step='interactions',progress_step='V2 analysis processing' WHERE id=p_request;
    IF NOT EXISTS (SELECT FROM public.paid_basic_233538_replay_scope_v1(p_request)) THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_SAVED_REVERSE_SCOPE_DRIFT';
    END IF;

    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;

    next_tracks:=jsonb_set(jsonb_set(progress.tracks,'{interactions,state}','"running"'),
        '{finalization,state}',to_jsonb(CASE WHEN progress.tracks->'finalization'->>'state'='completed' THEN 'completed'
          WHEN (progress.tracks->'finalization'->>'done')::integer>0 THEN 'running' ELSE 'pending' END));
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,
        active_profile=NULL,eta_range=NULL,snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),
        updated_at=now_at WHERE request_id=p_request;

    UPDATE public.analysis_pipeline_jobs SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,updated_at=now_at
    WHERE (request_id,job_key)=(p_request,reverse_job);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,reverse_job,job.dispatch_generation,
        job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=2 AND d.dispatch_state='reserved') THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_SAVED_REVERSE_REARM_DRIFT';
    END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'retry';
END;
$$;

DO $migration$
DECLARE
    target record;
    definition text;
BEGIN
    FOR target IN SELECT * FROM (VALUES
        ('public.load_paid_basic_1939_reverse_archive_v1(uuid,text,uuid,text)',
         $old$    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN$old$,
         $new$    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
        ('rearm',public.paid_basic_233538_reverse_rearm_key_v1(p_request_id))) THEN
        RETURN public.load_paid_basic_233538_saved_reverse_v1(p_request_id,p_job_key,p_claim_token,p_job_input_hash);
    END IF;
    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) THEN$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) AND NOT ($old$,
         $new$    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=
        ('rearm',public.paid_basic_233538_reverse_rearm_key_v1(p_request_id))) THEN
        RAISE EXCEPTION 'PAID_BASIC_233538_SAVED_REVERSE_NEW_RESERVATION_BLOCKED';
    END IF;
    IF public.paid_basic_233538_replay_was_registered_v1(p_request_id) AND NOT ($new$)
    ) AS patches(routine,previous,replacement) LOOP
        definition:=pg_get_functiondef(target.routine::regprocedure);
        IF cardinality(string_to_array(definition,target.previous))<>2 THEN
            RAISE EXCEPTION 'PAID_BASIC_233538_SAVED_REVERSE_ROUTINE_DRIFT %',target.routine;
        END IF;
        EXECUTE replace(definition,target.previous,target.replacement);
    END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.paid_basic_233538_reverse_rearm_key_v1(uuid),
    public.paid_basic_233538_reverse_binding_sha_v1(public.analysis_v2_provider_runs),
    public.load_paid_basic_233538_saved_reverse_v1(uuid,text,uuid,text),
    public.resume_paid_basic_233538_saved_reverse_likes_v1(uuid,text,text,text,text,text)
FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
