BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';

CREATE FUNCTION public.paid_standard_2040_target_marker_key(p_request uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
    SELECT encode(sha256(convert_to('paid-standard-2040-target-rearm-v1:'||p_request::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.paid_standard_2040_target_order(p_request uuid)
RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT o.id FROM public.earlybird_orders o
    JOIN public.earlybird_fulfillments f ON (f.order_id,f.request_id)=(o.id,p_request)
    JOIN public.analysis_requests r ON (r.id,r.user_id,r.preflight_id)=(p_request,o.user_id,o.preflight_id)
    JOIN public.analysis_preflights p ON (p.id,p.user_id,p.consumed_request_id)=(o.preflight_id,o.user_id,p_request)
    JOIN public.users u ON u.id=o.user_id
    WHERE o.result_request_id=p_request AND (o.status,o.plan_id,o.expected_amount_krw,o.actual_amount_krw)
        =('analysis_in_progress','standard',6900,6900)
      AND o.paid_at=timestamptz '2026-12-05 20:40:50.682231+09'
      AND (u.account_class,u.traffic_class,u.lifecycle)=('production','external','active')
      AND (p.status,p.access_mode,p.admission_status)=('consumed','production','ready')
      AND p.pii_scrubbed_at IS NULL AND p.target_instagram_id=o.target_instagram_id
      AND (r.pipeline_version,r.plan_access_mode_snapshot,r.selected_plan_id_snapshot,r.target_instagram_id)
        =('v2','production','standard',o.target_instagram_id)
      AND o.payment_id IS NOT NULL AND o.seller_reference_confirmed_at IS NOT NULL
      AND o.actual_groble_product_id=o.expected_groble_product_id
      AND EXISTS (SELECT FROM public.earlybird_webhook_events e
          WHERE (e.order_id,e.payment_id,e.product_id,e.amount_krw,e.event_type,e.disposition)
            =(o.id,o.payment_id,o.actual_groble_product_id,o.actual_amount_krw,'payment.completed','accepted'))
      AND NOT EXISTS (SELECT FROM public.earlybird_webhook_events e WHERE e.order_id=o.id AND e.payment_id=o.payment_id
          AND e.event_type='payment.refunded' AND e.disposition IN ('refunded','partial_refund_recorded'));
$$;

CREATE FUNCTION public.paid_standard_2040_target_original(p_request uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_v2_provider_runs original
        JOIN public.analysis_pipeline_jobs j USING (request_id,job_key)
        JOIN public.earlybird_orders o ON o.result_request_id=j.request_id
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            'target-profile',ARRAY['target-profile-fresh-v1',j.input_hash,o.target_instagram_id]) exact_key
        WHERE o.id=public.paid_standard_2040_target_order(p_request)
          AND (original.request_id,original.job_key,original.operation_key,original.input_hash)
            =(p_request,'track:target-evidence:collect',exact_key.operation_key,exact_key.input_hash)
          AND (original.logical_provider,original.actor_id,original.credential_slot,original.status,original.max_charge_usd)
            =('apify','apify/instagram-profile-scraper','secondary','succeeded',0.0026)
          AND original.terminalized_at IS NOT NULL AND original.run_started_at IS NOT NULL
          AND encode(sha256(convert_to(original.run_id,'UTF8')),'hex')
            ='af29911e737ad417cf03d06213aa133b0b12614e13e9135f06839bcfcbfbec0b'
          AND EXISTS (
              SELECT FROM public.analysis_v2_profile_fetch_batches b
              JOIN public.analysis_v2_profile_fetch_outcomes outcome USING (request_id,job_key)
              WHERE (b.request_id,b.job_key)=(p_request,j.job_key)
                AND b.requested_usernames=ARRAY[o.target_instagram_id::text]
                AND b.frozen_unresolved_usernames=ARRAY[o.target_instagram_id::text]
                AND (outcome.attempt,outcome.ordinal,outcome.username,outcome.source,outcome.status,outcome.failure_category)
                  =('fresh_apify',1,o.target_instagram_id,'apify','failed','incomplete')
                AND outcome.profile_snapshot IS NULL
          )
    );
$$;

CREATE FUNCTION public.paid_standard_2040_target_mode(p_request uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT CASE WHEN m.state='succeeded'
      AND m.content_hash=encode(sha256(convert_to(m.payload::text,'UTF8')),'hex')
      AND m.payload->>'mode' IN ('archive','repair')
      AND public.paid_standard_2040_target_original(p_request)
      AND EXISTS (SELECT FROM public.earlybird_fulfillments f
        WHERE (f.order_id,f.request_id,f.status)=(public.paid_standard_2040_target_order(p_request),p_request,'analysis_in_progress')
          AND f.capacity_acquired_at IS NOT NULL)
      THEN m.payload->>'mode' ELSE 'blocked' END
    FROM public.maintenance_jobs m
    WHERE (m.kind,m.target_key_hash)=('rearm',public.paid_standard_2040_target_marker_key(p_request));
$$;

CREATE FUNCTION public.paid_standard_2040_target_claim(p_request uuid,p_job text,p_claim uuid,p_job_input_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_pipeline_jobs j
        WHERE (j.request_id,j.job_key,j.status,j.lease_token)=(p_request,'track:target-evidence:collect','processing',p_claim)
          AND j.job_key=p_job AND (p_job_input_hash IS NULL OR j.input_hash=p_job_input_hash)
          AND (j.dispatch_generation,j.dispatch_workload_role,j.dispatch_contract_version,j.claim_workload_role,j.claim_contract_version)
            =(2,'paid',2,'paid',2)
          AND j.lease_expires_at>clock_timestamp()
    );
$$;

CREATE FUNCTION public.paid_standard_2040_target_repair_run(p_request uuid,p_operation_key text,p_provider_input_hash text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.earlybird_orders o
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            'profile-repair',ARRAY['profile-repair-v1','apify/instagram-scraper','0.0.888',o.target_instagram_id]) intended
        WHERE o.id=public.paid_standard_2040_target_order(p_request)
          AND (intended.operation_key,intended.input_hash)=(p_operation_key,p_provider_input_hash)
    );
$$;

CREATE FUNCTION public.paid_standard_2040_target_interaction_key(
    p_request uuid,p_operation_key text,p_provider_input_hash text,p_actor_id text,p_max_charge numeric
)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
        SELECT FROM public.analysis_v2_profile_fetch_outcomes profile
        CROSS JOIN LATERAL (
            SELECT array_agg('https://www.instagram.com/'||CASE WHEN post.value->>'type'='reel' THEN 'reel/' ELSE 'p/' END
                ||(post.value->>'shortCode')||'/' ORDER BY (post.value->>'timestamp')::timestamptz DESC NULLS LAST,post.idx) urls
            FROM jsonb_array_elements(profile.profile_snapshot->'latestPosts') WITH ORDINALITY post(value,idx)
        ) posts
        CROSS JOIN LATERAL (
            VALUES ('target-likers','150','datadoping/instagram-likes-scraper',0.465::numeric),
                   ('target-comments','15','apify/instagram-comment-scraper',0.078::numeric)
        ) spec(family,limit_per_post,actor,cap)
        CROSS JOIN LATERAL public.paid_coupon_profile_replay_provider_key(
            spec.family,ARRAY[spec.family||'-v2',profile.username,spec.limit_per_post]||posts.urls) expected
        WHERE (profile.request_id,profile.job_key,profile.attempt,profile.ordinal,profile.status,profile.source)
            =(p_request,'track:target-evidence:collect','fallback',1,'success','apify')
          AND cardinality(posts.urls)=2
          AND (expected.operation_key,expected.input_hash,spec.actor,spec.cap)
            =(p_operation_key,p_provider_input_hash,p_actor_id,p_max_charge)
    );
$$;

CREATE FUNCTION public.resume_paid_standard_2040_target_v1(
    p_request uuid,p_mode text,p_target_task_sha text,p_relationship_task_sha text,
    p_failure_sha text,p_cleanup_sha text
)
RETURNS text LANGUAGE plpgsql SET search_path='' SET lock_timeout='1s' SET TimeZone='UTC' AS $$
DECLARE
    v_paid_order_id uuid;
    paid public.earlybird_orders%ROWTYPE;
    target public.analysis_pipeline_jobs%ROWTYPE;
    relationships public.analysis_pipeline_jobs%ROWTYPE;
    progress public.analysis_progress_state%ROWTYPE;
    failure public.analysis_v2_failure_receipts%ROWTYPE;
    cleanup public.analysis_v2_provider_cleanup_intents%ROWTYPE;
    marker jsonb;
    marker_key text;
    next_tracks jsonb;
    now_at timestamptz:=clock_timestamp();
    terminal_code constant text:='ANALYSIS_V2_PROFILE_EVIDENCE_INCOMPLETE';
BEGIN
    IF p_request IS NULL OR p_mode IS NULL OR p_mode NOT IN ('archive','repair')
       OR p_target_task_sha IS NULL OR p_target_task_sha !~ '^[0-9a-f]{64}$'
       OR p_relationship_task_sha IS NULL OR p_relationship_task_sha !~ '^[0-9a-f]{64}$'
       OR p_failure_sha IS NULL OR p_failure_sha !~ '^[0-9a-f]{64}$'
       OR p_cleanup_sha IS NULL OR p_cleanup_sha !~ '^[0-9a-f]{64}$'
    THEN RETURN 'blocked'; END IF;
    marker_key:=public.paid_standard_2040_target_marker_key(p_request);
    IF EXISTS (SELECT FROM public.maintenance_jobs m WHERE (m.kind,m.target_key_hash)=('rearm',marker_key))
    THEN RETURN 'already_resumed'; END IF;
    PERFORM FROM public.paid_analysis_capacity_policy WHERE singleton AND max_active=2 FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(p_request::text,0))
    THEN RETURN 'waiting'; END IF;
    v_paid_order_id:=public.paid_standard_2040_target_order(p_request);
    PERFORM FROM public.earlybird_fulfillments f WHERE (f.order_id,f.request_id,f.status)=(v_paid_order_id,p_request,'manual_review')
        AND f.lease_token IS NULL AND f.lease_expires_at IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'blocked'; END IF;
    SELECT o.* INTO paid FROM public.earlybird_orders o WHERE o.id=v_paid_order_id FOR UPDATE NOWAIT;
    IF NOT FOUND OR NOT public.paid_analysis_capacity_has_room_v1(paid.id,paid.paid_at,2) THEN RETURN 'waiting'; END IF;
    PERFORM FROM public.analysis_preflights p WHERE p.id=paid.preflight_id FOR UPDATE NOWAIT;
    PERFORM FROM public.analysis_requests r WHERE (r.id,r.status,r.error_message)=(p_request,'failed',terminal_code)
        FOR UPDATE NOWAIT;
    IF NOT FOUND OR public.paid_standard_2040_target_order(p_request) IS DISTINCT FROM paid.id
        OR NOT public.paid_standard_2040_target_original(p_request)
        OR public.paid_result_email_recipient(paid.id,paid.user_id) IS NULL
        OR EXISTS (SELECT FROM public.analysis_requests r WHERE r.user_id=paid.user_id AND r.status IN ('pending','processing'))
        OR EXISTS (SELECT FROM public.analysis_v2_result_summaries r WHERE r.request_id=p_request)
        OR EXISTS (SELECT FROM public.paid_result_email_outbox e WHERE e.order_id=paid.id)
    THEN RETURN 'blocked'; END IF;

    PERFORM FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request ORDER BY j.job_key FOR UPDATE NOWAIT;
    IF (SELECT count(*) FROM public.analysis_pipeline_jobs j WHERE j.request_id=p_request)<>3
        OR NOT EXISTS (SELECT FROM public.analysis_pipeline_jobs j WHERE
            (j.request_id,j.job_key,j.status,j.dispatch_generation)=(p_request,'coordinator:bootstrap','completed',1)
            AND j.lease_token IS NULL AND j.lease_expires_at IS NULL)
    THEN RETURN 'blocked'; END IF;
    SELECT j.* INTO target FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.dispatch_state,j.dispatch_generation,j.attempt_count,j.last_error_code)
        =(p_request,'track:target-evidence:collect','failed','delivered',1,1,terminal_code)
      AND (j.dispatch_workload_role,j.dispatch_contract_version)=('paid',2)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND j.dispatch_reservation_token IS NOT NULL;
    IF NOT FOUND OR encode(sha256(convert_to(target.dispatch_task_name,'UTF8')),'hex') IS DISTINCT FROM p_target_task_sha
    THEN RETURN 'blocked'; END IF;
    SELECT j.* INTO relationships FROM public.analysis_pipeline_jobs j
    WHERE (j.request_id,j.job_key,j.status,j.dispatch_generation,j.attempt_count)
        =(p_request,'track:relationships:collect','cancelled',1,1)
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL;
    IF NOT FOUND OR encode(sha256(convert_to(relationships.dispatch_task_name,'UTF8')),'hex') IS DISTINCT FROM p_relationship_task_sha
    THEN RETURN 'blocked'; END IF;

    SELECT f.* INTO failure FROM public.analysis_v2_failure_receipts f
    WHERE (f.request_id,f.failed_job_key,f.failed_job_input_hash,f.error_code)=(p_request,target.job_key,target.input_hash,terminal_code)
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(failure)::text,'UTF8')),'hex') IS DISTINCT FROM p_failure_sha
    THEN RETURN 'blocked'; END IF;
    SELECT c.* INTO cleanup FROM public.analysis_v2_provider_cleanup_intents c
    WHERE (c.request_id,c.failed_job_key,c.failed_job_input_hash,c.failed_claim_token,c.error_code)
        =(p_request,target.job_key,target.input_hash,failure.failed_claim_token,terminal_code) AND c.completed_at IS NOT NULL
    FOR UPDATE NOWAIT;
    IF NOT FOUND OR encode(sha256(convert_to(to_jsonb(cleanup)::text,'UTF8')),'hex') IS DISTINCT FROM p_cleanup_sha
    THEN RETURN 'blocked'; END IF;
    SELECT p.* INTO progress FROM public.analysis_progress_state p WHERE p.request_id=p_request AND p.status='failed'
    FOR UPDATE NOWAIT;
    IF NOT FOUND
        OR (SELECT count(*) FROM public.analysis_v2_provider_runs r WHERE r.request_id=p_request)<>3
        OR (SELECT count(DISTINCT split_part(r.operation_key,':',1)) FROM public.analysis_v2_provider_runs r
            WHERE (r.request_id,r.job_key,r.status)=(p_request,relationships.job_key,'aborted')
             AND split_part(r.operation_key,':',1) IN ('relationship-followers','relationship-following'))<>2
        OR EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b WHERE (b.request_id,b.job_key)=(p_request,target.job_key)
             AND (b.fallback_completed_at IS NOT NULL OR b.repair_completed_at IS NOT NULL))
        OR EXISTS (SELECT FROM public.analysis_v2_target_evidence_manifests m WHERE m.request_id=p_request)
        OR EXISTS (SELECT FROM public.analysis_provider_admission_leases l WHERE l.request_id=p_request AND l.state<>'released')
        OR EXISTS (SELECT FROM public.analysis_v2_ai_attempts a WHERE a.request_id=p_request)
        OR EXISTS (SELECT FROM public.vertex_ai_budget_reservations b WHERE b.run_id=p_request::text)
        OR NOT EXISTS (SELECT FROM public.analysis_order_audit_assembly_queue a WHERE a.request_id=p_request AND a.purged_at IS NULL)
    THEN RETURN 'blocked'; END IF;

    marker:=jsonb_build_object('version',1,'mode',p_mode,'targetTaskHash',p_target_task_sha,
        'relationshipTaskHash',p_relationship_task_sha,'priorFailureHash',p_failure_sha,
        'priorCleanupHash',p_cleanup_sha,'priorFailureAt',failure.created_at,'priorCleanupAt',cleanup.completed_at);
    INSERT INTO public.maintenance_jobs(kind,target_key_hash,state,terminal_at,payload,content_hash)
        VALUES ('rearm',marker_key,'succeeded',now_at,marker,encode(sha256(convert_to(marker::text,'UTF8')),'hex'));
    UPDATE public.earlybird_fulfillments f SET status='analysis_in_progress',capacity_queued_at=paid.paid_at,
        capacity_acquired_at=now_at,capacity_waited=true,manual_review_at=NULL,last_error_code=NULL,last_error_at=NULL,
        next_attempt_at=now_at,updated_at=now_at WHERE f.order_id=paid.id;
    UPDATE public.analysis_requests r SET status='processing',background_processing=true,error_message=NULL,completed_at=NULL,
        current_step='interactions',progress_step='V2 analysis processing' WHERE r.id=p_request;
    DELETE FROM public.analysis_v2_provider_cleanup_intents c WHERE c=cleanup;
    DELETE FROM public.analysis_v2_failure_receipts f WHERE f=failure;
    next_tracks:=jsonb_set(jsonb_set(progress.tracks,'{interactions,state}','"running"'),'{finalization,state}','"pending"');
    UPDATE public.analysis_progress_state p SET status='processing',background_processing=true,revision=progress.revision+1,
        progress_bp=public.analysis_v2_calculate_progress_bp(next_tracks,'processing'),tracks=next_tracks,active_profile=NULL,eta_range=NULL,
        snapshot_fingerprint=public.analysis_v2_progress_snapshot_fingerprint('processing',true,next_tracks,NULL,NULL),updated_at=now_at
        WHERE p.request_id=p_request;
    UPDATE public.analysis_pipeline_jobs j SET status='pending',last_error_code=NULL,last_error_at=NULL,completed_at=NULL,
        completion_token=NULL,completion_fanout_hash=NULL,updated_at=now_at WHERE (j.request_id,j.job_key)=(p_request,target.job_key);
    IF NOT EXISTS (SELECT FROM public.rearm_analysis_v2_job_dispatch_v2(p_request,target.job_key,target.dispatch_generation,
        target.dispatch_reservation_token,gen_random_uuid(),'paid',2::smallint) d
        WHERE d.rearmed AND d.dispatch_generation=2 AND d.dispatch_state='reserved') THEN
        RAISE EXCEPTION 'PAID_STANDARD_2040_TARGET_DISPATCH_DRIFT';
    END IF;
    RETURN 'resumed';
