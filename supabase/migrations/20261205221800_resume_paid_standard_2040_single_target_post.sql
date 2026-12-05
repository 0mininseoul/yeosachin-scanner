BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_standard_2040_target_post_marker(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    SELECT encode(sha256(convert_to('paid-standard-2040-target-single-post-v1:'||p_request::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.paid_standard_2040_g2_profile_receipt_sha(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' SET TimeZone='UTC' AS $$
    SELECT encode(sha256(convert_to(to_jsonb(a)::text,'UTF8')),'hex')
    FROM public.analysis_v2_provider_runs a
    JOIN public.earlybird_orders o ON o.id=public.paid_standard_2040_target_order(p_request)
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
        'profile-repair',ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888',o.target_instagram_id]) binding
    WHERE (a.request_id,a.job_key,a.operation_key,a.input_hash)=(p_request,'track:target-evidence:collect',binding.operation_key,binding.input_hash)
      AND (a.logical_provider,a.actor_id,a.credential_slot,a.status,a.max_charge_usd,a.actual_usage_usd)
          =('apify','apify/instagram-scraper','secondary','succeeded',0.0027,0.0019)
      AND a.run_id IS NOT NULL AND a.run_started_at IS NOT NULL AND a.terminalized_at IS NOT NULL AND a.usage_reconciled_at IS NOT NULL;
$$;

CREATE FUNCTION public.paid_standard_2040_target_post_proof(p_request uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT m.payload
    FROM public.maintenance_jobs m
    WHERE (m.kind,m.target_key_hash,m.state)=('rearm',public.paid_standard_2040_target_post_marker(p_request),'succeeded')
      AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
      AND m.payload->>'kind'='reel'
      AND m.payload->>'shortcodeSha'='e7b0bfc65bede861ab560fc6c86f8860e3e0e5644dd5c1b6da8555757c2cac06'
      AND m.payload->>'urlSha'='f7d7a6dffc3d2173acf5db105642999684746c5d1a91ee50d565b80fda6f7aaa'
      AND m.payload->>'shortcode' ~ '^[A-Za-z0-9_-]{5,64}$'
      AND m.payload->>'shortcodeSha'=encode(sha256(convert_to(m.payload->>'shortcode','UTF8')),'hex')
      AND m.payload->>'urlSha'=encode(sha256(convert_to(
            'https://www.instagram.com/'||(m.payload->>'kind')||'/'||(m.payload->>'shortcode')||'/','UTF8')),'hex')
      AND m.payload->>'retainedShortcodeSha' ~ '^[a-f0-9]{64}$'
      AND m.payload->>'retainedShortcodeSha'<>m.payload->>'shortcodeSha'
      AND m.payload->>'previousReceiptSha'=public.paid_standard_2040_g2_profile_receipt_sha(p_request)
      AND public.paid_standard_2040_target_original(p_request);
$$;

CREATE FUNCTION public.paid_standard_2040_target_post_claim(p_request uuid,p_claim uuid,p_job_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id,j.job_key,j.status,j.lease_token)=(p_request,'track:target-evidence:collect','processing',p_claim)
          AND (p_job_hash IS NULL OR j.input_hash=p_job_hash)
          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version,j.claim_workload_role,j.claim_contract_version)
              =(3,'paid',2,'paid',2)
          AND j.lease_expires_at>clock_timestamp()
          AND public.paid_standard_2040_target_post_proof(p_request) IS NOT NULL
          AND public.paid_standard_2040_target_mode(p_request)='repair'
    );
$$;

CREATE FUNCTION public.paid_standard_2040_target_post_binding(p_request uuid)
RETURNS TABLE(operation_key text,input_hash text) LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT key.*
    FROM public.earlybird_orders o
    CROSS JOIN LATERAL (SELECT public.paid_standard_2040_target_post_proof(p_request) proof) scope
    CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key('profile-repair',
        ARRAY['paid-standard-2040-single-target-post-v1','apify/instagram-scraper','0.0.888',
              o.target_instagram_id,scope.proof->>'kind',scope.proof->>'shortcodeSha']) key
    WHERE o.id=public.paid_standard_2040_target_order(p_request) AND scope.proof IS NOT NULL;
$$;

CREATE FUNCTION public.resume_paid_standard_2040_single_post_v1(
    p_request uuid,p_kind text,p_shortcode text,p_shortcode_sha text,p_url_sha text,p_retained_shortcode_sha text,
    p_prior_task_sha text,p_failure_sha text,p_cleanup_sha text,p_prior_profile_receipt_sha text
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
    IF p_request IS NULL OR p_kind IS DISTINCT FROM 'reel'
       OR coalesce(p_shortcode,'') !~ '^[A-Za-z0-9_-]{5,64}$'
       OR p_shortcode_sha IS DISTINCT FROM 'e7b0bfc65bede861ab560fc6c86f8860e3e0e5644dd5c1b6da8555757c2cac06'
       OR p_shortcode_sha IS DISTINCT FROM encode(sha256(convert_to(p_shortcode,'UTF8')),'hex')
       OR p_url_sha IS DISTINCT FROM 'f7d7a6dffc3d2173acf5db105642999684746c5d1a91ee50d565b80fda6f7aaa'
       OR p_url_sha IS DISTINCT FROM encode(sha256(convert_to('https://www.instagram.com/'||p_kind||'/'||p_shortcode||'/','UTF8')),'hex')
       OR coalesce(p_retained_shortcode_sha,'') !~ '^[a-f0-9]{64}$' OR p_retained_shortcode_sha=p_shortcode_sha
       OR EXISTS (SELECT FROM unnest(ARRAY[p_prior_task_sha,p_failure_sha,p_cleanup_sha,p_prior_profile_receipt_sha]) h
                  WHERE coalesce(h,'') !~ '^[a-f0-9]{64}$')
    THEN RETURN 'blocked'; END IF;
    marker_key:=public.paid_standard_2040_target_post_marker(p_request);
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',marker_key))
    THEN RETURN 'already_resumed'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0)) THEN RETURN 'waiting'; END IF;
    order_key:=public.paid_standard_2040_target_order(p_request);
    SELECT o.* INTO paid FROM public.earlybird_orders o WHERE o.id=order_key FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    PERFORM FROM public.earlybird_fulfillments f JOIN public.analysis_requests r ON r.id=f.request_id
    WHERE (f.order_id,f.request_id,f.status,r.status,r.error_message)=(paid.id,p_request,'manual_review','failed',error_code_key)
      AND f.lease_token IS NULL AND f.lease_expires_at IS NULL
      AND r.relationship_coverage_policy='allow_missing_10_v1' FOR UPDATE OF f,r NOWAIT;
    IF NOT FOUND OR NOT public.paid_standard_2040_target_original(p_request)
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
        =(p_request,'track:target-evidence:collect','failed','delivered',2,error_code_key,'paid',2)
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

    marker:=jsonb_build_object('kind',p_kind,'shortcode',p_shortcode,'shortcodeSha',p_shortcode_sha,
        'urlSha',p_url_sha,'retainedShortcodeSha',p_retained_shortcode_sha,'previousTaskSha',p_prior_task_sha,
        'previousFailureSha',p_failure_sha,'previousCleanupSha',p_cleanup_sha,'previousReceiptSha',p_prior_profile_receipt_sha);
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
        WHERE d.rearmed AND d.dispatch_generation=3 AND d.dispatch_state='reserved')
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_SINGLE_POST_DISPATCH_DRIFT'; END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;

DO $migration$
DECLARE
    change record;
    body text;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$WHEN public.paid_standard_2040_target_claim(p_request_id,p_job_key,p_claim_token,p_job_input_hash)
                THEN public.paid_standard_2040_target_mode(p_request_id) ELSE 'blocked' END)$old$,
         $new$WHEN p_job_key='track:target-evidence:collect'
                     AND public.paid_standard_2040_target_post_claim(p_request_id,p_claim_token,p_job_input_hash)
                THEN 'repair'
                WHEN public.paid_standard_2040_target_claim(p_request_id,p_job_key,p_claim_token,p_job_input_hash)
                THEN public.paid_standard_2040_target_mode(p_request_id) ELSE 'blocked' END)
                || CASE WHEN public.paid_standard_2040_target_post_claim(p_request_id,p_claim_token,p_job_input_hash)
                   THEN jsonb_build_object('paidStandardSungMissingPost',
                       public.paid_standard_2040_target_post_proof(p_request_id)-
                       ARRAY['urlSha','previousTaskSha','previousFailureSha','previousCleanupSha','previousReceiptSha'])
                   ELSE '{}'::jsonb END$new$),
        ('public.checkpoint_analysis_v2_profile_fallback(uuid,text,uuid,text,jsonb)',
         $old$    IF p_job_key='track:target-evidence:collect' AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN$old$,
         $new$    IF p_job_key='track:target-evidence:collect' AND public.paid_standard_2040_target_post_proof(p_request_id) IS NOT NULL THEN
        IF NOT public.paid_standard_2040_target_post_claim(p_request_id,p_claim_token,p_job_input_hash)
           OR jsonb_array_length(p_outcomes)<>1
           OR (p_outcomes->0->>'status',p_outcomes->0->>'source',p_outcomes->0->>'request_count',
                p_outcomes->0->'profile'->>'username',p_outcomes->0->'profile'->>'isPrivate',p_outcomes->0->'profile'->>'postsCount')
              IS DISTINCT FROM ('success','apify','1',v_request.target_instagram_id,'false','2')
           OR jsonb_typeof(p_outcomes->0->'profile'->'latestPosts') IS DISTINCT FROM 'array'
           OR jsonb_array_length(p_outcomes->0->'profile'->'latestPosts')<>2
           OR (SELECT count(DISTINCT post->>'id') FROM jsonb_array_elements(p_outcomes->0->'profile'->'latestPosts') post)<>2
           OR (SELECT count(DISTINCT encode(sha256(convert_to(post->>'shortCode','UTF8')),'hex'))
                 FROM jsonb_array_elements(p_outcomes->0->'profile'->'latestPosts') post
                 WHERE encode(sha256(convert_to(post->>'shortCode','UTF8')),'hex') IN
                   (public.paid_standard_2040_target_post_proof(p_request_id)->>'shortcodeSha',
                    public.paid_standard_2040_target_post_proof(p_request_id)->>'retainedShortcodeSha'))<>2
           OR NOT EXISTS (
               SELECT FROM public.paid_standard_2040_target_post_binding(p_request_id) b
               JOIN public.analysis_v2_provider_runs a ON (a.request_id,a.job_key,a.operation_key,a.input_hash)
                     =(p_request_id,p_job_key,b.operation_key,b.input_hash)
               WHERE (a.status,a.actor_id,a.logical_provider,a.credential_slot,a.max_charge_usd)
                    =('succeeded','apify/instagram-scraper','apify','secondary',0.0027)
                 AND a.actual_usage_usd BETWEEN 0 AND a.max_charge_usd AND a.usage_reconciled_at IS NOT NULL
                 AND a.run_started_at IS NOT NULL AND a.terminalized_at IS NOT NULL AND a.run_id IS NOT NULL
           )
        THEN RAISE EXCEPTION 'PAID_STANDARD_2040_SINGLE_POST_CHECKPOINT_FORBIDDEN'; END IF;
    ELSIF p_job_key='track:target-evidence:collect' AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN$new$)
    ) AS changes(signature,original,replacement)
    LOOP
        body:=pg_get_functiondef(change.signature::regprocedure);
        IF cardinality(string_to_array(body,change.original))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_2040_SINGLE_POST_ROUTINE_DRIFT %',change.signature; END IF;
        EXECUTE replace(body,change.original,change.replacement);
    END LOOP;
