BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

-- Rebind only the two byte-identical restored narrative objects on the approved
-- six-feature continuation. The operator verifies the GCS bytes and retired task.
CREATE FUNCTION public.resume_paid_basic_2047_narrative_media(p_request uuid,p_retired_task text,p_media jsonb)
RETURNS text LANGUAGE plpgsql SET search_path='' SET TimeZone='UTC' SET lock_timeout='1s' AS $$
DECLARE
    paid public.earlybird_orders;
    job public.analysis_pipeline_jobs;
    progress public.analysis_progress_state;
    failure public.analysis_v2_failure_receipts;
    cleanup public.analysis_v2_provider_cleanup_intents;
    marker jsonb;
    marker_key text;
    checkpoint jsonb;
    media jsonb;
    candidate text;
    bundle text;
    selection_keys jsonb;
    preferred_key text;
    legacy_key text;
    ref public.analysis_v2_media_artifacts;
    next_tracks jsonb;
    changed integer:=0;
    now_at timestamptz:=clock_timestamp();
    narrative_job constant text:='track:narratives:batch:0';
    previous_error constant text:='ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR';
BEGIN
    IF p_request IS NULL OR coalesce(p_retired_task,'')!~'^[a-f0-9]{64}$'
       OR jsonb_typeof(p_media) IS DISTINCT FROM 'array' THEN RETURN 'blocked'; END IF;
    IF (SELECT array_agg(value->>'slot' ORDER BY value->>'slot') FROM jsonb_array_elements(p_media))
           IS DISTINCT FROM ARRAY['1','2']
       OR (SELECT count(DISTINCT value->>'artifact_key') FROM jsonb_array_elements(p_media))<>2
    THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    WHERE (o.result_request_id,o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw,o.paid_at)
        =(p_request,'analysis_in_progress','basic',3900,3900,timestamptz '2026-12-02 20:47:48.572369+09')
      AND f.status IN ('analysis_in_progress','manual_review') AND f.capacity_first_started_at IS NOT NULL
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND o.seller_reference_confirmed_at IS NOT NULL AND NOT o.operator_paid_checkout_pilot
      AND o.actual_groble_product_id=o.expected_groble_product_id
      AND EXISTS (SELECT FROM public.earlybird_webhook_events w
          WHERE (w.order_id,w.payment_id,w.product_id,w.amount_krw,w.event_type,w.disposition)
             =(o.id,o.payment_id,o.expected_groble_product_id,3900,'payment.completed','accepted'))
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events w WHERE w.payment_id=o.payment_id AND
         (w.event_type IN ('payment.refunded','payment.cancel_requested') OR w.refunded_at IS NOT NULL OR coalesce(w.refund_amount_krw,0)>0))
    FOR UPDATE OF o,f NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    marker_key:=encode(sha256(convert_to('paid-basic-2047-narrative-media:v1'||chr(10)||p_request::text,'UTF8')),'hex');
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',marker_key)) THEN
        RETURN 'already_resumed';
    END IF;
    IF NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    PERFORM FROM public.analysis_preflights p WHERE (p.id,p.user_id,p.consumed_request_id)
        =(paid.preflight_id,paid.user_id,p_request) AND p.admission_status='ready' AND p.pii_scrubbed_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_requests r WHERE (r.id,r.user_id,r.preflight_id,r.idempotency_key,r.status,r.error_message,r.pipeline_version)
        =(p_request,paid.user_id,paid.preflight_id,'earlybird:'||paid.id::text||'.r1','failed',previous_error,'v2') FOR UPDATE NOWAIT;
    IF NOT FOUND OR public.paid_basic_2047_omitted_candidate(p_request) IS NULL
        OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
        OR EXISTS (SELECT FROM public.analysis_results r WHERE r.request_id=p_request)
        OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=p_request)
        OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
        OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE (a.request_id,a.job_key)=(p_request,narrative_job))
        OR EXISTS (SELECT FROM public.analysis_v2_ai_result_checkpoints c WHERE (c.request_id,c.job_key)=(p_request,narrative_job))
        OR EXISTS (SELECT FROM public.analysis_v2_gemini_leases l WHERE l.request_id=p_request AND l.expires_at>now_at)
        OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.job_key<>narrative_job
                   AND (j.status<>'completed' OR j.lease_token IS NOT NULL OR j.lease_expires_at IS NOT NULL))
    THEN RETURN 'blocked'; END IF;
    SELECT * INTO job FROM public.analysis_pipeline_jobs j
      WHERE (j.request_id,j.job_key,j.status,j.dispatch_generation,j.attempt_count,j.dispatch_state,j.last_error_code)
           =(p_request,narrative_job,'failed',1,1,'delivered',previous_error)
        AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
        AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
        AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_retired_task FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO failure FROM public.analysis_v2_failure_receipts f WHERE
       (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,job.job_key,job.input_hash,previous_error)
       FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c WHERE
       (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
           =(p_request,job.job_key,job.input_hash,failure.failed_claim_token,previous_error) AND c.completed_at IS NOT NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT * INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed'
      AND p.tracks->'relationshipAi'->>'state'='completed' AND p.tracks->'interactions'->>'state'='completed'
      AND p.tracks->'finalization'->>'state'='failed' AND p.tracks->'finalization'->>'stageCode'='HIGH_RISK_NARRATIVES_WRITING'
      FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT s.payload->'narrativeCandidateIds' INTO checkpoint
      FROM public.analysis_v2_ai_scoring_stage_checkpoints s JOIN public.analysis_v2_dag_stage_manifests m
        ON (m.request_id,m.stage_kind,m.result_hash)=(s.request_id,s.stage_kind,s.result_hash)
      WHERE (s.request_id,s.stage_kind,m.narrative_count)=(p_request,'final_score',2);
    IF jsonb_typeof(checkpoint) IS DISTINCT FROM 'array' OR jsonb_array_length(checkpoint)<>2
       OR checkpoint->>0=checkpoint->>1 OR checkpoint ? public.paid_basic_2047_omitted_candidate(p_request)
    THEN RETURN 'blocked'; END IF;

    -- Resolve the same selection-scoped then legacy binding the running worker reads.
    FOR media IN SELECT value FROM jsonb_array_elements(p_media) LOOP
        candidate:=checkpoint->>((media->>'slot')::integer-1);
        SELECT c.media_context->>'bundleId',
            (SELECT jsonb_agg(encode(sha256(convert_to('analysis-v2-media-artifact-key:v1'||chr(10)||btrim(value),'UTF8')),'hex') ORDER BY n)
             FROM jsonb_array_elements_text(c.media_context->'featureAnalyzedSelectionIds') WITH ORDINALITY x(value,n))
        INTO bundle,selection_keys FROM public.analysis_v2_candidate_feature_rows c
          WHERE (c.request_id,c.candidate_id,c.terminal_classification)=(p_request,candidate,'verified_female');
        IF bundle IS NULL OR selection_keys IS NULL THEN RAISE EXCEPTION 'PAID_BASIC_2047_MEDIA_SELECTION_INVALID'; END IF;
        preferred_key:=encode(sha256(convert_to('analysis-v2-media-bundle-key:v2'||chr(10)||
            '['||to_json(bundle)::text||','||replace(selection_keys::text,', ',',')||']','UTF8')),'hex');
        legacy_key:=encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||bundle,'UTF8')),'hex');
        SELECT * INTO ref FROM public.analysis_v2_media_artifacts a WHERE a.request_id=p_request
            AND a.artifact_key IN (preferred_key,legacy_key) AND a.deleted_at IS NULL
            ORDER BY (a.artifact_key=preferred_key) DESC LIMIT 1 FOR UPDATE NOWAIT;
        IF NOT FOUND OR ref.cleanup_token IS NOT NULL OR ref.artifact_kind<>'media_bundle'
           OR (ref.artifact_key::text,ref.object_generation::text,ref.content_sha256::text,ref.byte_size::text)
           IS DISTINCT FROM (media->>'artifact_key',media->>'old_generation',media->>'digest',media->>'size')
           OR coalesce(media->>'new_generation','')!~'^[1-9][0-9]{0,31}$'
           OR ref.object_generation=media->>'new_generation'
        THEN RAISE EXCEPTION 'PAID_BASIC_2047_MEDIA_BINDING_DRIFT'; END IF;
        UPDATE public.analysis_v2_media_artifacts a SET object_generation=media->>'new_generation'
          WHERE (a.request_id,a.artifact_key)=(ref.request_id,ref.artifact_key);
        changed:=changed+1;
    END LOOP;
    IF changed<>2 THEN RAISE EXCEPTION 'PAID_BASIC_2047_MEDIA_COUNT_DRIFT'; END IF;

    marker:=jsonb_build_object('previousTaskSha',p_retired_task,'media',p_media,'previousError',previous_error,
        'failureSha',encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex'),
        'cleanupSha',encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex'));
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES ('rearm',marker_key,'succeeded',now_at,marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;
    UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,
        capacity_acquired_at=now_at,capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,
        next_attempt_at=now_at,updated_at=now_at WHERE order_id=paid.id;
    next_tracks:=jsonb_set(progress.tracks,'{finalization,state}','"running"');
    UPDATE public.analysis_progress_state SET status='processing',background_processing=true,tracks=next_tracks,
        revision=progress.revision+1,progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),
        active_profile=NULL,eta_range=NULL,snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),
        updated_at=now_at WHERE request_id=p_request;
    UPDATE public.analysis_requests SET status='processing',background_processing=true,error_message=NULL,completed_at=NULL,
        current_step='finalization',progress_step='V2 analysis finalization' WHERE id=p_request;
    UPDATE public.analysis_pipeline_jobs j SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,updated_at=now_at WHERE (j.request_id,j.job_key)=(p_request,job.job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,job.job_key,job.dispatch_generation,
        job.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) r
        WHERE r.rearmed AND r.dispatch_generation=2 AND r.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_BASIC_2047_NARRATIVE_REARM_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;
REVOKE ALL ON FUNCTION public.resume_paid_basic_2047_narrative_media(uuid,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