EXCEPTION WHEN lock_not_available THEN RETURN 'waiting';
END;
$$;

DO $patch$
DECLARE
    change record;
    body text;
BEGIN
    FOR change IN SELECT * FROM (VALUES
        ('public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
         $old$|| CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_1920_following_order(p_request_id) IS NOT NULL$old$,
         $new$|| CASE WHEN p_job_key='track:target-evidence:collect'
            AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidStandardSungTargetRecovery',CASE
                WHEN public.paid_standard_2040_target_claim(p_request_id,p_job_key,p_claim_token,p_job_input_hash)
                THEN public.paid_standard_2040_target_mode(p_request_id) ELSE 'blocked' END)
            WHEN p_job_key='track:relationships:collect'
            AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL
            THEN jsonb_build_object('paidStandardSungTargetRecovery',
                CASE WHEN public.paid_standard_2040_target_mode(p_request_id)='blocked' THEN 'blocked' ELSE 'waiting_target' END)
            ELSE '{}'::jsonb END
         || CASE WHEN p_job_key='track:relationships:collect'
            AND public.earlybird_basic_1920_following_order(p_request_id) IS NOT NULL$new$),
        ('public.reserve_analysis_v2_provider_run(uuid,text,uuid,text,text,text,text,text,numeric,uuid)',
         $old$    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$old$,
         $new$    IF p_job_key IN ('track:relationships:collect','track:target-evidence:collect')
       AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN
        IF public.paid_standard_2040_target_mode(p_request_id) NOT IN ('archive','repair')
           OR p_job_key <> 'track:target-evidence:collect'
           OR (p_logical_provider,p_credential_slot) IS DISTINCT FROM ('apify','secondary')
           OR NOT public.paid_standard_2040_target_claim(p_request_id,p_job_key,p_claim_token,NULL)
           OR NOT (
              (public.paid_standard_2040_target_mode(p_request_id)='repair'
                AND (p_actor_id,p_max_charge_usd)=('apify/instagram-scraper',0.0027)
                AND public.paid_standard_2040_target_repair_run(p_request_id,p_operation_key,p_input_hash)
                AND NOT EXISTS (SELECT FROM public.analysis_v2_profile_fetch_batches b
                    WHERE (b.request_id,b.job_key)=(p_request_id,p_job_key) AND b.fallback_completed_at IS NOT NULL))
              OR public.paid_standard_2040_target_interaction_key(
                  p_request_id,p_operation_key,p_input_hash,p_actor_id,p_max_charge_usd)
           ) THEN RAISE EXCEPTION 'PAID_STANDARD_2040_PROVIDER_RESERVATION_FORBIDDEN'; END IF;
    END IF;
    v_coupon_source := public.paid_coupon_profile_replay_source(p_request_id);$new$),
        ('public.checkpoint_analysis_v2_profile_fallback(uuid,text,uuid,text,jsonb)',
         $old$    v_payload_hash := pg_catalog.encode($old$,
         $new$    IF p_job_key='track:target-evidence:collect' AND public.paid_standard_2040_target_mode(p_request_id) IS NOT NULL THEN
        IF public.paid_standard_2040_target_mode(p_request_id) NOT IN ('archive','repair')
           OR NOT public.paid_standard_2040_target_claim(p_request_id,p_job_key,p_claim_token,p_job_input_hash)
           OR jsonb_array_length(p_outcomes)<>1
           OR (p_outcomes->0->>'status',p_outcomes->0->>'source',p_outcomes->0->'profile'->>'username',
               p_outcomes->0->'profile'->>'isPrivate',p_outcomes->0->'profile'->>'postsCount')
              IS DISTINCT FROM ('success','apify',v_request.target_instagram_id,'false','2')
           OR jsonb_typeof(p_outcomes->0->'profile'->'latestPosts') IS DISTINCT FROM 'array'
           OR jsonb_array_length(p_outcomes->0->'profile'->'latestPosts')<>2
           OR (SELECT count(DISTINCT post->>'id') FROM jsonb_array_elements(p_outcomes->0->'profile'->'latestPosts') post)<>2
           OR (SELECT count(DISTINCT lower(post->>'shortCode')) FROM jsonb_array_elements(p_outcomes->0->'profile'->'latestPosts') post
                 WHERE post->>'shortCode' ~ '^[A-Za-z0-9_-]{5,64}$')<>2
           OR NOT (
               (p_outcomes->0->>'request_count'='0' AND public.paid_standard_2040_target_original(p_request_id))
               OR (public.paid_standard_2040_target_mode(p_request_id)='repair'
                   AND p_outcomes->0->>'request_count'='1' AND EXISTS (
                     SELECT FROM public.analysis_v2_provider_runs r
                     WHERE (r.request_id,r.job_key,r.status,r.actor_id,r.credential_slot,r.max_charge_usd)
                        =(p_request_id,p_job_key,'succeeded','apify/instagram-scraper','secondary',0.0027)
                       AND r.run_id IS NOT NULL AND r.terminalized_at IS NOT NULL
                       AND public.paid_standard_2040_target_repair_run(p_request_id,r.operation_key,r.input_hash)
                   ))
            ) THEN RAISE EXCEPTION 'PAID_STANDARD_2040_TARGET_EVIDENCE_FORBIDDEN'; END IF;
    END IF;
    v_payload_hash := pg_catalog.encode($new$)
    ) AS changes(signature,original,replacement)
    LOOP
        body:=pg_get_functiondef(change.signature::regprocedure);
        IF cardinality(string_to_array(body,change.original))<>2
        THEN RAISE EXCEPTION 'PAID_STANDARD_2040_TARGET_ROUTINE_DRIFT %',change.signature; END IF;
        EXECUTE replace(body,change.original,change.replacement);
    END LOOP;
END;
$patch$;

REVOKE ALL ON FUNCTION public.paid_standard_2040_target_marker_key(uuid),
    public.paid_standard_2040_target_order(uuid),public.paid_standard_2040_target_original(uuid),
    public.paid_standard_2040_target_mode(uuid),public.paid_standard_2040_target_claim(uuid,text,uuid,text),
    public.paid_standard_2040_target_repair_run(uuid,text,text),
    public.paid_standard_2040_target_interaction_key(uuid,text,text,text,numeric),
    public.resume_paid_standard_2040_target_v1(uuid,text,text,text,text,text)
    FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