END;
$migration$;

DO $reserve$
DECLARE
    def text:=pg_get_functiondef('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)'::regprocedure);
    anchor constant text:=$old$       AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN
        IF public.paid_standard_2040_target_mode(p_request_id) NOT IN ('archive','repair')$old$;
    next_body constant text:=$new$       AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN
        IF p_job_key='track:target-evidence:collect' AND public.paid_standard_2040_target_post_proof(p_request_id) IS NOT NULL THEN
            IF NOT public.paid_standard_2040_target_post_claim(p_request_id,p_claim_token,NULL)
               OR (p_logical_provider,p_credential_slot) IS DISTINCT FROM ('apify','secondary')
               OR NOT ((p_actor_id,p_max_charge_usd)=('apify/instagram-scraper',0.0027)
                    AND EXISTS (SELECT FROM public.paid_standard_2040_target_post_binding(p_request_id) b
                                WHERE (b.operation_key,b.input_hash)=(p_operation_key,p_input_hash))
                    OR public.paid_standard_2040_target_interaction_key(p_request_id,p_operation_key,p_input_hash,p_actor_id,p_max_charge_usd))
            THEN RAISE EXCEPTION 'PAID_STANDARD_2040_SINGLE_POST_RESERVATION_FORBIDDEN'; END IF;
        ELSIF public.paid_standard_2040_target_mode(p_request_id) NOT IN ('archive','repair')$new$;
