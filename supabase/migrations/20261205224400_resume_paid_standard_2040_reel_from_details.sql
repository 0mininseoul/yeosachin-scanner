BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_standard_2040_details_post_marker(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    SELECT encode(sha256(convert_to('paid-standard-2040-details-single-post-v1:'||p_request::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.paid_standard_2040_g3_marker_sha(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT m.content_hash FROM public.maintenance_jobs m
    WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_standard_2040_target_post_marker(p_request),'succeeded')
      AND public.paid_standard_2040_target_post_proof(p_request)=m.payload;
$$;

-- Require the two exact target receipts and both settled relationship aborts.
-- Any further row, including an unconfirmed G3 Reel start, closes this path.
CREATE FUNCTION public.paid_standard_2040_g3_provider_inventory_sha(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(a) ORDER BY a.job_key,a.operation_key)::text,'UTF8')),'hex')
    FROM public.analysis_v2_provider_runs a WHERE a.request_id=p_request
    HAVING count(*)=4 AND public.paid_standard_2040_target_original(p_request)
       AND public.paid_standard_2040_g2_profile_receipt_sha(p_request) IS NOT NULL
       AND public.paid_standard_2040_aborted_relationship_sha(p_request) IS NOT NULL;
$$;

CREATE FUNCTION public.paid_standard_2040_details_post_proven(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.maintenance_jobs m
        WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_standard_2040_details_post_marker(p_request),'succeeded')
          AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
          AND m.payload->>'previousMarkerSha'=public.paid_standard_2040_g3_marker_sha(p_request)
          AND m.payload->>'previousReceiptSha'=public.paid_standard_2040_g2_profile_receipt_sha(p_request)
    );
$$;

CREATE OR REPLACE FUNCTION public.paid_standard_2040_target_post_claim(p_request uuid,p_claim uuid,p_job_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id,j.job_key,j.status,j.lease_token)=(p_request,'track:target-evidence:collect','processing',p_claim)
          AND (p_job_hash IS NULL OR j.input_hash=p_job_hash)
          AND (j.dispatch_workload_role,j.dispatch_contract_version,j.claim_workload_role,j.claim_contract_version)
              =('paid',2,'paid',2)
          AND (j.dispatch_generation=3
               OR (j.dispatch_generation=4 AND public.paid_standard_2040_details_post_proven(p_request)))
          AND j.lease_expires_at>clock_timestamp()
          AND public.paid_standard_2040_target_post_proof(p_request) IS NOT NULL
          AND public.paid_standard_2040_target_mode(p_request)='repair'
    );
$$;

CREATE FUNCTION public.resume_paid_standard_2040_single_post_from_details_v1(
    p_request uuid,p_prior_task_sha text,p_failure_sha text,p_cleanup_sha text,p_prior_profile_receipt_sha text,
    p_provider_inventory_sha text,p_prior_marker_sha text
) RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    order_key uuid;
    paid public.earlybird_orders%ROWTYPE;
    previous public.analysis_pipeline_jobs%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    marker jsonb;
    marker_key text;
    next_tracks jsonb;
    now_at timestamptz:=clock_timestamp();
    error_code_key constant text:='ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE';