BEGIN
    IF cardinality(string_to_array(def,anchor))<>2
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_SINGLE_POST_RESERVATION_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(def,anchor,next_body);
END;
$reserve$;

-- The exact relationship follow-up may be installed first. Its existing g2
-- guard stays in place unless this order has the valid registered g3 proof.
DO $downstream$
DECLARE
    routine regprocedure:=to_regprocedure('public.paid_standard_2040_relationship_target_sha(uuid)');
    previous text;
    anchor constant text:=$old$AND (j.status,j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version)=('completed',2,'paid',2)$old$;
    replacement constant text:=$new$AND (j.status,j.dispatch_workload_role,j.dispatch_contract_version)=('completed','paid',2)
      AND (j.dispatch_generation=2 OR (j.dispatch_generation=3 AND public.paid_standard_2040_target_post_proof(p_request) IS NOT NULL))$new$;
BEGIN
    IF routine IS NULL THEN RAISE EXCEPTION 'PAID_STANDARD_2040_RELATIONSHIP_SCHEMA_REQUIRED'; END IF;
    previous:=pg_get_functiondef(routine);
    IF cardinality(string_to_array(previous,anchor))<>2
    THEN RAISE EXCEPTION 'PAID_STANDARD_2040_SINGLE_POST_DOWNSTREAM_ROUTINE_DRIFT'; END IF;
    EXECUTE replace(previous,anchor,replacement);
END;
$downstream$;

REVOKE ALL ON FUNCTION public.paid_standard_2040_target_post_marker(uuid),
    public.paid_standard_2040_g2_profile_receipt_sha(uuid),public.paid_standard_2040_target_post_proof(uuid),
    public.paid_standard_2040_target_post_claim(uuid,uuid,text),public.paid_standard_2040_target_post_binding(uuid),
    public.resume_paid_standard_2040_single_post_v1(uuid,text,text,text,text,text,text,text,text,text)
    FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