BEGIN
    IF p_request IS NULL
       OR EXISTS (SELECT FROM unnest(ARRAY[p_prior_task_sha,p_failure_sha,p_cleanup_sha,p_prior_profile_receipt_sha,
                  p_provider_inventory_sha,p_prior_marker_sha]) h WHERE coalesce(h,'') !~ '^[a-f0-9]{64}$')
    THEN RETURN 'blocked'; END IF;
    marker_key:=public.paid_standard_2040_details_post_marker(p_request);
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',marker_key)) THEN
        RETURN CASE WHEN public.paid_standard_2040_details_post_proven(p_request) THEN 'already_resumed' ELSE 'blocked' END;
    END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    order_key:=public.paid_standard_2040_target_order(p_request);
    SELECT o.* INTO paid FROM public.earlybird_orders o WHERE o.id=order_key FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    PERFORM FROM public.earlybird_fulfillments f JOIN public.analysis_requests r ON r.id=f.request_id
    WHERE (f.order_id,f.request_id,f.status,r.status,r.error_message)=(paid.id,p_request,'manual_review','failed',error_code_key)
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND r.relationship_coverage_policy='allow_missing_10_v1' FOR UPDATE OF f,r NOWAIT;
    IF NOT FOUND
       OR public.paid_standard_2040_g3_marker_sha(p_request) IS DISTINCT FROM p_prior_marker_sha
       OR public.paid_standard_2040_g3_provider_inventory_sha(p_request) IS DISTINCT FROM p_provider_inventory_sha
       OR public.paid_standard_2040_g2_profile_receipt_sha(p_request) IS DISTINCT FROM p_prior_profile_receipt_sha
       OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
       OR EXISTS (SELECT FROM public.analysis_v2_result_summaries s WHERE s.request_id=p_request)
       OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
    THEN RETURN 'blocked'; END IF;
    PERFORM FROM public.analysis_preflights p WHERE p.id=paid.preflight_id
      AND (p.target_followers_count,p.target_following_count)=(523,328) FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;

    SELECT j.* INTO previous FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.dispatch_state,j.dispatch_generation,j.last_error_code,
           j.dispatch_workload_role,j.dispatch_contract_version)
        =(p_request,'track:target-evidence:collect','failed','delivered',3,error_code_key,'paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL
      AND encode(sha256(convert_to(j.dispatch_task_name,'UTF8')),'hex')=p_prior_task_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,previous.job_key,previous.input_hash,error_code_key)
      AND encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex')=p_failure_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
        =(p_request,previous.job_key,previous.input_hash,failure.failed_claim_token,error_code_key)
      AND c.completed_at IS NOT NULL AND encode(sha256(convert_to(to_jsonb(c)::text,'UTF8')),'hex')=p_cleanup_sha FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO progress FROM public.analysis_progress_state p WHERE (p.request_id,p.status)=(p_request,'failed') FOR UPDATE NOWAIT;
    IF NOT FOUND
       OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
          (j.request_id,j.job_key,j.status,j.dispatch_generation)=(p_request,'track:relationships:collect','cancelled',1)
          AND j.lease_token IS NULL AND j.lease_expires_at IS NULL)
       OR EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request AND j.status IN ('pending','processing'))
       OR EXISTS (SELECT FROM public.analysis_v2_provider_runs a WHERE a.request_id=p_request AND a.status IN ('starting','running'))
       OR EXISTS (SELECT FROM public.analysis_provider_admission_leases a WHERE a.request_id=p_request AND a.state<>'released')
       OR EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests a WHERE a.request_id=p_request)
       OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b WHERE (b.request_id,b.job_key)=(p_request,previous.job_key)
                  AND (b.fallback_completed_at IS NOT NULL OR b.repair_completed_at IS NOT NULL))
    THEN RETURN 'blocked'; END IF;

    marker:=jsonb_build_object('previousMarkerSha',p_prior_marker_sha,'previousTaskSha',p_prior_task_sha,
        'previousFailureSha',p_failure_sha,'previousCleanupSha',p_cleanup_sha,
        'previousReceiptSha',p_prior_profile_receipt_sha,'previousProviderInventorySha',p_provider_inventory_sha);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
    VALUES('rearm',marker_key,'succeeded',now_at,marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));
    UPDATE public.earlybird_fulfillments f
    SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,capacity_acquired_at=now_at,capacity_waited=true,
        manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,next_attempt_at=now_at,updated_at=now_at
    WHERE f.order_id=paid.id;
    UPDATE public.analysis_requests r SET status='processing',background_processing=true,error_message=NULL,completed_at=NULL,
        current_step='interactions',progress_step='V2 analysis processing' WHERE r.id=p_request;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;

    next_tracks:=jsonb_set(jsonb_set(progress.tracks,'{interactions,state}','"running"'),'{finalization,state}','"pending"');
    UPDATE public.analysis_progress_state p SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,active_profile=NULL,eta_range=NULL,
        snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),updated_at=now_at
        WHERE p.request_id=p_request;
    UPDATE public.analysis_pipeline_jobs j SET status='pending',last_error_code=NULL,last_error_at=NULL,
        completed_at=NULL,completion_token=NULL,completion_fanout_hash=NULL,updated_at=now_at
        WHERE (j.request_id,j.job_key)=(p_request,previous.job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,previous.job_key,previous.dispatch_generation,
        previous.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=4 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_DETAILS_POST_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;

-- The standard downstream gate stays unchanged for G2 and G3.
DO $downstream$
DECLARE
    routine constant regprocedure:='public.paid_standard_2040_relationship_target_sha(uuid)'::regprocedure;
    previous text:=pg_get_functiondef(routine);
    anchor constant text:=$old$AND (j.dispatch_generation=2 OR (j.dispatch_generation=3 AND public.paid_standard_2040_target_post_proof(p_request) IS NOT NULL))$old$;
    replacement constant text:=$new$AND (j.dispatch_generation=2
           OR (j.dispatch_generation=3 AND public.paid_standard_2040_target_post_proof(p_request) IS NOT NULL)
           OR (j.dispatch_generation=4 AND public.paid_standard_2040_details_post_proven(p_request)))$new$;
BEGIN
    IF cardinality(string_to_array(previous,anchor))<>2
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_DETAILS_POST_DOWNSTREAM_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(previous,anchor,replacement);
END;
$downstream$;

REVOKE ALL ON FUNCTION public.paid_standard_2040_details_post_marker(uuid),
    public.paid_standard_2040_g3_marker_sha(uuid),public.paid_standard_2040_g3_provider_inventory_sha(uuid),
    public.paid_standard_2040_details_post_proven(uuid),
    public.resume_paid_standard_2040_single_post_from_details_v1(uuid,text,text,text,text,text,text)
    FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
